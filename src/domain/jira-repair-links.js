// Accept only the canonical Atlassian Cloud site origin reported by Jira.
export function canonicalJiraOrigin(value) {
  if (typeof value !== 'string') return null;
  const match = /^(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net)\/?$/i.exec(value);
  return match?.[0] === value ? match[1].toLowerCase() : null;
}
