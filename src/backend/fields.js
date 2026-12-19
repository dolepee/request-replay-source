import { normalizeCase } from '../domain/replay.js';
import { readJiraFields, readTemplate, requestFieldLabels } from './jira.js';

const jiraText = new Set(['textfield', 'url', 'datepicker', 'datetime']);
const jiraSingle = new Set(['select', 'radiobuttons']);
const jiraMultiple = new Set(['multiselect', 'multicheckboxes']);
const formText = new Set(['ts', 'tl', 'shortText', 'longText']);
const formSingle = new Set(['cs', 'cd', 'singleSelect', 'dropdown']);
const formMultiple = new Set(['cm', 'multiSelect', 'checkboxes']);
const assetReference = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:[1-9]\d*$/i;

function jiraFieldKind(field) {
  const { system, custom, type, items } = field.jiraSchema ?? {};
  const customKind = custom?.split(':').at(-1);
  if (system === 'description' || customKind === 'textarea') return 'textarea';
  if (system === 'summary' || jiraText.has(customKind)) return 'text';
  if (type === 'number' && customKind === 'float') return 'number';
  if (system === 'components' && type === 'array' && items === 'component') return 'multiSelect';
  if (customKind === 'cmdb-object-cftype' && type === 'array' && items === 'cmdb-object-field') return 'assets';
  if (jiraSingle.has(customKind)) return 'select';
  if (jiraMultiple.has(customKind)) return 'multiSelect';
  return null;
}

function formFieldKind(type) {
  if (type === 'rt') return 'textarea';
  if (formText.has(type)) return 'text';
  if (formSingle.has(type)) return 'select';
  if (formMultiple.has(type)) return 'multiSelect';
  return null;
}

function formAnswerKey(kind) {
  if (kind === 'textarea') return 'adf';
  if (kind === 'text') return 'text';
  if (kind === 'select' || kind === 'multiSelect') return 'choices';
  return null;
}

export function assertFormAnswerFormats(answers, questions) {
  for (const [id, answer] of Object.entries(answers)) {
    const question = questions[id];
    const kind = formFieldKind(question.type);
    const key = formAnswerKey(kind);
    if (!key || !answer || !Object.hasOwn(answer, key)) {
      throw new Error(`The answer format for “${question.label}” changed. Review and save this case again.`);
    }
    if (kind === 'select' && Array.isArray(answer.choices) && answer.choices.length > 1) {
      throw new Error(`“${question.label}” now accepts one choice. This case has ${answer.choices.length} saved choices. Review and save this case again.`);
    }
  }
}

function choicesFrom(items, valueKey) {
  return (items ?? [])
    .filter((item) => !(item.children?.length || item.other) && item[valueKey] != null)
    .map((item) => ({ value: String(item[valueKey]), label: item.label }));
}

function describeField({ id, label, kind, target, required, choices = [] }) {
  return { id, key: `${target}:${id}`, label, kind, target, required: Boolean(required), choices };
}

function canFillField(kind, choices) {
  return kind && ((kind !== 'select' && kind !== 'multiSelect') || choices.length > 0);
}

function errorTargetsFor(target, labels) {
  return Object.entries(labels)
    .filter(([, label]) => typeof label === 'string' && label.trim())
    .map(([id, label]) => ({ id, key: `${target}:${id}`, label, target }));
}

export function requestFormFields(items, template) {
  const linkedJiraFields = new Set(Object.values(template?.design?.questions ?? {}).map((question) => question.jiraField));
  return items.filter((item) => item.visible !== false && !linkedJiraFields.has(item.fieldId));
}

function supportedFields(items, template) {
  const fields = [];
  const unavailable = [];
  for (const item of requestFormFields(items, template)) {
    const kind = jiraFieldKind(item);
    const choices = choicesFrom(item.validValues, 'value');
    if (canFillField(kind, choices)) {
      fields.push(describeField({
        id: item.fieldId, label: item.name, kind, target: 'field', required: item.required, choices,
      }));
    } else if (item.required && !item.defaultValues?.length) {
      unavailable.push(item.name);
    }
  }
  for (const [id, question] of Object.entries(template?.design?.questions ?? {})) {
    const kind = formFieldKind(question.type);
    const choices = choicesFrom(question.choices, 'id');
    if (canFillField(kind, choices)) {
      fields.push(describeField({
        id, label: question.label, kind, target: 'form', required: question.validation?.rq, choices,
      }));
    } else if (question.validation?.rq) {
      unavailable.push(question.label);
    }
  }
  return { fields, unavailable };
}

export async function describeRequestType(serviceDeskId, requestType) {
  let formError = null;
  const [items, template] = await Promise.all([
    readJiraFields(serviceDeskId, requestType.id),
    readTemplate(serviceDeskId, requestType.id).catch((error) => {
      formError = error.message;
      return null;
    }),
  ]);
  const { fields, unavailable: unavailableRequiredFields } = supportedFields(items, template);
  const warnings = formError ? [formError] : [];
  if (unavailableRequiredFields.length) {
    warnings.push(`This editor cannot fill the following required fields (${unavailableRequiredFields.join(', ')}). Choose another request type for a case that should be accepted if Jira has no defaults for them.`);
  }
  const formRequired = template?.publish?.portal?.validateOnCreate ?? template?.publish?.validateOnCreate;
  if (formRequired === false) warnings.push('This request type currently allows submission without form validation.');
  const fieldLabels = requestFieldLabels(items);
  const questions = template?.design?.questions ?? {};
  const questionLabels = Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, question.label]));
  return {
    ...requestType, fields, warnings, unavailableRequiredFields, formError,
    formId: template ? String(template.id ?? template.uuid) : null,
    formRequired,
    fieldLabels,
    errorTargets: [...errorTargetsFor('field', fieldLabels), ...errorTargetsFor('form', questionLabels)],
  };
}

function parseValue(field, value) {
  if (field.kind === 'text' || field.kind === 'textarea') {
    if (typeof value !== 'string' || value.length > 4000) {
      throw new Error(`Enter up to 4,000 characters for “${field.label}”.`);
    }
    return value;
  }
  if (field.kind === 'assets') {
    const references = typeof value === 'string' && value.length <= 4000
      ? value.trim().toLowerCase().split(/[,\s]+/).filter(Boolean) : [];
    if (!references.length || !references.every((reference) => assetReference.test(reference))) {
      throw new Error(`Enter Assets references as workspace-id:object-id for “${field.label}”.`);
    }
    return [...new Set(references)].sort().join(',');
  }
  if (field.kind === 'number') {
    if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value))) {
      throw new Error(`Enter a number for “${field.label}”.`);
    }
    return Number(value);
  }
  const multiple = field.kind === 'multiSelect';
  const selected = multiple && Array.isArray(value) ? [...new Set(value)].sort() : [value];
  const valid = new Set(field.choices.map((choice) => choice.value));
  if ((multiple && !Array.isArray(value)) || selected.some((choice) => !valid.has(choice))) {
    throw new Error(`Choose available options for “${field.label}”.`);
  }
  return multiple ? selected : selected[0];
}

function plainTextAdf(value) {
  return {
    version: 1,
    type: 'doc',
    content: value.split(/\r\n?|\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  };
}

function encodeValue(field, value) {
  const multiple = field.kind === 'multiSelect';
  const choice = field.kind === 'select' || multiple;
  if (field.target === 'form') {
    const key = formAnswerKey(field.kind);
    if (key === 'adf') return { adf: plainTextAdf(value) };
    return { [key]: choice && !multiple ? [value] : value };
  }
  if (field.kind === 'assets') {
    return value.split(',').map((id) => {
      const [workspaceId, objectId] = id.split(':');
      return { id, workspaceId, objectId };
    });
  }
  if (field.id === 'components') {
    return value.map((id) => ({ name: field.choices.find((option) => option.value === id).label }));
  }
  if (!choice) return value;
  const option = (id) => /^\d+$/.test(id) ? { id } : { value: id };
  return multiple ? value.map(option) : option(value);
}

function empty(value) {
  return value == null || (typeof value === 'string' && value.trim() === '')
    || (Array.isArray(value) && !value.length);
}

export function prepareCase(input, metadata, id, version) {
  if (!input.values || Array.isArray(input.values) || typeof input.values !== 'object') {
    throw new Error('Enter the case values.');
  }
  const fields = new Map(metadata.fields.map((field) => [field.key, field]));
  const entries = [];
  const jiraValues = [];
  const formAnswers = [];
  for (const [key, rawValue] of Object.entries(input.values)) {
    if (empty(rawValue)) continue;
    const field = fields.get(key);
    if (!field) throw new Error('A saved field is no longer available. Remove it from this case before saving.');
    const value = parseValue(field, rawValue);
    entries.push([key, value]);
    (field.target === 'form' ? formAnswers : jiraValues).push([field.id, encodeValue(field, value)]);
  }

  let expected;
  let expectedTarget;
  if (input.expected?.outcome === 'pass') {
    expected = { outcome: 'valid' };
  } else if (input.expected?.outcome === 'fail') {
    expected = { outcome: 'invalid' };
    if (input.expected.fieldKey) {
      expectedTarget = metadata.errorTargets.find(({ key }) => key === input.expected.fieldKey);
      if (!expectedTarget) throw new Error('Choose an available field for the expected rejection.');
      expected.location = { kind: expectedTarget.target === 'form' ? 'question' : 'field', id: expectedTarget.id };
    }
  } else {
    throw new Error('Choose whether Jira should accept or reject the request.');
  }

  const useAdf = formAnswers.some(([, answer]) => Object.hasOwn(answer, 'adf'));
  const fieldValues = Object.fromEntries(jiraValues.map(([id, value]) => [
    id, useAdf && fields.get(`field:${id}`).kind === 'textarea' ? plainTextAdf(value) : value,
  ]));
  const labeledFields = expectedTarget ? [...metadata.fields, expectedTarget] : metadata.fields;
  const testCase = normalizeCase({
    id, name: input.name, requestTypeId: metadata.id, expected,
    fieldValues, formAnswers: Object.fromEntries(formAnswers),
  }, {
    ...metadata,
    fields: labeledFields.filter((field) => field.target === 'field'),
    questions: labeledFields.filter((field) => field.target === 'form'),
  });
  return { ...testCase, version, values: Object.fromEntries(entries), formId: metadata.formId };
}
