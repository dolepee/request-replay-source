import { createHash } from 'node:crypto';
import { hasCompleteRejectionLocations, verifiedQuestionLocations } from './rejection-evidence.js';

export const MAX_CASES = 24;
export const MAX_RESULT_BYTES = 3 * 1024;

const MAX_CASE_BYTES = 32 * 1024;
const CASES_PER_BATCH = 3;
const MAX_ERROR_ITEMS = 4;
const MAX_REJECTION_LOCATIONS_BYTES = 768;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identifier(value, label) {
  const id = typeof value === 'number' ? String(value) : value;
  if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) {
    throw new Error(`${label} is invalid.`);
  }
  return id;
}

function name(value, label, maxLength = 120) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new Error(`${label} must be between 1 and ${maxLength} characters.`);
  }
  return value.trim();
}

function labels(items) {
  return Object.fromEntries(items.map((item) => [identifier(item.id, 'Field ID'), item.label]));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isRecord(value)) return JSON.stringify(value);

  const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
}

function copyValues(values, knownLabels, label) {
  if (!isRecord(values)) throw new Error(`${label} must be an object.`);

  const encoded = JSON.stringify(values);
  if (Buffer.byteLength(encoded) > MAX_CASE_BYTES) {
    throw new Error(`${label} exceed the ${MAX_CASE_BYTES / 1024} KB limit.`);
  }

  const copy = JSON.parse(encoded);
  for (const id of Object.keys(copy)) {
    if (!Object.hasOwn(knownLabels, id)) {
      throw new Error(`${label} include an ID that is unavailable on this request type.`);
    }
  }
  return copy;
}

function normalizeExpectation(expected, fieldLabels, questionLabels) {
  if (expected?.outcome === 'valid') return { outcome: 'valid' };
  if (expected?.outcome !== 'invalid') throw new Error('Choose the expected Jira result.');
  if (!expected.location) return { outcome: 'invalid' };

  const { kind, id: rawId } = expected.location;
  const id = identifier(rawId, 'Expected error location');
  const knownLabels = kind === 'field' ? fieldLabels : kind === 'question' ? questionLabels : {};
  if (!Object.hasOwn(knownLabels, id)) {
    throw new Error('The expected error location is unavailable on this request type.');
  }
  return { outcome: 'invalid', location: { kind, id } };
}

/** Save input values with their field labels so removed fields can still be identified later. */
export function normalizeCase(input, requestType) {
  const requestTypeId = identifier(input?.requestTypeId, 'Request type ID');
  if (requestTypeId !== String(requestType?.id)) {
    throw new Error('Choose an available request type.');
  }

  const fieldLabels = labels(requestType.fields ?? []);
  const questionLabels = labels(requestType.questions ?? []);
  const fieldValues = copyValues(input.fieldValues ?? {}, fieldLabels, 'Request field values');
  const formAnswers = copyValues(input.formAnswers ?? {}, questionLabels, 'Form answers');
  const expected = normalizeExpectation(input.expected, fieldLabels, questionLabels);

  const testCase = {
    id: identifier(input.id, 'Case ID'),
    name: name(input.name, 'Case name'),
    requestTypeId,
    requestTypeName: name(requestType.name, 'Request type name', 250),
    fieldValues,
    formAnswers,
    expected,
    fieldLabels,
    questionLabels,
  };
  if (Buffer.byteLength(JSON.stringify(testCase)) > MAX_CASE_BYTES) {
    throw new Error(`The saved case exceeds the ${MAX_CASE_BYTES / 1024} KB limit.`);
  }
  return testCase;
}

export function buildPayload(serviceDeskId, testCase) {
  const hasRichFormAnswer = Object.values(testCase.formAnswers)
    .some((answer) => isRecord(answer) && Object.hasOwn(answer, 'adf'));
  const request = {
    serviceDeskId: identifier(serviceDeskId, 'Service desk ID'),
    requestTypeId: testCase.requestTypeId,
    requestFieldValues: testCase.fieldValues,
    isAdfRequest: hasRichFormAnswer,
  };
  if (Object.keys(testCase.questionLabels).length > 0) {
    request.form = { answers: testCase.formAnswers };
  }
  return request;
}

function fingerprint(testCase) {
  const { requestTypeId, fieldValues, formAnswers, expected } = testCase;
  return createHash('sha256').update(canonicalJson({ requestTypeId, fieldValues, formAnswers, expected })).digest('hex');
}

function message(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : fallback;
}

function resultError(kind, id, label, text) {
  return { kind, id, label, message: text };
}

function diagnostics(value, include) {
  return Array.isArray(value) ? value.filter(include) : [];
}

function firstDiagnostics(items, location) {
  const matched = location && items.find(({ kind, id }) => kind === location.kind && id === location.id);
  if (!matched) return items.slice(0, MAX_ERROR_ITEMS);
  return [matched, ...items.filter((entry) => entry !== matched).slice(0, MAX_ERROR_ITEMS - 1)];
}

function isQuestion(entry) {
  return entry?.type === 'question' && (typeof entry.id === 'string' || typeof entry.id === 'number');
}

function contextQuestions(context) {
  return new Map(diagnostics(context, isQuestion).map((entry) => [String(entry.id), entry]));
}

function formDiagnostic({ detail, title }, question, labels) {
  const id = question ? String(question.id) : null;
  const label = id && Object.hasOwn(labels, id) ? labels[id] : id ? `Question ${id}` : 'Attached form';
  return resultError('question', id, label, message(detail, message(title, 'Jira rejected this answer.')));
}

function formatErrors(body, testCase) {
  const location = testCase.expected.location;
  const fieldErrors = diagnostics(body.fieldErrors, isRecord)
    .map(({ field, message: text }) => {
      const id = typeof field === 'string' ? field : null;
      const label = id && Object.hasOwn(testCase.fieldLabels, id) ? testCase.fieldLabels[id] : id ?? 'Request field';
      return resultError('field', id, label, message(text, 'Jira rejected this field.'));
    });

  const ambiguousQuestions = new Set();
  const formErrors = diagnostics(body.formErrors, isRecord).map((entry) => {
    const questions = contextQuestions(entry.context);
    // A single diagnostic can mention several questions without naming which one rejected.
    // Do not choose the expected target, the first item, or every mentioned question.
    if (questions.size > 1) for (const id of questions.keys()) ambiguousQuestions.add(id);
    return formDiagnostic(entry, questions.size === 1 ? questions.values().next().value : undefined, testCase.questionLabels);
  });

  const generalErrors = diagnostics(body.errorMessages, (entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => resultError('request', null, 'Request', message(entry, 'Jira rejected this request.')));
  const errors = [
    ...firstDiagnostics(fieldErrors, location),
    ...firstDiagnostics(formErrors, location),
    ...firstDiagnostics(generalErrors),
  ];
  if (!errors.length) {
    errors.push(resultError('request', null, 'Request', message(body.errorMessage, 'Jira rejected this request.')));
  }
  if (!location) return { errors };

  const namedErrors = new Map();
  for (const error of fieldErrors) {
    if (error.id && !namedErrors.has(`field:${error.id}`)) namedErrors.set(`field:${error.id}`, error);
  }
  for (const error of formErrors) {
    if (error.id && !namedErrors.has(`question:${error.id}`)) namedErrors.set(`question:${error.id}`, error);
  }
  return { errors, namedErrors, ambiguousQuestions };
}

function classify(response, testCase) {
  const status = response?.status ?? null;
  const body = response?.body;

  if (status === 200 && body?.valid === true) {
    return { httpStatus: status, outcome: 'valid', errors: [] };
  }
  if ([200, 400, 422].includes(status) && body?.valid === false) {
    return { httpStatus: status, outcome: 'invalid', ...formatErrors(body, testCase) };
  }

  const fallback = status ? `Jira returned HTTP ${status} without a validation result.` : 'Jira could not be reached.';
  return {
    httpStatus: status,
    outcome: 'error',
    errors: [resultError('request', null, 'Validation call', message(body?.message, fallback))],
  };
}

function verdictFor(result, expected) {
  if (result.outcome === 'error') return 'error';
  if (result.outcome !== expected.outcome) return 'fail';
  if (!expected.location) return 'pass';

  const { kind, id } = expected.location;
  return result.errors.some((error) => error.kind === kind && error.id === id) ? 'pass' : 'fail';
}

function boundedText(text, maxBytes) {
  if (typeof text !== 'string') return '';
  if (Buffer.byteLength(JSON.stringify(text)) <= maxBytes) return text;
  let budget = maxBytes - Buffer.byteLength(JSON.stringify('…'));
  let shortened = '';
  for (const character of text) {
    budget -= Buffer.byteLength(JSON.stringify(character)) - 2;
    if (budget < 0) break;
    shortened += character;
  }
  return `${shortened}…`;
}

function boundResult(result) {
  const location = result.outcome === 'invalid' ? result.expected.location : null;
  const matched = location && result.errors.find((error) => error.kind === location.kind && error.id === location.id);
  const prioritized = [result.additionalRejection && result.errors[0], matched].filter(Boolean);
  const ordered = [...prioritized, ...result.errors.filter((error) => !prioritized.includes(error))];
  const bounded = {
    ...result,
    name: boundedText(result.name, 240),
    requestTypeName: boundedText(result.requestTypeName, 320),
    errors: [],
  };
  for (const error of ordered.slice(0, MAX_ERROR_ITEMS)) {
    const item = {
      ...error,
      id: error.id === null ? null : boundedText(error.id, 120),
      label: boundedText(error.label || 'Request', 160),
      message: boundedText(error.message, 420),
    };
    if (Buffer.byteLength(JSON.stringify({ ...bounded, errors: [...bounded.errors, item] })) > MAX_RESULT_BYTES) break;
    bounded.errors.push(item);
  }
  return bounded;
}

function sameRecipe(result, reference) {
  return reference && result.caseFingerprint === reference.caseFingerprint
    // Older runs did not retain the attachment ID and still compare by their existing fingerprint.
    && (!Object.hasOwn(reference, 'formId') || result.formId === reference.formId);
}

function previousConclusiveVerdict(result, previous) {
  if (!sameRecipe(result, previous)) return undefined;
  return previous.verdict === 'error' ? previous.lastConclusiveVerdict : previous.verdict;
}

function changeSince(result, prior, previousVerdict) {
  const baselineVerdict = result.baselineCaseChanged ? undefined : prior?.verdict;
  if (result.verdict === 'error' || baselineVerdict === 'error') return 'inconclusive';
  if (result.baselineCaseChanged && !previousVerdict) return 'case-changed';
  if ((baselineVerdict ?? previousVerdict) === 'pass' && result.verdict === 'fail') return 'regression';
  if ((baselineVerdict === 'fail' || previousVerdict === 'fail') && result.verdict === 'pass') return 'recovery';

  return prior ? 'unchanged' : 'new';
}

async function observeCase({ serviceDeskId, validate, testCase }) {
  let response;
  try {
    response = await validate(buildPayload(serviceDeskId, testCase), testCase);
  } catch (error) {
    response = { body: { message: message(error?.message, 'Jira could not be reached.') } };
  }

  const { location } = testCase.expected;
  const labels = location?.kind === 'question' ? testCase.questionLabels : testCase.fieldLabels;
  const expectedLabel = location && boundedText(labels?.[location.id], 160);
  return {
    caseId: testCase.id,
    name: testCase.name,
    requestTypeId: testCase.requestTypeId,
    requestTypeName: testCase.requestTypeName,
    caseFingerprint: fingerprint(testCase),
    formId: testCase.formId ?? null,
    expected: testCase.expected,
    ...(expectedLabel ? { expectedLabel } : {}),
    ...classify(response, testCase),
  };
}

function finishCase({ namedErrors, ambiguousQuestions, ...result }, prior, previous, configurationError) {
  if (configurationError) {
    result = {
      ...result, httpStatus: null, outcome: 'error',
      errors: [resultError('request', null, 'Configuration check', configurationError), ...result.errors],
    };
  }
  const expectedQuestion = result.expected.location?.kind === 'question' && result.expected.location.id;
  if (result.outcome === 'invalid' && ambiguousQuestions?.has(expectedQuestion)
    && !namedErrors?.has(`question:${expectedQuestion}`)) {
    result.outcome = 'error';
    result.errors = [resultError('request', null, 'Attached form',
      'Jira mentioned multiple form questions in one validation error. It did not confirm rejection at the saved question.'), ...result.errors];
  }
  result.verdict = verdictFor(result, result.expected);
  if (prior && !sameRecipe(result, prior)) result.baselineCaseChanged = true;
  let rejectionComparisonUnavailable = false;
  if (result.outcome === 'invalid' && namedErrors) {
    const locations = [...namedErrors.keys()].sort();
    result.rejectionLocations = !ambiguousQuestions?.size
      && Buffer.byteLength(JSON.stringify(locations)) <= MAX_REJECTION_LOCATIONS_BYTES ? locations : null;
    if (result.rejectionLocations?.some((location) => location.startsWith('question:'))) {
      result.questionLocationEvidence = verifiedQuestionLocations;
    }
    if (result.verdict === 'pass' && prior?.verdict === 'pass' && !result.baselineCaseChanged) {
      if (hasCompleteRejectionLocations(prior)) {
        const baselineLocations = new Set(prior.rejectionLocations);
        for (const [key, error] of namedErrors) {
          if (baselineLocations.has(key)) continue;
          result.additionalRejection = true;
          result.verdict = 'fail';
          result.errors = [error, ...result.errors.filter((item) => item.kind !== error.kind || item.id !== error.id)];
          break;
        }
        if (result.verdict === 'pass' && !hasCompleteRejectionLocations(result)) rejectionComparisonUnavailable = true;
      } else {
        rejectionComparisonUnavailable = true;
      }
    }
  }
  const previousVerdict = previousConclusiveVerdict(result, previous);
  if (result.verdict === 'error' && previousVerdict) result.lastConclusiveVerdict = previousVerdict;
  result.change = rejectionComparisonUnavailable ? 'comparison-unavailable' : changeSince(result, prior, previousVerdict);
  return boundResult(result);
}

export async function runSuite({ cases, serviceDeskId, validate, baseline = [], previous = [], confirmRequestTypes }) {
  identifier(serviceDeskId, 'Service desk ID');
  if (!Array.isArray(cases) || !cases.length || cases.length > MAX_CASES) {
    throw new Error(`Run between 1 and ${MAX_CASES} saved cases.`);
  }

  const priorCases = new Map((baseline ?? []).map((result) => [result.caseId, result]));
  const previousCases = new Map((previous ?? []).map((result) => [result.caseId, result]));
  const observed = [];
  for (let index = 0; index < cases.length; index += CASES_PER_BATCH) {
    const batch = cases.slice(index, index + CASES_PER_BATCH);
    const completed = await Promise.all(batch.map((testCase) => observeCase({ serviceDeskId, validate, testCase })));
    observed.push(...completed);
  }

  const requestTypeIds = [...new Set(cases.map(({ requestTypeId }) => requestTypeId))];
  const configurationErrors = await confirmRequestTypes?.(requestTypeIds);
  const results = observed.map((result) => finishCase(
    result, priorCases.get(result.caseId), previousCases.get(result.caseId),
    configurationErrors?.get(result.requestTypeId),
  ));
  const summary = {
    total: results.length,
    passed: results.filter((result) => result.verdict === 'pass').length,
    failed: results.filter((result) => result.verdict === 'fail').length,
    errors: results.filter((result) => result.verdict === 'error').length,
    regressions: results.filter((result) => result.change === 'regression').length,
    recoveries: results.filter((result) => result.change === 'recovery').length,
  };
  return { results, summary };
}
