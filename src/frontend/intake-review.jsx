import React, { useEffect, useRef, useState } from "react";
import { Button, Heading, Inline, Label, Link, Lozenge, SectionMessage, Select, Stack, Text } from "@forge/react";
import { invoke } from "@forge/bridge";
import { requestFormUrl } from "./work-type-coverage";

const routeMessages = {
  unmapped: "Jira did not report a work type for this request type.",
  unavailable: "Hidden-field settings could not be read for this route. Check permissions or retry.",
  "not-reported": "Jira reported no supported hidden single-choice fields. This does not verify other hidden settings.",
};

export function SyntheticFirstCase({ requestTypes, disabled, onLoad }) {
  const [choice, setChoice] = useState(null);
  const options = requestTypes.map(({ id, name }) => ({ value: id, label: name ?? id }));
  const selected = options.find(({ value }) => value === choice);
  return (
    <Stack space="space.075">
      <Text>For a quick start, save a fictional case for a request type that accepts standard text. For forms needing business inputs, create a case yourself.</Text>
      <Label labelFor="synthetic-type">Request type for the sample</Label>
      <Select inputId="synthetic-type" isDisabled={disabled} options={options} value={selected ?? null}
        onChange={(option) => setChoice(option?.value ?? null)} />
      <Inline>
        <Button isDisabled={disabled || !selected} onClick={() => onLoad(choice)}>Save synthetic first case</Button>
      </Inline>
      <Text size="small">Only saves sample inputs in Replay. Nothing is submitted to the Jira portal or used as a baseline.</Text>
    </Stack>
  );
}

export default function IntakeReview({ projectKey, presetExpectations, requestTypes, editorOpen, disabled, onPin, onAddCase, onReload }) {
  const [snapshot, setSnapshot] = useState(null);
  const [selected, setSelected] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [scanInvalidated, setScanInvalidated] = useState(false);
  const [workspaceReloadRequired, setWorkspaceReloadRequired] = useState(false);
  const [confirmationFailed, setConfirmationFailed] = useState(false);
  const scanInFlight = useRef(false);
  const pinned = new Map(presetExpectations.map((item) => [item.requestTypeId, item]));
  const currentTypes = new Map(requestTypes.map((item) => [item.id, item]));
  const selectionCount = Object.keys(selected).length;
  const workspaceNeedsReload = Object.values(selected).some(({ requestTypeId, workTypeId }) =>
    currentTypes.get(requestTypeId)?.workTypeId !== workTypeId);
  const draft = (snapshot?.routes ?? []).flatMap((route) => {
    const choice = selected[route.id];
    return choice ? [{ route, field: route.fields.find((item) => item.fieldId === choice.fieldId), choice }] : [];
  });
  const confirmation = draft.filter(({ route, field, choice }) => field && !pinned.has(route.id)
    && currentTypes.get(route.id)?.workTypeId === choice.workTypeId
    && field.observation === "reported" && field.optionId === choice.optionId
    && field.optionLabel === choice.observedLabel);
  const selectionNeedsRefresh = confirmation.length !== selectionCount;
  // Once a choice is known stale, a workspace reload alone must not make it savable again.
  useEffect(() => {
    if (selectionNeedsRefresh) setScanInvalidated(true);
  }, [selectionNeedsRefresh]);
  useEffect(() => {
    if (workspaceNeedsReload) setWorkspaceReloadRequired(true);
  }, [workspaceNeedsReload]);

  const scanDisabled = disabled || loading || selectionCount > 0 || workspaceReloadRequired;
  const choicesDisabled = disabled || loading || Boolean(error) || scanInvalidated || workspaceReloadRequired;
  const saveDisabled = choicesDisabled || selectionNeedsRefresh;

  async function inspect(offset = 0) {
    if (scanDisabled || scanInFlight.current) return;
    scanInFlight.current = true;
    setLoading(true);
    setError("");
    try {
      setSnapshot(await invoke("discoverIntake", { offset }));
      setScanInvalidated(false);
      setConfirmationFailed(false);
    } catch (failure) {
      setError(failure?.message || "Jira did not return the request types.");
    } finally {
      scanInFlight.current = false;
      setLoading(false);
    }
  }

  function toggle(route, field) {
    if (choicesDisabled || scanInFlight.current) return;
    setSelected((previous) => {
      const next = { ...previous };
      if (next[route.id]?.fieldId === field.fieldId) delete next[route.id];
      else next[route.id] = { requestTypeId: route.id, workTypeId: route.workTypeId,
        fieldId: field.fieldId, optionId: field.optionId, observedLabel: field.optionLabel };
      return next;
    });
  }

  // Keep pending choices and stale-workspace checks alive while the case editor is visible.
  if (editorOpen) return null;

  return (
    <Stack space="space.100">
      <Heading size="medium" as="h2">Discover intake settings</Heading>
      <Text>Read what Jira reports for the request types you can access. An observed value is not an approved expectation. To declare a different option, use Check a shared work type.</Text>
      <Inline>
        <Button isDisabled={scanDisabled || !requestTypes.length} onClick={() => void inspect()}>
          {loading ? "Reading Jira settings…" : snapshot ? "Scan again" : "Read request types and hidden presets"}
        </Button>
      </Inline>
      {error && <SectionMessage appearance="warning" title="Intake scan unavailable">
        <Stack space="space.050">
          <Text>{error}</Text>
          {snapshot && <Text>The previous scan is still shown. Retry the scan or page before selecting settings.</Text>}
        </Stack>
      </SectionMessage>}
      {workspaceReloadRequired && (
        <SectionMessage title="Reload the workspace before scanning again" appearance="warning">
          <Stack space="space.050">
            <Text>{confirmationFailed ? "Request Replay could not confirm these selections with Jira."
              : "A selected request type no longer matches the loaded workspace."} Reload the workspace first. Any selections will stay visible until you clear them.</Text>
            <Button isDisabled={disabled || loading} appearance="subtle"
              onClick={() => onReload(() => setWorkspaceReloadRequired(false))}>Reload workspace</Button>
          </Stack>
        </SectionMessage>
      )}
      {!selectionCount && scanInvalidated && !workspaceReloadRequired && (
        <Text size="small">Scan again to check current Jira settings before selecting an expectation.</Text>
      )}
      {snapshot && (
        <Stack space="space.100">
          <Text size="small">Checked at {new Date(snapshot.at).toLocaleString()} · Showing {snapshot.routes.length} of {snapshot.total} request types Jira returned.</Text>
          {snapshot.routes.map((route) => (
            <Stack key={route.id} space="space.050">
              <Inline alignBlock="center" space="space.075" shouldWrap>
                <Text weight="semibold">{route.name ?? route.id}</Text>
                <Lozenge>{route.workTypeId ? "Work type " + route.workTypeId : "Work type unverified"}</Lozenge>
                {onAddCase && <Button appearance="subtle" isDisabled={disabled} onClick={() => onAddCase(route.id)}>Add case</Button>}
              </Inline>
              {routeMessages[route.status] && <Text size="small">{routeMessages[route.status]}</Text>}
              {pinned.has(route.id) && <Text size="small">
                {pinned.get(route.id).workTypeId === route.workTypeId
                  ? "Declared: " + pinned.get(route.id).fieldName + " · " + pinned.get(route.id).expected
                  : "The saved expectation belongs to a different work type. Review it before editing."}
              </Text>}
              {route.fields.map((field) => (
                <Inline key={field.fieldId} alignBlock="center" space="space.075" shouldWrap>
                  <Text>{field.name} · {field.observation === "reported" ? "Jira reports " + field.optionLabel
                    : field.observation === "no-preset" ? "Jira reports no preset"
                      : field.reason === "preset-label-unreported" ? "Jira reported an ID but no option name" : "Preset unverified"}</Text>
                  {!pinned.has(route.id) && field.observation === "reported" && (
                    <Button isDisabled={choicesDisabled} appearance="subtle" onClick={() => toggle(route, field)}>
                      {selected[route.id]?.fieldId === field.fieldId ? "Unselect" : "Select as intended"}
                    </Button>
                  )}
                </Inline>
              ))}
              {route.additionalFields > 0 && <Text size="small">{route.additionalFields} more fields not shown. Open the request form to review them.</Text>}
              {requestFormUrl(projectKey, route.id) && <Link href={requestFormUrl(projectKey, route.id)} openNewTab>
                Open {route.name ?? `request type ${route.id}`} request form
              </Link>}
            </Stack>
          ))}
          <Inline space="space.075" shouldWrap>
            {snapshot.previous !== null && <Button isDisabled={scanDisabled} onClick={() => void inspect(snapshot.previous)}>Previous request types</Button>}
            {snapshot.next !== null && <Button isDisabled={scanDisabled} onClick={() => void inspect(snapshot.next)}>More request types</Button>}
          </Inline>
          {selectionCount > 0 && (
            <SectionMessage title="Confirm the intended settings"
              appearance={selectionNeedsRefresh || scanInvalidated ? "warning" : "information"}>
              <Stack space="space.075">
                <Text>These are the values Jira reported in this scan. Saving declares them as intended; it does not change Jira or replace the pinned baseline.</Text>
                {draft.map(({ route, field, choice }) => (
                  <Text key={choice.requestTypeId}>
                    {route.name ?? route.id} · {field?.name ?? choice.fieldId} · Intended: {choice.observedLabel}
                  </Text>
                ))}
                {selectionNeedsRefresh || scanInvalidated
                  ? <Text>{workspaceReloadRequired
                    ? "After reloading the workspace, clear these selections and scan again. Old selections cannot be saved."
                    : "These selections no longer match verified settings. Clear them and scan again before saving."}</Text>
                  : <Text>Save or clear your selections before scanning again or changing pages. Jira will recheck the values before saving.</Text>}
                <Inline space="space.075" shouldWrap>
                  <Button appearance="primary" isDisabled={saveDisabled}
                    onClick={() => {
                      if (!saveDisabled && !scanInFlight.current) onPin(confirmation.map(({ choice }) => choice),
                        () => setSelected({}), () => {
                          setConfirmationFailed(true);
                          setScanInvalidated(true);
                          setWorkspaceReloadRequired(true);
                        });
                    }}>
                    Save {selectionCount} selected {selectionCount === 1 ? "expectation" : "expectations"}
                  </Button>
                  <Button isDisabled={disabled} appearance="subtle" onClick={() => setSelected({})}>Clear selections</Button>
                </Inline>
              </Stack>
            </SectionMessage>
          )}
        </Stack>
      )}
    </Stack>
  );
}
