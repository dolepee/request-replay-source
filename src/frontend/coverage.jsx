import React, { useState } from "react";
import { Button, DynamicTable, Heading, Inline, Label, Link, Lozenge, SectionMessage, Select, Stack, Text } from "@forge/react";
import { PresetEditor, PresetResult } from "./preset-expectation";
import RunButton from "./run-button";
import { hasConfirmedWorkType } from "../domain/work-type-evidence.js";
import { incompleteRejectionEvidence } from "../domain/rejection-evidence.js";
import {
  acceptanceStatus, currentCaseResult, fieldSettingsSummaryUrl, groupByWorkType, scopedPresets,
  selectedWorkType, sharedFieldFailures, workTypeOutcome,
} from "./work-type-coverage.js";

const acceptanceLabels = {
  'no-case': { label: 'No acceptance case', appearance: 'default' },
  'needs-run': { label: 'Needs run', appearance: 'inprogress' },
  inconclusive: { label: 'Inconclusive', appearance: 'moved' },
  failed: { label: 'Acceptance failed', appearance: 'removed' },
  passed: { label: 'Acceptance passed', appearance: 'success' },
};

const decisions = {
  hold: { label: "Hold rollout", appearance: "error" },
  incomplete: { label: "Checks incomplete", appearance: "warning" },
  passed: { label: "Saved checks passed", appearance: "confirmation" },
};

export function WorkTypeCheck({ cases, latestRun, requestTypes, presetExpectations, projectKey,
  disabled, canAddCase, onAddCase, onRun, onReload, onSavePreset }) {
  const [selection, setSelection] = useState(presetExpectations.find((item) => selectedWorkType(item, requestTypes)));
  const groups = groupByWorkType(requestTypes);
  const options = Array.from(groups, ([id, types]) => ({
    label: `Work type ${id}`,
    options: types.map((type) => ({ value: type.id, label: `${type.name} · Work type ${id}` })),
  }));
  const workTypeId = selectedWorkType(selection, requestTypes);
  const selected = workTypeId
    ? options.flatMap((group) => group.options).find(({ value }) => value === selection.requestTypeId) : null;
  const mappedTypes = groups.get(workTypeId) ?? [];
  const resultsById = new Map(latestRun?.results.map((result) => [result.caseId, result]));
  const scopedResults = new Map([...resultsById].filter(([, { requestTypeId }]) =>
    latestRun?.requestTypeWorkTypes?.[requestTypeId] === workTypeId));
  const coverage = mappedTypes.map((type) => ({
    ...type, status: acceptanceStatus(type.id, cases, latestRun, scopedResults),
  }));
  const covered = coverage.filter(({ status }) => status === 'passed').length;
  const unmapped = requestTypes.filter(({ workTypeId: id }) => !id).length;
  const runAt = latestRun?.at && new Date(latestRun.at).toLocaleString();
  const checks = scopedPresets(presetExpectations, latestRun, requestTypes, workTypeId);
  const forRoute = new Map(presetExpectations.map((item) => [item.requestTypeId, item]));
  const preset = forRoute.get(selected?.value);
  const orphaned = presetExpectations.filter((item) => !selectedWorkType(item, requestTypes));
  const { status, failed, missingComparison, incompleteRejection, inventoryUnverified } = workTypeOutcome(coverage, cases, latestRun, scopedResults, checks);
  const showInventoryCaution = Boolean(latestRun && inventoryUnverified);
  const sharedFields = disabled ? [] : sharedFieldFailures(failed.map(({ result }) => result), mappedTypes, latestRun);
  const schemeSettings = fieldSettingsSummaryUrl(projectKey);
  const decision = decisions[status];
  const editorType = mappedTypes.find(({ id }) => id === selected?.value);

  function selectRequestType(choice) {
    const type = requestTypes.find(({ id }) => id === choice?.value);
    setSelection(type?.workTypeId ? { requestTypeId: type.id, workTypeId: type.workTypeId } : null);
  }

  if (requestTypes.length === 0 && presetExpectations.length === 0) return null;

  return (
    <Stack space="space.100">
      <Heading size="medium" as="h2">Check a shared work type</Heading>
      {options.length > 0 && (
        <Stack space="space.050">
          <Label labelFor="coverage-work-type">Request type on the work type you’re changing</Label>
          <Select inputId="coverage-work-type" options={options} value={selected} isDisabled={disabled}
            placeholder="Find a request type" onChange={selectRequestType} />
        </Stack>
      )}
      {unmapped > 0 && <Text size="small">{`Jira did not report a work type for ${unmapped} of ${requestTypes.length} request types in this space.`}</Text>}
      {selection && !selected && (
        <Text>The request type is no longer mapped to the selected work type. Choose a request type again.</Text>
      )}
      {orphaned.map((item) => (
        <SectionMessage key={item.id} title="Saved preset request type moved or disappeared" appearance="warning">
          <Stack space="space.075">
            <Text>{item.requestTypeName} · {item.fieldName} · Unverified</Text>
            <Button isDisabled={disabled} onClick={() => onSavePreset({ currentId: item.id, remove: true })}>
              Remove preset expectation
            </Button>
          </Stack>
        </SectionMessage>
      ))}
      {selected && (
        <Stack space="space.075">
          <Inline spread="space-between" space="space.100" shouldWrap>
            <Text>{`${covered} of ${coverage.length} mapped request types have passing acceptance cases.`}</Text>
            <RunButton isDisabled={disabled || cases.length === 0} onClick={onRun}>Run saved suite</RunButton>
          </Inline>
          <Text size="small">{runAt ? `Checked at · ${runAt}. ` : 'No saved run yet. '}Run the suite after saving Jira changes.</Text>
          <SectionMessage title={decision.label} appearance={decision.appearance}>
            <Stack space="space.075">
              {failed.map(({ testCase, result }) => (
                <Text key={testCase.id}>
                  {testCase.requestTypeName} · {testCase.name} · {result.errors[0]?.label
                    ?? (result.outcome === 'valid' ? 'Jira accepted a case expected to reject' : 'Unexpected validation result')}
                </Text>
              ))}
              {checks.map(({ expectation, check }) => <PresetResult key={expectation.id} expectation={expectation} check={check}
                name={mappedTypes.find(({ id }) => id === expectation.requestTypeId)?.name} projectKey={projectKey} />)}
              {sharedFields.length > 0 && (
                <Stack space="space.050">
                  {sharedFields.map(({ id, label, requestTypes }) => (
                    <Text key={id}>{label} was rejected on {Array.from(requestTypes.values()).join(", ")}.</Text>
                  ))}
                  {schemeSettings && <Link href={schemeSettings} openNewTab>Open space settings summary</Link>}
                  <Text size="small">In the space settings summary, open Fields and check the named field’s requirement for this work type. A Jira admin can change field schemes. For a team-managed space, check the field under Space settings → Work types.</Text>
                </Stack>
              )}
              {showInventoryCaution && <Text>This run did not verify the complete request type list. Rerun before relying on coverage for this work type.</Text>}
              {incompleteRejection ? <Text>Rejection locations in this run are incomplete. Review the details and rerun before saving a baseline.</Text>
                : missingComparison && <Text>Some rejection locations could not be compared with the pinned baseline. Review the latest run before replacing the baseline.</Text>}
              {status === 'incomplete' && !missingComparison && !incompleteRejection && !showInventoryCaution && <Text>Review the missing or inconclusive checks before rollout.</Text>}
              {status === 'passed' && <Text>All saved cases and preset checks for this work type passed.</Text>}
            </Stack>
          </SectionMessage>
          {editorType && (!preset || selectedWorkType(preset, requestTypes)) && (
            <Inline space="space.100" shouldWrap>
              <PresetEditor key={editorType.id + ":" + editorType.workTypeId} type={editorType} projectKey={projectKey} expectation={preset}
                disabled={disabled} onReload={onReload} onSave={onSavePreset} />
              {preset && <Button appearance="subtle" isDisabled={disabled}
                onClick={() => onSavePreset({ currentId: preset.id, remove: true })}>Remove preset expectation</Button>}
            </Inline>
          )}
          {!canAddCase && coverage.some(({ status }) => status === 'no-case') && (
            <Text size="small">This suite is at its saved case limit. Review Saved cases to make room for an acceptance case.</Text>
          )}
          <DynamicTable label="Acceptance coverage for the selected work type" head={{ cells: [
            { key: 'type', content: 'Mapped request type' },
            { key: 'status', content: 'Acceptance status' },
            { key: 'preset', content: 'Hidden preset' },
            { key: 'actions', content: 'Actions' },
          ] }} rows={coverage.map(({ id, name, status }) => {
            const item = acceptanceLabels[status];
            return { key: id, cells: [
              { content: <Text weight="semibold">{name}</Text> },
              { content: <Lozenge appearance={item.appearance}>{item.label}</Lozenge> },
              { content: <Text>{forRoute.get(id)?.expected ?? 'No expectation saved'}</Text> },
              { content: status === 'no-case' && <Button appearance="subtle" isDisabled={disabled || !canAddCase}
                onClick={() => onAddCase(id)}>Add case</Button> },
            ] };
          })} rowsPerPage={10} />
        </Stack>
      )}
    </Stack>
  );
}

function CoverageStatus({ type, currentResults, available }) {
  const total = type.cases.length;
  const passed = currentResults.filter((result) => result.verdict === "pass" && !incompleteRejectionEvidence(result)).length;
  const unexpected = currentResults.filter(({ verdict }) => verdict === "fail").length;
  const inconclusive = currentResults.filter((result) => result.verdict === "error"
    || (result.verdict === "pass" && incompleteRejectionEvidence(result))).length;
  const regressions = currentResults.filter(({ change }) => change === "regression").length;
  const check = type.authoringCheck;
  const checkedAt = check?.at && new Date(check.at).toLocaleString();

  if (!available) return <Lozenge appearance="moved">Unavailable in Jira</Lozenge>;

  return (
    <Stack space="space.050">
      <Inline space="space.075" shouldWrap>
        {total === 0 && <Lozenge>Untested</Lozenge>}
        {currentResults.length < total && <Lozenge appearance="inprogress">Needs run</Lozenge>}
        {currentResults.length > 0 && (
          <Lozenge appearance={passed === total ? "success" : "default"}>
            {`${passed} of ${total} as expected`}
          </Lozenge>
        )}
        {unexpected > 0 && <Lozenge appearance="removed">{`${unexpected} unexpected`}</Lozenge>}
        {regressions > 0 && <Lozenge appearance="removed">{`${regressions} regressed`}</Lozenge>}
        {inconclusive > 0 && <Lozenge appearance="moved">{`${inconclusive} inconclusive`}</Lozenge>}
      </Inline>
      {check?.unavailableRequiredFields?.length > 0 && (
        <Text size="small">{`Required fields the editor could not fill: ${check.unavailableRequiredFields.join(", ")} · Checked ${checkedAt}`}</Text>
      )}
      {check?.unavailable && <Text size="small">{`Could not check editor fields · ${checkedAt}`}</Text>}
      {type.tracked && !check && <Text size="small">Editor fields have not been checked.</Text>}
      {total > 0 && type.cases.every(({ expected }) => expected.outcome === "fail") && (
        <Text size="small">No acceptance case saved.</Text>
      )}
    </Stack>
  );
}

function Coverage({ cases, latestRun, requestTypes, trackedRequestTypes,
  disabled, canAddCase, onAddCase, onSetTracking }) {
  const [selectedType, setSelectedType] = useState("");
  const activeTypes = new Map(requestTypes.map((type) => [type.id, type]));
  const coveredTypes = new Map(trackedRequestTypes.map(({ id, name, authoringCheck }) => [
    id, { name, authoringCheck, tracked: true, cases: [] },
  ]));
  for (const item of cases) {
    if (!coveredTypes.has(item.requestTypeId)) {
      coveredTypes.set(item.requestTypeId, { name: item.requestTypeName, tracked: false, cases: [] });
    }
    coveredTypes.get(item.requestTypeId).cases.push(item);
  }
  if (coveredTypes.size === 0 && activeTypes.size === 0) return null;

  const resultsById = new Map(latestRun?.results.map((result) => [result.caseId, result]));
  const rows = Array.from(coveredTypes, ([id, type]) => {
    const currentType = activeTypes.get(id);
    const currentResults = hasConfirmedWorkType(latestRun, currentType)
      ? type.cases.map((item) => currentCaseResult(item, latestRun, resultsById)).filter(Boolean) : [];
    const available = Boolean(currentType);
    return {
      key: id,
      cells: [
        { content: <Text weight="semibold">{currentType?.name ?? type.name}</Text> },
        { content: <CoverageStatus type={type} currentResults={currentResults} available={available} /> },
        { content: <Inline space="space.050" shouldWrap>
          {available && <Button appearance="subtle" isDisabled={disabled || !canAddCase}
            onClick={() => onAddCase(id)}>Add case</Button>}
          {available && type.tracked && <Button appearance="subtle" isDisabled={disabled}
            onClick={() => onSetTracking(id, true, true)}>Check editor fields</Button>}
          {type.tracked && <Button appearance="subtle" isDisabled={disabled}
            onClick={() => onSetTracking(id, false)}>Remove tracking</Button>}
        </Inline> },
      ],
    };
  });
  const options = requestTypes.filter(({ id }) => !coveredTypes.get(id)?.tracked)
    .map(({ id, name }) => ({ value: id, label: name }));
  const selected = options.find(({ value }) => value === selectedType) ?? null;

  return (
    <Stack space="space.100">
      <Heading size="medium" as="h2">Request type coverage</Heading>
      <Text size="small">Saved cases are included automatically. Track additional request types to keep untested paths visible.</Text>
      {rows.length > 10 && <Text size="small">{rows.length} request types across all pages</Text>}
      {options.length > 0 && (
        <Stack space="space.050">
          <Label labelFor="coverage-request-type">Request type to track</Label>
          <Select inputId="coverage-request-type" options={options} value={selected} isDisabled={disabled}
            placeholder="Select a request type" onChange={(choice) => setSelectedType(choice?.value ?? "")} />
          <Inline><Button isDisabled={disabled || !selected}
            onClick={() => onSetTracking(selected.value, true)}>Track request type</Button></Inline>
        </Stack>
      )}
      {rows.length > 0 && <DynamicTable label="Request type coverage" head={{ cells: [
        { key: "type", content: "Request type" },
        { key: "status", content: "Replay status" },
        { key: "actions", content: "Actions" },
      ] }} rows={rows} rowsPerPage={10} />}
    </Stack>
  );
}

export default Coverage;
