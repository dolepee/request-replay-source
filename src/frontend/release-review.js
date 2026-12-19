import { presetActualEvidence, presetUnverifiedGuidance, runPresets } from '../domain/preset-checks.js';
import { hasConfirmedWorkType } from '../domain/work-type-evidence.js';
import { incompleteRejectionEvidence } from '../domain/rejection-evidence.js';
import { canonicalJiraOrigin } from '../domain/jira-repair-links.js';
import { acceptanceStatus, currentCaseResult, fieldSettingsSummaryUrl, requestFormUrl,
  scopedPresets, sharedFieldFailures } from './work-type-coverage.js';

const labels = { hold: 'Hold rollout', incomplete: 'Checks incomplete', passed: 'Saved checks passed' };

function validationDecision(result) {
  const expectedLabel = result.expectedLabel;
  const expected = result.expected?.outcome === 'valid' ? 'Accept the request'
    : result.expected?.outcome === 'invalid'
      ? expectedLabel ? `Reject at ${expectedLabel}`
        : result.expected.location?.kind === 'question' ? 'Reject at the selected form question'
          : result.expected.location?.kind === 'field' ? 'Reject at the selected Jira field' : 'Reject the request'
      : 'Saved expectation unavailable';
  const observed = result.outcome === 'valid' ? 'Accepted the request'
    : result.outcome === 'invalid' ? 'Rejected the request' : 'No conclusive validation result';
  const locations = [...new Set((result.errors ?? [])
    .filter(({ kind, id, label }) => (kind === 'field' || kind === 'question') && id && label)
    .map(({ label }) => label))].slice(0, 4);
  return { caseId: result.caseId, expected, observed, locations };
}

export function releaseReview({ cases, requestTypes, trackedRequestTypes = [], presetExpectations, latestRun, baseline, projectKey }) {
  const recorded = latestRun?.isCurrent !== false;
  const results = new Map(recorded ? latestRun?.results.map((item) => [item.caseId, item]) : []);
  const types = new Map(requestTypes.map((type) => [type.id, type]));
  const presets = scopedPresets(presetExpectations, latestRun, requestTypes);
  const sharedFields = sharedFieldFailures([...results.values()], requestTypes, latestRun);
  const relevant = new Map(types);
  const trackedIds = new Set(trackedRequestTypes.map(({ id }) => id));
  for (const { id, name } of trackedRequestTypes) {
    if (!relevant.has(id)) relevant.set(id, { id, name });
  }
  for (const item of [...cases, ...presetExpectations]) {
    if (!relevant.has(item.requestTypeId)) {
      relevant.set(item.requestTypeId, { id: item.requestTypeId, name: item.requestTypeName ?? item.requestTypeId });
    }
  }
  const routes = [...relevant.values()].map((type, index) => {
    const available = types.has(type.id);
    const mapped = available && !!type.workTypeId;
    const confirmed = hasConfirmedWorkType(latestRun, types.get(type.id));
    const currentResults = confirmed ? results : new Map();
    const checked = cases.filter(({ requestTypeId }) => requestTypeId === type.id)
      .map((item) => currentCaseResult(item, latestRun, currentResults));
    const failed = checked.filter((item) => item?.verdict === 'fail');
    const rejectionDetailsIncomplete = checked.some(incompleteRejectionEvidence);
    const checks = presets.filter(({ expectation }) => expectation.requestTypeId === type.id);
    const shared = sharedFields.filter(({ requestTypes: names }) => names.has(type.id)).map((field) => ({
      ...field,
      routes: [...field.requestTypes.keys()].map((id) => ({ id, name: types.get(id)?.name ?? id })),
    }));
    const status = failed.length || checks.some(({ check }) => check.status === 'mismatch') ? 'hold'
      : mapped && acceptanceStatus(type.id, cases, latestRun, currentResults) === 'passed'
        && !rejectionDetailsIncomplete
        && checked.every((item) => item?.verdict === 'pass' && item.change !== 'comparison-unavailable')
        && checks.every(({ check }) => check.status === 'matched') ? 'passed' : 'incomplete';
    return { id: type.id, name: type.name, workTypeId: type.workTypeId, number: index + 1,
      status, available, mapped, tracked: trackedIds.has(type.id), caseCount: checked.length, rejectionDetailsIncomplete,
      passes: checked.filter((item) => item?.verdict === 'pass' && !incompleteRejectionEvidence(item)).length,
      presetCount: checks.length, checks, shared, failed: failed.map(validationDecision),
      formUrl: mapped ? requestFormUrl(projectKey, type.id) : null,
      schemeUrl: shared.length ? fieldSettingsSummaryUrl(projectKey) : null };
  });
  const totals = Object.fromEntries(Object.keys(labels).map((status) =>
    [status, routes.filter((route) => route.status === status).length]));
  const inventoryIncomplete = Boolean(latestRun && latestRun.requestTypeInventoryComplete !== true);
  const legacyInventory = inventoryIncomplete && latestRun.requestTypeInventoryComplete === undefined;
  const status = totals.hold ? 'hold'
    : !latestRun || !routes.length || !recorded || inventoryIncomplete || totals.incomplete ? 'incomplete' : 'passed';
  const historical = Boolean(latestRun && !recorded);
  const previousHold = historical && (
    latestRun.results.some(({ verdict }) => verdict === 'fail')
    || runPresets(latestRun).some(({ status: presetStatus }) => presetStatus === 'mismatch')
  );
  return { status, label: labels[status], totals, routes, recorded, historical, previousHold, inventoryIncomplete, legacyInventory, at: latestRun?.at,
    runId: latestRun?.id, baselineAt: baseline?.at, baselineId: baseline?.id, projectKey };
}

export function releaseHandoff(review, { includeInternalDetails = false, siteOrigin } = {}) {
  const origin = includeInternalDetails ? canonicalJiraOrigin(siteOrigin) : null;
  const safe = (value) => String(value ?? 'unavailable').replace(/[\r\n\t]/g, ' ').slice(0, 180);
  const lines = [
    'Request Replay · Advisory release evidence',
    'Decision: ' + review.label,
    'Checked at: ' + safe(review.at) + ' · recorded run: ' + safe(review.runId),
    ...(review.historical ? [
      'Historical evidence only. This run no longer verifies the saved suite. Rerun before making a rollout decision.',
      ...(review.previousHold ? ['The previous run recorded a Hold; it is not included in the counts below.'] : []),
    ] : []),
    ...(review.inventoryIncomplete ? [review.legacyInventory
      ? 'Older saved run lacks a complete request type inventory. Rerun before relying on coverage.'
      : 'Jira did not confirm the full request type list during this run. Coverage is incomplete.'] : []),
    'Pinned baseline: ' + safe(review.baselineAt ?? 'none') + ' · run: ' + safe(review.baselineId ?? 'none'),
    'Routes: ' + review.totals.hold + ' hold, ' + review.totals.passed + ' saved checks passed, ' + review.totals.incomplete + ' incomplete.',
    'Only saved checks and Jira data returned at the time are in scope. Rerun after changes. No tickets created by validation; no enforcement, portal access or downstream routing was verified.',
    'Saved cases are rehearsal samples, not live customer traffic. Case inputs and raw diagnostics are omitted.',
    includeInternalDetails ? 'Internal version: contains configuration labels and may include verified Jira settings links.'
      : 'Redacted version: route names and IDs, field names, option labels, the Jira site and settings links are omitted.',
    ...(includeInternalDetails && !origin ? ['Verified Jira links unavailable. Use the repair buttons in Request Replay.'] : []),
  ];
  for (const route of review.routes) {
    const name = includeInternalDetails ? safe(route.name ?? route.id) + ' (request type ' + safe(route.id)
      + (route.workTypeId ? ', work type ' + safe(route.workTypeId) : '') + ')' : 'Route ' + route.number;
    lines.push(name + ': ' + labels[route.status] + '; ' + route.passes + '/' + route.caseCount
      + ' saved cases and ' + route.presetCount + ' declared preset checks.');
    if (route.rejectionDetailsIncomplete) lines.push('  Rejection locations for a saved check were not verified.');
    if (!route.available) {
      lines.push(route.tracked ? '  Tracked request type not returned by Jira.' : '  Request type not returned by Jira.');
    } else if (!route.mapped) {
      lines.push('  Jira did not report a work type.');
    }
    for (const issue of route.failed) {
      lines.push(includeInternalDetails
        ? '  Validation: intended ' + safe(issue.expected) + '; Jira ' + safe(issue.observed)
          + (issue.locations.length ? ' at ' + issue.locations.map(safe).join(', ') : '') + '.'
        : '  Saved validation expectation did not match Jira.');
    }
    for (const flag of route.shared) {
      lines.push(includeInternalDetails
        ? '  Shared field clue: ' + safe(flag.label) + ' on ' + flag.routes.map(({ name }) => safe(name)).join(', ')
          + '. Check the work type rule; a shared requirement is not confirmed.'
        : '  Same-field rejection on ' + flag.routes.length + ' routes. Shared rule unconfirmed.');
    }
    for (const { expectation, check } of route.checks) {
      lines.push(includeInternalDetails
        ? '  ' + safe(expectation.fieldName) + ': ' + safe(check.status) + '; expected ' + safe(expectation.expected)
          + '; observed ' + safe(presetActualEvidence(check)) + '.'
        : '  Declared preset: ' + check.status + '.');
      const guidance = presetUnverifiedGuidance(check);
      if (guidance) lines.push('  ' + guidance);
    }
    if (origin) {
      // Build links only from the current project's known native routes, not stored or supplied destinations.
      const formPath = requestFormUrl(review.projectKey, route.id);
      const schemePath = fieldSettingsSummaryUrl(review.projectKey);
      if (route.status !== 'passed' && formPath && route.formUrl === formPath) {
        lines.push('  Request form: ' + origin + formPath);
      }
      if (schemePath && route.schemeUrl === schemePath) {
        lines.push('  Shared field settings: ' + origin + schemePath);
      }
    }
  }
  return lines.join('\n');
}
