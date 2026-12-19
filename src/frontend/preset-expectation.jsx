import React, { useState } from "react";
import { Button, Inline, Label, Link, Lozenge, SectionMessage, Select, Stack, Text } from "@forge/react";
import { invoke } from "@forge/bridge";
import { presetActualEvidence, presetUnverifiedGuidance } from "../domain/preset-checks.js";
import { requestFormUrl } from "./work-type-coverage";

const statuses = {
  matched: { label: "Preset matched", appearance: "success" },
  mismatch: { label: "Preset mismatch", appearance: "removed" },
  unverified: { label: "Preset unverified", appearance: "moved" },
  "needs-run": { label: "Preset needs run", appearance: "inprogress" },
};

export function PresetResult({ expectation, check, name, projectKey }) {
  const { label, appearance } = statuses[check.status];
  const requestForm = requestFormUrl(projectKey, expectation.requestTypeId);
  if (check.status === "matched") {
    return <Text>{name ?? expectation.requestTypeName} · {expectation.fieldName} · Matched in last run: {check.actual}</Text>;
  }
  return (
    <Stack space="space.050">
      <Inline space="space.100" shouldWrap>
        <Text weight="semibold">{name ?? expectation.requestTypeName} · {expectation.fieldName}</Text>
        <Lozenge appearance={appearance}>{label}</Lozenge>
      </Inline>
      <Text>Expected · {expectation.expected}</Text>
      {check.status !== "needs-run" && <Text>Last run · {presetActualEvidence(check) ?? "Unverified"}</Text>}
      {check.status === "needs-run" && <Text size="small">Run the saved suite to verify this preset.</Text>}
      {check.reason === "preset-field-visible" && (
        <Text size="small">Jira reported this field as visible in both reads. If it should still be hidden, check the request form and restore the hidden preset, then rerun.</Text>
      )}
      {["preset-unreported", "no-preset"].includes(check.reason) ? (
        <Text size="small">
          {check.reason === "preset-unreported" && (presetUnverifiedGuidance(check) + " ")}
          Open the request form and expand {expectation.fieldName}. Check which option shows Clear default. If the intended option needs to be set, choose Set as default beside it, save changes, then rerun.
        </Text>
      ) : check.status === "unverified" && (
        <Text size="small">{check.labelChanged
          ? "Jira returned the same option ID with a different label. Check the option before updating the expectation."
          : presetUnverifiedGuidance(check) ?? "Jira did not verify this preset. Rerun before relying on it."}</Text>
      )}
      {requestForm && check.status !== "matched" && (
        <Link href={requestForm} openNewTab>Open {name ?? expectation.requestTypeName} request form</Link>
      )}
    </Stack>
  );
}

export function PresetEditor({ type, projectKey, expectation, disabled, onReload, onSave }) {
  const [fields, setFields] = useState(null);
  const [openedWorkTypeId, setOpenedWorkTypeId] = useState(null);
  const [saveUnverified, setSaveUnverified] = useState(false);
  const [fieldId, setFieldId] = useState("");
  const [optionId, setOptionId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const field = fields?.find((item) => item.fieldId === fieldId);
  const invalidEditor = saveUnverified || (fields !== null && openedWorkTypeId !== type.workTypeId);
  const requestForm = requestFormUrl(projectKey, type.id);

  async function open() {
    setLoading(true);
    setError("");
    setSaveUnverified(false);
    const workTypeId = type.workTypeId;
    try {
      setFields(await invoke("getPresetFields", { requestTypeId: type.id, workTypeId }));
      setOpenedWorkTypeId(workTypeId);
      setFieldId(expectation?.fieldId ?? "");
      setOptionId(expectation?.optionId ?? "");
    } catch (failure) {
      setError(failure?.message || "Jira could not read hidden request fields.");
    } finally {
      setLoading(false);
    }
  }

  function submit() {
    if (disabled || invalidEditor || !field?.options.some(({ value }) => value === optionId)) return;
    void onSave({ currentId: expectation?.id, requestTypeId: type.id, workTypeId: openedWorkTypeId, fieldId, optionId },
      () => setFields(null), () => setSaveUnverified(true));
  }

  return (
    <Stack space="space.075">
      {fields === null ? (
        <Inline>
          <Button isDisabled={disabled || loading || saveUnverified} onClick={open}>
            {loading ? "Reading hidden fields…" : expectation ? "Edit preset expectation" : "Set a hidden preset expectation"}
          </Button>
          {saveUnverified && <Button isDisabled={disabled || loading} onClick={() => onReload(() => setSaveUnverified(false))}>Reload workspace</Button>}
        </Inline>
      ) : (
        <Stack space="space.075">
          <Text weight="semibold">Hidden preset for {type.name}</Text>
          {fields.length ? (
            <Stack space="space.050">
              <Label labelFor="preset-field">Hidden single-choice field</Label>
              <Select inputId="preset-field" options={fields.map((item) => ({ value: item.fieldId, label: item.name }))}
                value={field ? { value: fieldId, label: field.name } : null} isDisabled={disabled || invalidEditor}
                onChange={(choice) => { setFieldId(choice?.value ?? ""); setOptionId(""); }} />
              {field && (
                <Stack space="space.050">
                  <Label labelFor="preset-option">Expected option</Label>
                  <Select inputId="preset-option" options={field.options} isDisabled={disabled || invalidEditor}
                    value={field.options.find(({ value }) => value === optionId) ?? null}
                    onChange={(choice) => setOptionId(choice?.value ?? "")} />
                  <Text size="small">{field.currentLabel ? `Current Jira setting · ${field.currentLabel}` : "Jira did not report a current option. In the request form, check which option shows Clear default."}</Text>
                </Stack>
              )}
            </Stack>
          ) : <Text>Jira returned no hidden single-choice fields with named options for this request type.</Text>}
          {requestForm && (fields.length === 0 || field) && (
            <Link href={requestForm} openNewTab>Open {type.name} request form</Link>
          )}
          {invalidEditor && <Text>These choices could not be confirmed. Cancel, reload the workspace, then reopen the editor before saving.</Text>}
          <Inline space="space.100">
            <Button appearance="primary" isDisabled={disabled || invalidEditor || !field?.options.some(({ value }) => value === optionId)}
              onClick={submit}>Save preset expectation</Button>
            <Button appearance="subtle" isDisabled={disabled} onClick={() => setFields(null)}>Cancel</Button>
          </Inline>
        </Stack>
      )}
      {error && <SectionMessage appearance="error" title="Hidden presets could not be read">
        <Stack space="space.050">
          <Text>{error}</Text>
          <Button isDisabled={disabled || loading} onClick={() => onReload(() => setSaveUnverified(false))}>Reload workspace</Button>
        </Stack>
      </SectionMessage>}
    </Stack>
  );
}
