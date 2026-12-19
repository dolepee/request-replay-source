import React, { useEffect, useRef, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from "@forge/react";
import { invoke } from "@forge/bridge";
import CaseEditor from "./case-editor";
import Coverage, { WorkTypeCheck } from "./coverage";
import RunButton from "./run-button";
import IntakeReview, { SyntheticFirstCase } from "./intake-review";
import ReleaseEvidence from "./release-evidence";
import { releaseReview } from "./release-review";
import { presetActualEvidence } from "../domain/preset-checks.js";
import { hasConfirmedCaseWorkTypes } from "../domain/work-type-evidence.js";
import { incompleteRejectionEvidence } from "../domain/rejection-evidence.js";
import { fieldSettingsSummaryUrl, replayPassEvidence, scopedPresets, requestFormUrl, sharedFieldFailures } from "./work-type-coverage";

const verdictLabels = {
  pass: { text: "As expected", appearance: "success" },
  fail: { text: "Unexpected result", appearance: "removed" },
  error: { text: "Unable to validate", appearance: "moved" },
};
const changeLabels = {
  new: { text: "No baseline", appearance: "default" },
  baseline: { text: "Baseline", appearance: "default" },
  unchanged: { text: "Unchanged", appearance: "default" },
  regression: { text: "Regression", appearance: "removed" },
  recovery: { text: "Recovered", appearance: "success" },
  "case-changed": { text: "Case edited", appearance: "inprogress" },
  "comparison-unavailable": { text: "Comparison unavailable", appearance: "moved" },
  inconclusive: { text: "Inconclusive", appearance: "moved" },
};

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(date);
}

function statusChip(status, historical = false) {
  return <Lozenge appearance={historical && status.appearance === "success" ? "default" : status.appearance}>{status.text}</Lozenge>;
}

function rejectionExpectation(label, hasExactTarget) {
  if (label) return `Reject at ${label}`;
  return hasExactTarget ? "Reject at the selected field or question" : "Reject with any Jira validation error";
}

function SavedCases({ cases, requestTypes, disabled, canAddCase, onEdit, onDuplicate, onRemove }) {
  const namesById = new Map(requestTypes.map((type) => [type.id, type.name]));
  const rows = cases.map((item) => ({
    key: item.id,
    cells: [
      { key: item.name, content: <Text weight="semibold">{item.name}</Text> },
      { content: namesById.get(item.requestTypeId) ?? (
        <Stack space="space.050">
          {item.requestTypeName && <Text>{item.requestTypeName}</Text>}
          <Lozenge appearance="moved">Removed or unavailable</Lozenge>
        </Stack>
      ) },
      { content: item.expected.outcome === "fail"
        ? rejectionExpectation(item.expected.fieldLabel, item.expected.fieldKey)
        : "Accept" },
      { content: (
        <Inline space="space.050" shouldWrap>
          <Button appearance="subtle" isDisabled={disabled || !requestTypes.length} onClick={() => onEdit(item)}>Edit</Button>
          <Button appearance="subtle" isDisabled={disabled || !canAddCase || !namesById.has(item.requestTypeId)}
            onClick={() => onDuplicate(item)}>Duplicate</Button>
          <Button appearance="subtle" isDisabled={disabled} onClick={() => onRemove(item)}>Delete</Button>
        </Inline>
      ) },
    ],
  }));

  return (
    <DynamicTable
      label="Saved cases"
      head={{ cells: [
        { key: "case", content: "Case", isSortable: true },
        { key: "type", content: "Request type" },
        { key: "expected", content: "Expected" },
        { key: "actions", content: "Actions" },
      ] }}
      rows={rows}
      rowsPerPage={10}
      emptyView={<Text>Save your first case to start a suite.</Text>}
    />
  );
}

function presetDescription(state) {
  if (state === "unreported") return "Field not reported by Jira";
  const [visible, required, preset] = state;
  const visibility = visible === null ? "Visibility unknown" : visible ? "Visible on portal" : "Hidden on portal";
  const requirement = required === null ? "Requirement unknown" : required ? "Required" : "Optional";
  let presetText = "Preset unknown";
  if (preset) presetText = preset.length ? `Preset ${preset[1] ?? `(option ${preset[0]})`}` : "No preset";
  return [visibility, requirement, presetText].join(" · ");
}

function PresetChange({ change, runAt, requestForm, checkPreset }) {
  const { id, label, before, after, beforeAt } = change;
  const previousPreset = before === "unreported" ? null : before[2];
  const previousOption = previousPreset?.length ? previousPreset[1] ?? `option ${previousPreset[0]}` : null;

  return (
    <Box padding="space.100" backgroundColor="color.background.neutral">
      <Stack space="space.050">
        <Text weight="semibold">Request field change · {label}</Text>
        <Text size="small">Field ID · {id}</Text>
        <Text size="small">Before · {formatTime(beforeAt)} · {presetDescription(before)}</Text>
        <Text size="small">After · {formatTime(runAt)} · {presetDescription(after)}</Text>
        {checkPreset && (
          <>
            <Text>Check “Use preset value and hide from portal” for this field in the request form.</Text>
            <Text size="small">{previousOption
              ? `Previously reported option · ${previousOption}`
              : "Jira did not expose the previous preset. Confirm the intended value before saving."}</Text>
            {requestForm && <Link href={requestForm} openNewTab>Open request form settings</Link>}
          </>
        )}
      </Stack>
    </Box>
  );
}

function ValidationDetail({ result, presetChange, runAt, projectKey, sharedField, allowRepair }) {
  const errors = result.errors ?? [];
  const repairableFailure = allowRepair && result.verdict === "fail"
    && result.outcome === "invalid" && result.expected?.outcome === "valid";
  const fieldNames = repairableFailure
    ? [...new Set(errors.filter(({ kind, id }) => kind === "field" && id).map(({ id, label }) => label || id))]
    : [];
  const requestForm = requestFormUrl(projectKey, result.requestTypeId);
  const schemeSettings = sharedField ? fieldSettingsSummaryUrl(projectKey) : null;
  const checkPreset = allowRepair && result.change === "regression" && presetChange
    && presetChange.after !== "unreported" && presetChange.after[0] === true && presetChange.after[1] === true
    && (presetChange.before === "unreported" || (presetChange.before[0] === false && presetChange.before[2]?.length !== 0));
  const expected = result.expected?.outcome === "invalid"
    ? rejectionExpectation(result.expectedLabel, result.expected.location)
    : null;
  const lastConclusive = result.verdict === "error" && ["pass", "fail"].includes(result.lastConclusiveVerdict)
    ? verdictLabels[result.lastConclusiveVerdict].text
    : null;
  const fallback = result.outcome === "valid" ? "Jira accepted the request." :
    result.outcome === "invalid" ? "Jira rejected the request." : "No validation result was returned.";

  return (
    <Stack space="space.050">
      {expected && <Text size="small">Expected · {expected}</Text>}
      {lastConclusive && <Text size="small">Last conclusive result · {lastConclusive}</Text>}
      {result.additionalRejection && <Text size="small">New rejection since baseline · {errors[0]?.label}</Text>}
      {incompleteRejectionEvidence(result) && (
        <Text size="small">This run did not verify all rejection locations for this case.</Text>
      )}
      {!errors.length && <Text>{fallback}</Text>}
      {errors.map((error, index) => (
        <Text key={index}>
          {error.label ? <Text as="span" weight="semibold">{error.label}. </Text> : null}
          {error.message}
        </Text>
      ))}
      {presetChange && <PresetChange change={presetChange} runAt={runAt}
        requestForm={requestForm} checkPreset={checkPreset} />}
      {!checkPreset && fieldNames.length > 0 && (
        <>
          {schemeSettings && (
            <Stack space="space.050">
              <Text size="small">Jira rejected {sharedField.label} on more than one request type for this work type. Check Fields in the space settings summary.</Text>
              <Link href={schemeSettings} openNewTab>Open space settings summary</Link>
            </Stack>
          )}
          {!schemeSettings && <Text size="small">Check {fieldNames.join(", ")} on the request form. If Jira shows an inherited requirement, check the work type’s field scheme.</Text>}
          {requestForm && <Link href={requestForm} openNewTab>
            {result.requestTypeName ? `Open ${result.requestTypeName} request form settings` : "Open request form settings"}
          </Link>}
        </>
      )}
    </Stack>
  );
}

function RequestTypeRollups({ results, historical, passUnverified }) {
  const requestTypes = new Map();
  for (const result of results) {
    let type = requestTypes.get(result.requestTypeId);
    if (!type) {
      type = { name: result.requestTypeName || "Unavailable request type", total: 0, passed: 0, errors: 0, regressions: 0, recoveries: 0 };
      requestTypes.set(result.requestTypeId, type);
    }
    type.total += 1;
    if (result.verdict === "pass" && !passUnverified(result)) type.passed += 1;
    if (result.verdict === "error" || passUnverified(result)) type.errors += 1;
    if (result.change === "regression") type.regressions += 1;
    if (result.change === "recovery" && !passUnverified(result)) type.recoveries += 1;
  }

  if (requestTypes.size < 2) return null;
  return (
    <Stack space="space.100">
      {Array.from(requestTypes, ([id, type]) => (
        <Inline key={id} space="space.100" alignBlock="center" shouldWrap>
          <Text weight="semibold">{type.name}</Text>
          <Lozenge appearance={!historical && type.passed === type.total ? "success" : "default"}>
            {`${type.passed} of ${type.total} as expected`}
          </Lozenge>
          {type.regressions > 0 && <Lozenge appearance="removed">{`${type.regressions} regressed`}</Lozenge>}
          {type.recoveries > 0 && <Lozenge appearance={historical ? "default" : "success"}>{`${type.recoveries} recovered`}</Lozenge>}
          {type.errors > 0 && <Lozenge appearance="moved">{`${type.errors} inconclusive`}</Lozenge>}
        </Inline>
      ))}
    </Stack>
  );
}

function resultPriority(result) {
  if (result.change === "regression") return 0;
  return result.verdict === "pass" ? 2 : 1;
}

const baselineWorkTypeHelp = "Jira did not confirm the work type for every saved case. Run the suite again before saving a baseline.";
const baselineRejectionHelp = "This run lacks complete rejection locations for a saved check. Review the validation details and rerun before setting a baseline.";

function FirstBaseline({ cases, requestTypes, run, canSave, presetBlocksBaseline, workTypesBlockBaseline, rejectionBlocksBaseline,
  action, modalOpen, onCreate, onRun, onSave, onReload, onQuickCase }) {
  const busy = Boolean(action || modalOpen);
  let help;
  let next;

  if (cases.length === 0) {
    if (requestTypes.length === 0) {
      help = "Add a request type under Space settings → Request management → Request types, then refresh this list.";
      next = <Button isDisabled={busy} onClick={onReload}>Refresh request types</Button>;
    } else {
      help = "Choose a request type from this space. Replay checks for required fields it can’t fill before you enter answers.";
      next = <Button appearance="primary" isDisabled={busy} onClick={onCreate}>Create first case</Button>;
    }
  } else if (canSave) {
    help = "All saved cases behaved as expected. Save this run to compare against future runs.";
    next = <Inline space="space.100" shouldWrap>
      <Button appearance="primary" isDisabled={busy} onClick={() => onSave(run.id)}>
        {action === "baseline" ? "Saving baseline…" : "Save as baseline"}
      </Button>
      <RunButton isDisabled={busy} onClick={onRun}>Run suite again</RunButton>
    </Inline>;
  } else {
    help = "Run your saved cases to check their expected outcomes against Jira.";
    if (run?.isCurrent === true) {
      if (run.requestTypeInventoryComplete !== true) {
        help = "Jira did not confirm the full request type list. Run the suite again before saving a baseline.";
      } else if (workTypesBlockBaseline) {
        help = baselineWorkTypeHelp;
      } else if (rejectionBlocksBaseline) {
        help = baselineRejectionHelp;
      } else if (presetBlocksBaseline) {
        help = "Verify all saved hidden presets in Check a shared work type before saving the baseline.";
      } else {
        help = "Review Jira’s validation details below. Edit any incorrect answers, then run the suite again.";
      }
    }
    next = <RunButton appearance="primary" isDisabled={busy} onClick={onRun}>
      {action === "running" ? "Running suite…" : "Run suite"}
    </RunButton>;
  }

  return (
    <Box padding="space.200" backgroundColor="color.background.neutral">
      <Stack space="space.100">
        <Heading size="medium" as="h2">Save your first baseline</Heading>
        <Text>{help}</Text>
        {next}
        {cases.length === 0 && requestTypes.length > 0 && (
          <SyntheticFirstCase requestTypes={requestTypes} disabled={busy} onLoad={onQuickCase} />
        )}
      </Stack>
    </Box>
  );
}

const staleRunMessages = {
  "cases-changed": "Saved cases changed after this run.",
  "preset-changed": "The saved hidden preset expectations changed after this run.",
  "run-unfinished": "The latest replay attempt has no confirmed result.",
  "run-failed": "The latest replay attempt failed.",
  "workspace-refreshing": "The workspace is being refreshed.",
  "workspace-refresh-failed": "Jira did not verify a workspace refresh."
};

function LastRun({ run, baseline, projectKey, requestTypes, isBusy, freshness, baselineAvailable, onSetBaseline }) {
  if (!run) return null;

  const summary = run.summary;
  const historical = run.isCurrent === false;
  const { mappingUnverified, passUnverified, unverifiedPasses, anyMappingUnverified } =
    replayPassEvidence(run, historical ? undefined : requestTypes);
  const verifiedRecoveries = run.results.filter((result) => result.change === "recovery" && !passUnverified(result)).length;
  const mismatches = run.presetChecks.filter(({ status }) => status === "mismatch");
  const earlierHold = historical && (summary.failed > 0 || mismatches.length > 0);
  const isPinnedRun = baseline?.id === run.id;
  const comparableChanges = ["unchanged", "regression", "recovery"];
  const orderedResults = [...run.results].sort((left, right) => resultPriority(left) - resultPriority(right));
  const sharedFields = !historical ? sharedFieldFailures(run.results, requestTypes, run) : [];
  const rows = orderedResults.map((result) => {
    const uncertainPass = passUnverified(result);
    const historicalChange = uncertainPass ? changeLabels.inconclusive
      : changeLabels[result.change] ?? changeLabels.inconclusive;
    const olderBaseline = !isPinnedRun && (result.baselineCaseChanged || result.change === "case-changed");
    const sharedField = sharedFields.find((field) => field.requestTypes.has(result.requestTypeId)
      && result.errors.some(({ kind, id }) => kind === "field" && id === field.id));
    return {
      key: result.caseId,
      cells: [
        { content: <Stack space="space.025">
          <Text weight="semibold">{result.name}</Text>
          <Text size="small">{result.requestTypeName}</Text>
        </Stack> },
        { content: statusChip(uncertainPass
          ? { text: mappingUnverified(result) ? "Work type unverified" : "Rejection details unverified", appearance: "moved" }
          : verdictLabels[result.verdict] ?? verdictLabels.error, historical) },
        { content: (
          <Stack space="space.050">
            <Inline space="space.050" shouldWrap>
              {isPinnedRun && statusChip(changeLabels.baseline)}
              {(!isPinnedRun || !["new", "case-changed", "comparison-unavailable"].includes(result.change)) && statusChip(historicalChange, historical)}
            </Inline>
            {olderBaseline && <Text size="small">{comparableChanges.includes(result.change)
              ? "Compared with a recent run. The baseline covers an older case version."
              : "The baseline covers an older case version."}</Text>}
          </Stack>
        ) },
        { content: <ValidationDetail result={result} presetChange={run.presetChanges?.[result.caseId]}
          sharedField={sharedField}
          runAt={run.at} projectKey={projectKey} allowRepair={!historical && !mappingUnverified(result)} /> },
      ],
    };
  });
  const times = [
    ["Checked at", formatTime(run.at) || "unavailable"],
    ["Previous", formatTime(run.previousRunAt) || "unavailable"],
    ["Baseline", formatTime(baseline?.at) || "none saved"],
  ];
  const baselineCaseIds = new Set(baseline?.results?.map(({ caseId }) => caseId));
  const hasComparison = run.results.some(({ caseId, change, baselineCaseChanged }) => (
    baselineCaseIds.has(caseId) && !baselineCaseChanged && comparableChanges.includes(change)
  ));
  const noComparableCases = baseline && !isPinnedRun && run.results.length > 0 && !hasComparison;
  const currentRejectionUnverified = run.results.some(incompleteRejectionEvidence);
  const missingRejectionComparison = !isPinnedRun && run.results.some(({ change }) => change === "comparison-unavailable");

  return (
    <Stack space="space.150">
      <Inline alignBlock="center" spread="space-between" space="space.150" shouldWrap>
        <Stack space="space.050">
          <Heading size="medium" as="h2">{historical ? "Last completed run" : "Latest run"}</Heading>
          <Inline space="space.150" shouldWrap>
            {times.map(([label, value]) => <Text key={label} size="small">{label} · {value}</Text>)}
          </Inline>
        </Stack>
        {baselineAvailable && (
          <Button isDisabled={isBusy} onClick={() => onSetBaseline(run.id)}>Replace baseline</Button>
        )}
      </Inline>
      {historical && (
        <SectionMessage appearance={earlierHold ? "error" : "warning"}
          title={earlierHold ? "Hold rollout · previous result" : "Saved checks unverified"}>
          <Stack space="space.050">
            <Text>{staleRunMessages[freshness]} The results below are historical.</Text>
            {mismatches.map((item) => <Text key={item.expectationId}>Previous preset mismatch · Jira returned {presetActualEvidence(item) ?? "an unavailable setting"}.</Text>)}
            <Text>Run the current suite to verify its checks. Restore and rerun any removed check to verify its fix.</Text>
          </Stack>
        </SectionMessage>
      )}
      {!historical && anyMappingUnverified && (
        <SectionMessage appearance="warning" title="Some saved case work types are unverified">
          <Text>{baselineWorkTypeHelp} The Jira validation details are still listed below.</Text>
        </SectionMessage>
      )}
      {summary.errors > 0 && (
        <SectionMessage appearance="warning" title="Some cases could not be validated">
          <Text>Review the validation details, then rerun the suite before saving a baseline.</Text>
        </SectionMessage>
      )}
      {noComparableCases && !missingRejectionComparison && !currentRejectionUnverified && (
        <SectionMessage title="No cases comparable with the pinned baseline">
          <Text>A baseline comparison needs a conclusive result for an unchanged case.</Text>
        </SectionMessage>
      )}
      {currentRejectionUnverified ? (
        <SectionMessage appearance="warning" title="Rejection details in this run are incomplete">
          <Text>{baselineRejectionHelp}</Text>
        </SectionMessage>
      ) : missingRejectionComparison && (
        <SectionMessage appearance="warning" title="Some rejection locations could not be compared">
          <Text>The pinned baseline does not have verified rejection locations for these cases. Review this run before replacing the baseline. After replacing it, rerun to compare against the new baseline.</Text>
        </SectionMessage>
      )}
      {baseline && run.hasPresetSnapshot && !baseline.hasPresetSnapshot && (
        <Text size="small">This baseline has no captured request field settings. To capture them, replace it with a verified passing run.</Text>
      )}
      <Box padding="space.150" backgroundColor="color.background.neutral">
        <Stack space="space.150">
          <Inline space="space.150" shouldWrap>
            <Lozenge appearance={historical || unverifiedPasses ? "default" : "success"}>{`${summary.passed - unverifiedPasses} as expected`}</Lozenge>
            <Lozenge appearance={summary.failed ? "removed" : "default"}>{`${summary.failed} unexpected`}</Lozenge>
            {summary.errors + unverifiedPasses > 0 && <Lozenge appearance="moved">{`${summary.errors + unverifiedPasses} inconclusive`}</Lozenge>}
            {summary.regressions > 0 && <Lozenge appearance="removed" isBold>{`${summary.regressions} regressed`}</Lozenge>}
            {verifiedRecoveries > 0 && <Lozenge appearance={historical ? "default" : "success"} isBold>{`${verifiedRecoveries} recovered`}</Lozenge>}
          </Inline>
          <RequestTypeRollups results={run.results} historical={historical} passUnverified={passUnverified} />
        </Stack>
      </Box>
      <DynamicTable
        label="Latest replay results"
        head={{ cells: [
          { key: "case", content: "Case" },
          { key: "verdict", content: "Outcome" },
          { key: "change", content: "Change" },
          { key: "detail", content: "Jira validation" },
        ] }}
        rows={rows}
        rowsPerPage={10}
      />
    </Stack>
  );
}

function RecentRuns({ runs }) {
  if (!runs.length) return null;

  const rows = runs.map(({ id, at, summary, presetStatus, issues = [], unverifiedRejectionPasses, comparisonUnavailable, inventoryUnverified, workTypeEvidence }) => {
    const rejectionEvidenceRecorded = Number.isInteger(unverifiedRejectionPasses)
      && unverifiedRejectionPasses >= 0 && unverifiedRejectionPasses <= summary.passed;
    const unverifiedRejections = rejectionEvidenceRecorded ? unverifiedRejectionPasses : 0;
    const { unconfirmed, additionallyInconclusivePasses } = workTypeEvidence ?? {};
    const workTypeEvidenceRecorded = Number.isInteger(unconfirmed) && unconfirmed >= 0 && unconfirmed <= summary.total
      && Number.isInteger(additionallyInconclusivePasses) && additionallyInconclusivePasses >= 0
      && additionallyInconclusivePasses <= Math.min(unconfirmed, summary.passed - unverifiedRejections);
    const evidenceRecorded = rejectionEvidenceRecorded && workTypeEvidenceRecorded;
    const unverified = unverifiedRejections + (workTypeEvidenceRecorded ? additionallyInconclusivePasses : 0);
    const remainingPasses = summary.passed - unverified;
    const inconclusive = summary.errors + unverified;
    const fullyVerified = evidenceRecorded && summary.total > 0 && remainingPasses === summary.total && unconfirmed === 0
      && !comparisonUnavailable && !inventoryUnverified && !presetStatus;
    return {
      key: id,
      cells: [
        { content: formatTime(at) || "Unavailable" },
        { content: (
          <Inline space="space.075" shouldWrap>
            <Lozenge appearance={fullyVerified ? "success" : "default"}>
              {`${remainingPasses} of ${summary.total} ${evidenceRecorded ? "verified as expected" : "recorded as expected"}`}
            </Lozenge>
            {summary.failed > 0 && <Lozenge appearance="removed">{`${summary.failed} unexpected`}</Lozenge>}
            {inconclusive > 0 && <Lozenge appearance="moved">{`${inconclusive} inconclusive`}</Lozenge>}
            {unverifiedRejections > 0 && <Lozenge appearance="moved">Rejection details incomplete</Lozenge>}
            {workTypeEvidenceRecorded && unconfirmed > 0 && <Lozenge appearance="moved">Saved case work types not verified</Lozenge>}
            {comparisonUnavailable && <Lozenge appearance="moved">Comparison unavailable</Lozenge>}
            {inventoryUnverified && <Lozenge appearance="moved">Full request type inventory not verified</Lozenge>}
            {!rejectionEvidenceRecorded && <Text size="small">This earlier summary did not record rejection evidence completeness.</Text>}
            {!workTypeEvidenceRecorded && <Text size="small">This earlier summary did not record work type confirmation.</Text>}
            {summary.regressions > 0 && <Lozenge appearance="removed">{`${summary.regressions} regressed`}</Lozenge>}
            {summary.recoveries > 0 && <Lozenge appearance={fullyVerified ? "success" : "default"}>{`${summary.recoveries} recorded recoveries`}</Lozenge>}
            {presetStatus === "mismatch" && <Lozenge appearance="removed">Preset mismatch</Lozenge>}
            {presetStatus === "unverified" && <Lozenge appearance="moved">Preset unverified</Lozenge>}
          </Inline>
        ) },
        { content: issues.length > 0 ? (
          <Stack space="space.050">
            {issues.map(({ name, label }, index) => (
              <Text key={index}>
                <Text as="span" weight="semibold">{name}</Text>
                {label && ` · ${label}`}
              </Text>
            ))}
          </Stack>
        ) : "—" },
      ],
    };
  });

  return (
    <Stack space="space.100">
      <Heading size="medium" as="h2">Recent runs</Heading>
      <DynamicTable
        label="Earlier replay runs"
        head={{ cells: [
          { key: "time", content: "Completed" },
          { key: "result", content: "Outcome" },
          { key: "detail", content: "Case and field highlights" },
        ] }}
        rows={rows}
      />
    </Stack>
  );
}

const actionErrorTitles = {
  running: "Replay could not complete",
  loading: "Workspace could not refresh",
  baseline: "Baseline could not be saved",
  "loading-starter": "Starter cases could not be loaded",
  "loading-synthetic": "Synthetic case could not be saved",
  "pinning-observed": "Intake expectations could not be saved",
  tracking: "Request type tracking could not be updated",
  preset: "Preset expectation could not be updated",
};

function App() {
  const [workspace, setWorkspace] = useState(null);
  const [action, setAction] = useState("loading");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(null);
  const [refreshUnverified, setRefreshUnverified] = useState(false);
  const [editor, setEditor] = useState(null);
  const [removeCase, setRemoveCase] = useState(null);
  const busy = useRef(false);

  async function perform(method, payload, operation, onSuccess, onFailure) {
    if (busy.current) return;
    busy.current = true;
    setAction(operation);
    setError(null);
    setNotice("");
    try {
      const response = await invoke(method, payload);
      setWorkspace(response);
      if (method === "runSuite" && response.runFreshness === "current"
        && response.latestRun?.requestTypeInventoryComplete === true) setRefreshUnverified(false);
      onSuccess?.(response);
    } catch (failure) {
      if (operation === "running") {
        setWorkspace((previous) => ({ ...previous, runFreshness: "run-failed" }));
      }
      if (method === "getWorkspace") setRefreshUnverified(true);
      onFailure?.();
      setError({ operation, message: failure?.message || "Jira could not complete the action. Try again." });
    } finally {
      busy.current = false;
      setAction("");
    }
  }

  const reload = () => perform("getWorkspace", {}, "loading");
  useEffect(() => { void reload(); }, []);

  if (!workspace && action === "loading") {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner label="Loading replay workspace" />
        <Text>Loading cases and request types…</Text>
      </Inline>
    );
  }
  if (!workspace) {
    return (
      <SectionMessage title="Request Replay could not open" appearance="error">
        <Stack space="space.100">
          <Text>{error?.message}</Text>
          <Button onClick={reload}>Retry</Button>
        </Stack>
      </SectionMessage>
    );
  }

  const {
    cases, baseline, requestTypes, canLoadStarterSuite, canAddCase = true,
    recentRuns = [], trackedRequestTypes = [], presetExpectations,
  } = workspace;
  const workspaceEvidenceUnverified = refreshUnverified || action === "loading";
  const freshness = action === "running" ? "run-unfinished"
    : refreshUnverified ? "workspace-refresh-failed"
    : action === "loading" ? "workspace-refreshing" : workspace.runFreshness;
  const latestRun = workspace.latestRun && (freshness === "current"
    ? workspace.latestRun : { ...workspace.latestRun, isCurrent: false });
  const presetBlocksBaseline = scopedPresets(presetExpectations, latestRun, requestTypes)
    .some(({ check }) => check.status !== "matched");
  const workTypesBlockBaseline = !hasConfirmedCaseWorkTypes(latestRun, cases, requestTypes);
  const rejectionBlocksBaseline = latestRun?.results.some(incompleteRejectionEvidence);
  const baselineAvailable = Boolean(latestRun
    && latestRun.id !== baseline?.id
    && latestRun.isCurrent !== false
    && latestRun.requestTypeInventoryComplete === true
    && latestRun.results.length === cases.length
    && latestRun.results.every((result) => result.verdict === "pass")
    && !workTypesBlockBaseline
    && !rejectionBlocksBaseline
    && !presetBlocksBaseline);
  const review = releaseReview({ cases, requestTypes, trackedRequestTypes, presetExpectations, latestRun,
    baseline, projectKey: workspace.serviceDesk.projectKey });
  const runSavedCases = () => perform("runSuite", {}, "running", ({ latestRun: run, presetExpectations, requestTypes }) => {
    const statuses = scopedPresets(presetExpectations, run, requestTypes).map(({ check }) => check.status);
    const presetNotice = statuses.includes("mismatch") ? " Hold rollout. A hidden preset differs from its saved expectation."
      : statuses.includes("unverified") ? " A saved hidden preset is unverified." : "";
    const inventoryNotice = run.requestTypeInventoryComplete === false ? " Jira did not confirm the full request type list." : "";
    const { unverifiedPasses, anyMappingUnverified } = replayPassEvidence(run, requestTypes);
    const workTypeNotice = anyMappingUnverified ? " Some saved case work types are unverified." : "";
    const rejectionNotice = run.results.some(incompleteRejectionEvidence)
      ? " Rejection locations for a saved check are unverified." : "";
    setNotice(`Replay finished. ${run.summary.passed - unverifiedPasses} of ${run.summary.total} cases verified as expected.${presetNotice}${inventoryNotice}${workTypeNotice}${rejectionNotice}`);
  });
  const pinBaseline = (runId) => perform("setBaseline", { runId }, "baseline", () => setNotice("Baseline saved."));

  function openCase(item = null, { duplicate = false, requestTypeId } = {}) {
    setEditor({ item, duplicate, requestTypeId });
    setError(null);
    setNotice("");
  }

  return (
    <Stack space="space.250">
      <Inline alignBlock="center" spread="space-between" space="space.150" shouldWrap>
        <Text>Replay sample requests against Jira validation without creating tickets.</Text>
        {baseline && <RunButton
          appearance="primary"
          isDisabled={!!action || !!editor || !!removeCase || cases.length === 0}
          onClick={runSavedCases}
        >
          {action === "running" ? "Running suite…" : "Run suite"}
        </RunButton>}
      </Inline>

      {error && !editor && !removeCase && (
        <SectionMessage title={actionErrorTitles[error.operation] ?? "Action could not be completed"} appearance="error">
          <Text>{error.message}</Text>
        </SectionMessage>
      )}
      <Box role="status">
        {action === "running" && <Text>Checking saved cases against Jira…</Text>}
        {notice && <Text>{notice}</Text>}
      </Box>

      {!editor && (latestRun || trackedRequestTypes.length > 0) && <ReleaseEvidence
        key={review.runId} review={review} workspaceEvidenceUnverified={workspaceEvidenceUnverified} />}

      {!baseline && !editor && (
        <FirstBaseline cases={cases}
          requestTypes={requestTypes}
          run={latestRun}
          canSave={baselineAvailable}
          presetBlocksBaseline={presetBlocksBaseline}
          workTypesBlockBaseline={workTypesBlockBaseline}
          rejectionBlocksBaseline={rejectionBlocksBaseline}
          action={action}
          modalOpen={!!removeCase}
          onCreate={() => openCase()}
          onRun={runSavedCases}
          onSave={pinBaseline}
          onReload={reload}
          onQuickCase={(requestTypeId) => perform("loadSyntheticFirstCase", { requestTypeId }, "loading-synthetic",
            () => setNotice("Synthetic case saved. Run it against Jira before drawing any conclusion."))} />
      )}

      {baseline && latestRun?.isCurrent === true && latestRun.requestTypeInventoryComplete === true
        && workTypesBlockBaseline && <Text size="small">{baselineWorkTypeHelp}</Text>}

      {baseline && presetBlocksBaseline && latestRun && (
        <Text size="small">Verify all saved hidden presets in Check a shared work type before saving or replacing the baseline.</Text>
      )}

      <IntakeReview
        projectKey={workspaceEvidenceUnverified ? undefined : workspace.serviceDesk.projectKey} presetExpectations={presetExpectations}
        requestTypes={requestTypes} editorOpen={Boolean(editor)} disabled={!!action || !!removeCase || !!editor}
        onReload={(onSuccess) => perform("getWorkspace", {}, "loading", onSuccess)}
        onAddCase={canAddCase ? (requestTypeId) => openCase(null, { requestTypeId }) : null}
        onPin={(selections, onSuccess, onFailure) => perform("pinObservedPresets", { selections }, "pinning-observed", () => {
          setNotice("Selected preset expectations saved. Run the suite to check them.");
          onSuccess();
        }, onFailure)} />

      {(requestTypes.length > 0 || presetExpectations.length > 0) && <WorkTypeCheck
        cases={cases} latestRun={latestRun} requestTypes={requestTypes}
        presetExpectations={presetExpectations} projectKey={workspaceEvidenceUnverified ? undefined : workspace.serviceDesk.projectKey}
        disabled={!!action || !!editor || !!removeCase} canAddCase={canAddCase}
        onRun={runSavedCases} onAddCase={(requestTypeId) => openCase(null, { requestTypeId })}
        onReload={(onSuccess) => perform("getWorkspace", {}, "loading", onSuccess)}
        onSavePreset={(payload, onSuccess, onFailure) => perform("setPresetExpectation", payload, "preset", onSuccess, onFailure)} />}

      <LastRun
        run={latestRun}
        baseline={baseline}
        projectKey={workspace.serviceDesk.projectKey}
        requestTypes={requestTypes}
        isBusy={!!action || !!editor || !!removeCase}
        freshness={freshness}
        baselineAvailable={Boolean(baseline && baselineAvailable)}
        onSetBaseline={pinBaseline}
      />

      {editor && (
        <CaseEditor
          key={editor.item?.id ?? "new"}
          savedCase={editor.item}
          duplicate={editor.duplicate}
          initialRequestTypeId={editor.requestTypeId}
          firstCase={cases.length === 0}
          requestTypes={requestTypes}
          busy={action === "saving"}
          error={error?.message}
          onCancel={() => { setEditor(null); setError(null); }}
          onSave={(payload) => perform("saveCase", payload, "saving", () => {
            setEditor(null);
            setNotice("Case saved.");
          })}
        />
      )}

      <Stack space="space.100">
        <Inline alignBlock="center" spread="space-between" space="space.100" shouldWrap>
          <Heading size="medium" as="h2">Saved cases</Heading>
          <Inline alignBlock="center" space="space.100" shouldWrap>
            {canLoadStarterSuite && (
              <Button isDisabled={!!action || !!editor} onClick={() => perform(
                "loadStarterSuite", {}, "loading-starter", () => setNotice("Starter cases saved."),
              )}>
                {action === "loading-starter" ? "Loading starter cases…" : "Load starter cases"}
              </Button>
            )}
            {(cases.length > 0 || baseline) && (
              <Button appearance="primary" isDisabled={!!action || !!editor || !canAddCase || requestTypes.length === 0} onClick={() => openCase()}>
                New case
              </Button>
            )}
          </Inline>
        </Inline>
        {requestTypes.length === 0 && (cases.length > 0 || baseline) && (
          <SectionMessage title="No request types found">
            <Text>Add a request type in Jira Service Management to start saving cases.</Text>
          </SectionMessage>
        )}
        {(cases.length > 0 || (baseline && requestTypes.length > 0)) && (
          <SavedCases
            cases={cases}
            requestTypes={requestTypes}
            disabled={!!action || !!editor}
            canAddCase={canAddCase}
            onEdit={openCase}
            onDuplicate={(item) => openCase(item, { duplicate: true })}
            onRemove={(item) => { setRemoveCase(item); setError(null); setNotice(""); }}
          />
        )}
      </Stack>

      <Coverage cases={cases} latestRun={latestRun} requestTypes={requestTypes} trackedRequestTypes={trackedRequestTypes}
        disabled={!!action || !!editor || !!removeCase} canAddCase={canAddCase}
        onAddCase={(requestTypeId) => openCase(null, { requestTypeId })}
        onSetTracking={(requestTypeId, tracked, inspect = false) => perform(
          "setRequestTypeTracking", { requestTypeId, tracked, inspect }, "tracking",
        )} />

      <RecentRuns runs={recentRuns} />

      <ModalTransition>
        {removeCase && (
          <Modal onClose={() => {
            if (!busy.current) { setRemoveCase(null); setError(null); }
          }}>
            <ModalHeader><ModalTitle appearance="danger">Delete saved case?</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Delete “{removeCase.name}” from future suite runs?</Text>
                {error && <SectionMessage title="Case could not be deleted" appearance="error"><Text>{error.message}</Text></SectionMessage>}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" autoFocus isDisabled={!!action} onClick={() => { setRemoveCase(null); setError(null); }}>Cancel</Button>
              <Button appearance="danger" isDisabled={!!action} onClick={() => perform(
                "deleteCase",
                { id: removeCase.id, version: removeCase.version },
                "deleting",
                () => { setRemoveCase(null); setNotice("Case deleted."); },
              )}>
                {action === "deleting" ? "Deleting…" : "Delete case"}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}

ForgeReconciler.render(<App />);
