import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseHandoff, releaseReview } from '../../src/frontend/release-review.js';

function fixture() {
  const requestTypes = [
    { id: '7', workTypeId: '12', name: 'Employee private name' },
    { id: '8', workTypeId: '12', name: 'Contractor private name' },
  ];
  const cases = [
    { id: 'c1', version: 1, requestTypeId: '7', expected: { outcome: 'pass' }, values: { summary: 'synthetic answer omitted' } },
    { id: 'c2', version: 1, requestTypeId: '8', expected: { outcome: 'pass' } },
  ];
  const latestRun = {
    id: 'run-2', at: '2026-12-04T09:00:00.000Z', isCurrent: true, requestTypeInventoryComplete: true,
    caseVersions: { c1: 1, c2: 1 }, requestTypeWorkTypes: { 7: '12', 8: '12' },
    results: cases.map(({ id, requestTypeId }) => ({
      caseId: id, requestTypeId, verdict: 'pass', errors: [{ label: 'raw diagnostics omitted' }],
    })),
    presetChecks: [{ expectationId: 'e1', status: 'mismatch', actual: 'Private contractor default' }],
  };
  const presetExpectations = [{ id: 'e1', requestTypeId: '7', workTypeId: '12',
    fieldName: 'Internal routing', expected: 'Private employee default' }];
  return { cases, requestTypes, latestRun, presetExpectations,
    baseline: { at: '2026-11-23T09:00:00.000Z', id: 'run-1' }, projectKey: 'QA_DESK' };
}

test('a declared preset mismatch holds even while every case passes', () => {
  const review = releaseReview(fixture());
  assert.equal(review.status, 'hold');
  assert.deepEqual(review.routes.map(({ status }) => status), ['hold', 'passed']);
  assert.equal(review.routes[0].passes, 1);
  assert.match(review.routes[0].formUrl, /request-type\/7\/request-form$/);
});

test('edited or failed suite evidence is incomplete and never represented as current Jira state', () => {
  const input = fixture();
  input.latestRun.isCurrent = false;
  const review = releaseReview(input);
  assert.equal(review.status, 'incomplete');
  assert.deepEqual(review.routes.map(({ status }) => status), ['incomplete', 'incomplete']);
  assert.match(releaseHandoff(review), /Checked at: 2026-12-04/);
  assert.doesNotMatch(releaseHandoff(review), /currently safe|Current ·/i);
  assert.match(releaseHandoff(review), /Rerun after changes/);
});

test('unreported preset, changed mapping or uncovered request type all prevent a complete decision', () => {
  const input = fixture();
  input.latestRun.presetChecks[0].status = 'unverified';
  assert.equal(releaseReview(input).status, 'incomplete');
  input.latestRun.presetChecks[0].status = 'matched';
  assert.equal(releaseReview(input).status, 'passed');
  input.requestTypes[0].workTypeId = '13';
  input.requestTypes.push({ id: '9', name: 'Uncovered', workTypeId: '12' });
  assert.deepEqual(releaseReview(input).routes.map(({ status }) => status), ['incomplete', 'passed', 'incomplete']);
});

test('redacted handoff omits user-supplied and Jira setting data, internal alternative still omits answers', () => {
  const review = releaseReview(fixture());
  const publicText = releaseHandoff(review);
  assert.doesNotMatch(publicText, /private name|private .*default|internal routing|QA_DESK|synthetic answer|raw diagnostics omitted/i);
  assert.match(publicText, /run-2[\s\S]*run-1[\s\S]*Route 1: Hold rollout/);
  const siteOrigin = 'https://fixture-desk.atlassian.net';
  const internal = releaseHandoff(review, { includeInternalDetails: true, siteOrigin });
  assert.match(internal, /Private employee default; observed Private contractor default/);
  assert.ok(internal.includes(siteOrigin + '/jira/servicedesk/projects/QA_DESK/settings/request-types/request-type/7/request-form'));
  assert.doesNotMatch(internal, /synthetic answer|raw diagnostics omitted/i);
  assert.doesNotMatch(releaseHandoff(review, { siteOrigin }), /fixture-desk|atlassian\.net|QA_DESK/i);
  assert.match(publicText, /rehearsal samples, not live customer traffic/);
});

test('keeps explicitly tracked routes in the decision even after Jira no longer returns them', () => {
  const input = fixture();
  input.requestTypes.pop();
  input.cases.pop();
  input.latestRun.results.pop();
  input.presetExpectations = [];
  input.latestRun.presetChecks = [];
  input.trackedRequestTypes = [
    { id: '7', name: 'Old name for the already listed route' },
    { id: '8', name: 'Contractor QA expected in scope' },
  ];
  const review = releaseReview(input);
  assert.equal(review.status, 'incomplete');
  assert.deepEqual(review.totals, { hold: 0, incomplete: 1, passed: 1 });
  assert.deepEqual(review.routes.map(({ id, name, status, available, tracked }) => [id, name, status, available, tracked]), [
    ['7', 'Employee private name', 'passed', true, true],
    ['8', 'Contractor QA expected in scope', 'incomplete', false, true],
  ]);
  assert.match(releaseHandoff(review), /Route 2: Checks incomplete[\s\S]*Tracked request type not returned by Jira/);
  assert.doesNotMatch(releaseHandoff(review), /Contractor QA expected in scope|request type 8/);
  assert.match(releaseHandoff(review, { includeInternalDetails: true }), /Contractor QA expected in scope \(request type 8\): Checks incomplete/);
});

test('a previous Hold is explicitly historical in copied evidence, never reactivated or counted', () => {
  const input = fixture();
  input.latestRun.isCurrent = false;
  const review = releaseReview(input);
  assert.equal(review.historical, true);
  assert.equal(review.previousHold, true);
  for (const includeInternalDetails of [false, true]) {
    const copy = releaseHandoff(review, { includeInternalDetails });
    assert.match(copy, /Decision: Checks incomplete/);
    assert.match(copy, /Historical evidence only\. This run no longer verifies the saved suite/);
    assert.match(copy, /previous run recorded a Hold; it is not included in the counts below/);
    assert.match(copy, /Routes: 0 hold, 0 saved checks passed, 2 incomplete/);
    assert.doesNotMatch(copy, /Private contractor default|Decision: Hold rollout/);
  }
  input.latestRun.presetChecks[0].status = 'matched';
  assert.doesNotMatch(releaseHandoff(releaseReview(input)), /previous run recorded a Hold/);
});

test('internal handoff has bounded validation labels, never raw diagnostics or any labels in redacted copy', () => {
  const input = fixture();
  input.latestRun.results[1].verdict = 'fail';
  input.latestRun.results[1].expected = { outcome: 'invalid', location: { kind: 'question', id: 'q1' } };
  input.latestRun.results[1].expectedLabel = 'Approval reason';
  input.latestRun.results[1].outcome = 'invalid';
  input.latestRun.results[1].errors = [
    { kind: 'field', id: 'region', label: 'Internal region', message: 'private diagnostic body' },
    { kind: 'request', label: 'Unsafe raw validation reason label', message: 'hidden body' },
  ];
  const review = releaseReview(input);
  assert.match(releaseHandoff(review, { includeInternalDetails: true }), /work type 12[\s\S]*intended Reject at Approval reason; Jira Rejected the request at Internal region/);
  assert.doesNotMatch(releaseHandoff(review, { includeInternalDetails: true }), /private diagnostic body|Unsafe raw validation reason label|hidden body/);
  assert.doesNotMatch(releaseHandoff(review), /Internal region|Approval reason/);
});


test('legacy result does not prove inventory coverage but retains explicit Holds and pinned history', () => {
  const input = fixture();
  delete input.latestRun.requestTypeInventoryComplete;
  const disputed = releaseReview(input);
  assert.equal(disputed.status, 'hold');
  assert.equal(disputed.totals.hold, 1);
  assert.equal(disputed.baselineId, 'run-1');
  assert.match(releaseHandoff(disputed), /Older saved run lacks a complete request type inventory/);
  assert.match(releaseHandoff(disputed), /^Decision: Hold rollout/m);
  input.latestRun.presetChecks[0].status = 'matched';
  const greenCases = releaseReview(input);
  assert.equal(greenCases.status, 'incomplete');
  assert.equal(greenCases.totals.passed, 2);
  assert.equal(greenCases.baselineId, 'run-1');
  assert.match(releaseHandoff(greenCases), /^Decision: Checks incomplete/m);
});


test('portable internal repair links require the current Jira origin and the exact generated repair route', () => {
  const review = releaseReview(fixture());
  const siteOrigin = 'https://fixture-desk.atlassian.net';
  const opts = { includeInternalDetails: true, siteOrigin };
  const route = review.routes[0];
  const otherRepair = '/plugins/servlet/project-config/QA_DESK/summary';
  route.schemeUrl = otherRepair;
  assert.ok(releaseHandoff(review, opts).includes(siteOrigin + otherRepair));
  for (const unavailableOrigin of [undefined, '', 'https://tenant.invalid', 'https://fixture-desk.atlassian.net/jira',
    'https://fixture-desk.atlassian.net?variant=1', 'https://fixture-desk.atlassian.net#fragment']) {
    const text = releaseHandoff(review, { ...opts, siteOrigin: unavailableOrigin });
    assert.match(text, /Verified Jira links unavailable/);
    assert.doesNotMatch(text, /Request form:|Shared field settings:|https?:/);
  }
  route.formUrl = 'https://different-fixture.atlassian.net' + route.formUrl;
  route.schemeUrl = '/plugins/servlet/project-config/OTHER_DESK/summary';
  const untrustedRoutes = releaseHandoff(review, opts);
  assert.doesNotMatch(untrustedRoutes, /Request form:|Shared field settings:|OTHER_DESK|different-fixture/);
  assert.doesNotMatch(releaseHandoff(review, { siteOrigin }), /fixture-desk|atlassian\.net|QA_DESK/);
});
