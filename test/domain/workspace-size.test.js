import assert from 'node:assert/strict';
import test from 'node:test';
import { kvs } from '@forge/kvs';
import { hasRoomForPresetFields, rememberPreviousRun, writeWorkspace } from '../../src/backend/workspace.js';

function casesOfSize(kilobytes) {
  return [{ values: { summary: 'x'.repeat(kilobytes * 1024) } }];
}

test('reserves enough workspace space for both replay runs before accepting case growth', async (context) => {
  const writes = [];
  context.mock.method(kvs, 'entity', () => ({
    get: async () => undefined,
    set: async (key, record) => writes.push({ key, record }),
  }));

  await assert.rejects(
    writeWorkspace('1', 0, { cases: casesOfSize(150) }),
    /150\.1 KiB, above the 140\.5 KiB combined limit.*Shorten long synthetic answers, remove a saved case/,
  );
  assert.equal(writes.length, 0);

  const run = { results: [], payload: 'x'.repeat(38 * 1024) };
  await writeWorkspace('1', 0, { cases: casesOfSize(140), baseline: run, latestRun: run });
  assert.equal(writes.length, 1);
});

test('reserves room for two full runs as a suite grows beyond the original 12 cases', async (context) => {
  const records = [];
  context.mock.method(kvs, 'entity', () => ({
    get: async () => undefined,
    set: async (key, record) => records.push(record),
  }));
  const cases = Array.from({ length: 23 }, () => ({ values: { summary: 'Synthetic request' } }));
  const expanded = { cases: [...cases, ...casesOfSize(60)] };
  assert.equal(hasRoomForPresetFields(expanded), true);
  const run = { results: [], payload: 'x'.repeat(77 * 1024) };
  await writeWorkspace('1', 0, { ...expanded, baseline: run, latestRun: run });
  assert.equal(records.length, 1);

  const oversized = { cases: [...cases, ...casesOfSize(66)] };
  assert.equal(hasRoomForPresetFields(oversized), false);
  await assert.rejects(writeWorkspace('1', 0, oversized), /above the 65\.5 KiB combined limit/);
});

test('counts tracked types against the same reservation and still permits a legacy suite to shrink', async (context) => {
  const cases = casesOfSize(140);
  const trackedRequestTypes = Array.from({ length: 20 }, (_, index) => ({
    id: String(index + 1), name: `Tracked request type ${index + 1}`,
  }));
  const state = { cases, trackedRequestTypes };
  context.mock.method(kvs, 'entity', () => ({ get: async () => undefined }));

  assert.equal(hasRoomForPresetFields({ cases }), true);
  assert.equal(hasRoomForPresetFields(state), false);
  await assert.rejects(writeWorkspace('1', 0, state), /tracked request types would use.*leave room for replay results/);

  context.mock.method(kvs, 'entity', () => ({ get: async () => ({ revision: 1, state }) }));
  let record;
  context.mock.method(kvs, 'transact', () => ({
    set: (key, next) => {
      record = next;
      return { execute: async () => {} };
    },
  }));
  const reduced = { cases, trackedRequestTypes: trackedRequestTypes.slice(0, -1) };
  assert.equal(hasRoomForPresetFields(reduced), false);
  await writeWorkspace('1', 1, reduced);
  assert.deepEqual(record.state, reduced);
  assert.equal(record.revision, 2);
});

test('allows a saved workspace already above the case budget to shrink', async (context) => {
  const previous = { revision: 1, state: { cases: casesOfSize(152) } };
  let record;
  context.mock.method(kvs, 'entity', () => ({ get: async () => previous }));
  context.mock.method(kvs, 'transact', () => ({
    set: (key, next) => {
      record = next;
      return { execute: async () => {} };
    },
  }));

  await writeWorkspace('1', 1, { cases: casesOfSize(150) });
  assert.equal(record.revision, 2);
  assert.equal(record.state.cases[0].values.summary.length, 150 * 1024);
});


test('charges declared presets against aggregate reservations and enforces the final 232 KiB serialized ceiling', async (context) => {
  const writes = [];
  context.mock.method(kvs, 'entity', () => ({
    get: async () => undefined,
    set: async (_key, record) => writes.push(record),
  }));
  const cases = casesOfSize(140);
  const presetExpectations = [{ requestTypeId: '7', fieldName: 'Routing classification', expected: 'Synthetic option' }];
  assert.equal(hasRoomForPresetFields({ cases }), true);
  assert.equal(hasRoomForPresetFields({ cases, presetExpectations }), false);
  await assert.rejects(writeWorkspace('1', 0, { cases, presetExpectations }), /combined limit/);
  assert.equal(writes.length, 0);
  // These mocked histories exercise the final serialized boundary independently of the suite reservation.
  const exact = { cases: [], recentRuns: [{ details: '' }] };
  const overhead = Buffer.byteLength(JSON.stringify({ revision: 1, state: exact }));
  exact.recentRuns[0].details = 'x'.repeat(232 * 1024 - overhead);
  await writeWorkspace('1', 0, exact);
  assert.equal(Buffer.byteLength(JSON.stringify(writes[0])), 232 * 1024);
  exact.recentRuns[0].details += 'x';
  await assert.rejects(writeWorkspace('1', 0, exact), /workspace would use .*above the 232 KiB limit/);
  assert.equal(writes.length, 1);
});


test('keeps old history intact and adds only bounded evidence metadata to new summaries', () => {
  const legacy = {
    id: 'legacy', at: '2026-12-01T00:00:00Z',
    summary: { passed: 1, failed: 0, errors: 0, total: 1 }, issues: [],
  };
  const original = structuredClone(legacy);
  const latestRun = {
    id: 'current', at: '2026-12-02T00:00:00Z', summary: { passed: 2, failed: 1, errors: 0, total: 3 },
    requestTypeWorkTypes: { '2': '42' },
    results: [
      { name: 'Case that passed', requestTypeId: '1', outcome: 'valid', verdict: 'pass', errors: [] },
      { name: 'Exact target with incomplete rejection details', requestTypeId: '1', outcome: 'invalid', verdict: 'pass', change: 'comparison-unavailable',
        expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } }, rejectionLocations: null, errors: [] },
      { name: 'Confirmed mismatch', requestTypeId: '2', outcome: 'invalid', verdict: 'fail', errors: [{ label: 'Named question' }] },
    ],
    presetChecks: [{ expectationId: 'fake', status: 'mismatch' }],
  };
  const [next, kept] = rememberPreviousRun({ latestRun, recentRuns: [legacy] });
  assert.deepEqual(legacy, original);
  assert.deepEqual(kept, original);
  const { unverifiedRejectionPasses, comparisonUnavailable, inventoryUnverified, workTypeEvidence, ...olderShape } = next;
  assert.equal(unverifiedRejectionPasses, 1);
  assert.deepEqual(workTypeEvidence, { unconfirmed: 2, additionallyInconclusivePasses: 1 });
  assert.equal(comparisonUnavailable, true);
  assert.equal(inventoryUnverified, true);
  assert.equal(olderShape.presetStatus, 'mismatch');
  assert.deepEqual(olderShape.issues, [{ name: 'Confirmed mismatch', label: 'Named question' }]);
  assert.deepEqual(olderShape.summary, latestRun.summary);
  assert.ok(Buffer.byteLength(JSON.stringify(next)) - Buffer.byteLength(JSON.stringify(olderShape)) <= 160);
});

test('retains a previously summarized run without inventing mapping evidence for it', () => {
  const summarized = {
    id: 'already-archived', at: '2026-12-01T00:00:00Z', issues: [], unverifiedRejectionPasses: 0,
    summary: { passed: 1, failed: 0, errors: 0, total: 1 },
  };
  const original = structuredClone(summarized);
  const latestRun = {
    id: 'old-detailed-run', at: '2026-12-02T00:00:00Z',
    summary: summarized.summary, requestTypeInventoryComplete: true,
    results: [{ name: 'Sample case', requestTypeId: '7', outcome: 'valid', verdict: 'pass', errors: [] }],
  };
  const [derived, retained] = rememberPreviousRun({ latestRun, recentRuns: [summarized] });
  assert.deepEqual(retained, original);
  assert.equal(Object.hasOwn(retained, 'workTypeEvidence'), false);
  assert.deepEqual(derived.workTypeEvidence, { unconfirmed: 1, additionallyInconclusivePasses: 1 });
  assert.deepEqual(derived.summary, original.summary);
});
