import React, { useEffect, useState } from "react";
import {
  Box,
  Button,
  Form,
  Heading,
  HelperMessage,
  Inline,
  Label,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const outcomes = [
  { label: "Accepted by Jira", value: "pass" },
  { label: "Rejected by Jira", value: "fail" },
];
const anyValidationError = { label: "Any validation error", value: "" };
const emptyDraft = { values: {}, expectedField: "" };
const sampleText = {
  "field:summary": "Sample request for validation",
  "field:description": "This fictional request checks that Jira accepts the expected answers.",
};

function expectedErrorOptions(targets) {
  const countsByName = new Map();
  const entries = targets.map(({ key, label }) => {
    const [target, id = key] = key.split(":");
    const name = label.trim().toLowerCase();
    const counts = countsByName.get(name) ?? new Map();
    counts.set(target, (counts.get(target) ?? 0) + 1);
    countsByName.set(name, counts);
    return { key, label, target, id, counts };
  });

  return entries.map(({ key, label, target, id, counts }) => {
    const sameTargetCount = counts.get(target);
    if (counts.size === 1 && sameTargetCount === 1) return { value: key, label };

    const kind = target === "form" ? "Form question" : "Jira field";
    const suffix = sameTargetCount > 1 ? `${kind} · ${id.replace(/^customfield_/, "")}` : kind;
    return { value: key, label: `${label} · ${suffix}` };
  });
}

function AnswerInput({ field, disabled, value, onChange, invalid, unavailable }) {
  const inputId = `request-answer-${field.key}`;
  const labelId = `${inputId}-label`;
  const errorId = `${inputId}-error`;
  const inputProps = {
    id: inputId,
    isDisabled: disabled,
    ...(invalid ? { isInvalid: true, "aria-labelledby": `${labelId} ${errorId}` } : {}),
  };
  let input;

  if (field.kind === "select" || field.kind === "multiSelect") {
    const multiple = field.kind === "multiSelect";
    const options = field.choices ?? [];
    const selection = multiple
      ? options.filter((option) => Array.isArray(value) && value.includes(option.value))
      : options.find((option) => option.value === value) ?? null;

    input = (
      <Select
        inputId={inputId}
        isDisabled={disabled}
        isInvalid={Boolean(unavailable)}
        isClearable
        isMulti={multiple}
        options={options}
        value={selection}
        onChange={(option) => onChange(multiple
          ? (option ?? []).map((choice) => choice.value)
          : option?.value ?? "")}
      />
    );
  } else if (field.kind === "textarea" || /(?:^|:)description$/i.test(field.key)) {
    input = <TextArea {...inputProps} value={String(value ?? "")} onChange={(event) => onChange(event.target.value)} />;
  } else {
    input = (
      <Textfield
        {...inputProps}
        value={String(value ?? "")}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <Stack space="space.050">
      <Label labelFor={inputId} id={labelId}>
        {field.kind === "assets" ? `${field.label} (workspace-id:object-id)` : field.label}
      </Label>
      {input}
      {unavailable && (
        <HelperMessage>
          The saved answer is no longer available. Choose a current option, or clear it to test a missing answer.
        </HelperMessage>
      )}
      {field.kind === "assets" && (
        <HelperMessage>Separate multiple Assets references with commas.</HelperMessage>
      )}
      {invalid ? (
        <Box role="alert">
          <Text id={errorId} color="color.text.danger" size="small">Enter a number, such as 1.5.</Text>
        </Box>
      ) : field.required && <HelperMessage>Jira requires this answer for acceptance.</HelperMessage>}
    </Stack>
  );
}

function CaseEditor({ savedCase, duplicate, initialRequestTypeId, firstCase, requestTypes, busy, onSave, onCancel, error }) {
  const [name, setName] = useState(duplicate ? `Copy of ${savedCase.name}`.slice(0, 100) : savedCase?.name ?? (firstCase ? "Sample request" : ""));
  const [requestTypeId, setRequestTypeId] = useState(savedCase?.requestTypeId ?? initialRequestTypeId ?? "");
  const [drafts, setDrafts] = useState(() => savedCase ? {
    [savedCase.requestTypeId]: {
      values: savedCase.values ?? {},
      expectedField: savedCase.expected?.fieldKey ?? "",
    },
  } : {});
  const [expectedOutcome, setExpectedOutcome] = useState(savedCase?.expected?.outcome ?? "pass");
  const [schema, setSchema] = useState(null);
  const [schemaError, setSchemaError] = useState("");
  const [schemaAttempt, setSchemaAttempt] = useState(0);
  const [invalidField, setInvalidField] = useState("");
  const [continueWithFieldLimit, setContinueWithFieldLimit] = useState(false);

  useEffect(() => {
    if (!requestTypeId) return undefined;

    let active = true;
    setSchema(null);
    setSchemaError("");
    invoke("getRequestType", { requestTypeId }).then(
      (response) => {
        if (active) setSchema(response);
      },
      (failure) => {
        if (active) setSchemaError(failure.message || "Jira could not load the fields for this request type.");
      },
    );
    return () => {
      active = false;
    };
  }, [requestTypeId, schemaAttempt]);

  const { values, expectedField } = drafts[requestTypeId] ?? emptyDraft;
  const typeOptions = requestTypes.map((type) => ({ label: type.name, value: type.id }));
  const fields = schema?.id === requestTypeId ? schema.fields : [];
  const errorTargets = schema?.id === requestTypeId ? schema.errorTargets ?? fields : [];
  const errorTargetOptions = [anyValidationError, ...expectedErrorOptions(errorTargets)];
  const selectedErrorTarget = errorTargetOptions.find((option) => option.value === expectedField);
  const savedTargetLabel = savedCase?.requestTypeId === requestTypeId && savedCase.expected?.fieldKey === expectedField
    ? savedCase.expected.fieldLabel : null;
  const fieldsByKey = new Map(fields.map((field) => [field.key, field]));
  const unavailableValues = Object.entries(values).filter(([key, value]) => {
    const field = fieldsByKey.get(key);
    if (!field) return true;
    if (value == null || value === "" || (Array.isArray(value) && value.length === 0)) return false;
    if (field.kind === "text" || field.kind === "textarea" || field.kind === "assets") return typeof value !== "string";
    if (field.kind === "number") return typeof value !== "number" && typeof value !== "string";
    if ((field.kind === "multiSelect") !== Array.isArray(value)) return true;
    const choices = new Set(field.choices?.map((choice) => choice.value));
    const selected = Array.isArray(value) ? value : [value];
    return selected.some((choice) => !choices.has(choice));
  }).map(([key]) => key);
  const missingExpectedField = expectedOutcome === "fail" && !selectedErrorTarget;
  const hasUnavailableFields = unavailableValues.length > 0 || missingExpectedField;
  const schemaLoaded = Boolean(schema && schema.id === requestTypeId);
  const checkFirstCase = firstCase && !savedCase;
  const unavailableRequiredFields = schemaLoaded ? schema.unavailableRequiredFields ?? [] : [];
  const showFirstCaseWarning = checkFirstCase && unavailableRequiredFields.length > 0 && !continueWithFieldLimit;
  const canAuthorCase = !checkFirstCase || (schemaLoaded && !showFirstCaseWarning);
  const sampleFields = firstCase ? fields.filter(({ key, kind }) => (
    Object.hasOwn(sampleText, key) && (kind === "text" || kind === "textarea")
  )) : [];

  function updateDraft(update) {
    setDrafts((current) => ({
      ...current,
      [requestTypeId]: update(current[requestTypeId] ?? emptyDraft),
    }));
  }

  function selectRequestType(option) {
    const typeId = option?.value ?? "";
    if (typeId === requestTypeId) return;
    setRequestTypeId(typeId);
    setInvalidField("");
    setContinueWithFieldLimit(false);
  }

  function fillSampleText() {
    setName((current) => current.trim() ? current : `${schema.name} sample`.slice(0, 100));
    updateDraft((draft) => {
      const filled = { ...draft.values };
      for (const { key } of sampleFields) {
        const value = filled[key];
        if (value == null || (typeof value === "string" && !value.trim())) filled[key] = sampleText[key];
      }
      return { ...draft, values: filled };
    });
  }

  async function submit() {
    if (!canAuthorCase || !name.trim() || !schemaLoaded || hasUnavailableFields || busy) return;

    const answers = {};
    for (const field of fields) {
      const value = values[field.key];
      if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) continue;

      if (field.kind === "number") {
        if (!String(value).trim()) continue;
        if (!Number.isFinite(Number(value))) {
          setInvalidField(field.key);
          return;
        }
      }
      answers[field.key] = field.kind === "number" ? Number(value) : value;
    }

    setInvalidField("");
    await onSave({
      ...(savedCase && !duplicate ? { id: savedCase.id, version: savedCase.version } : {}),
      name: name.trim(),
      requestTypeId,
      values: answers,
      expected: {
        outcome: expectedOutcome,
        ...(expectedOutcome === "fail" && expectedField ? { fieldKey: expectedField } : {}),
      },
    });
  }

  const requestTypePicker = (
    <Stack space="space.050">
      <Label labelFor="case-request-type">Request type</Label>
      <Select
        inputId="case-request-type"
        autoFocus={checkFirstCase}
        isRequired
        isDisabled={busy || duplicate}
        options={typeOptions}
        placeholder="Select a request type"
        value={typeOptions.find((option) => option.value === requestTypeId) ?? null}
        onChange={selectRequestType}
      />
    </Stack>
  );

  return (
    <Box backgroundColor="color.background.neutral" padding="space.200">
      <Form onSubmit={submit}>
        <Stack space="space.150">
          <Heading size="medium" as="h2">{duplicate ? "Duplicate case" : savedCase ? "Edit case" : "New case"}</Heading>
          {checkFirstCase && requestTypePicker}
          {canAuthorCase && (
            <Stack space="space.050">
              <Label labelFor="case-name">Case name</Label>
              <Textfield
                id="case-name"
                autoFocus={!checkFirstCase || continueWithFieldLimit}
                isRequired
                isDisabled={busy}
                maxLength={100}
                placeholder="Name this case"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Stack>
          )}
          {!checkFirstCase && requestTypePicker}

          {requestTypeId && !schemaLoaded && !schemaError && (
            <Inline space="space.100" alignBlock="center">
              <Spinner size="small" label="Loading request fields" />
              <Text>Loading request fields…</Text>
            </Inline>
          )}
          {schemaError && (
            <SectionMessage title="Unable to load request fields" appearance="error">
              <Stack space="space.100">
                <Text>{schemaError}</Text>
                <Button type="button" onClick={() => setSchemaAttempt((attempt) => attempt + 1)}>Retry</Button>
              </Stack>
            </SectionMessage>
          )}

          {showFirstCaseWarning && (
            <Box role="status">
              <SectionMessage title="Required fields this editor cannot fill" appearance="warning">
                <Stack space="space.100">
                  <Text>{unavailableRequiredFields.join(", ")}</Text>
                  <Text>Choose another request type for your first accepted case. You can continue if you want to test this type.</Text>
                  <Button type="button" onClick={() => setContinueWithFieldLimit(true)}>Continue with this type</Button>
                </Stack>
              </SectionMessage>
            </Box>
          )}

          {canAuthorCase && schemaLoaded && (
            <Stack space="space.150">
              <Heading size="small" as="h3">Synthetic answers</Heading>
              <Text>Use fictional data. Leave an answer blank to test how Jira handles it.</Text>
              {sampleFields.length > 0 && (
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Button type="button" isDisabled={busy} onClick={fillSampleText}>Fill sample text</Button>
                  <Text size="small">Fills empty summary or description fields. Add any other answers Jira needs.</Text>
                </Inline>
              )}
              {schema.warnings?.length > 0 && (
                <SectionMessage title="Some fields are unavailable" appearance="warning">
                  {schema.warnings.map((warning, index) => <Text key={index}>{warning}</Text>)}
                </SectionMessage>
              )}
              {unavailableValues.length > 0 && (
                <SectionMessage title="Review this case before saving" appearance="warning">
                  <Stack space="space.100">
                    <Text>Review these saved answers before saving this case:</Text>
                    {unavailableValues.map((key) => (
                      <Text key={key}>{fieldsByKey.get(key)?.label ?? key} · {fieldsByKey.has(key)
                        ? "Choose a current answer below."
                        : "Jira no longer exposes this field to the editor. Check the request form and field configuration."}</Text>
                    ))}
                    <Text>Clearing an answer removes it from this case. Supply a current choice for a required field if you expect Jira to accept the request.</Text>
                    <Button type="button" isDisabled={busy} onClick={() => setSchemaAttempt((attempt) => attempt + 1)}>
                      Refresh request fields
                    </Button>
                    <Button type="button" isDisabled={busy} onClick={() => updateDraft((draft) => ({
                      ...draft,
                      values: Object.fromEntries(Object.entries(draft.values).filter(([key]) => !unavailableValues.includes(key))),
                    }))}>
                      Clear unavailable answers
                    </Button>
                  </Stack>
                </SectionMessage>
              )}
              {fields.map((field) => (
                <AnswerInput
                  key={field.key}
                  field={field}
                  disabled={busy}
                  value={values[field.key]}
                  invalid={invalidField === field.key}
                  unavailable={unavailableValues.includes(field.key)}
                  onChange={(value) => {
                    if (invalidField === field.key) setInvalidField("");
                    updateDraft((draft) => ({ ...draft, values: { ...draft.values, [field.key]: value } }));
                  }}
                />
              ))}
            </Stack>
          )}

          {canAuthorCase && (
            <Stack space="space.050">
              <Label labelFor="case-expected">Expected outcome</Label>
              <Select
                inputId="case-expected"
                isDisabled={busy}
                options={outcomes}
                value={outcomes.find((outcome) => outcome.value === expectedOutcome)}
                onChange={(option) => setExpectedOutcome(option?.value ?? "pass")}
              />
            </Stack>
          )}
          {canAuthorCase && expectedOutcome === "fail" && schemaLoaded && (
            <Stack space="space.050">
              <Label labelFor="case-expected-field">Expected error field</Label>
              <Select
                inputId="case-expected-field"
                isDisabled={busy}
                isInvalid={missingExpectedField}
                options={errorTargetOptions}
                placeholder="Choose an expected error"
                value={selectedErrorTarget ?? null}
                onChange={(option) => updateDraft((draft) => ({ ...draft, expectedField: option?.value ?? draft.expectedField }))}
              />
              {missingExpectedField && (
                <Box role="alert">
                  <Text color="color.text.danger" size="small">
                    The expected error target “{savedTargetLabel || expectedField}” is unavailable.
                    Choose another target or select Any validation error before saving.
                  </Text>
                </Box>
              )}
            </Stack>
          )}
          {error && (
            <SectionMessage title="Case could not be saved" appearance="error">
              <Text>{error}</Text>
            </SectionMessage>
          )}
          {canAuthorCase && (!name.trim() || !requestTypeId) && <HelperMessage>Enter a case name and choose a request type to save.</HelperMessage>}
          <Inline space="space.100">
            {canAuthorCase && (
              <Button
                appearance="primary"
                type="submit"
                isDisabled={busy || !name.trim() || !schemaLoaded || hasUnavailableFields}
              >
                {busy ? "Saving…" : "Save case"}
              </Button>
            )}
            <Button type="button" isDisabled={busy} onClick={onCancel}>Cancel</Button>
          </Inline>
        </Stack>
      </Form>
    </Box>
  );
}

export default CaseEditor;
