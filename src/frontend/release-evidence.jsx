import React, { useEffect, useState } from "react";
import { invoke } from "@forge/bridge";
import { presetActualEvidence, presetUnverifiedGuidance } from "../domain/preset-checks.js";
import { Button, CodeBlock, DynamicTable, Inline, Link, Lozenge, SectionMessage, Stack, Text } from "@forge/react";
import { releaseHandoff } from "./release-review";

const appearances = {
  hold: { label: "Hold", tone: "error", lozenge: "removed" },
  incomplete: { label: "Incomplete", tone: "warning", lozenge: "moved" },
  passed: { label: "Saved checks passed", tone: "confirmation", lozenge: "success" },
};

function displayTime(value) {
  if (!value) return "not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unavailable" : date.toLocaleString();
}

export default function ReleaseEvidence({ review, workspaceEvidenceUnverified = false }) {
  const [showCopy, setShowCopy] = useState(false);
  const [internal, setInternal] = useState(false);
  const [linkEvidence, setLinkEvidence] = useState(null);
  useEffect(() => {
    if (workspaceEvidenceUnverified || !showCopy || !internal || !review.runId) return;
    let active = true;
    const { runId, projectKey } = review;
    invoke("getRepairLinkOrigin").then(
      (origin) => { if (active) setLinkEvidence({ runId, projectKey, origin }); },
      () => { if (active) setLinkEvidence({ runId, projectKey, origin: null }); },
    );
    return () => { active = false; };
  }, [workspaceEvidenceUnverified, showCopy, internal, review.runId, review.projectKey]);
  const linkResult = internal && linkEvidence?.runId === review.runId && linkEvidence?.projectKey === review.projectKey
    ? linkEvidence : null;
  const { tone } = appearances[review.status];
  const rows = [...review.routes].sort((a, b) =>
    ["hold", "incomplete", "passed"].indexOf(a.status) - ["hold", "incomplete", "passed"].indexOf(b.status)
  ).map((route) => ({
    key: route.id,
    cells: [
      { content: <Stack space="space.050">
        <Text weight="semibold">{route.name ?? route.id}</Text>
        <Text size="small">{route.mapped ? "Work type " + route.workTypeId : "Work type unverified"}</Text>
      </Stack> },
      { content: <Stack space="space.050">
        <Lozenge appearance={appearances[route.status].lozenge}>{appearances[route.status].label}</Lozenge>
        <Text size="small">{route.passes} of {route.caseCount} saved cases verified as expected</Text>
        {route.rejectionDetailsIncomplete && <Text size="small">Rejection locations for a saved check were not verified.</Text>}
        {route.presetCount === 0 && <Text size="small">No preset expectation saved</Text>}
      </Stack> },
      { content: <Stack space="space.050">
        {route.checks.map(({ expectation, check }) => {
          const guidance = presetUnverifiedGuidance(check);
          return <Stack key={expectation.id} space="space.025">
            <Text>{expectation.fieldName} · Intended: {expectation.expected}
              {check.status === "needs-run" ? " · Needs run"
                : ` · Last run: ${presetActualEvidence(check) ?? "Unverified"} · ${check.status}`}</Text>
            {guidance && <Text size="small">{guidance}</Text>}
          </Stack>;
        })}
        {route.failed.map((issue) => (
          <Stack key={issue.caseId} space="space.050">
            <Text>Validation · Intended: {issue.expected} · Jira: {issue.observed}</Text>
            {issue.locations.length > 0 && <Text size="small">Reported at {issue.locations.join(", ")}</Text>}
          </Stack>
        ))}
        {route.shared.map((flag) => (
          <Text key={flag.id} size="small">
            {flag.label} was reported on {flag.routes.map(({ name }) => name).join(", ")}.
            Check whether the setting is shared by this work type; Jira did not confirm the cause.
          </Text>
        ))}
        {!workspaceEvidenceUnverified && route.schemeUrl && <Link href={route.schemeUrl} openNewTab>Check the work type's field settings</Link>}
        {!workspaceEvidenceUnverified && route.status !== "passed" && route.formUrl && <Link href={route.formUrl} openNewTab>
          Open {route.name ?? `request type ${route.id}`} request form settings
        </Link>}
        {!route.available && <Text size="small">{route.tracked
          ? "Tracked request type not returned by Jira."
          : "Request type not returned by Jira."}</Text>}
        {route.available && !route.mapped && <Text size="small">Jira did not report a work type.</Text>}
      </Stack> },
    ],
  }));

  return (
    <SectionMessage title={review.label} appearance={tone}>
      <Stack space="space.100">
        <Text>Checked at {displayTime(review.at)} · Baseline {displayTime(review.baselineAt)}</Text>
        <Text>{review.totals.hold} on hold · {review.totals.passed} passed their saved checks · {review.totals.incomplete} incomplete</Text>
        {review.historical && <Text>The completed run is historical. Rerun to check the saved cases and expectations.</Text>}
        {review.previousHold && <Text>The previous run recorded a Hold. That finding is not included in the counts above.</Text>}
        {review.inventoryIncomplete && <Text>{review.legacyInventory
          ? "This older run did not record a complete request type inventory. Rerun before trusting coverage or saving a baseline."
          : "Jira did not confirm the full request type list during this run. Rerun before trusting coverage or saving a baseline."}</Text>}
        <Text size="small">Advisory only. These results describe the saved checks at the recorded time. They do not monitor later Jira edits or verify customer access, queues or SLAs. Replay validates as you without creating Jira tickets.</Text>
        {rows.length > 0 && (
          <DynamicTable label="Advisory evidence by request type" rows={rows} rowsPerPage={6} head={{ cells: [
            { key: "route", content: "Request type" },
            { key: "decision", content: "Recorded evidence" },
            { key: "repair", content: "What to check or fix" },
          ] }} />
        )}
        {workspaceEvidenceUnverified && <Text>Run the suite again to verify current checks and reenable copying evidence.</Text>}
        {!workspaceEvidenceUnverified && review.runId && (
          <Inline space="space.075" shouldWrap>
            <Button onClick={() => { setShowCopy(!showCopy); setInternal(false); setLinkEvidence(null); }}>
              {showCopy ? "Hide evidence text" : "Show evidence to copy"}
            </Button>
            {showCopy && <Button appearance="subtle" onClick={() => { setInternal(!internal); setLinkEvidence(null); }}>
              {internal ? "Use redacted text" : "Include internal Jira labels and verified settings links"}
            </Button>}
          </Inline>
        )}
        {!workspaceEvidenceUnverified && showCopy && (
          <Stack space="space.050">
            <Text size="small">{internal
              ? "For authorized internal reviewers only. Select the text below and copy it."
              : "Select and copy the redacted text below. It contains no case answers or raw Jira errors."}</Text>
            {internal && !linkResult ? <Text>Verifying the Jira site for repair links…</Text>
              : <CodeBlock language="text" showLineNumbers={false} shouldWrapLongLines
                text={releaseHandoff(review, { includeInternalDetails: internal, siteOrigin: linkResult?.origin })} />}
          </Stack>
        )}
      </Stack>
    </SectionMessage>
  );
}
