import { randomUUID } from 'node:crypto';
import { MAX_CASES } from '../domain/replay.js';
import { describeRequestType, prepareCase } from './fields.js';
import { readHiddenRequestFields } from './jira.js';
import { observedPresetFields } from './preset-expectation.js';

const PAGE_SIZE = 8;
const MAX_FIELDS = 12;

export async function readIntakePage(serviceDeskId, types, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % PAGE_SIZE) {
    throw new Error('Choose an available page of request types.');
  }
  const routes = [];
  const selected = types.slice(offset, offset + PAGE_SIZE);
  for (let start = 0; start < selected.length; start += 3) {
    routes.push(...await Promise.all(selected.slice(start, start + 3).map(async (type) => {
      if (!type.workTypeId) return { ...type, status: 'unmapped', fields: [] };
      try {
        const fields = observedPresetFields(await readHiddenRequestFields(serviceDeskId, type.id));
        return { ...type, fields: fields.slice(0, MAX_FIELDS),
          status: fields.length ? 'observed' : 'not-reported',
          additionalFields: Math.max(0, fields.length - MAX_FIELDS) };
      } catch {
        return { ...type, status: 'unavailable', fields: [] };
      }
    })));
  }
  return { routes, offset, total: types.length, at: new Date().toISOString(),
    previous: offset > 0 ? offset - PAGE_SIZE : null,
    next: offset + PAGE_SIZE < types.length ? offset + PAGE_SIZE : null };
}

export async function confirmedPresetSelections(serviceDeskId, types, presets, selections) {
  if (!Array.isArray(selections) || !selections.length || selections.length > PAGE_SIZE) {
    throw new Error('Review and select between one and eight observed presets.');
  }
  if (presets.length + selections.length > MAX_CASES) throw new Error('The suite has no room for all these expectations.');
  const available = new Map(types.map((type) => [type.id, type]));
  const used = new Set(presets.map((preset) => preset.requestTypeId));
  const planned = selections.map((selection) => {
    const type = available.get(selection?.requestTypeId);
    if (!type?.workTypeId || type.workTypeId !== selection.workTypeId || used.has(type.id)) {
      throw new Error('Each selected request type must be available, mapped, and not already pinned.');
    }
    used.add(type.id);
    return { type, selection };
  });
  const additions = [];
  for (let start = 0; start < planned.length; start += 3) {
    additions.push(...await Promise.all(planned.slice(start, start + 3).map(async ({ type, selection }) => {
      const { fieldId, optionId, observedLabel } = selection;
      const fields = observedPresetFields(await readHiddenRequestFields(serviceDeskId, type.id));
      const field = fields.find((item) => item.fieldId === fieldId);
      if (field?.observation !== 'reported' || field.optionId !== optionId || field.optionLabel !== observedLabel) {
        throw new Error('A selected preset changed or could not be reconfirmed. Scan again before pinning it.');
      }
      return { id: randomUUID(), requestTypeId: type.id, workTypeId: type.workTypeId,
        requestTypeName: typeof type.name === 'string' ? type.name.slice(0, 120) : type.id,
        fieldId, fieldName: field.name, optionId, expected: field.optionLabel };
    })));
  }
  return [...presets, ...additions];
}

export async function makeSyntheticFirstCase(serviceDeskId, requestType) {
  const metadata = await describeRequestType(serviceDeskId, requestType);
  const unsupported = 'This request type needs inputs the sample cannot fill. Create a case manually or try a different request type.';
  if (metadata.formError || metadata.unavailableRequiredFields.length) throw new Error(unsupported);
  const values = Object.fromEntries(metadata.fields.flatMap((field) => {
    if (field.key === 'field:summary' && field.kind === 'text') return [[field.key, 'Synthetic request for replay validation']];
    if (field.key === 'field:description' && field.kind === 'textarea') return [[field.key, 'Sample text only. This check does not create a Jira work item.']];
    // Never assume required business choices, asset IDs, date or URL formats.
    if (field.required) throw new Error(unsupported);
    return [];
  }));
  if (!Object.keys(values).length) throw new Error('Jira did not report a standard field for a sample. Create a case manually.');
  return prepareCase({ name: 'Synthetic first check', values, expected: { outcome: 'pass' } },
    metadata, randomUUID(), 1);
}
