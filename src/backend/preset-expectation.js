function isSingleChoice(field) {
  const custom = field.jiraSchema?.custom;
  const kind = typeof custom === 'string' && custom.split(':').at(-1);
  return kind === 'select' || kind === 'radiobuttons';
}

function optionId(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && value.length > 0 && value.length <= 80 ? value : null;
}

function label(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : fallback;
}

export function hiddenPresetOptions(fields) {
  return fields.filter((field) => field?.visible === false && isSingleChoice(field)
    && /^customfield_\d{1,20}$/.test(field.fieldId))
    .map((field) => {
      const { fieldId, name, validValues } = field;
      const options = Array.isArray(validValues) ? validValues.flatMap((option) => {
        const value = optionId(option?.value);
        const optionLabel = label(option?.label, null);
        return value && optionLabel ? [{ value, label: optionLabel }] : [];
      }) : [];
      const current = readPresetField(field);
      return { fieldId, name: label(name, fieldId), options, currentLabel: current?.label ?? null };
    })
    .filter(({ options }) => options.length);
}

function readPresetField(field) {
  if (!field || !isSingleChoice(field) || typeof field.visible !== 'boolean') return undefined;
  if (field.visible) return { visible: true };
  const values = field.presetValues;
  if (values == null) return { reason: 'preset-unreported' };
  if (!Array.isArray(values)) return undefined;
  if (values.length === 0) return { value: null, label: 'No preset' };
  const value = values.length === 1 && optionId(values[0]);
  if (!value) return undefined;
  const option = Array.isArray(field.validValues) && field.validValues.find((item) => optionId(item?.value) === value);
  const reportedLabel = label(option?.label, null);
  return { value, label: reportedLabel, labelReported: reportedLabel !== null };
}

// An observation is not a declaration of intent.
export function observedPresetFields(fields) {
  return fields.filter((field) => field?.visible === false && isSingleChoice(field)
    && /^customfield_\d{1,20}$/.test(field.fieldId))
    .map((field) => {
      const current = readPresetField(field);
      const name = label(field.name, field.fieldId);
      if (current?.value != null) {
        return current.labelReported
          ? { fieldId: field.fieldId, name, observation: 'reported', optionId: current.value, optionLabel: current.label }
          : { fieldId: field.fieldId, name, observation: 'unverified', reason: 'preset-label-unreported' };
      }
      return { fieldId: field.fieldId, name,
        observation: current?.value === null ? 'no-preset' : 'unverified' };
    });
}

export function checkPresetExpectation(expectation, before, after, mappingConfirmed) {
  const unverified = { expectationId: expectation.id, status: 'unverified' };
  if (!mappingConfirmed) return { ...unverified, reason: 'preset-route-unconfirmed' };
  if (!before || !after) return { ...unverified, reason: 'preset-read-unavailable' };
  const exactField = (fields) => {
    const candidates = fields.filter((field) => field?.fieldId === expectation.fieldId);
    return candidates.length === 1 ? readPresetField(candidates[0]) : undefined;
  };
  const first = exactField(before);
  const current = exactField(after);
  if (!first || !current) return { ...unverified, reason: 'preset-field-unconfirmed' };
  if (first.visible && current.visible) {
    return { ...unverified, status: 'mismatch', actual: 'Field is visible', reason: 'preset-field-visible' };
  }
  if (first.visible || current.visible) return { ...unverified, reason: 'preset-changed-during-run' };
  if (first.reason && first.reason === current.reason) return { ...unverified, reason: first.reason };
  if (first.reason || current.reason) return { ...unverified, reason: 'preset-observation-incomplete' };
  if (first.value !== current.value) return { ...unverified, reason: 'preset-changed-during-run' };
  if (current.value === null) return { ...unverified, status: 'mismatch', actual: current.label, reason: 'no-preset' };
  const sameOption = current.value === expectation.optionId;
  const labelUnreported = !first.labelReported || !current.labelReported;
  const labelChanged = first.label !== current.label;
  // A stable wrong ID proves a mismatch even if Jira does not consistently name that option.
  if (labelUnreported || labelChanged) {
    return sameOption ? { ...unverified,
      reason: labelUnreported ? 'preset-label-unreported' : 'preset-changed-during-run' }
      : { ...unverified, status: 'mismatch', actualOptionId: current.value };
  }
  if (sameOption && current.label !== expectation.expected) {
    return { ...unverified, actual: current.label, labelChanged: true };
  }
  return { ...unverified, status: sameOption ? 'matched' : 'mismatch', actual: current.label };
}
