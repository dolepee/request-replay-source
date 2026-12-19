// Workspaces and pinned runs from the first preset release used a single object.
export function savedPresets(state) {
  return state?.presetExpectations ?? (state?.presetExpectation ? [state.presetExpectation] : []);
}

export function runPresets(run) {
  return run?.presetChecks ?? (run?.presetCheck ? [run.presetCheck] : []);
}

// Fixed, safe explanations for the UI and both share modes. Never relay raw Jira failures.
const unverifiedGuidance = new Map([
  ['preset-route-unconfirmed', 'Jira did not confirm the request type and work type mapping. Check the route in Jira, then rerun.'],
  ['preset-read-unavailable', 'Jira could not read hidden fields for this route. Retry the suite before changing Jira settings.'],
  ['preset-field-unconfirmed', 'Jira did not confirm the saved field as a hidden single-choice field. Check the request form, then rerun.'],
  ['preset-unreported', 'Jira returned the hidden field without a preset value.'],
  ['preset-observation-incomplete', 'Jira did not report the preset consistently. Rerun the suite before relying on this result.'],
  ['preset-label-unreported', 'Jira did not report the option name consistently. Verify the option in Jira, then rerun.'],
  ['preset-changed-during-run', 'Jira reported different preset values or names during the run. Rerun after settings are saved.'],
]);

export function presetUnverifiedGuidance(check) {
  return check.status === 'unverified' ? unverifiedGuidance.get(check.reason) : undefined;
}

export function presetActualEvidence(check) {
  return check.actual ?? (check.actualOptionId ? `Option ID ${check.actualOptionId} (name not confirmed by Jira)` : undefined);
}
