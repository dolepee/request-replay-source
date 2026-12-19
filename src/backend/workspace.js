import { Filter, FilterConditions, kvs } from '@forge/kvs';
import { runPresets, savedPresets } from '../domain/preset-checks.js';
import { incompleteRejectionEvidence } from '../domain/rejection-evidence.js';
import { MAX_RESULT_BYTES } from '../domain/replay.js';
import { RESERVED_PRESET_BYTES } from './presets.js';

const entityName = 'replay-workspace';
const MAX_HISTORY_RUNS = 8;
const RESERVED_HISTORY_BYTES = 8 * 1024;
// Leave room under Forge's 240 KiB raw entity limit.
const MAX_WORKSPACE_BYTES = 232 * 1024;
const MIN_RESERVED_CASES = 12;

function projectKey(projectId) {
  return `project:${projectId}`;
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function suiteBytes(state) {
  const { cases, trackedRequestTypes } = state;
  const presets = savedPresets(state);
  return byteSize(cases) + (trackedRequestTypes?.length ? byteSize(trackedRequestTypes) : 0)
    + (presets.length ? byteSize(presets) : 0);
}

function suiteBudget(state) {
  const { cases, baseline, latestRun } = state;
  // Keep the original reservation through 12 cases and grow it along with the suite.
  // A previously saved run can be larger than the new reservation after removing cases.
  const runBytes = Math.max(MIN_RESERVED_CASES, cases.length) * (MAX_RESULT_BYTES + 128)
    + 1024 + RESERVED_PRESET_BYTES + savedPresets(state).length * 1024;
  const baselineBytes = Math.max(runBytes, byteSize(baseline ?? null));
  const latestBytes = Math.max(runBytes, byteSize(latestRun ?? null));
  return MAX_WORKSPACE_BYTES - baselineBytes - latestBytes - RESERVED_HISTORY_BYTES - 512;
}

function formatKiB(bytes) {
  return `${Math.ceil(bytes * 10 / 1024) / 10} KiB`;
}

export async function readWorkspace(projectId) {
  const workspace = await kvs.entity(entityName).get(projectKey(projectId));
  return workspace ?? { revision: 0, state: { cases: [], latestRun: null, baseline: null } };
}

export function hasRoomForPresetFields(state) {
  return suiteBytes(state) <= suiteBudget(state);
}

export function rememberPreviousRun(state) {
  const recentRuns = state.recentRuns ?? [];
  if (!state.latestRun) return recentRuns;

  const { id, at, summary, results } = state.latestRun;
  const issues = results.filter(({ verdict }) => verdict !== 'pass').slice(0, 2)
    .map(({ name, errors, outcome }) => ({
      name,
      label: errors[0]?.label ?? (outcome === 'valid' ? 'Jira accepted the request' : 'Request'),
    }));
  const statuses = runPresets(state.latestRun).map((check) => check.status);
  const presetStatus = ['mismatch', 'unverified'].find((status) => statuses.includes(status));
  const unverifiedRejectionPasses = results.filter((result) => result.verdict === 'pass' && incompleteRejectionEvidence(result)).length;
  const comparisonUnavailable = results.some(({ change }) => change === 'comparison-unavailable');
  // Use the archived run's own confirmation, not current cases or the current Jira mapping.
  // One case can lack both work type and rejection evidence; count its inconclusive pass only once.
  const requestTypeWorkTypes = state.latestRun.requestTypeWorkTypes ?? {};
  const unconfirmedWorkType = results.filter(({ requestTypeId }) =>
    !Object.hasOwn(requestTypeWorkTypes, requestTypeId) || !requestTypeWorkTypes[requestTypeId]);
  const workTypeEvidence = {
    unconfirmed: unconfirmedWorkType.length,
    additionallyInconclusivePasses: unconfirmedWorkType.filter((result) =>
      result.verdict === 'pass' && !incompleteRejectionEvidence(result)).length,
  };
  return [{ id, at, summary, issues, unverifiedRejectionPasses, workTypeEvidence,
    ...(presetStatus && { presetStatus }), ...(comparisonUnavailable && { comparisonUnavailable: true }),
    ...(state.latestRun.requestTypeInventoryComplete !== true && { inventoryUnverified: true }) },
    ...recentRuns].slice(0, MAX_HISTORY_RUNS);
}

export async function writeWorkspace(projectId, revision, state) {
  const key = projectKey(projectId);
  const record = { revision: revision + 1, state };
  const savedBytes = suiteBytes(state);
  const budget = suiteBudget(state);
  if (savedBytes > budget) {
    // Larger suites saved before this limit can still be reduced to make room for runs.
    const persisted = await readWorkspace(projectId);
    if (savedBytes > suiteBytes(persisted.state)) {
      throw new Error(`The saved cases and tracked request types would use ${formatKiB(savedBytes)}, above the ${formatKiB(budget)} combined limit. Shorten long synthetic answers, remove a saved case, or stop tracking a request type to leave room for replay results.`);
    }
  }
  const workspaceBytes = byteSize(record);
  if (workspaceBytes > MAX_WORKSPACE_BYTES) {
    throw new Error(`This workspace would use ${formatKiB(workspaceBytes)}, above the ${formatKiB(MAX_WORKSPACE_BYTES)} limit. Shorten or remove saved cases, or stop tracking a request type, then try again.`);
  }
  try {
    if (revision === 0) {
      await kvs.entity(entityName).set(key, record, { keyPolicy: 'FAIL_IF_EXISTS' });
    } else {
      await kvs.transact().set(key, record, {
        entityName,
        conditions: new Filter().and('revision', FilterConditions.equalTo(revision)),
      }).execute();
    }
  } catch (error) {
    // Conditional writes also distinguish a concurrent editor from storage failures.
    const latest = await readWorkspace(projectId);
    if (latest.revision !== revision) {
      throw new Error('This suite changed while you were working. Reload the page and try again.');
    }
    throw error;
  }
  return state;
}

export function matchesCases(run, cases) {
  return !!run && cases.length === Object.keys(run.caseVersions).length
    && cases.every((testCase) => run.caseVersions[testCase.id] === testCase.version);
}

export function runFreshness(state) {
  if (state.runAttempt) return state.runAttempt.status === 'failed' ? 'run-failed' : 'run-unfinished';
  if (!state.latestRun) return 'no-run';
  if (!matchesCases(state.latestRun, state.cases)) return 'cases-changed';
  const checked = new Set(runPresets(state.latestRun).map(({ expectationId }) => expectationId));
  const presets = savedPresets(state);
  if (checked.size !== presets.length || presets.some(({ id }) => !checked.has(id))) {
    return 'preset-changed';
  }
  return 'current';
}

export function caseView(testCase) {
  const { id, name, requestTypeId, requestTypeName, values, expected, version } = testCase;
  const { location } = expected;
  const labels = location?.kind === 'question' ? testCase.questionLabels : testCase.fieldLabels;
  return {
    id, name, requestTypeId, requestTypeName, values, version,
    expected: {
      outcome: expected.outcome === 'valid' ? 'pass' : 'fail',
      fieldKey: location ? `${location.kind === 'question' ? 'form' : 'field'}:${location.id}` : null,
      fieldLabel: location ? labels?.[location.id] ?? null : null,
    },
  };
}
