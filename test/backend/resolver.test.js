import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { releaseHandoff, releaseReview } from '../../src/frontend/release-review.js';

const harness = Symbol.for('request-replay.resolver-test');
const context = { accountId: 'test-admin', extension: { project: { id: '1000' } } };
const permissionsPath = '/rest/api/3/mypermissions?projectId=1000&permissions=ADMINISTER_PROJECTS';
const deskPath = '/rest/servicedeskapi/servicedesk';
const requestTypePath = `${deskPath}/1/requesttype`;
const templatePath = '/forms/servicedesk/1/requesttype';
const validationPath = '/rest/servicedeskapi/request/validate';
const requestTypes = [
  { id: '6', name: 'Request a laptop', issueTypeId: '10001' },
  { id: '7', name: 'Request access', issueTypeId: '10001' },
];
const summaryField = {
  fieldId: 'summary', name: 'Summary', visible: true, required: true,
  jiraSchema: { type: 'string', system: 'summary' },
};

const imports = new Map(Object.entries({
  '@forge/api': `
    export const asUser = () => ({ requestJira: (...args) => mock().requestJira(...args) });
    export const route = String.raw.bind(String);
  `,
  '@forge/resolver': 'export const makeResolver = (resolver) => resolver;',
  '@forge/kvs': `
    export const kvs = {
      entity: (...args) => mock().entity(...args),
      transact: (...args) => mock().transact(...args),
    };
    export class Filter {
      and(key, value) {
        this.key = key;
        this.value = value;
        return this;
      }
    }
    export const FilterConditions = { equalTo: (value) => value };
  `,
}).map(([name, source]) => [
  name,
  'data:text/javascript,' + encodeURIComponent(
    `const mock = () => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(harness))})];\n${source}`,
  ),
]));
const hooks = registerHooks({
  resolve(specifier, lookupContext, nextResolve) {
    const url = imports.get(specifier);
    return url ? { url, shortCircuit: true } : nextResolve(specifier, lookupContext);
  },
});
const { handler } = await import('../../src/index.js').finally(() => hooks.deregister());

function fixture(t, { admin = true } = {}) {
  const calls = [];
  const records = new Map();
  const state = {
    storageReads: 0, laptopFormStatus: 200, fields: new Map(), fieldStatus: new Map(), onValidate: async () => {},
    requestTypes: [...requestTypes], hiddenFields: new Map(), hiddenFieldStatus: 200, hiddenFieldStatusByRoute: new Map(),
    laptopUpdated: '2026-11-20T22:00:00Z',
    laptopQuestions: { 1: { label: 'Asset tag', type: 'ts', validation: { rq: true } } },
    laptopPortalRules: {},
  };

  globalThis[harness] = {
    async requestJira(path, options) {
      const method = options.method ?? 'GET';
      const body = options.body ? JSON.parse(options.body) : undefined;
      calls.push({ path, method, body });
      if (method === 'POST') {
        assert.equal(path, validationPath);
        assert.equal(body.serviceDeskId, '1');
        assert.equal(body.isAdfRequest, Object.values(body.form?.answers ?? {}).some((answer) => Object.hasOwn(answer, 'adf')));
        return (await state.onValidate(body)) ?? Response.json({ valid: true });
      }
      assert.equal(method, 'GET');
      if (path === permissionsPath) {
        return Response.json({ permissions: { ADMINISTER_PROJECTS: { havePermission: admin } } });
      }
      if (path === '/rest/api/3/serverInfo') {
        return Response.json({ baseUrl: state.serverInfoBaseUrl }, { status: state.serverInfoStatus ?? 200 });
      }
      if (path === `${deskPath}/projectId:1000`) {
        return Response.json({ id: 1, projectId: 1000, projectName: 'Fixture desk' });
      }
      if (path.startsWith(`${requestTypePath}?start=`) && path.endsWith('&limit=50')) {
        const start = Number(new URL(path, 'https://jira.invalid').searchParams.get('start'));
        await state.onListRequestTypes?.();
        if (state.onRequestTypePage) return Response.json(state.onRequestTypePage(start));
        assert.equal(start, 0);
        return Response.json({ values: state.requestTypes, isLastPage: true });
      }
      if (path === `${templatePath}/6/form` && state.laptopFormStatus === 200) {
        return Response.json({
          id: 'asset-form',
          updated: state.laptopUpdated,
          design: { questions: state.laptopQuestions },
          portalRules: state.laptopPortalRules,
        });
      }
      if (path === `${templatePath}/6/form`) return Response.json({}, { status: state.laptopFormStatus });
      for (const requestType of state.requestTypes) {
        if (path === `${templatePath}/${requestType.id}/form`) return Response.json({}, { status: 404 });
        if (path === `${requestTypePath}/${requestType.id}`) return Response.json(requestType);
        if (path === `${requestTypePath}/${requestType.id}/field?expand=hiddenFields`) {
          return Response.json(
            { requestTypeFields: [summaryField, ...(state.hiddenFields.get(requestType.id) ?? [])] },
            { status: state.hiddenFieldStatusByRoute.get(requestType.id) ?? state.hiddenFieldStatus },
          );
        }
        if (path === `${requestTypePath}/${requestType.id}/field`) {
          return Response.json(
            { requestTypeFields: [summaryField, ...(state.fields.get(requestType.id) ?? [])] },
            { status: state.fieldStatus.get(requestType.id) ?? 200 },
          );
        }
      }
      assert.fail(`Unexpected Jira request: ${method} ${path}`);
    },
    entity(entityName) {
      assert.equal(entityName, 'replay-workspace');
      return {
        async get(key) {
          assert.equal(key, 'project:1000');
          state.storageReads++;
          return structuredClone(records.get(key));
        },
        async set(key, record, options) {
          assert.equal(options.keyPolicy, 'FAIL_IF_EXISTS');
          if (records.has(key)) throw new Error('The key already exists.');
          records.set(key, structuredClone(record));
        },
      };
    },
    transact() {
      return {
        set(key, record, { entityName, conditions }) {
          assert.equal(entityName, 'replay-workspace');
          assert.equal(conditions.key, 'revision');
          return {
            async execute() {
              if (records.get(key)?.revision !== conditions.value) throw new Error('Revision mismatch.');
              records.set(key, structuredClone(record));
            },
          };
        },
      };
    },
  };

  t.after(() => { delete globalThis[harness]; });
  const invoke = (name, payload) => handler[name]({ context, payload });
  return { calls, state, invoke, records };
}

test('admin can replay two types through the validation endpoint and retain the prior run timestamp', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = [
    { ...requestTypes[0], issueTypeId: 10001 },
    { ...requestTypes[1], issueTypeId: '10001' },
    { id: '8', name: 'Uncovered path', issueTypeId: 10001 },
    { id: '9', name: 'Unknown mapping' },
  ];
  const opened = await invoke('getWorkspace');
  assert.deepEqual(opened.requestTypes.map(({ id, workTypeId }) => [id, workTypeId]), [
    ['6', '10001'], ['7', '10001'], ['8', '10001'], ['9', undefined],
  ]);
  await invoke('loadStarterSuite');
  const first = (await invoke('runSuite')).latestRun;
  assert.equal(first.previousRunAt, null);
  await invoke('setBaseline', { runId: first.id });
  const second = (await invoke('runSuite')).latestRun;
  assert.equal(second.previousRunAt, first.at);
  assert.equal(second.summary.passed, 3);

  const validations = calls.filter(({ method }) => method === 'POST');
  assert.deepEqual(validations.slice(0, 3).map(({ path, body }) => ({
    path, type: body.requestTypeId, form: body.form,
  })), [
    { path: validationPath, type: '6', form: { answers: { 1: { text: 'OLD-123' } } } },
    { path: validationPath, type: '6', form: { answers: { 1: { text: 'NEW-123' } } } },
    { path: validationPath, type: '7', form: undefined },
  ]);
});

test('keeps an existing baseline while saving and replaying 24 cases across 16 request types', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = Array.from({ length: 16 }, (_, index) => ({
    id: String(20 + index), name: `Request type ${index + 1}`, issueTypeId: String(10001 + index),
  }));
  const save = (requestType, number) => invoke('saveCase', {
    name: `Acceptance case ${number}`, requestTypeId: requestType.id,
    values: { 'field:summary': `Synthetic request ${number}` }, expected: { outcome: 'pass' },
  });
  for (let index = 0; index < 12; index++) await save(state.requestTypes[index % 4], index + 1);
  const { latestRun: originalRun } = await invoke('runSuite');
  await invoke('setBaseline', { runId: originalRun.id });

  for (const [index, requestType] of state.requestTypes.slice(4).entries()) await save(requestType, index + 13);
  const beforeRun = await invoke('getWorkspace');
  assert.equal(beforeRun.cases.length, 24);
  assert.equal(beforeRun.canAddCase, false);
  assert.equal(beforeRun.latestRun.isCurrent, false);
  await assert.rejects(save(state.requestTypes[0], 25), /up to 24 saved cases/);

  const { latestRun, baseline } = await invoke('runSuite');
  assert.equal(latestRun.summary.passed, 24);
  assert.equal(latestRun.isCurrent, true);
  assert.equal(baseline.id, originalRun.id);
  assert.equal(baseline.summary.passed, 12);
  assert.deepEqual(latestRun.results.map(({ caseId }) => caseId), beforeRun.cases.map(({ id }) => id));
  assert.equal(new Set(calls.filter(({ method }) => method === 'POST').slice(-24)
    .map(({ body }) => body.requestTypeId)).size, 16);
  assert.equal((await invoke('getWorkspace')).latestRun.id, latestRun.id);
});

test('holds a green suite on a wrong hidden preset and verifies the restored option without replacing the baseline', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = requestTypes.map((type) => ({ ...type, issueTypeId: '10001' }));
  const field = {
    fieldId: 'customfield_10840', name: 'Onboarding routing preset', visible: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ value: '10', label: 'Employee intake' }, { value: '20', label: 'Contractor intake' }],
  };
  // The live Jira expansion returned numeric preset IDs with selectable option IDs as strings.
  const setPreset = (value) => state.hiddenFields.set('7', [{ ...field, presetValues: [Number(value)] }]);
  state.hiddenFields.set('6', [{ ...field, presetValues: ['10'] }]);
  setPreset('20');
  await invoke('loadStarterSuite');
  const { latestRun: original } = await invoke('runSuite');
  await invoke('setBaseline', { runId: original.id });
  const schema = await invoke('getRequestType', { requestTypeId: '7' });
  assert.ok(!schema.fields.some(({ fieldId }) => fieldId === field.fieldId));
  assert.deepEqual(await invoke('getPresetFields', { requestTypeId: '7', workTypeId: '10001' }), [{
    fieldId: field.fieldId, name: field.name, options: field.validValues, currentLabel: 'Contractor intake',
  }]);
  const payload = { requestTypeId: '7', workTypeId: '10001', fieldId: field.fieldId, optionId: '20' };
  await assert.rejects(invoke('setPresetExpectation', { ...payload, optionId: 'invented' }), /available option/);
  const { presetExpectations: [presetExpectation] } = await invoke('setPresetExpectation', payload);
  assert.equal(presetExpectation.expected, 'Contractor intake');
  assert.equal(presetExpectation.workTypeId, '10001');
  await assert.rejects(invoke('setPresetExpectation', payload), /expectation has changed/);
  const initial = (await invoke('runSuite')).latestRun;
  assert.deepEqual(initial.presetChecks[0], {
    expectationId: presetExpectation.id, status: 'matched', actual: 'Contractor intake',
  });
  setPreset('10');
  const broken = (await invoke('runSuite')).latestRun;
  assert.equal(broken.summary.passed, 3);
  assert.ok(broken.results.every(({ change }) => change === 'unchanged'));
  assert.deepEqual(broken.presetChecks[0], {
    expectationId: presetExpectation.id, status: 'mismatch', actual: 'Employee intake',
  });
  await assert.rejects(invoke('setBaseline', { runId: broken.id }), /Verify the saved hidden preset/);

  const removed = await invoke('setPresetExpectation', { currentId: presetExpectation.id, remove: true });
  assert.equal(removed.runFreshness, 'preset-changed');
  assert.equal(removed.latestRun.isCurrent, false);
  const reloadedWithoutPreset = await invoke('getWorkspace');
  assert.equal(reloadedWithoutPreset.latestRun.id, broken.id);
  assert.equal(reloadedWithoutPreset.latestRun.presetChecks[0].status, 'mismatch');
  assert.equal(reloadedWithoutPreset.baseline.id, original.id);
  await assert.rejects(invoke('setBaseline', { runId: broken.id }), /current suite/);
  const narrower = await invoke('runSuite');
  assert.equal(narrower.runFreshness, 'current');
  assert.equal(narrower.latestRun.presetChecks[0], undefined);
  assert.equal(narrower.recentRuns[0].presetStatus, 'mismatch');
  const readded = await invoke('setPresetExpectation', payload);
  const replacementId = readded.presetExpectations[0].id;
  const stillBroken = (await invoke('runSuite')).latestRun;
  assert.equal(stillBroken.presetChecks[0].status, 'mismatch');


  state.hiddenFieldStatus = 403;
  const { latestRun: unverified, recentRuns } = await invoke('runSuite');
  assert.equal(unverified.summary.passed, 3);
  assert.deepEqual(unverified.presetChecks[0], { expectationId: replacementId, status: 'unverified', reason: 'preset-read-unavailable' });
  assert.equal(recentRuns[0].presetStatus, 'mismatch');
  state.hiddenFieldStatus = 200;
  state.onValidate = async () => { setPreset('20'); };
  const interrupted = (await invoke('runSuite')).latestRun;
  assert.equal(interrupted.presetChecks[0].status, 'unverified');
  state.onValidate = async () => {};

  const restored = (await invoke('runSuite')).latestRun;
  assert.equal(restored.summary.passed, 3);
  assert.deepEqual(restored.presetChecks[0], { ...initial.presetChecks[0], expectationId: replacementId });
  const reloaded = await invoke('getWorkspace');
  assert.equal(reloaded.baseline.id, original.id);
  assert.deepEqual(reloaded.latestRun.presetChecks[0], restored.presetChecks[0]);

  state.hiddenFields.set('7', [field]);
  const omitted = (await invoke('runSuite')).latestRun;
  assert.deepEqual(omitted.presetChecks[0], { expectationId: replacementId, status: 'unverified', reason: 'preset-unreported' });
  assert.equal((await invoke('getPresetFields', { requestTypeId: '7', workTypeId: '10001' }))[0].currentLabel, null);
  state.hiddenFields.set('7', [{ ...field, presetValues: [] }]);
  const empty = (await invoke('runSuite')).latestRun;
  assert.deepEqual(empty.presetChecks[0], { expectationId: replacementId, status: 'mismatch', actual: 'No preset', reason: 'no-preset' });
  await assert.rejects(invoke('setBaseline', { runId: empty.id }), /Verify the saved hidden preset/);
  state.onValidate = async () => { state.hiddenFields.set('7', [field]); };
  const changed = (await invoke('runSuite')).latestRun;
  assert.deepEqual(changed.presetChecks[0], { expectationId: replacementId, status: 'unverified', reason: 'preset-observation-incomplete' });
  state.onValidate = async () => {};
  assert.deepEqual(restored.requestTypeWorkTypes, { '6': '10001', '7': '10001' });
  state.hiddenFields.set('7', [{ ...field, presetValues: [20],
    validValues: [field.validValues[0], { value: '20', label: 'New destination' }],
  }]);
  const renamed = (await invoke('runSuite')).latestRun;
  assert.deepEqual(renamed.presetChecks[0], {
    expectationId: replacementId, status: 'unverified', actual: 'New destination', labelChanged: true,
  });
  setPreset('20');
  state.onValidate = async () => {
    state.requestTypes[1] = { ...state.requestTypes[1], issueTypeId: '10002' };
  };
  const remapped = (await invoke('runSuite')).latestRun;
  assert.equal(remapped.presetChecks[0].status, 'unverified');
  assert.deepEqual(remapped.requestTypeWorkTypes, { '6': '10001' });
  const validations = calls.filter(({ method }) => method === 'POST');
  assert.ok(validations.every(({ path, body }) =>
    path === validationPath && !Object.hasOwn(body.requestFieldValues, field.fieldId)));
  const expanded = calls.filter(({ path }) => path.endsWith('expand=hiddenFields'));
  assert.ok(expanded.every(({ path }) => path === `${requestTypePath}/7/field?expand=hiddenFields`));
});

test('protects independent employee and contractor presets when Jira accepts both request paths', async (t) => {
  const { invoke, state, records } = fixture(t);
  state.requestTypes = requestTypes.map((type) => ({ ...type, issueTypeId: '10001' }));
  const field = {
    fieldId: 'customfield_10840', name: 'Routing', visible: false, jiraSchema: { custom: 'jira:select' },
    validValues: [{ value: '10', label: 'Employee intake' }, { value: '20', label: 'Contractor intake' }],
  };
  const setDefault = (route, value) => state.hiddenFields.set(route, [{ ...field, presetValues: [value] }]);
  const save = (requestTypeId, optionId, currentId) =>
    invoke('setPresetExpectation', { requestTypeId, workTypeId: '10001', fieldId: field.fieldId, optionId, currentId });
  setDefault('6', '10');
  setDefault('7', '20');
  await invoke('loadStarterSuite');
  await save('7', '20');
  const legacy = await invoke('runSuite');
  await invoke('setBaseline', { runId: legacy.latestRun.id });
  // Simulate an installed workspace whose saved check and pinned run use the original single-preset format.
  const stored = records.get('project:1000').state;
  if (stored.presetExpectations) {
    [stored.presetExpectation] = stored.presetExpectations;
    delete stored.presetExpectations;
    for (const run of [stored.latestRun, stored.baseline]) {
      if (run.presetChecks) [run.presetCheck] = run.presetChecks;
      delete run.presetChecks;
    }
  }
  const oldId = stored.presetExpectation.id;
  setDefault('6', '20');
  const uncovered = await invoke('runSuite');
  assert.equal(uncovered.latestRun.summary.passed, 3);
  assert.deepEqual(uncovered.latestRun.presetChecks.map(({ status }) => status), ['matched']);
  assert.equal(uncovered.baseline.presetChecks[0].expectationId, oldId);
  const added = await save('6', '10');
  assert.equal(added.presetExpectations.length, 2);
  assert.equal(added.runFreshness, 'preset-changed');
  assert.equal(added.baseline.id, legacy.latestRun.id);
  const employee = added.presetExpectations.find(({ requestTypeId }) => requestTypeId === '6');
  await assert.rejects(save('6', '20', oldId), /expectation has changed/);
  await assert.rejects(save('6', '20'), /expectation has changed/);
  const failed = await invoke('runSuite');
  assert.equal(failed.latestRun.summary.passed, 3);
  const statuses = ({ latestRun }) => Object.fromEntries(latestRun.presetChecks.map((c) => [c.expectationId, c.status]));
  assert.deepEqual(statuses(failed), { [employee.id]: 'mismatch', [oldId]: 'matched' });
  await assert.rejects(invoke('setBaseline', { runId: failed.latestRun.id }), /hidden preset/);
  state.hiddenFields.delete('7');
  const partial = await invoke('runSuite');
  assert.deepEqual(statuses(partial), { [employee.id]: 'mismatch', [oldId]: 'unverified' });
  setDefault('7', '20');
  setDefault('6', '10');
  const restored = await invoke('runSuite');
  assert.deepEqual(statuses(restored), { [employee.id]: 'matched', [oldId]: 'matched' });
  assert.equal(restored.baseline.id, legacy.latestRun.id);
  assert.equal(restored.recentRuns[0].presetStatus, 'mismatch');
  await invoke('setBaseline', { runId: restored.latestRun.id });
  const removed = await invoke('setPresetExpectation', { currentId: employee.id, remove: true });
  assert.deepEqual(removed.presetExpectations.map((item) => item.id), [oldId]);
  assert.equal(removed.runFreshness, 'preset-changed');
  await assert.rejects(invoke('setPresetExpectation', { currentId: employee.id, remove: true }), /expectation has changed/);
});

test('requires project-admin permission to read or save a hidden preset expectation', async (t) => {
  const { calls, invoke } = fixture(t, { admin: false });
  await assert.rejects(invoke('getPresetFields', { requestTypeId: '7', workTypeId: '10001' }), /permission to administer/);
  await assert.rejects(invoke('setPresetExpectation', { requestTypeId: '7' }), /permission to administer/);
  assert.ok(calls.every(({ path }) => path === permissionsPath));
});

test('replays Components and Assets inputs through Jira’s no-ticket validation', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.fields.set('7', [
    {
      fieldId: 'components', name: 'Select a system', required: true,
      jiraSchema: { system: 'components', type: 'array', items: 'component' },
      validValues: [{ value: '101', label: 'Synthetic system' }],
    },
    {
      fieldId: 'customfield_10804', name: 'Test hardware', required: true,
      jiraSchema: { custom: 'com.atlassian.jira.plugins.cmdb:cmdb-object-cftype', type: 'array', items: 'cmdb-object-field' },
    },
  ]);
  const schema = await invoke('getRequestType', { requestTypeId: '7' });
  assert.deepEqual(schema.unavailableRequiredFields, []);
  assert.deepEqual(schema.fields.map(({ kind }) => kind), ['text', 'multiSelect', 'assets']);

  const workspaceId = '12345678-1234-1234-1234-123456789abc';
  const asset = `${workspaceId}:42`;
  const input = { name: 'QA equipment', requestTypeId: '7', expected: { outcome: 'pass' }, values: {
    'field:summary': 'Synthetic request', 'field:components': ['101'], 'field:customfield_10804': `${asset}, ${asset}`,
  } };
  await assert.rejects(invoke('saveCase', {
    ...input, values: { ...input.values, 'field:customfield_10804': 'IT-42' },
  }), /Enter Assets references/);
  const { cases } = await invoke('saveCase', input);
  assert.equal(cases[0].values['field:customfield_10804'], asset);
  const { latestRun } = await invoke('runSuite');
  assert.equal(latestRun.summary.passed, 1);
  assert.deepEqual(calls.find(({ method }) => method === 'POST').body.requestFieldValues, {
    summary: 'Synthetic request',
    components: [{ name: 'Synthetic system' }],
    customfield_10804: [{ id: asset, workspaceId, objectId: '42' }],
  });
});

test('reports an omitted preset regression and retains its recovery evidence through Jira outages', async (t) => {
  const { invoke, records, state } = fixture(t);
  const field = {
    fieldId: 'customfield_10840', name: 'Onboarding routing preset', visible: true, required: true,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
  };
  await invoke('loadStarterSuite');
  const baseline = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: baseline.id });

  state.fields.set('7', [field]);
  state.onValidate = ({ requestTypeId }) => requestTypeId === '7' ? Response.json({
    valid: false, fieldErrors: [{ field: field.fieldId, message: 'Value required' }],
  }, { status: 400 }) : undefined;
  const { latestRun: broken } = await invoke('runSuite');
  const regressedCase = broken.results.find(({ requestTypeId }) => requestTypeId === '7');
  assert.equal(broken.summary.passed, 2);
  assert.equal(regressedCase.change, 'regression');
  assert.deepEqual(broken.presetChanges, {
    [regressedCase.caseId]: {
      id: field.fieldId, label: field.name, before: 'unreported', after: [true, true, null], beforeAt: baseline.at,
    },
  });
  assert.equal(broken.presetFields, undefined);

  state.fields.delete('7');
  state.onValidate = ({ requestTypeId }) => requestTypeId === '7'
    ? Response.json({}, { status: 503 }) : undefined;
  for (let outage = 0; outage < 2; outage++) {
    const { latestRun: interrupted } = await invoke('runSuite');
    assert.equal(interrupted.summary.passed, 2);
    assert.equal(interrupted.summary.errors, 1);
    assert.equal(interrupted.results.find(({ caseId }) => caseId === regressedCase.caseId).lastConclusiveVerdict, 'fail');
    assert.deepEqual(interrupted.presetChanges, {});
    assert.equal(interrupted.presetFailureReferences, undefined);
    assert.deepEqual(records.get('project:1000').state.latestRun.presetFailureReferences[regressedCase.caseId], {
      fields: [{ id: field.fieldId, label: field.name, before: [true, true, null] }], at: broken.at,
    });
  }

  state.onValidate = () => {};
  const { latestRun: fixed, baseline: saved } = await invoke('runSuite');
  assert.equal(fixed.summary.passed, 3);
  assert.equal(fixed.results.find(({ caseId }) => caseId === regressedCase.caseId).change, 'recovery');
  assert.deepEqual(fixed.presetChanges[regressedCase.caseId], {
    id: field.fieldId, label: field.name, before: [true, true, null], after: 'unreported', beforeAt: broken.at,
  });
  assert.equal(saved.id, baseline.id);
  assert.deepEqual((await invoke('getWorkspace')).latestRun.presetChanges, fixed.presetChanges);
  assert.ok(records.get('project:1000').state.baseline.presetFields['7']);
});

test('drops prior preset evidence when a case is edited during an outage', async (t) => {
  const { invoke, records, state } = fixture(t);
  const { cases: [original] } = await invoke('saveCase', {
    requestTypeId: '7', name: 'Contractor case', values: { 'field:summary': 'Original request' },
    expected: { outcome: 'pass' },
  });
  const field = {
    fieldId: 'customfield_10840', name: 'Routing preset', visible: true, required: true,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
  };
  state.fields.set('7', [field]);
  state.onValidate = () => Response.json({
    valid: false, fieldErrors: [{ field: field.fieldId, message: 'Value required' }],
  }, { status: 400 });
  await invoke('runSuite');
  state.fields.delete('7');
  state.onValidate = () => Response.json({}, { status: 503 });
  await invoke('runSuite');
  assert.ok(records.get('project:1000').state.latestRun.presetFailureReferences[original.id]);

  await invoke('saveCase', { ...original, values: { 'field:summary': 'Different request' } });
  const { latestRun: interrupted } = await invoke('runSuite');
  assert.equal(interrupted.results[0].lastConclusiveVerdict, undefined);
  assert.deepEqual(records.get('project:1000').state.latestRun.presetFailureReferences, {});

  state.onValidate = () => {};
  const { latestRun: fixed } = await invoke('runSuite');
  assert.equal(fixed.summary.passed, 1);
  assert.equal(fixed.summary.recoveries, 0);
  assert.deepEqual(fixed.presetChanges, {});
});

test('tracks regression and recovery for a revised case while the older baseline is pinned', async (t) => {
  const { invoke, state } = fixture(t);
  const { cases: [original] } = await invoke('saveCase', {
    requestTypeId: '7', name: 'Contractor case', values: { 'field:summary': 'Original request' },
    expected: { outcome: 'pass' },
  });
  const baseline = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: baseline.id });
  await invoke('saveCase', { ...original, values: { 'field:summary': 'Revised request' } });

  const revised = (await invoke('runSuite')).latestRun;
  assert.equal(revised.results[0].change, 'case-changed');
  assert.equal(revised.summary.regressions, 0);

  const field = {
    fieldId: 'customfield_10840', name: 'Onboarding routing preset', visible: true, required: true,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
  };
  state.fields.set('7', [field]);
  state.onValidate = ({ requestFieldValues }) => {
    assert.equal(requestFieldValues.summary, 'Revised request');
    return Response.json({ valid: false, fieldErrors: [{ field: field.fieldId, message: 'Value required' }] }, { status: 400 });
  };
  const broken = (await invoke('runSuite')).latestRun;
  assert.equal(broken.summary.regressions, 1);
  assert.equal(broken.results[0].change, 'regression');
  assert.equal(broken.results[0].baselineCaseChanged, true);
  assert.deepEqual(broken.presetChanges[original.id], {
    id: field.fieldId, label: field.name, before: 'unreported', after: [true, true, null], beforeAt: revised.at,
  });

  const stillBroken = (await invoke('runSuite')).latestRun;
  assert.equal(stillBroken.summary.regressions, 0);
  assert.equal(stillBroken.results[0].change, 'unchanged');
  state.onValidate = () => Response.json({}, { status: 503 });
  const interrupted = (await invoke('runSuite')).latestRun;
  assert.equal(interrupted.results[0].change, 'inconclusive');
  assert.equal(interrupted.results[0].lastConclusiveVerdict, 'fail');

  state.fields.delete('7');
  state.onValidate = () => {};
  await invoke('runSuite');
  const { latestRun: fixed, baseline: saved } = await invoke('getWorkspace');
  assert.equal(saved.id, baseline.id);
  assert.equal(fixed.summary.recoveries, 1);
  assert.equal(fixed.results[0].change, 'recovery');
  assert.equal(fixed.results[0].baselineCaseChanged, true);
  assert.deepEqual(fixed.presetChanges[original.id], {
    id: field.fieldId, label: field.name, before: [true, true, null], after: 'unreported', beforeAt: stillBroken.at,
  });

  // The run keeps its historical recovery when pinned, and later runs compare with that new baseline.
  await invoke('setBaseline', { runId: fixed.id });
  const pinned = await invoke('getWorkspace');
  assert.equal(pinned.baseline.id, fixed.id);
  assert.equal(pinned.latestRun.results[0].change, 'recovery');
  const confirmed = (await invoke('runSuite')).latestRun;
  assert.equal(confirmed.results[0].change, 'unchanged');
  assert.equal(confirmed.results[0].baselineCaseChanged, undefined);
});

test('shows only observed preset values and skips an older baseline without fields', async (t) => {
  const { invoke, records, state } = fixture(t);
  const field = {
    fieldId: 'customfield_10840', name: 'Routing preset', visible: false, required: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    presetValues: ['10200'], validValues: [{ value: '10200', label: 'Contractor intake' }],
    defaultValues: [{ value: '10300', label: 'Different field default' }],
  };
  state.fields.set('7', [field]);
  await invoke('loadStarterSuite');
  const baseline = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: baseline.id });
  state.fields.set('7', [{ ...field, visible: true, required: true, presetValues: [] }]);
  state.onValidate = ({ requestTypeId }) => requestTypeId === '7' ? Response.json({
    valid: false, fieldErrors: [{ field: field.fieldId, message: 'Value required' }],
  }, { status: 400 }) : undefined;
  const { latestRun: broken } = await invoke('runSuite');
  assert.deepEqual(Object.values(broken.presetChanges).map(({ before, after }) => [before, after]), [
    [[false, false, ['10200', 'Contractor intake']], [true, true, []]],
  ]);

  state.fields.set('7', [
    { ...field, visible: true, required: true, presetValues: ['unused'], validValues: [null] },
    { fieldId: 'customfield_10841', jiraSchema: { custom: 3 } },
  ]);
  const incomplete = (await invoke('runSuite')).latestRun;
  assert.equal(incomplete.summary.regressions, 1);
  assert.deepEqual(Object.values(incomplete.presetChanges)[0].after, [true, true, ['unused', null]]);

  delete records.get('project:1000').state.baseline.presetFields;
  const legacy = await invoke('runSuite');
  assert.equal(legacy.baseline.hasPresetSnapshot, false);
  assert.equal(legacy.latestRun.summary.regressions, 1);
  assert.deepEqual(legacy.latestRun.presetChanges, {});
});

test('admin denial prevents access to cases, metadata, and every resolver mutation', async (t) => {
  const { calls, state, invoke } = fixture(t, { admin: false });
  const actions = ['getWorkspace', 'getRequestType', 'saveCase', 'deleteCase', 'setRequestTypeTracking', 'runSuite', 'setBaseline', 'loadStarterSuite'];
  for (const action of actions) await assert.rejects(invoke(action), /permission to administer/);
  assert.deepEqual(calls.map(({ path }) => path), actions.map(() => permissionsPath));
  assert.equal(state.storageReads, 0);
});

test('tracks an untested request type by its Jira identity and can untrack it after Jira stops listing it', async (t) => {
  const { calls, state, invoke, records } = fixture(t);
  assert.deepEqual((await invoke('getWorkspace')).trackedRequestTypes, []);
  assert.equal((await invoke('getWorkspace')).canAddCase, true);
  await assert.rejects(invoke('setRequestTypeTracking', { requestTypeId: '99', tracked: true }), /available request type/);
  await assert.rejects(invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: 'true' }), /track or stop tracking/);
  await assert.rejects(invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: true, inspect: 'true' }), /check the request type fields again/);
  assert.equal(records.size, 0);

  state.fields.set('6', [{
    fieldId: 'customfield_10045', name: 'Select a system', visible: true, required: true, jiraSchema: { type: 'object' },
  }]);
  const tracked = await invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: true, name: 'Caller name' });
  const { authoringCheck, ...identity } = tracked.trackedRequestTypes[0];
  assert.deepEqual(identity, { id: '6', name: 'Request a laptop' });
  assert.equal(new Date(authoringCheck.at).toISOString(), authoringCheck.at);
  assert.deepEqual(authoringCheck.unavailableRequiredFields, ['Select a system']);
  assert.deepEqual(tracked.cases, []);
  assert.equal(tracked.latestRun, null);
  const record = records.get('project:1000');
  assert.deepEqual(record.state.trackedRequestTypes, tracked.trackedRequestTypes);
  assert.deepEqual((await invoke('getWorkspace')).trackedRequestTypes, tracked.trackedRequestTypes);
  state.fields.delete('6');
  const unchanged = await invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: true });
  assert.deepEqual(unchanged.trackedRequestTypes, tracked.trackedRequestTypes);
  assert.equal(records.get('project:1000').revision, record.revision);

  state.requestTypes = [requestTypes[1]];
  const unavailable = await invoke('getWorkspace');
  assert.deepEqual(unavailable.requestTypes, [{ id: '7', name: 'Request access', workTypeId: '10001' }]);
  assert.deepEqual(unavailable.trackedRequestTypes, tracked.trackedRequestTypes);
  const untracked = await invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: false });
  assert.deepEqual(untracked.trackedRequestTypes, []);
  assert.deepEqual(records.get('project:1000').state.trackedRequestTypes, []);
  assert.equal(calls.filter(({ path }) => path === `${requestTypePath}/6/field`).length, 1);
  assert.equal(calls.some(({ method, path }) => method === 'POST' || path === `${requestTypePath}/6`), false);
});

test('tracking stays available through metadata failures and can refresh a bounded field observation', async (t) => {
  const { state, invoke } = fixture(t);
  const payload = { requestTypeId: '6', tracked: true };
  state.fieldStatus.set('6', 403);
  const { trackedRequestTypes: [failed] } = await invoke('setRequestTypeTracking', payload);
  assert.equal(failed.authoringCheck.unavailable, true);
  assert.equal(new Date(failed.authoringCheck.at).toISOString(), failed.authoringCheck.at);
  assert.deepEqual((await invoke('getWorkspace')).trackedRequestTypes, [failed]);

  state.fieldStatus.delete('6');
  state.requestTypes = [{ ...requestTypes[0], name: 'Get new equipment' }, requestTypes[1]];
  const { trackedRequestTypes: [renamed] } = await invoke('setRequestTypeTracking', payload);
  assert.equal(renamed.name, 'Get new equipment');
  assert.deepEqual(renamed.authoringCheck, failed.authoringCheck);

  state.fields.set('6', Array.from({ length: 12 }, (_, index) => ({
    fieldId: `customfield_${index + 10045}`, name: `Unsupported field ${index} `.repeat(12),
    visible: true, required: true, jiraSchema: { type: 'object' },
  })));
  const { trackedRequestTypes: [refreshed] } = await invoke('setRequestTypeTracking', { ...payload, inspect: true });
  assert.equal(refreshed.name, 'Get new equipment');
  assert.equal(refreshed.authoringCheck.unavailable, undefined);
  assert.equal(refreshed.authoringCheck.unavailableRequiredFields.length, 8);
  assert.ok(refreshed.authoringCheck.unavailableRequiredFields.every((label) => label.length <= 120));
  assert.deepEqual((await invoke('getWorkspace')).trackedRequestTypes, [refreshed]);

  state.laptopFormStatus = 503;
  const { trackedRequestTypes: [unavailable] } = await invoke('setRequestTypeTracking', { ...payload, inspect: true });
  assert.equal(unavailable.authoringCheck.unavailable, true);
  assert.equal(unavailable.authoringCheck.unavailableRequiredFields, undefined);
});

test('an in-flight tracking change cannot overwrite a tracking change saved in another session', { timeout: 2500 }, async (t) => {
  const { state, invoke } = fixture(t);
  const { promise: listingStarted, resolve: signalStarted } = Promise.withResolvers();
  const { promise: finishListing, resolve: signalFinish } = Promise.withResolvers();
  state.onListRequestTypes = async () => {
    state.onListRequestTypes = null;
    signalStarted();
    await finishListing;
  };

  const staleWrite = assert.rejects(
    invoke('setRequestTypeTracking', { requestTypeId: '6', tracked: true }),
    /suite changed while you were working/,
  );
  await listingStarted;
  try {
    await invoke('setRequestTypeTracking', { requestTypeId: '7', tracked: true });
  } finally {
    signalFinish();
  }
  await staleWrite;
  const { trackedRequestTypes } = await invoke('getWorkspace');
  assert.deepEqual(trackedRequestTypes.map(({ id, name }) => ({ id, name })), [{ id: '7', name: 'Request access' }]);
});

test('removing a failed case preserves the old failure and requires a fresh run for the remaining cases', async (t) => {
  const { invoke } = fixture(t);
  await invoke('loadStarterSuite');
  const { cases } = await invoke('saveCase', {
    name: 'Synthetic unexpected acceptance', requestTypeId: '7',
    values: { 'field:summary': 'Synthetic request' },
    expected: { outcome: 'fail', fieldKey: 'field:summary' },
  });
  const failedCase = cases.at(-1);
  // The mock Jira validator accepts every input, so the saved rejection case fails.
  const { latestRun: broken } = await invoke('runSuite');
  assert.equal(broken.summary.failed, 1);

  await invoke('deleteCase', { id: failedCase.id, version: failedCase.version });
  const reloaded = await invoke('getWorkspace');
  assert.equal(reloaded.runFreshness, 'cases-changed');
  assert.equal(reloaded.latestRun.id, broken.id);
  assert.equal(reloaded.latestRun.results.find(({ caseId }) => caseId === failedCase.id).verdict, 'fail');
  await assert.rejects(invoke('setBaseline', { runId: broken.id }), /current suite/);

  const narrower = await invoke('runSuite');
  assert.equal(narrower.runFreshness, 'current');
  assert.equal(narrower.latestRun.summary.passed, narrower.cases.length);
  assert.equal(narrower.latestRun.summary.recoveries, 0);
  assert.equal(narrower.recentRuns[0].issues[0].name, failedCase.name);
});

test('an unfinished or failed rerun keeps the previous green result historical until the retry completes', async (t) => {
  const { invoke, state } = fixture(t);
  await invoke('loadStarterSuite');
  const { latestRun: initial } = await invoke('runSuite');
  assert.equal(initial.summary.passed, 3);
  await invoke('setBaseline', { runId: initial.id });

  const { promise: inventoryStarted, resolve: signalStarted } = Promise.withResolvers();
  const { promise: finish, resolve: signalFinish } = Promise.withResolvers();
  state.onListRequestTypes = async () => {
    state.onListRequestTypes = null;
    signalStarted();
    await finish;
    throw new Error('Temporary Jira inventory failure');
  };
  const pending = invoke('runSuite');
  await inventoryStarted;
  try {
    const starting = await invoke('getWorkspace');
    assert.equal(starting.runFreshness, 'run-unfinished');
    assert.equal(starting.latestRun.isCurrent, false);
    await assert.rejects(invoke('setBaseline', { runId: initial.id }), /current suite/);
  } finally {
    signalFinish();
  }
  await assert.rejects(pending, /Temporary Jira inventory failure/);

  const reloaded = await invoke('getWorkspace');
  assert.equal(reloaded.runFreshness, 'run-failed');
  assert.equal(reloaded.latestRun.id, initial.id);
  assert.equal(reloaded.latestRun.isCurrent, false);
  await assert.rejects(invoke('setBaseline', { runId: initial.id }), /current suite/);
  const retry = await invoke('runSuite');
  assert.equal(retry.runFreshness, 'current');
  assert.equal(retry.latestRun.summary.passed, 3);
  assert.notEqual(retry.latestRun.id, initial.id);
  assert.equal(retry.baseline.id, initial.id);
});

test('an in-flight run cannot overwrite a concurrent case edit or pin an obsolete baseline', { timeout: 2500 }, async (t) => {
  const { state, invoke } = fixture(t);
  const { cases: [original] } = await invoke('loadStarterSuite');
  const { latestRun: initial } = await invoke('runSuite');
  const { promise: validationStarted, resolve: signalStarted } = Promise.withResolvers();
  const { promise: finish, resolve: signalFinish } = Promise.withResolvers();
  state.onValidate = async () => {
    signalStarted();
    await finish;
  };

  const pendingRun = invoke('runSuite');
  await validationStarted;
  try {
    await invoke('saveCase', { ...original, name: 'Revised case' });
  } finally {
    signalFinish();
  }
  await assert.rejects(pendingRun, /suite changed/);
  const after = await invoke('getWorkspace');
  assert.equal(after.cases[0].name, 'Revised case');
  assert.equal(after.latestRun.id, initial.id);
  assert.equal(after.latestRun.isCurrent, false);
  await assert.rejects(invoke('setBaseline', { runId: initial.id }), /current suite/);
  await assert.rejects(invoke('deleteCase', { id: original.id, version: original.version }), /case has changed/);
});

test('removed and inaccessible forms surface distinct errors while Jira-only cases still validate', async (t) => {
  const { calls, state, invoke } = fixture(t);
  await invoke('loadStarterSuite');
  state.laptopFormStatus = 404;
  const removed = (await invoke('runSuite')).latestRun;
  assert.equal(removed.summary.errors, 2);
  assert.equal(removed.summary.passed, 1);
  assert.match(removed.results[0].errors[0].message, /removed or replaced.*save this case again/i);

  state.laptopFormStatus = 403;
  const denied = (await invoke('runSuite')).latestRun;
  assert.match(denied.results[0].errors[0].message, /HTTP 403/);
  assert.deepEqual(calls.filter(({ method }) => method === 'POST').slice(3).map(({ body }) => body.requestTypeId), ['7', '7']);
});

test('the case editor can retry an unreadable attached form while Jira-only types stay available', async (t) => {
  const { state, invoke } = fixture(t);
  const laptop = { requestTypeId: '6' };
  state.laptopFormStatus = 403;

  await assert.rejects(invoke('getRequestType', laptop), /could not read the attached form \(HTTP 403\)/);
  const jiraOnly = await invoke('getRequestType', { requestTypeId: '7' });
  assert.deepEqual(jiraOnly.fields.map(({ key }) => key), ['field:summary']);
  assert.deepEqual(jiraOnly.warnings, []);

  state.laptopFormStatus = 200;
  const retried = await invoke('getRequestType', laptop);
  assert.deepEqual(retried.fields.map(({ key }) => key), ['field:summary', 'form:1']);
});

test('an unsuitable starter suite is validated and never persisted', async (t) => {
  const { calls, state, invoke } = fixture(t);
  state.fields.set('6', [
    { fieldId: 'customfield_10045', name: 'Stockroom', visible: true, required: true, jiraSchema: { type: 'object' } },
    { fieldId: 'customfield_10046', name: 'Hardware model', visible: false, required: true, jiraSchema: { type: 'object' } },
  ]);
  state.onValidate = ({ requestTypeId }) => requestTypeId === '6' ? Response.json({
    valid: false,
    fieldErrors: [
      { field: 'customfield_10045', message: 'Value required' },
      { field: 'customfield_10046', message: 'Value required' },
    ],
  }, { status: 400 }) : undefined;

  await assert.rejects(invoke('loadStarterSuite'), /Request a laptop \(Stockroom, Hardware model\).*add cases/);
  const after = await invoke('getWorkspace');
  assert.deepEqual(after.cases, []);
  assert.equal(after.latestRun, null);
  assert.equal(after.baseline, null);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 3);

  const manual = await invoke('saveCase', {
    name: 'Manual service case', requestTypeId: '7',
    values: { 'field:summary': 'Synthetic request' }, expected: { outcome: 'pass' },
  });
  assert.equal(manual.cases.length, 1);
});

test('the editor excludes unanswerable fields and warns about visible requirements without defaults', async (t) => {
  const { state, invoke } = fixture(t);
  state.fields.set('7', [
    { fieldId: 'customfield_10045', name: 'Stockroom', visible: true, required: true, jiraSchema: { type: 'object' } },
    { fieldId: 'customfield_10046', name: 'Preset asset', visible: true, required: true, defaultValues: ['asset-1'], jiraSchema: { type: 'object' } },
    { fieldId: 'customfield_10047', name: 'Work location', visible: true, required: true, validValues: [], jiraSchema: { custom: 'jira:select' } },
    { fieldId: 'customfield_10048', name: 'Hidden asset', visible: false, required: true, jiraSchema: { type: 'object' } },
  ]);
  const schema = await invoke('getRequestType', { requestTypeId: '7' });
  assert.deepEqual(schema.fields.map(({ label }) => label), ['Summary']);
  assert.deepEqual(schema.unavailableRequiredFields, ['Stockroom', 'Work location']);
  assert.match(schema.warnings.join(' '), /Stockroom, Work location/);
  assert.doesNotMatch(schema.warnings.join(' '), /Preset asset|Hidden asset/);
});

test('replay resolves newly added Jira field labels and treats missing request field metadata as inconclusive', async (t) => {
  const { state, invoke } = fixture(t);
  await invoke('loadStarterSuite');
  state.fields.set('6', [
    { fieldId: 'customfield_10045', name: 'Stockroom', visible: false, required: true, jiraSchema: { type: 'object' } },
  ]);
  state.onValidate = ({ requestTypeId }) => requestTypeId === '6' ? Response.json({
    valid: false, fieldErrors: [{ field: 'customfield_10045', message: 'Value required' }],
  }, { status: 400 }) : undefined;
  const updated = (await invoke('runSuite')).latestRun;
  assert.equal(updated.results[0].errors[0].label, 'Stockroom');
  assert.equal(updated.summary.passed, 1);

  state.fieldStatus.set('6', 403);
  state.onValidate = ({ requestTypeId }) => requestTypeId === '6' ? Response.json({
    valid: false, fieldErrors: [{ field: 'summary', message: 'Value rejected' }],
  }, { status: 400 }) : undefined;
  const fallback = (await invoke('runSuite')).latestRun;
  assert.match(fallback.results[0].errors[0].message, /HTTP 403|could not.*request fields|denied access to request fields/i);
  assert.equal(fallback.summary.errors, 2);
  assert.equal(fallback.summary.passed, 1);
});

test('replay retains up to eight prior summaries from a workspace saved before run history', async (t) => {
  const { state, invoke, records } = fixture(t);
  await invoke('loadStarterSuite');
  const first = (await invoke('runSuite')).latestRun;
  delete records.get('project:1000').state.recentRuns;

  state.onValidate = ({ requestTypeId }) => requestTypeId === '7' ? Response.json({
    valid: false, fieldErrors: [{ field: 'summary', message: 'Value rejected' }],
  }, { status: 400 }) : undefined;
  const second = await invoke('runSuite');
  assert.deepEqual(second.recentRuns, [
    { id: first.id, at: first.at, summary: first.summary, issues: [], unverifiedRejectionPasses: 0,
      workTypeEvidence: { unconfirmed: 0, additionallyInconclusivePasses: 0 } },
  ]);

  state.onValidate = async () => {};
  const third = await invoke('runSuite');
  assert.deepEqual(third.recentRuns[0], {
    id: second.latestRun.id,
    at: second.latestRun.at,
    summary: second.latestRun.summary,
    issues: [{ name: 'Access request', label: 'Summary' }],
    unverifiedRejectionPasses: 0, workTypeEvidence: { unconfirmed: 0, additionallyInconclusivePasses: 0 },
  });
  const allRunIds = [first.id, second.latestRun.id, third.latestRun.id];
  for (let i = 0; i < 7; i++) {
    const next = await invoke('runSuite');
    allRunIds.push(next.latestRun.id);
  }
  const after = await invoke('getWorkspace');
  assert.deepEqual(after.recentRuns.map(({ id }) => id), allRunIds.slice(-9, -1).reverse());
  assert.deepEqual(records.get('project:1000').state.recentRuns, after.recentRuns);
});

test('a form saved during validation makes only the affected request type inconclusive', async (t) => {
  const { state, invoke } = fixture(t);
  await invoke('loadStarterSuite');
  const { latestRun: initial } = await invoke('runSuite');
  await invoke('setBaseline', { runId: initial.id });

  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '6') state.laptopUpdated = '2026-11-20T22:00:05Z';
  };
  const { latestRun: changed, baseline } = await invoke('runSuite');
  assert.equal(baseline.id, initial.id);
  assert.deepEqual(changed.results.map(({ verdict, change }) => [verdict, change]), [
    ['error', 'inconclusive'], ['error', 'inconclusive'], ['pass', 'unchanged'],
  ]);
  assert.match(changed.results[0].errors[0].message, /attached form changed during this run/);
  await assert.rejects(invoke('setBaseline', { runId: changed.id }), /make sure all cases pass/);

  const { latestRun: rerun } = await invoke('runSuite');
  assert.equal(rerun.summary.passed, 3);
  assert.equal(rerun.summary.recoveries, 0);
});

test('adding a required hidden request field mid-run blocks the affected cases and baseline', async (t) => {
  const { state, invoke } = fixture(t);
  await invoke('loadStarterSuite');
  const { latestRun: initial } = await invoke('runSuite');
  await invoke('setBaseline', { runId: initial.id });

  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '6') state.fields.set('6', [
      { fieldId: 'customfield_10045', name: 'Stockroom', visible: false, required: true, jiraSchema: { type: 'object' } },
    ]);
  };
  const { latestRun, baseline } = await invoke('runSuite');
  assert.equal(baseline.id, initial.id);
  assert.deepEqual(latestRun.results.map(({ verdict, change }) => [verdict, change]), [
    ['error', 'inconclusive'], ['error', 'inconclusive'], ['pass', 'unchanged'],
  ]);
  assert.match(latestRun.results[0].errors[0].message, /fields.*changed|changed.*fields/i);
  await assert.rejects(invoke('setBaseline', { runId: latestRun.id }), /make sure all cases pass/);
});

test('a top-level form property change is detected even when design and timestamp are unchanged', async (t) => {
  const { state, invoke } = fixture(t);
  await invoke('loadStarterSuite');
  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '6') state.laptopPortalRules = { enforceRequiredAnswers: true };
  };

  const { latestRun } = await invoke('runSuite');
  assert.deepEqual(latestRun.results.map(({ verdict }) => verdict), ['error', 'error', 'pass']);
  assert.match(latestRun.results[0].errors[0].message, /attached form changed during this run/);
});

test('a removed question targeted by an omitted-answer case is inconclusive', async (t) => {
  const { calls, state, invoke } = fixture(t);
  await invoke('saveCase', {
    name: 'Missing asset tag', requestTypeId: '6', values: { 'field:summary': 'Synthetic request' },
    expected: { outcome: 'fail', fieldKey: 'form:1' },
  });
  state.laptopQuestions = {};
  const { latestRun } = await invoke('runSuite');
  assert.equal(latestRun.results[0].verdict, 'error');
  assert.match(latestRun.results[0].errors[0].message, /form question used by this case was removed/);
  assert.equal(calls.some(({ method }) => method === 'POST'), false);
});

test('a saved answer with an outdated form format is inconclusive until the case is saved again', async (t) => {
  const { calls, state, invoke } = fixture(t);
  const input = {
    name: 'Laptop with an asset tag', requestTypeId: '6',
    values: { 'field:summary': 'Synthetic laptop request', 'form:1': 'NEW-123' },
    expected: { outcome: 'pass' },
  };
  const { cases: [original] } = await invoke('saveCase', input);
  await invoke('saveCase', {
    ...input, name: 'Missing asset tag', values: { 'field:summary': 'Synthetic laptop request' },
    expected: { outcome: 'fail', fieldKey: 'form:1' },
  });
  state.onValidate = async ({ form }) => {
    if (!form.answers['1']) {
      return Response.json({ valid: false, formErrors: [{ context: [{ type: 'question', id: 1 }] }] });
    }
  };

  state.laptopQuestions[1].type = 'tl';
  const { latestRun: baseline } = await invoke('runSuite');
  assert.equal(baseline.summary.passed, 2);
  await invoke('setBaseline', { runId: baseline.id });

  state.laptopQuestions[1].type = 'rt';
  const beforeRun = calls.length;
  const { latestRun: staleRun } = await invoke('runSuite');
  assert.deepEqual(staleRun.results.map(({ change }) => change), ['inconclusive', 'unchanged']);
  assert.match(staleRun.results[0].errors[0].message, /answer format for “Asset tag” changed/);
  assert.deepEqual(calls.slice(beforeRun).filter(({ method }) => method === 'POST')
    .map(({ body }) => body.form.answers), [{}]);

  await invoke('saveCase', { ...input, id: original.id, version: original.version });
  const { latestRun: savedAgain } = await invoke('runSuite');
  assert.equal(savedAgain.summary.passed, 2);
  assert.deepEqual(savedAgain.results.map(({ change }) => change), ['case-changed', 'unchanged']);
  const { body: newRequest } = calls.filter(({ method, body }) => method === 'POST' && body.form.answers['1']).at(-1);
  assert.equal(newRequest.isAdfRequest, true);
  assert.equal(newRequest.form.answers['1'].adf.content[0].content[0].text, 'NEW-123');
});

test('multiple saved choices become inconclusive when the form question allows only one', async (t) => {
  const { calls, state, invoke } = fixture(t);
  const question = {
    label: 'Equipment', type: 'cm', choices: [{ id: 'a', label: 'Keyboard' }, { id: 'b', label: 'Mouse' }],
  };
  state.laptopQuestions = { 1: question };
  const input = { requestTypeId: '6', expected: { outcome: 'pass' } };
  const summary = { 'field:summary': 'Synthetic laptop request' };
  await invoke('saveCase', { ...input, name: 'Two items', values: { ...summary, 'form:1': ['a', 'b'] } });
  await invoke('saveCase', { ...input, name: 'One item', values: { ...summary, 'form:1': ['a'] } });
  await invoke('saveCase', { ...input, name: 'Equipment answer omitted', values: summary });
  const { latestRun: baseline } = await invoke('runSuite');
  assert.equal(baseline.summary.passed, 3);
  await invoke('setBaseline', { runId: baseline.id });

  question.type = 'cs';
  const beforeRun = calls.length;
  const { latestRun: singleChoice } = await invoke('runSuite');
  assert.deepEqual(singleChoice.results.map(({ verdict, change }) => [verdict, change]), [
    ['error', 'inconclusive'], ['pass', 'unchanged'], ['pass', 'unchanged'],
  ]);
  assert.match(singleChoice.results[0].errors[0].message, /“Equipment” now accepts one choice.*2 saved choices/);
  assert.deepEqual(calls.slice(beforeRun).filter(({ method }) => method === 'POST')
    .map(({ body }) => body.form.answers), [{ 1: { choices: ['a'] } }, {}]);

  question.type = 'cm';
  const { latestRun: restored } = await invoke('runSuite');
  assert.equal(restored.summary.passed, 3);
  assert.deepEqual(restored.results.map(({ change }) => change), ['unchanged', 'unchanged', 'unchanged']);
});

test('a hidden Jira field can be an exact rejection target without becoming an editable answer', async (t) => {
  const { calls, state, invoke } = fixture(t);
  const id = 'customfield_10045';
  const key = `field:${id}`;
  state.fields.set('7', [
    { fieldId: id, name: 'Approvers', visible: false, required: true, jiraSchema: { type: 'object' } },
  ]);
  const schema = await invoke('getRequestType', { requestTypeId: '7' });
  assert.ok(schema.errorTargets.some((target) => target.key === key && target.label === 'Approvers'));
  assert.ok(!schema.fields.some((field) => field.key === key));

  const input = {
    name: 'Missing approvers', requestTypeId: '7', values: { 'field:summary': 'Synthetic request' },
    expected: { outcome: 'fail', fieldKey: key },
  };
  await assert.rejects(invoke('saveCase', { ...input, values: { [key]: 'someone' } }), /field is no longer available/);
  const saved = await invoke('saveCase', input);
  assert.equal(saved.cases[0].expected.fieldKey, key);

  const reject = (field) => Response.json({ valid: false, fieldErrors: [{ field, message: 'Value required' }] }, { status: 400 });
  state.onValidate = () => reject(id);
  const { latestRun: expected } = await invoke('runSuite');
  assert.equal(expected.results[0].verdict, 'pass');
  assert.equal(expected.results[0].errors[0].label, 'Approvers');

  state.onValidate = () => reject('summary');
  const { latestRun: unexpected } = await invoke('runSuite');
  assert.equal(unexpected.results[0].verdict, 'fail');
  assert.equal(unexpected.results[0].expectedLabel, 'Approvers');
  assert.equal(unexpected.results[0].errors[0].label, 'Summary');
  const attemptedRequests = calls.filter(({ method }) => method === 'POST');
  assert.equal(attemptedRequests.length, 2);
  assert.ok(attemptedRequests.every(({ body }) => !Object.hasOwn(body.requestFieldValues, id)));
});

test('removing an exact request field target after saving makes the case inconclusive', async (t) => {
  const { calls, state, invoke } = fixture(t);
  const fieldId = 'customfield_10045';
  state.fields.set('7', [
    { fieldId, name: 'Approvers', visible: false, required: true, jiraSchema: { type: 'object' } },
  ]);
  await invoke('saveCase', {
    name: 'Missing approvers', requestTypeId: '7', values: { 'field:summary': 'Synthetic request' },
    expected: { outcome: 'fail', fieldKey: `field:${fieldId}` },
  });
  state.fields.delete('7');

  const { latestRun } = await invoke('runSuite');
  assert.equal(latestRun.results[0].verdict, 'error');
  assert.equal(latestRun.results[0].change, 'inconclusive');
  assert.match(latestRun.results[0].errors[0].message, /field.*removed|field.*no longer/i);
  assert.equal(calls.some(({ method }) => method === 'POST'), false);
});

test('a saved Jira answer cannot pass once its field is hidden or removed', async (t) => {
  const { calls, state, invoke } = fixture(t);
  const fieldId = 'customfield_10046';
  const field = {
    fieldId, name: 'Office', visible: true, required: false, jiraSchema: { custom: 'jira:textfield' },
  };
  state.fields.set('6', [field]);
  await invoke('saveCase', {
    name: 'Laptop request for an office', requestTypeId: '6',
    values: { 'field:summary': 'Synthetic laptop request', [`field:${fieldId}`]: 'Demo office' },
    expected: { outcome: 'pass' },
  });
  await invoke('saveCase', {
    name: 'Access control case', requestTypeId: '7',
    values: { 'field:summary': 'Synthetic access request' }, expected: { outcome: 'pass' },
  });
  const { latestRun: initial } = await invoke('runSuite');
  assert.equal(initial.summary.passed, 2);
  await invoke('setBaseline', { runId: initial.id });

  for (const fields of [[{ ...field, visible: false }], []]) {
    state.fields.set('6', fields);
    const callIndex = calls.length;
    const { latestRun, baseline } = await invoke('runSuite');
    assert.equal(baseline.id, initial.id);
    assert.deepEqual(latestRun.results.map(({ verdict, change }) => [verdict, change]), [
      ['error', 'inconclusive'], ['pass', 'unchanged'],
    ]);
    assert.match(latestRun.results[0].errors[0].message, /field supplied by this case is no longer available/);
    assert.deepEqual(calls.slice(callIndex).filter(({ method }) => method === 'POST')
      .map(({ body }) => body.requestTypeId), ['7']);
    await assert.rejects(invoke('setBaseline', { runId: latestRun.id }), /make sure all cases pass/);
  }
});

test('reordering static Jira options is stable while changing their contents makes a run inconclusive', async (t) => {
  const { state, invoke } = fixture(t);
  const fieldId = 'customfield_10046';
  const firstOption = { value: '10000', label: 'North office' };
  const secondOption = { value: '10001', label: 'South office' };
  const field = {
    fieldId, name: 'Office', visible: true, required: false, jiraSchema: { custom: 'jira:select' },
    validValues: [firstOption, secondOption],
  };
  state.fields.set('7', [field]);
  await invoke('saveCase', {
    name: 'Access request for North office', requestTypeId: '7',
    values: { 'field:summary': 'Synthetic access request', [`field:${fieldId}`]: firstOption.value },
    expected: { outcome: 'pass' },
  });

  state.onValidate = async () => {
    state.fields.set('7', [{ ...field, validValues: [secondOption, firstOption] }]);
  };
  const { latestRun: reordered } = await invoke('runSuite');
  assert.equal(reordered.results[0].verdict, 'pass');

  state.onValidate = async () => {
    state.fields.set('7', [{ ...field, validValues: [firstOption, { value: '10002', label: 'East office' }] }]);
  };
  const { latestRun: changed } = await invoke('runSuite');
  assert.equal(changed.results[0].change, 'inconclusive');
  assert.match(changed.results[0].errors[0].message, /fields changed during this run/);
});

test('a linked Paragraph and native multiline fields use ADF only for a request with a rich form answer', async (t) => {
  const { calls, state, invoke } = fixture(t);
  state.laptopQuestions[2] = {
    label: 'Request details', type: 'rt', jiraField: 'description', validation: { rq: true },
  };
  state.fields.set('6', [
    { fieldId: 'description', name: 'Description', visible: true, jiraSchema: { system: 'description', type: 'string' } },
    { fieldId: 'customfield_10046', name: 'Notes', visible: true, jiraSchema: { custom: 'jira:textarea', type: 'string' } },
    { fieldId: 'customfield_10047', name: 'Reference', visible: true, jiraSchema: { custom: 'jira:textfield', type: 'string' } },
  ]);
  const schema = await invoke('getRequestType', { requestTypeId: '6' });
  assert.equal(schema.fields.find(({ key }) => key === 'form:2').kind, 'textarea');
  assert.equal(schema.fields.some(({ key }) => key === 'field:description'), false);

  const values = {
    'field:summary': 'Synthetic laptop request',
    'field:customfield_10046': 'Plain\nnotes',
    'field:customfield_10047': 'Plain reference',
    'form:1': 'NEW-123',
  };
  const input = { requestTypeId: '6', expected: { outcome: 'pass' } };
  await invoke('saveCase', { ...input, name: 'Plain form answer', values });
  const saved = await invoke('saveCase', {
    ...input, name: 'Rich form answer', values: { ...values, 'form:2': 'First line\r\n\r\nLast line' },
  });
  assert.equal(saved.cases[1].values['form:2'], 'First line\r\n\r\nLast line');

  const paragraph = (text) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
  const doc = (...lines) => ({ version: 1, type: 'doc', content: lines.map(paragraph) });
  await invoke('runSuite');
  const [plain, rich] = calls.filter(({ method }) => method === 'POST').map(({ body }) => body);
  assert.equal(plain.isAdfRequest, false);
  assert.deepEqual(plain.requestFieldValues, {
    summary: 'Synthetic laptop request', customfield_10046: 'Plain\nnotes', customfield_10047: 'Plain reference',
  });
  assert.deepEqual(plain.form.answers, { 1: { text: 'NEW-123' } });
  assert.equal(rich.isAdfRequest, true);
  assert.deepEqual(rich.requestFieldValues, {
    summary: 'Synthetic laptop request', customfield_10046: doc('Plain', 'notes'), customfield_10047: 'Plain reference',
  });
  assert.deepEqual(rich.form.answers, { 1: { text: 'NEW-123' }, 2: { adf: doc('First line', '', 'Last line') } });
});

test('discovers available intake routes without writes and does not confuse Jira defaultValues with presetValues', async (t) => {
  const { calls, invoke, records, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Contractor requests', issueTypeId: 10001 },
    { id: '8', name: 'Not mapped' },
  ];
  const field = { fieldId: 'customfield_10840', name: 'Onboarding route', visible: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ value: '20', label: 'Contractor intake' }] };
  state.hiddenFields.set('7', [
    { ...field, defaultValues: [], presetValues: [20] },
    { ...field, fieldId: 'customfield_10841', defaultValues: [{ value: '20' }] },
    { ...field, fieldId: 'customfield_10842', defaultValues: [], presetValues: [] },
  ]);
  const page = await invoke('discoverIntake', { offset: 0 });
  assert.equal(page.total, 2);
  assert.equal(page.routes[1].status, 'unmapped');
  assert.equal(page.routes[0].status, 'observed');
  assert.deepEqual(page.routes[0].fields.map(({ observation, optionLabel }) => [observation, optionLabel]), [
    ['reported', 'Contractor intake'], ['unverified', undefined], ['no-preset', undefined],
  ]);
  assert.equal(records.size, 0);
  assert.ok(calls.every((call) => call.method === 'GET'));
  await assert.rejects(invoke('discoverIntake', { offset: 2 }), /available page/);
  state.hiddenFieldStatus = 403;
  const limited = await invoke('discoverIntake', { offset: 0 });
  assert.equal(limited.routes[0].status, 'unavailable');
  assert.deepEqual(limited.routes[0].fields, []);
});

test('bulk pin is explicit and rechecks reported options; a changed option writes nothing', async (t) => {
  const { calls, invoke, records, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Employee form', issueTypeId: 10001 },
    { id: '8', name: 'Contractor form', issueTypeId: 10001 },
  ];
  const field = { fieldId: 'customfield_10840', name: 'Intake class', visible: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ value: '10', label: 'Employee intake' }, { value: '20', label: 'Contractor intake' }] };
  state.hiddenFields.set('7', [{ ...field, presetValues: [10] }]);
  state.hiddenFields.set('8', [{ ...field, presetValues: [20] }]);
  const { routes } = await invoke('discoverIntake');
  const selections = routes.map(({ id, workTypeId, fields: [{ fieldId, optionId, optionLabel }] }) =>
    ({ requestTypeId: id, workTypeId, fieldId, optionId, observedLabel: optionLabel }));
  state.hiddenFields.set('8', [{ ...field, presetValues: [10] }]);
  await assert.rejects(invoke('pinObservedPresets', { selections }), /changed or could not be reconfirmed/);
  assert.equal(records.size, 0);
  state.hiddenFields.set('8', [{ ...field, presetValues: [20] }]);
  const saved = await invoke('pinObservedPresets', { selections });
  assert.deepEqual(saved.presetExpectations.map(({ expected }) => expected), ['Employee intake', 'Contractor intake']);
  assert.equal(saved.baseline, null);
  await assert.rejects(invoke('pinObservedPresets', { selections }), /not already pinned/);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('cold start can save a synthetic case on a new request type and run only Jira validation', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = [{ id: '8', name: 'An ordinary service request', issueTypeId: 10001 }];
  const opened = await invoke('getWorkspace');
  assert.equal(opened.canLoadStarterSuite, false);
  const setup = await invoke('loadSyntheticFirstCase', { requestTypeId: '8' });
  assert.deepEqual(setup.cases.map(({ name, requestTypeId }) => [name, requestTypeId]), [['Synthetic first check', '8']]);
  assert.equal(setup.baseline, null);
  assert.equal(setup.latestRun, null);
  await assert.rejects(invoke('loadSyntheticFirstCase', { requestTypeId: '8' }), /empty suite/);
  const { latestRun } = await invoke('runSuite');
  assert.equal(latestRun.summary.passed, 1);
  assert.deepEqual(calls.filter(({ method }) => method === 'POST').map(({ path }) => path), [validationPath]);
});

test('cold start does not guess required attached form answers or save an unusable sample', async (t) => {
  const { calls, invoke, records } = fixture(t);
  await assert.rejects(invoke('loadSyntheticFirstCase', { requestTypeId: '6' }), /inputs the sample cannot fill/);
  assert.equal(records.size, 0);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('new discovery, pin and synthetic endpoints require ordinary project admin permission', async (t) => {
  const { invoke, records } = fixture(t, { admin: false });
  for (const operation of ['discoverIntake', 'pinObservedPresets', 'loadSyntheticFirstCase']) {
    await assert.rejects(invoke(operation), /permission to administer/);
  }
  assert.equal(records.size, 0);
});

test('bulk preset confirmation refuses if Jira remaps the request type during the read', async (t) => {
  const { invoke, records, state } = fixture(t);
  state.requestTypes = [{ id: '7', name: 'Employee form', issueTypeId: 10001 }];
  state.hiddenFields.set('7', [{
    fieldId: 'customfield_10840', name: 'Intake class', visible: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ value: '10', label: 'Employee intake' }], presetValues: [10],
  }]);
  let reads = 0;
  state.onListRequestTypes = () => {
    if (++reads === 2) state.requestTypes[0].issueTypeId = 10002;
  };
  await assert.rejects(invoke('pinObservedPresets', { selections: [
    { requestTypeId: '7', workTypeId: '10001', fieldId: 'customfield_10840', optionId: '10', observedLabel: 'Employee intake' },
  ] }), /changed work type/);
  assert.equal(records.size, 0);
});

test('app entry shows shared required-field evidence without holding a control route or copying raw Jira errors', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Employee fixture', issueTypeId: 10001 },
    { id: '8', name: 'Contractor fixture', issueTypeId: 10001 },
    { id: '9', name: 'Unaffected fixture', issueTypeId: 10002 },
  ];
  const reference = {
    fieldId: 'customfield_11110', name: 'Synthetic reference', visible: true, required: false, presetValues: [],
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
  };
  const configure = (required) => {
    for (const id of ['7', '8']) state.fields.set(id, [{ ...reference, required }]);
  };
  const review = (workspace) => releaseReview({ ...workspace, projectKey: 'RRCMP' });
  configure(false);
  for (const [index, requestTypeId] of ['7', '7', '8', '9'].entries()) {
    await invoke('saveCase', { name: `Fixture ${index + 1}`, requestTypeId,
      values: { 'field:summary': 'Fictional answer never copied' }, expected: { outcome: 'pass' } });
  }
  const baseline = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: baseline.id });
  assert.equal(review(await invoke('getWorkspace')).status, 'passed');

  configure(true);
  state.onValidate = async ({ requestTypeId }) => (
    requestTypeId !== '9' ? Response.json({
      valid: false, fieldErrors: [{ field: reference.fieldId, message: 'Raw diagnostic never copied' }],
    }) : undefined
  );
  const changed = await invoke('runSuite');
  assert.equal(changed.latestRun.summary.passed, 1);
  assert.deepEqual(Object.values(changed.latestRun.presetChanges).map(({ before, after }) => [before, after]),
    Array.from({ length: 3 }, () => [[true, false, []], [true, true, []]]));
  const shown = review(await invoke('getWorkspace'));
  assert.equal(shown.status, 'hold');
  assert.equal(shown.baselineId, baseline.id);
  assert.deepEqual(shown.routes.map(({ status }) => status), ['hold', 'hold', 'passed']);
  assert.deepEqual(shown.routes[0].shared[0].routes.map(({ id }) => id), ['7', '8']);
  assert.equal(shown.routes[2].schemeUrl, null);
  const internal = releaseHandoff(shown, { includeInternalDetails: true });
  assert.match(internal, /intended Accept the request; Jira Rejected the request at Synthetic reference/);
  assert.match(internal, /Shared field clue: Synthetic reference on Employee fixture, Contractor fixture/);
  assert.match(internal, /shared requirement is not confirmed/);
  assert.doesNotMatch(internal, /Raw diagnostic|Fictional answer/);
  const redacted = releaseHandoff(shown);
  assert.match(redacted, /Same-field rejection on 2 routes. Shared rule unconfirmed/);
  assert.doesNotMatch(redacted, /Synthetic reference|Employee fixture|Contractor fixture|RRCMP|Raw diagnostic|Fictional answer/);

  configure(false);
  state.onValidate = async () => undefined;
  await invoke('runSuite');
  const restored = review(await invoke('getWorkspace'));
  assert.equal(restored.status, 'passed');
  assert.equal(restored.baselineId, baseline.id);
  assert.equal(restored.routes.reduce((n, route) => n + route.shared.length, 0), 0);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});


test('request-type discovery accepts a legitimate short page and follows its actual size', async (t) => {
  const { state, calls, invoke, records } = fixture(t);
  const items = [
    { id: '7', name: 'Employee fixture', issueTypeId: 101 },
    { id: '8', name: 'Unseen contractor fixture', issueTypeId: 102 },
  ];
  state.requestTypes = items;
  const next = 'https://synthetic.invalid/rest/servicedeskapi/servicedesk/1/requesttype?start=1&limit=50';
  const first = { values: [items[0]], start: 0, size: 1, limit: 50, isLastPage: false, _links: { next } };
  const last = { values: [items[1]], start: 1, limit: 50, isLastPage: true };
  state.onRequestTypePage = (start) => start === 0 ? first : last;
  const discovery = await invoke('discoverIntake');
  assert.deepEqual(discovery.routes.map(({ id, workTypeId }) => [id, workTypeId]), [['7', '101'], ['8', '102']]);
  assert.deepEqual(calls.filter(({ path }) => path.startsWith(`${requestTypePath}?`)).map(({ path }) => path), [
    `${requestTypePath}?start=0&limit=50`, `${requestTypePath}?start=1&limit=50`,
  ]);
  state.onRequestTypePage = (start) => start === 0 ? first : { ...last, values: [], size: 0 };
  assert.deepEqual((await invoke('discoverIntake')).routes.map(({ id }) => id), ['7']);

  const brokenPages = [
    () => ({ ...first, _links: undefined }),
    () => ({ ...first, _links: { next: '?start=0' } }),
    () => ({ ...first, _links: { next: '?start=NaN' } }),
    () => ({ ...first, start: 20 }),
    () => ({ ...first, isLastPage: true }),
    () => ({ ...last, start: 0, isLastPage: undefined }),
    (start) => start === 0 ? first : { ...last, values: [items[0]] },
  ];
  for (const response of brokenPages) {
    state.onRequestTypePage = response;
    await assert.rejects(invoke('discoverIntake'), /complete request type list/);
  }
  assert.equal(records.size, 0);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 0);
});

test('request-type discovery rejects a gapped cursor or a declared size different from the returned values', async (t) => {
  const { state, calls, invoke, records } = fixture(t);
  const firstRoute = { id: '7', name: 'First route', issueTypeId: 101 };
  const laterRoute = { id: '9', name: 'Later route', issueTypeId: 103 };
  state.requestTypes = [firstRoute, laterRoute];

  state.onRequestTypePage = (start) => start === 0
    ? { values: [firstRoute], start: 0, size: 1, limit: 50, isLastPage: false, _links: { next: '?start=2' } }
    : { values: [laterRoute], start: 2, size: 1, limit: 50, isLastPage: true };
  await assert.rejects(invoke('discoverIntake'), /complete request type list/);
  assert.equal(calls.filter(({ path }) => path === `${requestTypePath}?start=2&limit=50`).length, 0);

  state.onRequestTypePage = (start) => start === 0
    ? { values: [firstRoute], start: 0, size: 2, limit: 50, isLastPage: false, _links: { next: '?start=1' } }
    : { values: [laterRoute], start: 1, size: 1, limit: 50, isLastPage: true };
  await assert.rejects(invoke('getWorkspace'), /complete request type list/);

  state.onRequestTypePage = () => ({ values: [firstRoute], start: 0, size: 0, isLastPage: true });
  await assert.rejects(invoke('discoverIntake'), /complete request type list/);

  state.onRequestTypePage = () => ({ values: [], start: 0, size: 0, isLastPage: false, _links: { next: '?start=0' } });
  await assert.rejects(invoke('discoverIntake'), /complete request type list/);
  assert.equal(records.size, 0);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 0);
});

test('a truncated late inventory never makes the release green or repins the previous baseline after Jira recovers', async (t) => {
  const { state, calls, invoke } = fixture(t);
  const items = [
    { id: '7', name: 'Employee fixture', issueTypeId: 101 },
    { id: '8', name: 'Contractor fixture', issueTypeId: 102 },
  ];
  state.requestTypes = items;
  let incomplete = false;
  const success = { values: items, start: 0, size: 2, limit: 50, isLastPage: true };
  state.onRequestTypePage = () => incomplete ? { ...success, values: [items[0]], size: 1, isLastPage: false } : success;
  await invoke('loadSyntheticFirstCase', { requestTypeId: '7' });
  const baseline = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: baseline.id });
  state.onValidate = async () => { incomplete = true; };
  const run = await invoke('runSuite');
  assert.equal(run.latestRun.summary.passed, 1);
  assert.equal(run.baseline.id, baseline.id);
  const review = releaseReview({ ...run, projectKey: 'RRCMP' });
  assert.equal(review.status, 'incomplete');
  assert.equal(run.latestRun.requestTypeInventoryComplete, false);
  assert.equal(review.inventoryIncomplete, true);
  assert.match(releaseHandoff(review), /did not confirm the full request type list/);
  assert.doesNotMatch(releaseHandoff(review), /^Decision: Saved checks passed/m);

  incomplete = false;
  state.onValidate = async () => undefined;
  await assert.rejects(invoke('setBaseline', { runId: run.latestRun.id }), /confirm the full request type list during that run/);
  const afterRecovery = await invoke('getWorkspace');
  assert.equal(afterRecovery.latestRun.requestTypeInventoryComplete, false);
  assert.equal(afterRecovery.baseline.id, baseline.id);
  assert.equal(releaseReview({ ...afterRecovery, projectKey: 'RRCMP' }).status, 'incomplete');

  await invoke('saveCase', { name: 'Second fictional test', requestTypeId: '8',
    values: { 'field:summary': 'Sample only' }, expected: { outcome: 'pass' } });
  const finished = await invoke('runSuite');
  assert.equal(finished.latestRun.requestTypeInventoryComplete, true);
  assert.equal(finished.baseline.id, baseline.id);
  const repaired = releaseReview({ ...finished, projectKey: 'RRCMP' });
  assert.equal(repaired.status, 'passed');
  assert.doesNotMatch(releaseHandoff(repaired), /did not confirm the full request type list/);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});


test('legacy passing runs without inventory proof cannot replace their still-pinned baseline', async (t) => {
  const { state, invoke, records } = fixture(t);
  state.requestTypes = [{ id: '7', name: 'Employee fixture', issueTypeId: 101 }];
  await invoke('loadSyntheticFirstCase', { requestTypeId: '7' });
  const first = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: first.id });
  const latest = (await invoke('runSuite')).latestRun;
  const stored = records.get('project:1000').state;
  delete stored.baseline.requestTypeInventoryComplete;
  delete stored.latestRun.requestTypeInventoryComplete;
  const oldBaseline = structuredClone(stored.baseline);
  const restored = await invoke('getWorkspace');
  assert.equal(restored.latestRun.isCurrent, true);
  assert.equal(restored.baseline.id, first.id);
  assert.equal(releaseReview({ ...restored, projectKey: 'RRCMP' }).status, 'incomplete');
  await assert.rejects(invoke('setBaseline', { runId: latest.id }), /confirm the full request type list during that run/);
  assert.deepEqual(records.get('project:1000').state.baseline, oldBaseline);

  const fresh = await invoke('runSuite');
  assert.equal(fresh.latestRun.requestTypeInventoryComplete, true);
  assert.equal(releaseReview({ ...fresh, projectKey: 'RRCMP' }).status, 'passed');
  assert.deepEqual(records.get('project:1000').state.baseline, oldBaseline);
  const pinned = await invoke('setBaseline', { runId: fresh.latestRun.id });
  assert.equal(pinned.baseline.id, fresh.latestRun.id);
});


test('verified repair origin is read only from the current Jira site after the admin check', async (t) => {
  const { state, calls, invoke, records } = fixture(t);
  state.serverInfoBaseUrl = 'https://fixture-desk.atlassian.net/';
  const hostileClientValue = 'https://different-fixture.atlassian.net';
  assert.equal(await invoke('getRepairLinkOrigin', { siteOrigin: hostileClientValue }), 'https://fixture-desk.atlassian.net');
  for (const invalid of [undefined, 'https://fixture.invalid', 'https://fixture-desk.atlassian.net:9443',
    'https://fixture-desk.atlassian.net/rest/api/3/serverInfo', 'http://fixture-desk.atlassian.net']) {
    state.serverInfoBaseUrl = invalid;
    assert.equal(await invoke('getRepairLinkOrigin'), null);
  }
  state.serverInfoStatus = 503;
  await assert.rejects(invoke('getRepairLinkOrigin'), /could not read the Jira site address/);
  assert.ok(calls.every(({ method }) => method === 'GET'));
  assert.equal(records.size, 0);
});

test('non-admin never reads the repair link origin', async (t) => {
  const { calls, invoke, records } = fixture(t, { admin: false });
  await assert.rejects(invoke('getRepairLinkOrigin'), /permission to administer/);
  assert.deepEqual(calls.map(({ path }) => path), [permissionsPath]);
  assert.equal(records.size, 0);
});

test('harmless reorder, uncovered request type and an unreadable route never manufacture a Hold or false Pass', async (t) => {
  const { calls, invoke, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Employee sample', issueTypeId: 10001 },
    { id: '8', name: 'Contractor sample', issueTypeId: 10001 },
    { id: '9', name: 'Unrelated sample', issueTypeId: 10002 },
    { id: '10', name: 'Uncovered sample', issueTypeId: 10001 },
  ];
  const fieldId = 'customfield_12000';
  const choices = [{ value: '10', label: 'North' }, { value: '20', label: 'South' }];
  const field = { fieldId, name: 'Sample office', visible: true, required: false,
    jiraSchema: { custom: 'jira:select' }, validValues: choices };
  state.fields.set('7', [field]);
  for (const id of ['7', '8', '9']) {
    await invoke('saveCase', { requestTypeId: id, name: 'Sample for route ' + id,
      values: { 'field:summary': 'Fictional control', ...(id === '7' ? { ['field:' + fieldId]: '10' } : {}) },
      expected: { outcome: 'pass' } });
  }
  const initial = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: initial.id });
  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '7') state.fields.set('7', [{ ...field, validValues: [...choices].reverse() }]);
  };
  const stable = await invoke('runSuite');
  const stableReview = releaseReview({ ...stable, projectKey: 'SAMPLE' });
  assert.equal(stable.latestRun.summary.passed, 3);
  assert.deepEqual(stableReview.routes.map(({ status }) => status), ['passed', 'passed', 'passed', 'incomplete']);
  assert.equal(stableReview.status, 'incomplete');
  assert.deepEqual(stableReview.totals, { hold: 0, incomplete: 1, passed: 3 });
  assert.equal(stableReview.baselineId, initial.id);

  state.fieldStatus.set('8', 503);
  const missing = await invoke('runSuite');
  const missingReview = releaseReview({ ...missing, projectKey: 'SAMPLE' });
  assert.equal(missingReview.status, 'incomplete');
  assert.deepEqual(missingReview.routes.map(({ status }) => status), ['passed', 'incomplete', 'passed', 'incomplete']);
  assert.deepEqual(missingReview.totals, { hold: 0, incomplete: 2, passed: 2 });
  assert.equal(missingReview.baselineId, initial.id);
  assert.ok(missing.latestRun.results.some(({ requestTypeId, change }) => requestTypeId === '8' && change === 'inconclusive'));

  state.fieldStatus.delete('8');
  await invoke('runSuite');
  const fresh = releaseReview({ ...(await invoke('getWorkspace')), projectKey: 'SAMPLE' });
  assert.deepEqual(fresh.totals, { hold: 0, incomplete: 1, passed: 3 });
  assert.equal(fresh.baselineId, initial.id);
  assert.equal(fresh.routes.find(({ id }) => id === '10').caseCount, 0);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});


test('bulk confirmation preserves the pinned baseline and prior expectations and rejects a partial batch', async (t) => {
  const { calls, invoke, records, state } = fixture(t);
  const routes = [
    { id: '7', name: 'Sample employee', issueTypeId: 101 },
    { id: '8', name: 'Sample contractor', issueTypeId: 101 },
    { id: '9', name: 'Sample control with existing expectation', issueTypeId: 102 },
    { id: '10', name: 'Unselected sample', issueTypeId: 102 },
  ];
  state.requestTypes = routes;
  const field = { fieldId: 'customfield_11980', name: 'Sample intake class', visible: false,
    jiraSchema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    validValues: [{ value: '10', label: 'Employee sample' }, { value: '20', label: 'Contractor sample' }] };
  for (const { id } of routes) state.hiddenFields.set(id, [{ ...field, presetValues: [id === '8' ? 20 : 10] }]);
  await invoke('setPresetExpectation', { requestTypeId: '9', workTypeId: '102', fieldId: field.fieldId, optionId: '10' });
  for (const { id } of routes) {
    await invoke('saveCase', { requestTypeId: id, name: 'Fictional QA ' + id,
      values: { 'field:summary': 'Synthetic request' }, expected: { outcome: 'pass' } });
  }
  const initialRun = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: initialRun.id });
  const workspaceBefore = await invoke('getWorkspace');
  const storeBefore = structuredClone(records.get('project:1000'));
  const { routes: observed } = await invoke('discoverIntake');
  const selections = observed.slice(0, 2).map(({ id, workTypeId, fields: [item] }) => ({
    requestTypeId: id, workTypeId, fieldId: item.fieldId, optionId: item.optionId, observedLabel: item.optionLabel,
  }));

  assert.deepEqual(records.get('project:1000'), storeBefore);
  await assert.rejects(invoke('pinObservedPresets', { selections: [] }), /select between one and eight/);
  await assert.rejects(invoke('pinObservedPresets', { selections: [selections[0], selections[0]] }), /not already pinned/);
  state.hiddenFields.set('8', [{ ...field, presetValues: [10] }]);
  await assert.rejects(invoke('pinObservedPresets', { selections }), /changed or could not be reconfirmed/);
  assert.deepEqual(records.get('project:1000'), storeBefore);

  state.hiddenFields.set('8', [{ ...field, presetValues: [20] }]);
  const atConfirmation = calls.length;
  const saved = await invoke('pinObservedPresets', { selections });
  assert.deepEqual(saved.presetExpectations[0], workspaceBefore.presetExpectations[0]);
  assert.deepEqual(saved.presetExpectations.slice(1).map(({ requestTypeId, expected }) => [requestTypeId, expected]), [
    ['7', 'Employee sample'], ['8', 'Contractor sample'],
  ]);
  assert.ok(saved.presetExpectations.every(({ requestTypeId }) => requestTypeId !== '10'));
  assert.deepEqual(saved.baseline, workspaceBefore.baseline);
  assert.deepEqual(saved.cases, workspaceBefore.cases);
  assert.equal(saved.latestRun.id, initialRun.id);
  assert.equal(saved.latestRun.isCurrent, false);
  assert.equal(saved.runFreshness, 'preset-changed');
  assert.equal(records.get('project:1000').revision, storeBefore.revision + 1);
  assert.deepEqual(calls.slice(atConfirmation).filter(({ method }) => method !== 'GET'), []);
  await assert.rejects(invoke('setBaseline', { runId: initialRun.id }), /Run the current suite/);
});

test('a work-type mapping change during or after a passing run cannot produce a verified baseline', async (t) => {
  const { calls, invoke, records, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Employee fixture', issueTypeId: '10001' },
    { id: '8', name: 'Contractor fixture', issueTypeId: '10001' },
    { id: '9', name: 'Unrelated fixture', issueTypeId: '10002' },
    { id: '10', name: 'Uncovered fixture', issueTypeId: '10002' },
  ];
  for (const requestTypeId of ['7', '8', '9']) {
    await invoke('saveCase', { requestTypeId, name: 'QA case ' + requestTypeId,
      values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'pass' } });
  }
  const original = (await invoke('runSuite')).latestRun;
  await invoke('setBaseline', { runId: original.id });
  const baseline = structuredClone(records.get('project:1000').state.baseline);

  state.onValidate = ({ requestTypeId }) => {
    if (requestTypeId === '8') state.requestTypes[1].issueTypeId = '10003';
  };
  const changed = await invoke('runSuite');
  assert.equal(changed.latestRun.requestTypeInventoryComplete, true);
  assert.equal(changed.latestRun.summary.passed, 3);
  assert.deepEqual(changed.latestRun.requestTypeWorkTypes, { '7': '10001', '9': '10002' });
  const review = releaseReview({ ...changed, projectKey: 'FIXTURE' });
  assert.deepEqual(review.routes.map(({ status }) => status), ['passed', 'incomplete', 'passed', 'incomplete']);
  assert.equal(review.status, 'incomplete');
  await assert.rejects(invoke('setBaseline', { runId: changed.latestRun.id }), /confirm the work type for every saved case/);
  assert.deepEqual(records.get('project:1000').state.baseline, baseline);

  state.onValidate = () => undefined;
  const stableChanged = await invoke('runSuite');
  const verified = stableChanged.latestRun;
  assert.equal(verified.requestTypeWorkTypes['8'], '10003');
  assert.equal(stableChanged.recentRuns[0].id, changed.latestRun.id);
  assert.equal(stableChanged.recentRuns[0].inventoryUnverified, undefined);
  assert.deepEqual(stableChanged.recentRuns[0].workTypeEvidence, { unconfirmed: 1, additionallyInconclusivePasses: 1 });
  state.requestTypes[1].issueTypeId = '10001';
  await assert.rejects(invoke('setBaseline', { runId: verified.id }), /confirm the work type for every saved case/);
  assert.deepEqual(records.get('project:1000').state.baseline, baseline);

  const fresh = await invoke('runSuite');
  assert.equal(releaseReview({ ...fresh, projectKey: 'FIXTURE' }).status, 'incomplete');
  assert.equal(fresh.recentRuns[0].id, verified.id);
  // The historical record describes the stable mapping during that run, not the later Jira edit.
  assert.deepEqual(fresh.recentRuns[0].workTypeEvidence, { unconfirmed: 0, additionallyInconclusivePasses: 0 });
  assert.equal((await invoke('setBaseline', { runId: fresh.latestRun.id })).baseline.id, fresh.latestRun.id);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});

test('a complete inventory can omit one work type without verifying the corresponding saved case', async (t) => {
  const { invoke, state } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Fictional route without a mapping' },
    { id: '8', name: 'Fictional mapped route', issueTypeId: '10001' },
  ];
  for (const requestTypeId of ['7', '8']) {
    await invoke('saveCase', { requestTypeId, name: 'Synthetic check ' + requestTypeId,
      values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'pass' } });
  }
  const missing = await invoke('runSuite');
  assert.equal(missing.latestRun.requestTypeInventoryComplete, true);
  assert.equal(missing.latestRun.summary.passed, 2);
  assert.deepEqual(missing.latestRun.requestTypeWorkTypes, { '8': '10001' });
  assert.equal(releaseReview({ ...missing, projectKey: 'FIXTURE' }).status, 'incomplete');
  await assert.rejects(invoke('setBaseline', { runId: missing.latestRun.id }), /confirm the work type for every saved case/);

  state.requestTypes[0].issueTypeId = '10001';
  const restored = await invoke('runSuite');
  assert.equal(releaseReview({ ...restored, projectKey: 'FIXTURE' }).status, 'passed');
  assert.equal(restored.recentRuns[0].id, missing.latestRun.id);
  assert.equal(restored.recentRuns[0].inventoryUnverified, undefined);
  assert.deepEqual(restored.recentRuns[0].workTypeEvidence, {
    unconfirmed: 1, additionallyInconclusivePasses: 1,
  });
});

test('distinguishes unreadable, unlabelled and changing presets from a confirmed mismatch', async (t) => {
  const { invoke, state, records, calls } = fixture(t);
  state.requestTypes = [
    { id: '7', name: 'Synthetic candidate', issueTypeId: '10001' },
    { id: '8', name: 'Synthetic control', issueTypeId: '10001' },
  ];
  const field = { fieldId: 'customfield_11790', name: 'Synthetic route type', visible: false,
    jiraSchema: { custom: 'jira:select' },
    validValues: [{ value: '10', label: 'Employee intake' }, { value: '20', label: 'Contractor intake' }] };
  const routePreset = (id, value, validValues = field.validValues) => {
    state.hiddenFields.set(id, [{ ...field, validValues, presetValues: [value] }]);
  };
  for (const id of ['7', '8']) {
    const option = id === '7' ? '10' : '20';
    routePreset(id, option);
    await invoke('setPresetExpectation', { requestTypeId: id, workTypeId: '10001', fieldId: field.fieldId, optionId: option });
    await invoke('saveCase', { requestTypeId: id, name: 'Fictional acceptance ' + id,
      values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'pass' } });
  }
  const initial = await invoke('runSuite');
  await invoke('setBaseline', { runId: initial.latestRun.id });
  const baseline = structuredClone(records.get('project:1000').state.baseline);
  const { id: expectedId } = initial.presetExpectations[0];

  state.hiddenFieldStatusByRoute.set('7', 503);
  const unavailable = await invoke('runSuite');
  assert.deepEqual(unavailable.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'unverified', reason: 'preset-read-unavailable' });
  assert.equal(unavailable.latestRun.presetChecks[1].status, 'matched');
  assert.equal(unavailable.latestRun.summary.passed, 2);
  const review = releaseReview({ ...unavailable, projectKey: 'QAONLY' });
  assert.equal(review.status, 'incomplete');
  assert.deepEqual(review.routes.map(({ status }) => status), ['incomplete', 'passed']);
  assert.match(releaseHandoff(review), /Jira could not read hidden fields for this route/);
  assert.doesNotMatch(releaseHandoff(review), /503|Synthetic route type|QAONLY/);
  await assert.rejects(invoke('setBaseline', { runId: unavailable.latestRun.id }), /Verify the saved hidden preset/);

  state.hiddenFieldStatusByRoute.delete('7');
  routePreset('7', '10', [{ value: '10' }]);
  const unlabelled = await invoke('runSuite');
  assert.deepEqual(unlabelled.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'unverified', reason: 'preset-label-unreported' });
  assert.equal(releaseReview({ ...unlabelled, projectKey: 'QAONLY' }).status, 'incomplete');
  assert.equal(unlabelled.latestRun.presetChecks[1].status, 'matched');
  routePreset('7', '10');
  state.onValidate = async ({ requestTypeId }) => { if (requestTypeId === '7') routePreset('7', '20'); };
  const changing = await invoke('runSuite');
  assert.deepEqual(changing.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'unverified', reason: 'preset-changed-during-run' });
  assert.equal(releaseReview({ ...changing, projectKey: 'QAONLY' }).status, 'incomplete');

  state.onValidate = () => undefined;
  const wrong = await invoke('runSuite');
  assert.deepEqual(wrong.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'mismatch', actual: 'Contractor intake' });
  assert.equal(releaseReview({ ...wrong, projectKey: 'QAONLY' }).status, 'hold');

  routePreset('7', '20', []);
  const wrongIdOnly = await invoke('runSuite');
  assert.deepEqual(wrongIdOnly.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'mismatch', actualOptionId: '20' });
  const wrongIdReview = releaseReview({ ...wrongIdOnly, projectKey: 'QAONLY' });
  assert.equal(wrongIdReview.status, 'hold');
  assert.match(releaseHandoff(wrongIdReview, { includeInternalDetails: true }), /Option ID 20 \(name not confirmed by Jira\)/);
  assert.doesNotMatch(releaseHandoff(wrongIdReview), /Option ID|Fictional request/);
  // The ID is still an independently repeated observation if only one read supplies an option name.
  state.onValidate = async ({ requestTypeId }) => { if (requestTypeId === '7') routePreset('7', '20'); };
  const wrongIdAndSingleName = await invoke('runSuite');
  assert.deepEqual(wrongIdAndSingleName.latestRun.presetChecks[0], wrongIdOnly.latestRun.presetChecks[0]);
  assert.equal(releaseReview({ ...wrongIdAndSingleName, projectKey: 'QAONLY' }).status, 'hold');

  // Renaming the same wrong option during the run does not undo its independently observed ID.
  routePreset('7', '20');
  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '7') routePreset('7', '20', [field.validValues[0], { value: '20', label: 'External contributor' }]);
  };
  const wrongIdAndConflictingNames = await invoke('runSuite');
  assert.deepEqual(wrongIdAndConflictingNames.latestRun.presetChecks[0], wrongIdOnly.latestRun.presetChecks[0]);
  assert.equal(wrongIdAndConflictingNames.latestRun.presetChecks[1].status, 'matched');
  const conflictingNameReview = releaseReview({ ...wrongIdAndConflictingNames, projectKey: 'QAONLY' });
  assert.equal(conflictingNameReview.status, 'hold');
  const scopedHoldHandoff = releaseHandoff(conflictingNameReview, { includeInternalDetails: true });
  assert.match(scopedHoldHandoff, /observed Option ID 20 \(name not confirmed by Jira\)/);
  assert.doesNotMatch(scopedHoldHandoff, /External contributor/);
  assert.doesNotMatch(releaseHandoff(conflictingNameReview), /Option ID|External contributor/);
  await assert.rejects(invoke('setBaseline', { runId: wrongIdAndConflictingNames.latestRun.id }), /Verify the saved hidden preset/);

  // The intended ID with a changing name remains unverified, not a Hold or a Pass.
  routePreset('7', '10');
  state.onValidate = async ({ requestTypeId }) => {
    if (requestTypeId === '7') routePreset('7', '10', [{ value: '10', label: 'Employee onboarding' }, field.validValues[1]]);
  };
  const intendedIdAndConflictingNames = await invoke('runSuite');
  assert.deepEqual(intendedIdAndConflictingNames.latestRun.presetChecks[0],
    { expectationId: expectedId, status: 'unverified', reason: 'preset-changed-during-run' });
  assert.equal(releaseReview({ ...intendedIdAndConflictingNames, projectKey: 'QAONLY' }).status, 'incomplete');

  state.onValidate = () => undefined;
  routePreset('7', '10');
  const recovered = await invoke('runSuite');
  assert.equal(releaseReview({ ...recovered, projectKey: 'QAONLY' }).status, 'passed');
  assert.deepEqual(records.get('project:1000').state.baseline, baseline);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});

test('a previously accepted fallback label does not make Jira option names verified', async (t) => {
  const { invoke, state } = fixture(t);
  const fieldId = 'customfield_11120';
  const field = { fieldId, name: 'Synthetic preset', visible: false,
    jiraSchema: { custom: 'jira:select' }, presetValues: ['10'] };
  state.hiddenFields.set('7', [{ ...field, validValues: [] }]);
  const scan = await invoke('discoverIntake', { offset: 0 });
  assert.deepEqual(scan.routes.find(({ id }) => id === '7').fields[0], {
    fieldId, name: field.name, observation: 'unverified', reason: 'preset-label-unreported',
  });
  assert.deepEqual(await invoke('getPresetFields', { requestTypeId: '7', workTypeId: '10001' }), []);
  const selection = { requestTypeId: '7', workTypeId: '10001', fieldId, optionId: '10' };
  await assert.rejects(invoke('setPresetExpectation', selection), /available option/);
  await assert.rejects(invoke('pinObservedPresets', { selections: [
    { ...selection, observedLabel: 'Option 10' },
  ] }), /could not be reconfirmed/);
  assert.deepEqual((await invoke('getWorkspace')).presetExpectations, []);

  // If this is actually the Jira-provided name, it can be verified; a display fallback alone cannot.
  state.hiddenFields.set('7', [{ ...field, validValues: [{ value: '10', label: 'Option 10' }] }]);
  const { presetExpectations: [expectation] } = await invoke('setPresetExpectation', selection);
  assert.equal(expectation.expected, 'Option 10');
  state.hiddenFields.set('7', [{ ...field, validValues: [] }]);
  await invoke('saveCase', { requestTypeId: '7', name: 'Synthetic case',
    values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'pass' } });
  const run = await invoke('runSuite');
  assert.deepEqual(run.latestRun.presetChecks[0],
    { expectationId: expectation.id, status: 'unverified', reason: 'preset-label-unreported' });
  await assert.rejects(invoke('setBaseline', { runId: run.latestRun.id }), {
    message: /Verify the saved hidden presets.*Jira did not confirm an option name.*Check a shared work type.*then rerun/,
  });
});

test('a preset choice remains bound to the opened work type, even if the new type shares the field and option', async (t) => {
  const { calls, invoke, records, state } = fixture(t);
  const fieldId = 'customfield_15200';
  const route = { id: '7', name: 'Synthetic route', issueTypeId: '10001' };
  state.requestTypes = [route];
  state.hiddenFields.set(route.id, [{
    fieldId, name: 'Intake classification', visible: false,
    jiraSchema: { custom: 'jira:select' },
    presetValues: ['10'], validValues: [{ value: '10', label: 'Synthetic option' }],
  }]);
  const opened = { requestTypeId: route.id, workTypeId: route.issueTypeId };
  assert.equal((await invoke('getPresetFields', opened))[0].currentLabel, 'Synthetic option');
  const selection = { ...opened, fieldId, optionId: '10' };
  state.requestTypes = [{ ...route, issueTypeId: '10002' }];
  await assert.rejects(invoke('getPresetFields', opened), /work type mapping/);
  await assert.rejects(invoke('setPresetExpectation', selection), /work type mapping/);
  assert.equal(records.size, 0);

  state.requestTypes = [route];
  let reads = 0;
  state.onListRequestTypes = () => {
    if (++reads === 2) state.requestTypes = [{ ...route, issueTypeId: '10002' }];
  };
  await assert.rejects(invoke('setPresetExpectation', selection), /work type mapping/);
  assert.equal(records.size, 0);

  state.onListRequestTypes = undefined;
  const reopened = { requestTypeId: route.id, workTypeId: '10002' };
  assert.equal((await invoke('getPresetFields', reopened))[0].currentLabel, 'Synthetic option');
  const saved = await invoke('setPresetExpectation', { ...reopened, fieldId, optionId: '10' });
  assert.equal(saved.presetExpectations[0].workTypeId, '10002');
  assert.ok(calls.every(({ method }) => method === 'GET'));
});


test('a saved hidden field confirmed visible in both reads Holds, but changing or missing visibility stays incomplete', async (t) => {
  const { invoke, state, records, calls } = fixture(t);
  const route = { id: '7', name: 'Synthetic request', issueTypeId: '10001' };
  state.requestTypes = [route];
  const hidden = {
    fieldId: 'customfield_15200', name: 'Private synthetic routing field', visible: false,
    jiraSchema: { custom: 'jira:select' },
    presetValues: ['10'], validValues: [{ value: '10', label: 'Private synthetic employee option' }],
  };
  const visible = { ...hidden, visible: true, presetValues: [] };
  state.hiddenFields.set(route.id, [hidden]);
  const { presetExpectations: [expectation] } = await invoke('setPresetExpectation', {
    requestTypeId: route.id, workTypeId: route.issueTypeId, fieldId: hidden.fieldId, optionId: '10',
  });
  await invoke('saveCase', { requestTypeId: route.id, name: 'Synthetic case',
    values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'pass' } });
  const initial = await invoke('runSuite');
  await invoke('setBaseline', { runId: initial.latestRun.id });
  const baseline = structuredClone(records.get('project:1000').state.baseline);

  state.hiddenFields.set(route.id, [visible]);
  const held = await invoke('runSuite');
  assert.equal(held.latestRun.summary.passed, 1);
  assert.deepEqual(held.latestRun.presetChecks[0], {
    expectationId: expectation.id, status: 'mismatch', actual: 'Field is visible', reason: 'preset-field-visible',
  });
  assert.equal(releaseReview({ ...held, projectKey: 'FIXTURE' }).status, 'hold');
  assert.doesNotMatch(releaseHandoff(releaseReview({ ...held, projectKey: 'FIXTURE' })), /Private synthetic|FIXTURE/);
  assert.equal((await invoke('discoverIntake')).routes[0].status, 'not-reported');
  await assert.rejects(invoke('setBaseline', { runId: held.latestRun.id }), /Verify the saved hidden presets/);

  state.onValidate = () => { state.hiddenFields.set(route.id, [hidden]); };
  const flipped = await invoke('runSuite');
  assert.equal(flipped.latestRun.presetChecks[0].reason, 'preset-changed-during-run');
  assert.equal(releaseReview({ ...flipped, projectKey: 'FIXTURE' }).status, 'incomplete');
  state.onValidate = () => undefined;

  for (const unconfirmed of [[], [{ ...visible, visible: undefined }], [hidden, visible]]) {
    state.hiddenFields.set(route.id, unconfirmed);
    const uncertain = await invoke('runSuite');
    assert.equal(uncertain.latestRun.presetChecks[0].reason, 'preset-field-unconfirmed');
    assert.equal(releaseReview({ ...uncertain, projectKey: 'FIXTURE' }).status, 'incomplete');
  }
  state.hiddenFields.set(route.id, [hidden]);
  const recovered = await invoke('runSuite');
  assert.equal(releaseReview({ ...recovered, projectKey: 'FIXTURE' }).status, 'passed');
  assert.deepEqual(records.get('project:1000').state.baseline, baseline);
  assert.deepEqual([...new Set(calls.filter(({ method }) => method === 'POST').map(({ path }) => path))], [validationPath]);
});

test('a missing or non-list bulk-confirmation selection reports ordinary guidance without persisting', async (t) => {
  const { invoke, records, calls } = fixture(t);
  for (const payload of [undefined, {}, { selections: null }, { selections: {} }, { selections: [] }]) {
    await assert.rejects(invoke('pinObservedPresets', payload), /select between one and eight observed presets/);
  }
  assert.equal(records.size, 0);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('multi-question validation context cannot clear exact saved checks or leak raw Jira errors into copied evidence', async (t) => {
  const { invoke, state } = fixture(t);
  state.requestTypes = [requestTypes[0]];
  state.laptopQuestions = { ...state.laptopQuestions, 2: { label: 'Private delivery note', type: 'ts' } };
  await invoke('saveCase', { requestTypeId: '6', name: 'Accepted sample',
    values: { 'field:summary': 'Fictional request', 'form:1': 'Synthetic answer' }, expected: { outcome: 'pass' } });
  await invoke('saveCase', { requestTypeId: '6', name: 'Question should reject',
    values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'fail', fieldKey: 'form:1' } });
  const raw = 'Synthetic raw Jira marker not to be copied';
  state.onValidate = ({ form }) => Object.keys(form.answers).length ? undefined : Response.json({
    valid: false, formErrors: [{ detail: raw, context: [{ type: 'question', id: '1' }, { type: 'question', id: 2 }] }],
  }, { status: 400 });
  const run = await invoke('runSuite');
  assert.deepEqual(run.latestRun.results.map(({ verdict }) => verdict), ['pass', 'error']);
  const review = releaseReview({ ...run, projectKey: 'FIXTURE' });
  assert.equal(review.status, 'incomplete');
  assert.doesNotMatch(releaseHandoff(review), /Synthetic raw Jira marker|Private delivery note|Asset tag|Synthetic answer|Fictional request|FIXTURE/);
  assert.doesNotMatch(releaseHandoff(review, { includeInternalDetails: true }), /Synthetic raw Jira marker|Synthetic answer/);
  await assert.rejects(invoke('setBaseline', { runId: run.latestRun.id }), /make sure all cases pass/);
});

test('incomplete current rejection evidence cannot pin or replace, but a verified rerun can replace a legacy question baseline', async (t) => {
  const { invoke, records, state } = fixture(t);
  state.requestTypes = [requestTypes[0]];
  state.laptopQuestions = { ...state.laptopQuestions, 2: { label: 'Delivery note', type: 'ts' } };
  await invoke('saveCase', { requestTypeId: '6', name: 'Accepted sample',
    values: { 'field:summary': 'Fictional request', 'form:1': 'Synthetic answer' }, expected: { outcome: 'pass' } });
  await invoke('saveCase', { requestTypeId: '6', name: 'Question should reject',
    values: { 'field:summary': 'Fictional request' }, expected: { outcome: 'fail', fieldKey: 'form:1' } });
  let extra = [{ detail: 'Grouped form diagnosis', context: [{ type: 'question', id: '1' }, { type: 'question', id: '2' }] }];
  state.onValidate = ({ form }) => Object.keys(form.answers).length ? undefined : Response.json({
    valid: false, formErrors: [{ detail: 'Confirmed validation detail', context: [{ type: 'question', id: '1' }] }, ...extra],
  }, { status: 400 });
  const decision = (view) => releaseReview({ ...view, projectKey: 'FIXTURE' });

  const firstIncomplete = await invoke('runSuite');
  assert.equal(firstIncomplete.latestRun.summary.passed, 2);
  assert.equal(firstIncomplete.latestRun.results[1].rejectionLocations, null);
  assert.equal(decision(firstIncomplete).status, 'incomplete');
  assert.equal(decision(firstIncomplete).routes[0].passes, 1);
  assert.match(releaseHandoff(decision(firstIncomplete)), /Rejection locations for a saved check were not verified/);
  await assert.rejects(invoke('setBaseline', { runId: firstIncomplete.latestRun.id }), /lacks complete rejection locations/);
  assert.equal((await invoke('getWorkspace')).baseline, null);

  const grouped = extra;
  extra = [];
  const firstComplete = await invoke('runSuite');
  assert.equal(decision(firstComplete).status, 'passed');
  assert.equal(firstComplete.latestRun.results[1].questionLocationEvidence, 'distinct-diagnostics');
  assert.deepEqual(firstComplete.recentRuns[0], {
    id: firstIncomplete.latestRun.id, at: firstIncomplete.latestRun.at,
    summary: firstIncomplete.latestRun.summary, issues: [], unverifiedRejectionPasses: 1,
    workTypeEvidence: { unconfirmed: 0, additionallyInconclusivePasses: 0 },
  });
  await invoke('setBaseline', { runId: firstComplete.latestRun.id });
  const baseline = structuredClone(records.get('project:1000').state.baseline);
  extra = grouped;
  const incompleteReplacement = await invoke('runSuite');
  assert.equal(incompleteReplacement.latestRun.results[1].change, 'comparison-unavailable');
  assert.equal(decision(incompleteReplacement).status, 'incomplete');
  await assert.rejects(invoke('setBaseline', { runId: incompleteReplacement.latestRun.id }), /lacks complete rejection locations/);
  assert.deepEqual(records.get('project:1000').state.baseline, baseline);

  // Model history produced by a prior build that attributed one grouped diagnostic to both questions.
  const legacyStored = records.get('project:1000').state.baseline.results[1];
  delete legacyStored.questionLocationEvidence;
  legacyStored.rejectionLocations = ['question:1', 'question:2'];
  const legacy = structuredClone(records.get('project:1000').state.baseline);
  extra = [{ detail: 'Separate delivery note rejection', context: [{ type: 'question', id: '2' }] }];
  const fresh = await invoke('runSuite');
  assert.equal(fresh.latestRun.results[1].change, 'comparison-unavailable');
  assert.deepEqual(fresh.latestRun.results[1].rejectionLocations, ['question:1', 'question:2']);
  assert.equal(fresh.latestRun.results[1].questionLocationEvidence, 'distinct-diagnostics');
  assert.equal(decision(fresh).status, 'incomplete');
  assert.deepEqual(fresh.recentRuns[0], {
    id: incompleteReplacement.latestRun.id, at: incompleteReplacement.latestRun.at,
    summary: incompleteReplacement.latestRun.summary, issues: [],
    unverifiedRejectionPasses: 1, comparisonUnavailable: true,
    workTypeEvidence: { unconfirmed: 0, additionallyInconclusivePasses: 0 },
  });
  assert.deepEqual(records.get('project:1000').state.baseline, legacy);
  const newPin = await invoke('setBaseline', { runId: fresh.latestRun.id });
  assert.equal(newPin.baseline.id, fresh.latestRun.id);
  assert.equal(decision(await invoke('runSuite')).status, 'passed');
});
