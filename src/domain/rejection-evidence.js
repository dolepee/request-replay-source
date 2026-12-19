export const verifiedQuestionLocations = 'distinct-diagnostics';

export function hasCompleteRejectionLocations(result) {
  const { rejectionLocations, questionLocationEvidence } = result ?? {};
  return Array.isArray(rejectionLocations) && rejectionLocations.every((location) => typeof location === 'string'
    && (!location.startsWith('question:') || questionLocationEvidence === verifiedQuestionLocations));
}

export function incompleteRejectionEvidence(result) {
  return Boolean(result?.outcome === 'invalid' && result.expected?.location && !hasCompleteRejectionLocations(result));
}
