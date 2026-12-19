import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPayload, MAX_CASES, MAX_RESULT_BYTES, normalizeCase, runSuite } from '../../src/domain/replay.js';

const hardwareType = {
  id: '6',
  name: 'Request new hardware',
  fields: [{ id: 'summary', label: 'Summary' }, { id: 'description', label: 'Description' }],
  questions: [{ id: '1', label: 'Asset tag' }],
};

const accessType = {
  id: '7',
  name: 'Request system access',
  fields: [{ id: 'summary', label: 'Summary' }],
  questions: [],
};

const accepted = { status: 200, body: { valid: true } };
const invalidTag = {
  status: 400,
  body: {
    valid: false,
    formErrors: [{
      status: 422,
      detail: 'Response does not match required pattern',
      context: [{ type: 'issue', id: 'unknown' }, { type: 'question', id: '1' }],
    }],
  },
};

function hardwareCase(overrides = {}) {
  return normalizeCase({
    id: 'hardware',
    name: 'Replace laptop',
    requestTypeId: '6',
    fieldValues: { summary: 'Laptop request', description: 'Replacement for a demo user' },
    formAnswers: { 1: { text: 'OLD-123' } },
    expected: { outcome: 'valid' },
    ...overrides,
  }, hardwareType);
}

function accessCase(overrides = {}) {
  return normalizeCase({
    id: 'access',
    name: 'Access for new staff',
    requestTypeId: '7',
    fieldValues: { summary: 'Add access for a demo user' },
    expected: { outcome: 'valid' },
    ...overrides,
  }, accessType);
}

test('replays saved cases from two request types and shows regression and recovery', async () => {
  const cases = [hardwareCase(), accessCase()];
  const validate = async (payload) => {
    assert.equal(payload.serviceDeskId, '1');
    return payload.requestTypeId === '6' ? invalidTag : accepted;
  };

  const first = await runSuite({ cases, serviceDeskId: '1', validate: async () => accepted });
  const afterChange = await runSuite({ cases, serviceDeskId: '1', validate, baseline: first.results });

  assert.deepEqual(afterChange.summary, { total: 2, passed: 1, failed: 1, errors: 0, regressions: 1, recoveries: 0 });
  assert.deepEqual(afterChange.results.map((item) => item.change), ['regression', 'unchanged']);
  assert.deepEqual(afterChange.results[0].errors, [{
    kind: 'question', id: '1', label: 'Asset tag', message: 'Response does not match required pattern',
  }]);

  const restored = await runSuite({
    cases,
    serviceDeskId: '1',
    validate: async () => accepted,
    baseline: first.results,
    previous: afterChange.results,
  });
  assert.deepEqual(restored.results.map((item) => item.change), ['recovery', 'unchanged']);
});

test('sends the saved request payload and an empty answer map for missing-answer cases', () => {
  assert.deepEqual(buildPayload('1', hardwareCase()), {
    serviceDeskId: '1',
    requestTypeId: '6',
    requestFieldValues: { summary: 'Laptop request', description: 'Replacement for a demo user' },
    isAdfRequest: false,
    form: { answers: { 1: { text: 'OLD-123' } } },
  });
  assert.deepEqual(buildPayload('1', hardwareCase({ formAnswers: {} })).form, { answers: {} });
  assert.equal(Object.hasOwn(buildPayload('1', accessCase()), 'form'), false);
});

test('checks the expected rejection location and displays the request field label', async () => {
  const wrongField = { status: 400, body: { valid: false, fieldErrors: [{ field: 'description', message: 'Provide a description.' }] } };
  const negative = hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } } });
  const correct = await runSuite({ cases: [negative], serviceDeskId: '1', validate: async () => invalidTag });
  const wrong = await runSuite({ cases: [negative], serviceDeskId: '1', validate: async () => wrongField, baseline: correct.results });

  assert.equal(correct.results[0].verdict, 'pass');
  assert.equal(wrong.results[0].verdict, 'fail');
  assert.equal(wrong.results[0].change, 'regression');
  assert.equal(wrong.results[0].errors[0].label, 'Description');
});

test('an exact rejection regresses when Jira reports an additional field and recovers after it is fixed', async () => {
  const summary = { field: 'summary', message: 'Provide a summary.' };
  const description = { field: 'description', message: 'Provide a description.' };
  const negative = hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'field', id: 'summary' } } });
  const validate = (fieldErrors) => async () => ({ status: 400, body: { valid: false, fieldErrors } });
  const options = { cases: [negative], serviceDeskId: '1' };
  const before = await runSuite({ ...options, validate: validate([summary]) });

  // Jira may report the unexpected field below the displayed diagnostic limit.
  const changed = await runSuite({
    ...options, baseline: before.results, validate: validate([summary, summary, summary, summary, description]),
  });
  assert.equal(changed.summary.passed, 0);
  assert.equal(changed.summary.regressions, 1);
  assert.equal(changed.results[0].additionalRejection, true);
  assert.deepEqual(changed.results[0].errors[0], {
    kind: 'field', id: 'description', label: 'Description', message: 'Provide a description.',
  });

  const interrupted = await runSuite({
    ...options, baseline: before.results, previous: changed.results, validate: async () => ({ status: 503 }),
  });
  const restored = await runSuite({
    ...options, baseline: before.results, previous: interrupted.results, validate: validate([summary]),
  });
  assert.equal(restored.results[0].change, 'recovery');
  assert.equal(restored.results[0].verdict, 'pass');
});

test('only newly reported named locations regress an exact negative case against its pinned baseline', async () => {
  const negative = hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } } });
  const broad = hardwareCase({ id: 'broad', expected: { outcome: 'invalid' } });
  const cases = [negative, broad];
  const serviceDeskId = '1';
  const summary = { field: 'summary', message: 'Provide a summary.' };
  const response = (fieldErrors, errorMessages = []) => ({
    ...invalidTag, body: { ...invalidTag.body, fieldErrors, errorMessages },
  });
  const before = await runSuite({ cases, serviceDeskId, validate: async () => response([summary]) });
  const unchanged = await runSuite({
    cases, serviceDeskId, baseline: before.results,
    validate: async () => response([{ ...summary, message: 'Summary is required.' }], ['General Jira message']),
  });
  assert.deepEqual(unchanged.results.map(({ change }) => change), ['unchanged', 'unchanged']);

  const changed = await runSuite({
    cases, serviceDeskId, baseline: before.results,
    validate: async () => response([summary, { field: 'description', message: 'Provide a description.' }]),
  });
  assert.deepEqual(changed.results.map(({ change }) => change), ['regression', 'unchanged']);
  assert.equal(changed.results[0].errors[0].label, 'Description');
});

test('a multi-question form context does not establish targeted rejection or a change in rejection locations', async () => {
  const testCase = normalizeCase({
    id: 'form', name: 'Invalid tag', requestTypeId: '6', expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } },
  }, { ...hardwareType, questions: [...hardwareType.questions, { id: '2', label: 'Delivery note' }] });
  const options = { cases: [testCase], serviceDeskId: '1' };
  const before = await runSuite({ ...options, validate: async () => invalidTag });
  const original = invalidTag.body.formErrors[0];
  const grouped = {
    ...invalidTag, body: { ...invalidTag.body, formErrors: [{
      ...original, context: [...original.context, { type: 'question', id: 2 }],
    }] },
  };
  const ambiguous = await runSuite({ ...options, baseline: before.results, validate: async () => grouped });
  assert.equal(ambiguous.results[0].verdict, 'error');
  assert.equal(ambiguous.results[0].change, 'inconclusive');
  assert.ok(ambiguous.results[0].errors.every(({ id }) => id === null));
  assert.match(ambiguous.results[0].errors[0].message, /did not confirm rejection at the saved question/);

  const alongside = {
    ...grouped, body: { ...grouped.body, formErrors: [original, ...grouped.body.formErrors] },
  };
  const partial = await runSuite({ ...options, baseline: before.results, validate: async () => alongside });
  assert.equal(partial.results[0].verdict, 'pass');
  assert.equal(partial.results[0].change, 'comparison-unavailable');
  assert.equal(partial.results[0].rejectionLocations, null);
  assert.ok(partial.results[0].errors.every(({ id }) => id !== '2'));

  const separate = {
    ...grouped, body: { ...grouped.body, formErrors: [original, {
      detail: 'Provide a delivery note.', context: [{ type: 'question', id: '2' }],
    }] },
  };
  const changed = await runSuite({ ...options, baseline: before.results, validate: async () => separate });
  assert.equal(changed.results[0].change, 'regression');
  assert.equal(changed.results[0].errors[0].label, 'Delivery note');
  assert.deepEqual(changed.results[0].rejectionLocations, ['question:1', 'question:2']);
});

test('old or oversized rejection evidence is visibly incomparable and a new passing run captures evidence', async () => {
  const negative = hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'question', id: '1' } } });
  const options = { cases: [negative], serviceDeskId: '1', validate: async () => invalidTag };
  const before = await runSuite(options);
  const { rejectionLocations, ...legacy } = before.results[0];
  const legacyReplay = await runSuite({ ...options, baseline: [legacy] });
  assert.equal(legacyReplay.results[0].change, 'comparison-unavailable');
  assert.equal(legacyReplay.results[0].verdict, 'pass');
  assert.deepEqual(legacyReplay.results[0].rejectionLocations, rejectionLocations);

  const oversized = await runSuite({
    ...options, validate: async () => ({
      ...invalidTag, body: { ...invalidTag.body, fieldErrors: Array.from({ length: 80 }, (_, index) => ({
        field: `customfield_${index}`, message: 'Provide a value.',
      })) },
    }),
  });
  assert.equal(oversized.results[0].rejectionLocations, null);
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.results[0])) <= MAX_RESULT_BYTES);
  const incomplete = await runSuite({ ...options, baseline: oversized.results });
  assert.equal(incomplete.results[0].change, 'comparison-unavailable');
});

test('operational failures never pass an expected-invalid case or create a false regression', async () => {
  const cases = [hardwareCase({ expected: { outcome: 'invalid' } }), accessCase()];
  const baseline = await runSuite({ cases, serviceDeskId: '1', validate: async (_, testCase) => testCase.id === 'hardware' ? invalidTag : accepted });
  const failed = await runSuite({ cases, serviceDeskId: '1', baseline: baseline.results, validate: async (_, testCase) => {
    if (testCase.id === 'hardware') return { status: 403, body: { valid: false, message: 'Permission denied.' } };
    throw new Error('Request timed out.');
  } });

  assert.equal(failed.summary.errors, 2);
  assert.equal(failed.summary.regressions, 0);
  assert.deepEqual(failed.results.map((item) => item.change), ['inconclusive', 'inconclusive']);
  assert.equal(failed.results[1].errors[0].message, 'Request timed out.');
});

test('reports recovery after operational errors interrupt a known regression', async () => {
  const cases = [hardwareCase()];
  const first = await runSuite({ cases, serviceDeskId: '1', validate: async () => accepted });
  const baseline = first.results;
  const regression = await runSuite({ cases, serviceDeskId: '1', baseline, validate: async () => invalidTag });
  const unavailable = await runSuite({
    cases,
    serviceDeskId: '1',
    baseline,
    previous: regression.results,
    validate: async () => ({ status: 503 }),
  });
  const timedOut = await runSuite({
    cases,
    serviceDeskId: '1',
    baseline,
    previous: unavailable.results,
    validate: async () => { throw new Error('Request timed out.'); },
  });
  const restored = await runSuite({
    cases, serviceDeskId: '1', baseline, previous: timedOut.results, validate: async () => accepted,
  });
  const repeated = await runSuite({
    cases, serviceDeskId: '1', baseline, previous: restored.results, validate: async () => accepted,
  });

  assert.equal(regression.results[0].change, 'regression');
  assert.equal(unavailable.results[0].change, 'inconclusive');
  assert.equal(timedOut.results[0].change, 'inconclusive');
  assert.equal(restored.results[0].change, 'recovery');
  assert.equal(repeated.results[0].change, 'unchanged');
});

test('uses the previous conclusive pass to detect a regression without a pinned baseline', async () => {
  const cases = [hardwareCase()];
  const first = await runSuite({ cases, serviceDeskId: '1', validate: async () => accepted });
  const unavailable = await runSuite({
    cases, serviceDeskId: '1', previous: first.results, validate: async () => ({ status: 503 }),
  });
  for (const { results } of [first, unavailable]) {
    const regressed = await runSuite({
      cases, serviceDeskId: '1', previous: results, validate: async () => invalidTag,
    });
    assert.equal(regressed.results[0].change, 'regression');
    assert.equal(regressed.summary.regressions, 1);
  }

  const changedCase = hardwareCase({ formAnswers: { 1: { text: 'NEW-123' } } });
  const changed = await runSuite({
    cases: [changedCase], serviceDeskId: '1', previous: first.results, validate: async () => invalidTag,
  });
  assert.equal(changed.summary.regressions, 0);
});

test('keeps the configuration failure first and retains Jira diagnostics for an inconclusive run', async () => {
  const expected = { outcome: 'invalid', location: { kind: 'question', id: '1' } };
  const result = await runSuite({
    cases: [hardwareCase({ expected })],
    serviceDeskId: '1',
    validate: async () => invalidTag,
    confirmRequestTypes: async () => new Map([['6', 'Jira could not confirm that the request fields stayed the same.']]),
  });

  assert.equal(result.results[0].verdict, 'error');
  assert.equal(result.results[0].change, 'inconclusive');
  assert.deepEqual(result.results[0].errors.map(({ label }) => label), ['Configuration check', 'Asset tag']);
});

test('distinguishes case edits from request regressions while preserving a rename comparison', async () => {
  const cases = [hardwareCase()];
  const first = await runSuite({ cases, serviceDeskId: '1', validate: async () => accepted });
  const renamed = hardwareCase({ name: 'Replacement laptop', fieldValues: { description: 'Replacement for a demo user', summary: 'Laptop request' } });
  const edited = hardwareCase({ formAnswers: { 1: { text: 'DIFFERENT' } } });
  const renamedRun = await runSuite({ cases: [renamed], serviceDeskId: '1', validate: async () => invalidTag, baseline: first.results });
  const editedRun = await runSuite({ cases: [edited], serviceDeskId: '1', validate: async () => invalidTag, baseline: first.results });

  assert.equal(renamedRun.results[0].change, 'regression');
  assert.equal(editedRun.results[0].change, 'case-changed');
});

test('keeps form edits comparable and recognizes a re-saved case bound to a replaced form', async () => {
  const original = { ...hardwareCase(), formId: 'original-form' };
  const first = await runSuite({ cases: [original], serviceDeskId: '1', validate: async () => accepted });
  const cases = [{ ...original, questionLabels: { 1: 'Device tag' } }];
  const changedRule = await runSuite({ cases, serviceDeskId: '1', baseline: first.results, validate: async () => invalidTag });

  const replacement = [{ ...cases[0], formId: 'replacement-form' }];
  const replaced = await runSuite({
    cases: replacement, serviceDeskId: '1', baseline: first.results, validate: async () => invalidTag,
  });
  const replacementOutage = await runSuite({
    cases: replacement, serviceDeskId: '1', previous: changedRule.results, validate: async () => ({ status: 503 }),
  });
  const { formId, ...legacyBaseline } = first.results[0];
  const legacy = await runSuite({ cases, serviceDeskId: '1', baseline: [legacyBaseline], validate: async () => invalidTag });

  assert.equal(formId, 'original-form');
  assert.equal(changedRule.results[0].change, 'regression');
  assert.equal(changedRule.results[0].errors[0].label, 'Device tag');
  assert.equal(replaced.results[0].change, 'case-changed');
  assert.equal(replacementOutage.results[0].lastConclusiveVerdict, undefined);
  assert.equal(legacy.results[0].change, 'regression');
});

test('bounds a saved case and rejects stale or invalid authoring field IDs', async () => {
  assert.throws(() => hardwareCase({ fieldValues: { customfield_90000: 'test' } }), /unavailable/);
  assert.throws(() => hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'field', id: '1' } } }), /unavailable/);
  assert.throws(() => hardwareCase({ fieldValues: { summary: 'x'.repeat(33_000) } }), /32 KB/);
  await assert.rejects(runSuite({ cases: Array(MAX_CASES + 1).fill(accessCase()), serviceDeskId: '1', validate: async () => accepted }), /saved cases/);
});

test('stores bounded diagnostics without hiding a late expected question error', async () => {
  const expected = { outcome: 'invalid', location: { kind: 'question', id: '1' } };
  const longMessage = '“\u0000田🚀”'.repeat(180);
  const ignored = { detail: longMessage, context: [{ type: 'question', id: '2' }] };
  const matched = {
    detail: longMessage,
    context: [
      { type: 'question', id: { toString: 'unexpected' } },
      { type: 'form', id: '2' },
      { type: 'question', id: 1 },
      { type: 'question', id: '1' },
    ],
  };
  const response = {
    status: 400,
    body: {
      valid: false,
      fieldErrors: Array(20).fill({ field: 'description', message: longMessage }),
      formErrors: [...Array(20).fill(ignored), matched],
    },
  };
  const run = await runSuite({
    cases: [hardwareCase({ expected })],
    serviceDeskId: '1',
    validate: async () => response,
  });
  const result = run.results[0];
  assert.equal(result.verdict, 'pass');
  assert.equal(result.errors[0].id, '1');
  assert.equal(result.errors[0].label, 'Asset tag');
  assert.ok(result.errors.length <= 4);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES);
});

test('retains a named Jira field rejection beyond the displayed errors', async () => {
  const response = {
    status: 400,
    body: {
      valid: false,
      fieldErrors: [
        ...Array(20).fill({ field: 'summary', message: 'Provide a summary.' }),
        { field: 'description', message: 'Provide a description.' },
      ],
    },
  };
  const expected = { outcome: 'invalid', location: { kind: 'field', id: 'description' } };
  const run = await runSuite({
    cases: [hardwareCase({ expected })], serviceDeskId: '1', validate: async () => response,
  });

  assert.equal(run.results[0].verdict, 'pass');
  assert.equal(run.results[0].errors[0].id, 'description');
});

test('legacy field-only rejection evidence still supports exact finding of a newly named rejection', async () => {
  const testCase = hardwareCase({ expected: { outcome: 'invalid', location: { kind: 'field', id: 'summary' } } });
  const run = (fields, baseline = []) => runSuite({ cases: [testCase], serviceDeskId: '1', baseline,
    validate: async () => ({ status: 400, body: { valid: false, fieldErrors: fields } }) });
  const summary = { field: 'summary', message: 'Provide a summary.' };
  const first = await run([summary]);
  const prior = first.results[0];
  assert.deepEqual(prior.rejectionLocations, ['field:summary']);
  assert.equal(prior.questionLocationEvidence, undefined);
  const changed = await run([summary, { field: 'description', message: 'Provide a description.' }], [prior]);
  assert.equal(changed.results[0].change, 'regression');
  assert.equal(changed.results[0].errors[0].label, 'Description');
});
