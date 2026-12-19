import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { makeResolver } from '@forge/resolver';
import { runPresets, savedPresets } from './domain/preset-checks.js';
import { MAX_CASES, runSuite } from './domain/replay.js';
import { hasConfirmedCaseWorkTypes } from './domain/work-type-evidence.js';
import { incompleteRejectionEvidence } from './domain/rejection-evidence.js';
import { assertFormAnswerFormats, describeRequestType, prepareCase, requestFormFields } from './backend/fields.js';
import {
  getRequestType, listRequestTypes, openProject, readHiddenRequestFields, readJiraFields, readTemplate,
  readRepairLinkOrigin, requestFieldLabels, validateRequest,
} from './backend/jira.js';
import { loadStarterCases, starterTypes } from './backend/starter.js';
import { confirmedPresetSelections, makeSyntheticFirstCase, readIntakePage } from './backend/intake.js';
import { capturePresetFields, comparePresetFields } from './backend/presets.js';
import { checkPresetExpectation, hiddenPresetOptions } from './backend/preset-expectation.js';
import {
  caseView, hasRoomForPresetFields, readWorkspace, rememberPreviousRun, runFreshness, writeWorkspace,
} from './backend/workspace.js';

function runView(run) {
  if (!run) return null;
  const { presetFields, presetFailureReferences, presetCheck, ...view } = run;
  return { ...view, presetChecks: runPresets(run), hasPresetSnapshot: Object.keys(presetFields ?? {}).length > 0 };
}

function publicWorkspace(serviceDesk, requestTypes, state) {
  const freshness = runFreshness(state);
  return {
    serviceDesk,
    requestTypes,
    trackedRequestTypes: state.trackedRequestTypes ?? [],
    presetExpectations: savedPresets(state),
    cases: state.cases.map(caseView),
    canAddCase: state.cases.length < MAX_CASES,
    latestRun: state.latestRun && { ...runView(state.latestRun), isCurrent: freshness === 'current' },
    runFreshness: freshness,
    recentRuns: state.recentRuns ?? [],
    baseline: runView(state.baseline),
    canLoadStarterSuite: !state.cases.length && Boolean(starterTypes(requestTypes)),
  };
}

async function workspace(project, state) {
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  return publicWorkspace(project.serviceDesk, requestTypes, state);
}

function checkCaseVersion(cases, id, version) {
  const existing = cases.find((testCase) => testCase.id === id);
  if (!existing || existing.version !== version) {
    throw new Error('This case has changed. Reload the page before editing it.');
  }
  return existing;
}

function observeConfiguration(read) {
  return read.then(
    (value) => ({ value }),
    (error) => ({ error: error?.message || 'Jira did not return configuration.' }),
  );
}

async function readConfiguration(serviceDeskId, requestTypeId) {
  const [form, fields] = await Promise.all([
    observeConfiguration(readTemplate(serviceDeskId, requestTypeId)),
    observeConfiguration(readJiraFields(serviceDeskId, requestTypeId)),
  ]);
  return { form, fields };
}

function orderOptions(options) {
  return options.map((option) => (Array.isArray(option?.children)
    ? { ...option, children: orderOptions(option.children) }
    : option))
    .sort((left, right) => String(left?.value).localeCompare(String(right?.value))
      || String(left?.label).localeCompare(String(right?.label)));
}

function fieldConfiguration(fields) {
  return fields.map((field) => (Array.isArray(field.validValues)
    ? { ...field, validValues: orderOptions(field.validValues) }
    : field))
    .sort((left, right) => String(left.fieldId).localeCompare(String(right.fieldId)));
}

function configurationProblem(initial, current) {
  if (current.form.error) return `Could not confirm the form configuration after validation. ${current.form.error}`;
  if (!isDeepStrictEqual(initial.form.value, current.form.value)) {
    return 'The attached form changed during this run. Run the suite again after the form is saved.';
  }
  const fieldError = initial.fields.error ?? current.fields.error;
  if (fieldError) return `Could not confirm the request field configuration. ${fieldError}`;
  if (!isDeepStrictEqual(fieldConfiguration(initial.fields.value), fieldConfiguration(current.fields.value))) {
    return 'The Jira request fields changed during this run. Run the suite again after the request type is saved.';
  }
  return null;
}

async function changedConfigurations(serviceDeskId, configurations, requestTypeIds) {
  const checked = await Promise.all(requestTypeIds.map(async (id) => {
    const initial = await configurations.get(id);
    if (!initial || initial.form.error) return [id, null];
    const current = await readConfiguration(serviceDeskId, id);
    return [id, configurationProblem(initial, current)];
  }));
  return new Map(checked.filter(([, problem]) => problem));
}

async function readCaseMetadata(serviceDeskId, requestTypeId) {
  const requestType = await getRequestType(serviceDeskId, requestTypeId);
  const metadata = await describeRequestType(serviceDeskId, requestType);
  if (metadata.formError) throw new Error(metadata.formError);
  return metadata;
}

async function inspectRequestTypeAuthoring(serviceDeskId, requestType) {
  try {
    const { formError, unavailableRequiredFields } = await describeRequestType(serviceDeskId, requestType);
    if (!formError) {
      // Retain field names only, with a bounded payload for each tracked type.
      const labels = unavailableRequiredFields.filter((label) => typeof label === 'string')
        .map((label) => label.trim().slice(0, 120)).filter(Boolean);
      return { at: new Date().toISOString(), unavailableRequiredFields: [...new Set(labels)].slice(0, 8) };
    }
  } catch {
    // A Jira metadata read can fail independently from tracking the request type.
  }
  return { at: new Date().toISOString(), unavailable: true };
}

async function saveCase({ context, payload }) {
  const project = await openProject(context);
  const metadata = await readCaseMetadata(project.serviceDesk.id, payload?.requestTypeId);
  const { revision, state } = await readWorkspace(project.projectId);
  const existing = payload.id ? checkCaseVersion(state.cases, payload.id, payload.version) : null;
  if (!existing && state.cases.length >= MAX_CASES) {
    throw new Error(`A suite can hold up to ${MAX_CASES} saved cases.`);
  }

  const testCase = prepareCase(payload, metadata, existing?.id ?? randomUUID(), (existing?.version ?? 0) + 1);
  const cases = existing
    ? state.cases.map((saved) => saved.id === existing.id ? testCase : saved)
    : [...state.cases, testCase];
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const updated = await writeWorkspace(project.projectId, revision, { ...state, cases });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function deleteCase({ context, payload }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  checkCaseVersion(state.cases, payload?.id, payload?.version);
  const cases = state.cases.filter((testCase) => testCase.id !== payload.id);
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const updated = await writeWorkspace(project.projectId, revision, { ...state, cases });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function setRequestTypeTracking({ context, payload }) {
  const project = await openProject(context);
  const { requestTypeId, tracked, inspect = false } = payload ?? {};
  if (typeof requestTypeId !== 'string' || !/^\d+$/.test(requestTypeId) || typeof tracked !== 'boolean') {
    throw new Error('Choose a request type to track or stop tracking.');
  }
  if (typeof inspect !== 'boolean') throw new Error('Choose whether to check the request type fields again.');

  const { revision, state } = await readWorkspace(project.projectId);
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const saved = state.trackedRequestTypes ?? [];
  const existing = saved.find(({ id }) => id === requestTypeId);
  let trackedRequestTypes;
  if (tracked) {
    const requestType = requestTypes.find(({ id }) => id === requestTypeId);
    if (!requestType || typeof requestType.name !== 'string') throw new Error('Choose an available request type in this project.');
    if (existing && existing.name === requestType.name && !inspect) {
      return publicWorkspace(project.serviceDesk, requestTypes, state);
    }
    const authoringCheck = !existing || inspect
      ? await inspectRequestTypeAuthoring(project.serviceDesk.id, requestType) : existing.authoringCheck;
    const { id, name } = requestType;
    const trackedType = { id, name, ...(authoringCheck ? { authoringCheck } : {}) };
    trackedRequestTypes = existing ? saved.map((type) => type === existing ? trackedType : type) : [...saved, trackedType];
  } else {
    if (!existing) return publicWorkspace(project.serviceDesk, requestTypes, state);
    trackedRequestTypes = saved.filter(({ id }) => id !== requestTypeId);
  }

  const updated = await writeWorkspace(project.projectId, revision, { ...state, trackedRequestTypes });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function getPresetFields({ context, payload }) {
  const { serviceDesk } = await openProject(context);
  const requestTypes = await listRequestTypes(serviceDesk.id);
  const requestType = requestTypes.find(({ id }) => id === payload?.requestTypeId);
  confirmPresetWorkType(requestType, payload?.workTypeId);
  return hiddenPresetOptions(await readHiddenRequestFields(serviceDesk.id, requestType.id));
}

function confirmPresetWorkType(requestType, workTypeId) {
  if (!requestType?.workTypeId || requestType.workTypeId !== workTypeId) {
    throw new Error('Jira could not confirm this work type mapping. Reload the workspace, then reopen the preset editor.');
  }
}

async function setPresetExpectation({ context, payload }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  const presets = savedPresets(state);
  const removing = payload?.remove === true;
  const previous = removing ? presets.find(({ id }) => id === payload.currentId)
    : presets.find(({ requestTypeId }) => requestTypeId === payload?.requestTypeId);
  if ((removing && !previous) || (payload?.currentId ?? null) !== (previous?.id ?? null)) {
    throw new Error('The preset expectation has changed. Reload Request Replay and try again.');
  }
  let requestTypes = await listRequestTypes(project.serviceDesk.id);
  let presetExpectations;
  if (removing) {
    presetExpectations = presets.filter((item) => item !== previous);
  } else {
    if (!previous && presets.length >= MAX_CASES) {
      throw new Error(`This suite can protect presets on up to ${MAX_CASES} request types. Remove an expectation to add another.`);
    }
    const requestType = requestTypes.find(({ id }) => id === payload?.requestTypeId);
    confirmPresetWorkType(requestType, payload?.workTypeId);
    const fields = hiddenPresetOptions(await readHiddenRequestFields(project.serviceDesk.id, requestType.id));
    const field = fields.find(({ fieldId }) => fieldId === payload?.fieldId);
    const option = field?.options.find(({ value }) => value === payload?.optionId);
    if (!option) throw new Error('Choose an available option on a hidden single-choice request field.');
    requestTypes = await listRequestTypes(project.serviceDesk.id);
    confirmPresetWorkType(requestTypes.find(({ id }) => id === requestType.id), payload.workTypeId);
    const expectation = {
      id: randomUUID(), requestTypeId: requestType.id, workTypeId: requestType.workTypeId,
      requestTypeName: typeof requestType.name === 'string' ? requestType.name.slice(0, 120) : requestType.id,
      fieldId: field.fieldId, fieldName: field.name, optionId: option.value, expected: option.label,
    };
    presetExpectations = previous ? presets.map((item) => item === previous ? expectation : item) : [...presets, expectation];
  }
  const { presetExpectation, ...rest } = state;
  const updated = await writeWorkspace(project.projectId, revision, { ...rest, presetExpectations });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function runProjectSuite({ context }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  if (!state.cases.length) throw new Error('Save at least one case before replaying the suite.');

  const id = randomUUID();
  const started = await writeWorkspace(project.projectId, revision, { ...state, runAttempt: { id, status: 'started' } });
  try {
    return await completeProjectSuite(project, revision + 1, started);
  } catch (error) {
    try {
      const current = await readWorkspace(project.projectId);
      if (current.state.runAttempt?.id === id) {
        await writeWorkspace(project.projectId, current.revision, {
          ...current.state, runAttempt: { id, status: 'failed' },
        });
      }
    } catch {
      // The persisted start still keeps the previous results stale if storage is unavailable.
    }
    throw error;
  }
}

async function completeProjectSuite(project, revision, state) {
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const activeTypes = new Map(requestTypes.map((item) => [item.id, item]));
  const presets = savedPresets(state);
  const mapped = presets.filter((item) => activeTypes.get(item.requestTypeId)?.workTypeId === item.workTypeId);
  const readPresets = async (items) => {
    const fields = new Map();
    for (let i = 0; i < items.length; i += 3) {
      await Promise.all(items.slice(i, i + 3).map(async ({ requestTypeId }) => {
        const result = await observeConfiguration(readHiddenRequestFields(project.serviceDesk.id, requestTypeId));
        fields.set(requestTypeId, result.value);
      }));
    }
    return fields;
  };
  const before = await readPresets(mapped);
  const configurations = new Map();
  for (const { requestTypeId } of state.cases) {
    if (activeTypes.has(requestTypeId) && !configurations.has(requestTypeId)) {
      configurations.set(requestTypeId, readConfiguration(project.serviceDesk.id, requestTypeId));
    }
  }

  const cases = await Promise.all(state.cases.map(async (testCase) => {
    const configuration = await configurations.get(testCase.requestTypeId);
    const currentFieldLabels = requestFieldLabels(configuration?.fields.value ?? []);
    const form = configuration?.form.value;
    const currentLabels = Object.fromEntries(Object.entries(form?.design?.questions ?? {})
      .map(([id, question]) => [id, question.label]));
    return {
      ...testCase,
      requestTypeName: activeTypes.get(testCase.requestTypeId)?.name ?? testCase.requestTypeName,
      fieldLabels: { ...testCase.fieldLabels, ...currentFieldLabels },
      questionLabels: { ...testCase.questionLabels, ...currentLabels },
    };
  }));

  const result = await runSuite({
    serviceDeskId: project.serviceDesk.id,
    cases,
    baseline: state.baseline?.results,
    previous: state.latestRun?.results,
    confirmRequestTypes: (requestTypeIds) => changedConfigurations(project.serviceDesk.id, configurations, requestTypeIds),
    validate: async (request, testCase) => {
      const configuration = await configurations.get(testCase.requestTypeId);
      if (!configuration) throw new Error('This request type is no longer available to you.');
      if (configuration.form.error) throw new Error(configuration.form.error);
      const form = configuration.form.value;
      if (testCase.formId && testCase.formId !== String(form?.id ?? form?.uuid ?? '')) {
        throw new Error('The attached form was removed or replaced. Review and save this case again.');
      }
      const questionIds = Object.keys(testCase.formAnswers);
      const expectedLocation = testCase.expected.location;
      const requestFields = configuration.fields.value;
      if (expectedLocation?.kind === 'field' && requestFields
        && !requestFields.some((field) => field.fieldId === expectedLocation.id)) {
        throw new Error('The Jira field expected to reject this case is no longer on this request type. Review and save the case again.');
      }
      if (requestFields) {
        const availableFields = new Set(requestFormFields(requestFields, form).map((field) => field.fieldId));
        if (Object.keys(testCase.fieldValues).some((id) => !availableFields.has(id))) {
          throw new Error('A Jira field supplied by this case is no longer available on this request type. Review and save the case again.');
        }
      }
      if (expectedLocation?.kind === 'question') questionIds.push(expectedLocation.id);
      const questions = form?.design?.questions ?? {};
      if (questionIds.some((id) => !Object.hasOwn(questions, id))) {
        throw new Error('A form question used by this case was removed. Review and save the case again.');
      }
      assertFormAnswerFormats(testCase.formAnswers, questions);
      return validateRequest(request);
    },
  });

  const mapping = await observeConfiguration(listRequestTypes(project.serviceDesk.id));
  const latestTypes = mapping.value ?? requestTypes;
  const confirmedMappings = new Map(mapping.value?.map(({ id, workTypeId }) => [id, workTypeId]));
  const requestTypeWorkTypes = {};
  for (const { requestTypeId } of cases) {
    const workTypeId = confirmedMappings.get(requestTypeId);
    if (workTypeId && activeTypes.get(requestTypeId)?.workTypeId === workTypeId) {
      requestTypeWorkTypes[requestTypeId] = workTypeId;
    }
  }
  const after = await readPresets(mapped.filter((item) => confirmedMappings.get(item.requestTypeId) === item.workTypeId));
  const latestRun = {
    ...result, id: randomUUID(), at: new Date().toISOString(),
    previousRunAt: state.latestRun?.at ?? null,
    caseVersions: Object.fromEntries(cases.map(({ id, version }) => [id, version])),
    requestTypeWorkTypes, requestTypeInventoryComplete: Boolean(mapping.value),
  };
  latestRun.presetChecks = presets.map((item) =>
    checkPresetExpectation(item, before.get(item.requestTypeId), after.get(item.requestTypeId),
      activeTypes.get(item.requestTypeId)?.workTypeId === item.workTypeId
      && confirmedMappings.get(item.requestTypeId) === item.workTypeId));
  if (hasRoomForPresetFields(state)) {
    latestRun.presetFields = await capturePresetFields(configurations, result.results);
    Object.assign(latestRun, comparePresetFields(latestRun, state.baseline, state.latestRun));
  }
  const updated = await writeWorkspace(project.projectId, revision, {
    ...state, latestRun, recentRuns: rememberPreviousRun(state), runAttempt: null,
  });
  return publicWorkspace(project.serviceDesk, latestTypes, updated);
}

async function setBaseline({ context, payload }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  const run = state.latestRun;
  if (!run || run.id !== payload?.runId || runFreshness(state) !== 'current'
    || !run.results.every((result) => result.verdict === 'pass')) {
    throw new Error('Run the current suite and make sure all cases pass before setting a baseline.');
  }
  if (run.requestTypeInventoryComplete !== true) {
    throw new Error('Jira did not confirm the full request type list during that run. Rerun before setting a baseline.');
  }
  if (run.results.some(incompleteRejectionEvidence)) {
    throw new Error('This run lacks complete rejection locations for a saved check. Review the validation details and rerun before setting a baseline.');
  }
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  if (!hasConfirmedCaseWorkTypes(run, state.cases, requestTypes)) {
    throw new Error('Jira did not confirm the work type for every saved case. Rerun the suite before setting a baseline.');
  }
  const checks = new Map(runPresets(run).map((check) => [check.expectationId, check]));
  const mappings = new Map(requestTypes.map(({ id, workTypeId }) => [id, workTypeId]));
  const blocked = savedPresets(state).filter((item) =>
    checks.get(item.id)?.status !== 'matched' || mappings.get(item.requestTypeId) !== item.workTypeId);
  if (blocked.length) {
    const detail = blocked.some(({ id }) => checks.get(id)?.reason === 'preset-label-unreported')
      ? ' Jira did not confirm an option name. In Check a shared work type, verify the intended option in Jira, then rerun. Keep the existing baseline until it is confirmed.'
      : '';
    throw new Error('Verify the saved hidden presets before setting a baseline.' + detail);
  }
  const updated = await writeWorkspace(project.projectId, revision, { ...state, baseline: run });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function getRepairLinkOrigin({ context }) {
  await openProject(context);
  return readRepairLinkOrigin();
}

async function discoverIntake({ context, payload }) {
  const project = await openProject(context);
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  return readIntakePage(project.serviceDesk.id, requestTypes, payload?.offset ?? 0);
}

async function pinObservedPresets({ context, payload }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const selections = payload?.selections;
  const presetExpectations = await confirmedPresetSelections(
    project.serviceDesk.id, requestTypes, savedPresets(state), selections,
  );
  const confirmedTypes = await listRequestTypes(project.serviceDesk.id);
  const mappings = new Map(confirmedTypes.map(({ id, workTypeId }) => [id, workTypeId]));
  if (selections.some(({ requestTypeId, workTypeId }) => mappings.get(requestTypeId) !== workTypeId)) {
    throw new Error('A selected request type changed work type. Scan again before pinning its preset.');
  }
  const { presetExpectation, ...rest } = state;
  const updated = await writeWorkspace(project.projectId, revision, { ...rest, presetExpectations });
  return publicWorkspace(project.serviceDesk, confirmedTypes, updated);
}

async function loadSyntheticFirstCase({ context, payload }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  if (state.cases.length) throw new Error('A synthetic first case can only be added to an empty suite.');
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const requestType = requestTypes.find(({ id }) => id === payload?.requestTypeId);
  if (!requestType) throw new Error('Choose an available request type in this project.');
  const testCase = await makeSyntheticFirstCase(project.serviceDesk.id, requestType);
  const updated = await writeWorkspace(project.projectId, revision, { ...state, cases: [testCase] });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

async function loadStarterSuite({ context }) {
  const project = await openProject(context);
  const { revision, state } = await readWorkspace(project.projectId);
  if (state.cases.length) throw new Error('The starter suite can only be added to an empty suite.');
  const requestTypes = await listRequestTypes(project.serviceDesk.id);
  const cases = await loadStarterCases(project.serviceDesk.id, requestTypes);
  const updated = await writeWorkspace(project.projectId, revision, { ...state, cases });
  return publicWorkspace(project.serviceDesk, requestTypes, updated);
}

export const handler = makeResolver({
  async getWorkspace({ context }) {
    const project = await openProject(context);
    const { state } = await readWorkspace(project.projectId);
    return workspace(project, state);
  },
  async getRequestType({ context, payload }) {
    const { serviceDesk } = await openProject(context);
    const { id, name, fields, errorTargets, warnings, unavailableRequiredFields } =
      await readCaseMetadata(serviceDesk.id, payload?.requestTypeId);
    return { id, name, fields, errorTargets: errorTargets.map(({ key, label }) => ({ key, label })), warnings, unavailableRequiredFields };
  },
  saveCase,
  deleteCase,
  setRequestTypeTracking,
  getPresetFields,
  setPresetExpectation,
  getRepairLinkOrigin,
  discoverIntake,
  pinObservedPresets,
  loadSyntheticFirstCase,
  runSuite: runProjectSuite,
  setBaseline,
  loadStarterSuite,
});
