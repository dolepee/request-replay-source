import { randomUUID } from 'node:crypto';
import { runSuite } from '../domain/replay.js';
import { describeRequestType, prepareCase } from './fields.js';
import { validateRequest } from './jira.js';

export function starterTypes(requestTypes) {
  const laptop = requestTypes.find((item) => item.name === 'Request a laptop');
  const access = requestTypes.find((item) => item.name === 'Request access');
  return laptop && access ? { laptop, access } : null;
}

function checkStarterResults(results) {
  const problems = new Map();
  for (const result of results) {
    if (result.verdict === 'pass') continue;
    const reasons = problems.get(result.requestTypeName) ?? new Set();
    for (const { id, label, message } of result.errors) {
      reasons.add(id && label !== id ? label : message);
    }
    problems.set(result.requestTypeName, reasons);
  }
  if (!problems.size) return;

  const types = Array.from(problems, ([name, reasons]) => {
    const detail = [...reasons].slice(0, 3).join(', ');
    return detail ? `${name} (${detail})` : name;
  });
  throw new Error(`Jira could not accept all starter cases for ${types.join(' and ')}. Use request types with fields the starter can answer, or add cases for your own request types.`);
}

export async function loadStarterCases(serviceDeskId, requestTypes) {
  const starter = starterTypes(requestTypes);
  if (!starter) throw new Error('Add the laptop and access fixture request types first, or create cases manually.');

  const [laptop, access] = await Promise.all(
    [starter.laptop, starter.access].map((type) => describeRequestType(serviceDeskId, type)),
  );
  for (const type of [laptop, access]) {
    if (type.formError) throw new Error(`${type.formError} Check the form for ${type.name} and retry, or choose another request type.`);
  }
  const assetTag = laptop.fields.find((field) => field.target === 'form' && field.label === 'Asset tag');
  if (assetTag?.kind !== 'text' || laptop.formRequired === false) {
    throw new Error('Attach a form with a text question named Asset tag and enable validation on Request a laptop, or create cases manually.');
  }

  const example = (metadata, name, description, additionalValues = {}) => {
    const values = { ...additionalValues };
    for (const [key, text] of Object.entries({ 'field:summary': name, 'field:description': description })) {
      if (metadata.fields.some((field) => field.key === key)) values[key] = text;
    }
    return prepareCase({ name, values, expected: { outcome: 'pass' } }, metadata, randomUUID(), 1);
  };
  const cases = [
    example(laptop, 'Laptop request with a legacy tag', 'Synthetic onboarding request for a returning worker.', { [assetTag.key]: 'OLD-123' }),
    example(laptop, 'Laptop request with a current tag', 'Synthetic onboarding request for a new starter.', { [assetTag.key]: 'NEW-123' }),
    example(access, 'Access request', 'Synthetic onboarding request for access to the team workspace.'),
  ];
  const fieldLabels = new Map([laptop, access].map((type) => [type.id, type.fieldLabels]));
  const { results } = await runSuite({
    serviceDeskId,
    cases: cases.map((testCase) => ({ ...testCase, fieldLabels: fieldLabels.get(testCase.requestTypeId) })),
    validate: validateRequest,
  });
  checkStarterResults(results);
  return cases;
}
