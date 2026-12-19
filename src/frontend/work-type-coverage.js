import { runPresets } from '../domain/preset-checks.js';
import { hasConfirmedWorkType } from '../domain/work-type-evidence.js';
import { incompleteRejectionEvidence } from '../domain/rejection-evidence.js';

// Raw Jira verdicts are kept intact. A passing validation is not verified route evidence
// unless this run confirmed the mapping; one pass can lack both kinds of evidence.
export function replayPassEvidence(run, requestTypes) {
  const currentTypes = new Map(requestTypes?.map((type) => [type.id, type]));
  const mappingUnverified = ({ requestTypeId }) => requestTypes === undefined
    ? !run.requestTypeWorkTypes?.[requestTypeId]
    : !hasConfirmedWorkType(run, currentTypes.get(requestTypeId));
  const passUnverified = (result) => result.verdict === 'pass'
    && (mappingUnverified(result) || incompleteRejectionEvidence(result));
  const unverifiedPasses = run.results.filter(passUnverified).length;
  return { mappingUnverified, passUnverified, unverifiedPasses, anyMappingUnverified: run.results.some(mappingUnverified) };
}

export function groupByWorkType(requestTypes) {
  const groups = new Map();
  for (const requestType of requestTypes) {
    const { workTypeId } = requestType;
    if (!workTypeId) continue;
    if (!groups.has(workTypeId)) groups.set(workTypeId, []);
    groups.get(workTypeId).push(requestType);
  }
  return groups;
}

export function selectedWorkType(selection, requestTypes) {
  if (!selection) return undefined;
  return requestTypes.find(({ id, workTypeId }) =>
    id === selection.requestTypeId && workTypeId === selection.workTypeId,
  )?.workTypeId;
}

export function currentCaseResult(testCase, latestRun, resultsById) {
  if (latestRun?.isCurrent === false) return undefined;
  const result = resultsById.get(testCase.id);
  if (latestRun?.caseVersions?.[testCase.id] !== testCase.version || result?.requestTypeId !== testCase.requestTypeId) {
    return undefined;
  }
  return result;
}

export function acceptanceStatus(requestTypeId, cases, latestRun, resultsById) {
  const acceptanceCases = cases.filter(({ expected, requestTypeId: typeId }) =>
    typeId === requestTypeId && expected.outcome === 'pass',
  );
  if (acceptanceCases.length === 0) return 'no-case';

  const verdicts = acceptanceCases.map((testCase) => currentCaseResult(testCase, latestRun, resultsById)?.verdict);
  if (verdicts.includes('fail')) return 'failed';
  if (verdicts.includes('error')) return 'inconclusive';
  if (verdicts.every((verdict) => verdict === 'pass')) return 'passed';
  return 'needs-run';
}

export function presetCheckForRun(expectation, latestRun, requestTypes, workTypeId) {
  if (!expectation) return null;
  if (workTypeId && workTypeId !== expectation.workTypeId
    && !requestTypes.some(({ id, workTypeId: current }) => id === expectation.requestTypeId && current === workTypeId)) {
    return null;
  }
  if (!selectedWorkType(expectation, requestTypes)) return { status: 'unverified', reason: 'preset-route-unconfirmed' };
  if (latestRun?.isCurrent === false) return { status: 'needs-run' };
  return runPresets(latestRun).find(({ expectationId }) => expectationId === expectation.id) ?? { status: 'needs-run' };
}

export function scopedPresets(expectations, latestRun, requestTypes, workTypeId) {
  return expectations.map((expectation) => ({
    expectation, check: presetCheckForRun(expectation, latestRun, requestTypes, workTypeId),
  })).filter(({ check }) => check);
}

export function workTypeOutcome(coverage, cases, latestRun, resultsById, presets) {
  const ids = new Set(coverage.map(({ id }) => id));
  const results = cases.filter(({ requestTypeId }) => ids.has(requestTypeId))
    .map((testCase) => ({ testCase, result: currentCaseResult(testCase, latestRun, resultsById) }));
  const failed = results.filter(({ result }) => result?.verdict === 'fail');
  const missingComparison = results.some(({ result }) => result?.change === 'comparison-unavailable');
  const incompleteRejection = results.some(({ result }) => incompleteRejectionEvidence(result));
  // Older runs may contain some confirmed mappings without proving all routes were read.
  const inventoryUnverified = latestRun?.requestTypeInventoryComplete !== true;
  const incomplete = inventoryUnverified || missingComparison || incompleteRejection || coverage.some(({ status }) => status !== 'passed')
    || results.some(({ result }) => result?.verdict !== 'pass')
    || presets.some(({ check }) => check.status !== 'matched');
  const status = failed.length || presets.some(({ check }) => check.status === 'mismatch') ? 'hold' : incomplete ? 'incomplete' : 'passed';
  return { status, failed, missingComparison, incompleteRejection, inventoryUnverified };
}

function isVisibleRequirementTightened(change) {
  const { before, after } = change;
  if (!Array.isArray(before) || !Array.isArray(after)
    || before[0] !== true || after[0] !== true || before[1] !== false || after[1] !== true) return false;
  // These snapshots also carry option labels, which can change without an option ID change.
  const optionId = (preset) => preset === null ? null : Array.isArray(preset) ? preset[0] ?? '' : undefined;
  const previous = optionId(before[2]);
  return previous !== undefined && previous === optionId(after[2]);
}

export function sharedFieldFailures(results, requestTypes, latestRun) {
  if (!latestRun) return [];
  const fields = new Map();
  const workTypes = new Map(requestTypes.map(({ id, workTypeId }) => [id, workTypeId]));
  for (const result of results) {
    const { requestTypeId, requestTypeName } = result;
    const workTypeId = workTypes.get(requestTypeId);
    if (!workTypeId || latestRun.requestTypeWorkTypes?.[requestTypeId] !== workTypeId
      || result.verdict !== 'fail' || result.outcome !== 'invalid' || result.expected?.outcome !== 'valid') continue;
    for (const { kind, id, label } of result.errors) {
      if (kind !== 'field' || !id) continue;
      const change = latestRun.presetChanges?.[result.caseId];
      if (change?.id === id && !isVisibleRequirementTightened(change)) continue;
      const key = `${workTypeId}:${id}`;
      if (!fields.has(key)) fields.set(key, { id, label: label || id, workTypeId, requestTypes: new Map() });
      fields.get(key).requestTypes.set(requestTypeId, requestTypeName);
    }
  }
  return [...fields.values()].filter(({ requestTypes }) => requestTypes.size > 1);
}

export function fieldSettingsSummaryUrl(projectKey) {
  return /^[A-Z][A-Z0-9_]*$/.test(projectKey ?? '') ? `/plugins/servlet/project-config/${projectKey}/summary` : null;
}

export function requestFormUrl(projectKey, requestTypeId) {
  return /^[A-Z][A-Z0-9_]*$/.test(projectKey ?? '') && /^\d+$/.test(requestTypeId)
    ? `/jira/servicedesk/projects/${projectKey}/settings/request-types/request-type/${requestTypeId}/request-form`
    : null;
}
