/** Compare a recorded route to the current Jira mapping, not just its validation verdict. */
export function hasConfirmedWorkType(run, requestType) {
  return Boolean(requestType?.workTypeId
    && run?.requestTypeWorkTypes?.[requestType.id] === requestType.workTypeId);
}

export function hasConfirmedCaseWorkTypes(run, cases, requestTypes) {
  const types = new Map(requestTypes.map((type) => [type.id, type]));
  return cases.every(({ requestTypeId }) => hasConfirmedWorkType(run, types.get(requestTypeId)));
}
