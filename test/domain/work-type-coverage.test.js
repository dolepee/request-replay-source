import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptanceStatus, fieldSettingsSummaryUrl, groupByWorkType, presetCheckForRun, replayPassEvidence, scopedPresets, selectedWorkType,
  sharedFieldFailures, workTypeOutcome,
} from '../../src/frontend/work-type-coverage.js';

test('groups available request types by work type without assuming a missing mapping', () => {
  const employee = { id: '23', workTypeId: '10001' };
  const contractor = { id: '24', workTypeId: '10001' };
  const uncovered = { id: '21', workTypeId: '10001' };
  const control = { id: '20', workTypeId: '10002' };
  const groups = groupByWorkType([employee, contractor, control, uncovered, { id: '25' }]);
  assert.deepEqual([...groups], [['10001', [employee, contractor, uncovered]], ['10002', [control]]]);
});

test('requires current conclusive acceptance results and excludes expected rejections', () => {
  const acceptance = { id: 'a', requestTypeId: '23', version: 'v1', expected: { outcome: 'pass' } };
  const rejection = { id: 'b', requestTypeId: '24', version: 'v1', expected: { outcome: 'fail' } };
  const cases = [acceptance, rejection];
  const run = { caseVersions: { a: 'v1', b: 'v1' } };
  const results = new Map([
    ['a', { requestTypeId: '23', verdict: 'pass' }],
    ['b', { requestTypeId: '24', verdict: 'pass' }],
  ]);
  assert.equal(acceptanceStatus('21', cases, run, results), 'no-case');
  assert.equal(acceptanceStatus('24', cases, run, results), 'no-case');
  assert.equal(acceptanceStatus('23', cases, run, results), 'passed');
  const staleRun = { ...run, isCurrent: false };
  const status = acceptanceStatus('23', cases, staleRun, results);
  assert.equal(status, 'needs-run');
  assert.equal(workTypeOutcome([{ id: '23', status }], cases, staleRun, results, []).status, 'incomplete');
  assert.equal(acceptanceStatus('23', [{ ...acceptance, version: 'v2' }], run, results), 'needs-run');
  results.set('a', { requestTypeId: '24', verdict: 'pass' });
  assert.equal(acceptanceStatus('23', cases, run, results), 'needs-run');
  results.set('a', { requestTypeId: '23', verdict: 'error' });
  assert.equal(acceptanceStatus('23', cases, run, results), 'inconclusive');
  results.set('a', { requestTypeId: '23', verdict: 'fail' });
  assert.equal(acceptanceStatus('23', cases, run, results), 'failed');
});

test('invalidates the selection if the request type is removed or remapped', () => {
  const selection = { requestTypeId: '23', workTypeId: '10001' };
  assert.equal(selectedWorkType(selection, [{ id: '23', workTypeId: '10001' }]), '10001');
  assert.equal(selectedWorkType(selection, [{ id: '23', workTypeId: '10002' }]), undefined);
  assert.equal(selectedWorkType(selection, [{ id: '23' }]), undefined);
  assert.equal(selectedWorkType(selection, [{ id: '24', workTypeId: '10001' }]), undefined);
});

test('gives one decision across acceptance, saved rejection cases and hidden preset checks', () => {
  const coverage = [{ id: '23', status: 'passed' }, { id: '24', status: 'passed' }];
  const cases = [{ id: 'rejected', requestTypeId: '24', version: 1 }];
  const run = { caseVersions: { rejected: 1 }, requestTypeInventoryComplete: true };
  const result = { requestTypeId: '24', verdict: 'fail' };
  const results = new Map([['rejected', result]]);
  const outcome = (status) => workTypeOutcome(coverage, cases, run, results, [{ check: { status } }]);
  assert.deepEqual(outcome('matched'), {
    status: 'hold', failed: [{ testCase: cases[0], result }], missingComparison: false, incompleteRejection: false, inventoryUnverified: false,
  });
  result.verdict = 'pass';
  assert.equal(outcome('mismatch').status, 'hold');
  assert.equal(outcome('unverified').status, 'incomplete');
  assert.equal(outcome('needs-run').status, 'incomplete');
  assert.equal(outcome('matched').status, 'passed');
  result.change = 'comparison-unavailable';
  assert.equal(outcome('matched').status, 'incomplete');
  assert.equal(outcome('matched').missingComparison, true);
  cases[0].version = 2;
  assert.equal(outcome('matched').status, 'incomplete');
});

test('never reuses a result for an edited or remapped preset expectation', () => {
  const expectation = { id: 'current', requestTypeId: '23', workTypeId: '10001' };
  const types = [{ id: '23', workTypeId: '10001' }];
  const approved = { expectationId: 'current', status: 'matched' };
  assert.deepEqual(presetCheckForRun(expectation, { presetCheck: approved }, types), approved);
  assert.deepEqual(presetCheckForRun(expectation, { presetCheck: approved, isCurrent: false }, types), { status: 'needs-run' });
  assert.deepEqual(presetCheckForRun({ ...expectation, id: 'edited' }, { presetCheck: approved }, types), { status: 'needs-run' });
  assert.deepEqual(presetCheckForRun(expectation, { presetCheck: approved }, [{ id: '23', workTypeId: '10002' }]), { status: 'unverified', reason: 'preset-route-unconfirmed' });
  const moved = [{ id: '23', workTypeId: '10002' }];
  for (const scope of ['10001', '10002']) {
    assert.deepEqual(presetCheckForRun(expectation, { presetCheck: approved }, moved, scope), { status: 'unverified', reason: 'preset-route-unconfirmed' });
  }
  assert.equal(presetCheckForRun(expectation, { presetCheck: approved }, moved, '10003'), null);
});

test('suggests the space field scheme for the same Jira field across distinct request types on the verified work type', () => {
  const types = [{ id: '1', workTypeId: '10' }, { id: '2', workTypeId: '10' }, { id: '3', workTypeId: '11' }];
  const run = { requestTypeWorkTypes: { '1': '10', '2': '10', '3': '11' } };
  const failure = (caseId, requestTypeId, requestTypeName) => ({
    caseId, requestTypeId, requestTypeName, verdict: 'fail', outcome: 'invalid', expected: { outcome: 'valid' },
    errors: [{ kind: 'field', id: 'description', label: 'Description' }],
  });
  const employee = failure('a', '1', 'Employee');
  const contractor = failure('b', '2', 'Contractor');
  const findings = sharedFieldFailures([employee, contractor, failure('c', '3', 'Control')], types, run);
  assert.deepEqual(findings, [{
    id: 'description', label: 'Description', workTypeId: '10', requestTypes: new Map([['1', 'Employee'], ['2', 'Contractor']]),
  }]);
  assert.deepEqual(sharedFieldFailures([employee, { ...employee, caseId: 'c' }], types, run), []);
  assert.deepEqual(sharedFieldFailures([employee, contractor], types, { requestTypeWorkTypes: {} }), []);
  assert.deepEqual(sharedFieldFailures([employee, contractor], types, {
    ...run, presetChanges: { b: { id: 'description' } },
  }), []);
  assert.equal(fieldSettingsSummaryUrl('RRDISC'), '/plugins/servlet/project-config/RRDISC/summary');
  assert.equal(fieldSettingsSummaryUrl('../other'), null);
});

test('a mismatch wins over another matched or unverified route only in the affected work type', () => {
  const types = [{ id: '6', workTypeId: '1' }, { id: '7', workTypeId: '1' }, { id: '8', workTypeId: '2' }];
  const presets = types.map(({ id, workTypeId }) => ({ id, requestTypeId: id, workTypeId }));
  const checks = ['matched', 'mismatch', 'matched'].map((status, i) => ({ expectationId: presets[i].id, status }));
  const decision = (scope) => workTypeOutcome([], [], { requestTypeInventoryComplete: true }, new Map(),
    scopedPresets(presets, { presetChecks: checks }, types, scope)).status;
  assert.equal(decision('1'), 'hold');
  assert.equal(decision('2'), 'passed');
  checks[0].status = 'unverified';
  assert.equal(decision('1'), 'hold');
  checks[1].status = 'matched';
  assert.equal(decision('1'), 'incomplete');
});

test('a shared work type cannot pass without a confirmed route inventory, but known Holds remain visible', () => {
  const cases = [{ id: 'employee', requestTypeId: '23', version: 1, expected: { outcome: 'pass' } }];
  const route = { id: '23', workTypeId: '10001' };
  const run = { isCurrent: true, caseVersions: { employee: 1 }, requestTypeWorkTypes: { 23: '10001' } };
  const result = { requestTypeId: '23', verdict: 'pass' };
  const results = new Map([['employee', result]]);
  const check = (latestRun, presetStatus = 'matched') => workTypeOutcome(
    [{ ...route, status: acceptanceStatus(route.id, cases, latestRun, results) }],
    cases, latestRun, results, [{ check: { status: presetStatus } }],
  );
  for (const snapshot of [run, { ...run, requestTypeInventoryComplete: false }]) {
    assert.equal(acceptanceStatus(route.id, cases, snapshot, results), 'passed');
    assert.equal(check(snapshot).status, 'incomplete');
    assert.equal(check(snapshot).inventoryUnverified, true);
    assert.equal(check(snapshot, 'mismatch').status, 'hold');
    result.verdict = 'fail';
    assert.equal(check(snapshot).status, 'hold');
    result.verdict = 'pass';
  }
  const complete = { ...run, requestTypeInventoryComplete: true };
  assert.equal(check(complete).status, 'passed');
  assert.equal(check(complete).inventoryUnverified, false);
  assert.equal(check({ ...complete, isCurrent: false }).status, 'incomplete');
});

test('latest verified pass counts exclude unconfirmed work type, without double-counting or weakening known failures', () => {
  const typeA = { id: '10', workTypeId: '10001' };
  const typeB = { id: '20', workTypeId: '10002' };
  const results = [
    { requestTypeId: typeA.id, verdict: 'pass', change: 'recovery' },
    { requestTypeId: typeB.id, verdict: 'pass', outcome: 'invalid',
      expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } }, rejectionLocations: null },
    { requestTypeId: typeB.id, verdict: 'fail' },
    { requestTypeId: typeA.id, verdict: 'pass' },
  ];
  const run = { requestTypeWorkTypes: { [typeA.id]: typeA.workTypeId }, results };
  const incomplete = replayPassEvidence(run, [typeA, typeB]);
  assert.equal(incomplete.anyMappingUnverified, true);
  assert.equal(incomplete.unverifiedPasses, 1);
  assert.deepEqual(results.map(incomplete.passUnverified), [false, true, false, false]);
  assert.deepEqual(results.map(incomplete.mappingUnverified), [false, true, true, false]);
  const driftedAfterRun = replayPassEvidence(run, [{ ...typeA, workTypeId: '12345' }, typeB]);
  assert.equal(driftedAfterRun.unverifiedPasses, 3);
  assert.equal(replayPassEvidence(run).unverifiedPasses, 1);
  const fresh = replayPassEvidence({ ...run, requestTypeWorkTypes: { '10': '10001', '20': '10002' } }, [typeA, typeB]);
  assert.equal(fresh.anyMappingUnverified, false);
  assert.equal(fresh.unverifiedPasses, 1); // exact rejection still has its own evidence requirement
});
