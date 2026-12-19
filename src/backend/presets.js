import { isDeepStrictEqual } from 'node:util';

const MAX_SNAPSHOT_BYTES = 2 * 1024;
const MAX_EVIDENCE_BYTES = 1024;
export const RESERVED_PRESET_BYTES = MAX_SNAPSHOT_BYTES + MAX_EVIDENCE_BYTES;

function fits(value, limit) {
  return Buffer.byteLength(JSON.stringify(value)) <= limit;
}

function describePreset(field) {
  const custom = field.jiraSchema?.custom;
  if (typeof custom !== 'string') return null;
  const kind = custom.split(':').at(-1);
  if (kind !== 'select' && kind !== 'radiobuttons') return null;

  const { visible, required, presetValues } = field;
  let preset = null;
  if (Array.isArray(presetValues) && !presetValues.length) {
    preset = [];
  } else if (Array.isArray(presetValues) && presetValues.length === 1 && typeof presetValues[0] === 'string') {
    const id = presetValues[0];
    const options = Array.isArray(field.validValues) ? field.validValues : [];
    const option = options.find((item) => item?.value === id);
    if (id.length <= 80) preset = [id, typeof option?.label === 'string' ? option.label.slice(0, 120) : null];
  }
  return [typeof visible === 'boolean' ? visible : null, typeof required === 'boolean' ? required : null, preset];
}

export async function capturePresetFields(configurations, results) {
  const snapshots = {};
  const confirmedTypes = new Set(results.filter(({ verdict }) => verdict !== 'error')
    .map(({ requestTypeId }) => requestTypeId));
  for (const id of confirmedTypes) {
    const configuration = await configurations.get(id);
    const fields = configuration?.fields.value;
    if (!fields || fields.some(({ fieldId }) => typeof fieldId !== 'string' || !/^\w{1,80}$/.test(fieldId))) continue;
    const snapshot = Object.fromEntries(fields.map((field) => [field.fieldId, describePreset(field)]));
    // Retain whole request types so a field missing from a snapshot has a clear meaning.
    const candidate = { ...snapshots, [id]: snapshot };
    if (fits(candidate, MAX_SNAPSHOT_BYTES)) snapshots[id] = snapshot;
  }
  return snapshots;
}

function comparableCase(run, result, verdict) {
  return run?.results.find((item) => item.caseId === result.caseId && item.verdict === verdict
    && item.caseFingerprint === result.caseFingerprint && item.formId === result.formId);
}

function reportedField(snapshot, id) {
  return Object.hasOwn(snapshot, id) ? snapshot[id] : 'unreported';
}

function presetFieldErrors(errors, snapshot) {
  return errors.filter(({ kind, id }) => kind === 'field' && id)
    .map(({ id, label }) => ({ id, label, before: reportedField(snapshot, id) }))
    .filter(({ before }) => before !== null);
}

function previousPresetFailure(previous, result) {
  const failed = comparableCase(previous, result, 'fail');
  const snapshot = previous?.presetFields?.[result.requestTypeId];
  if (failed && snapshot) {
    const fields = presetFieldErrors(failed.errors, snapshot);
    return fields.length ? { fields, at: previous.at } : undefined;
  }
  if (comparableCase(previous, result, 'error')?.lastConclusiveVerdict === 'fail') {
    return previous.presetFailureReferences?.[result.caseId];
  }
}

function presetComparison(run, result, baseline, previous) {
  const after = run.presetFields[result.requestTypeId];
  if (!after) return;
  const regressed = result.change === 'regression';
  let reference;
  if (regressed) {
    const prior = comparableCase(baseline, result, 'pass') ? baseline : previous;
    const snapshot = prior?.presetFields?.[result.requestTypeId];
    if (!snapshot || !comparableCase(prior, result, 'pass')) return;
    reference = { at: prior.at, fields: presetFieldErrors(result.errors, snapshot) };
  } else {
    reference = previousPresetFailure(previous, result);
  }
  for (const field of reference?.fields ?? []) {
    const to = reportedField(after, field.id);
    if (to === null || (regressed && to === 'unreported') || isDeepStrictEqual(field.before, to)) continue;
    return { ...field, after: to, beforeAt: reference.at };
  }
}

export function comparePresetFields(run, baseline, previous) {
  const presetChanges = {};
  const presetFailureReferences = {};
  for (const result of run.results) {
    if (result.change !== 'regression' && result.change !== 'recovery') continue;
    const change = presetComparison(run, result, baseline, previous);
    const candidate = { ...presetChanges, [result.caseId]: change };
    if (change && fits({ presetChanges: candidate, presetFailureReferences }, MAX_EVIDENCE_BYTES)) {
      presetChanges[result.caseId] = change;
    }
  }
  for (const result of run.results) {
    if (result.verdict !== 'error' || result.lastConclusiveVerdict !== 'fail') continue;
    const reference = previousPresetFailure(previous, result);
    if (!reference) continue;
    const fields = [];
    for (const field of reference.fields) {
      const entry = { at: reference.at, fields: [...fields, field] };
      const candidate = { ...presetFailureReferences, [result.caseId]: entry };
      if (fits({ presetChanges, presetFailureReferences: candidate }, MAX_EVIDENCE_BYTES)) {
        fields.push(field);
        presetFailureReferences[result.caseId] = entry;
      }
    }
  }
  return { presetChanges, presetFailureReferences };
}
