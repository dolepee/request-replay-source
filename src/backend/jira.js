import { asUser, route } from '@forge/api';
import { canonicalJiraOrigin } from '../domain/jira-repair-links.js';

const readOptions = { headers: { Accept: 'application/json' } };
const serviceSpaceRequired = 'Request Replay runs only in Jira Service Management. Open it from an existing service space you are authorized to administer. If Jira Service Management is not active on this site, stop here. No checks ran.';
const serviceSpaceNotFound = 'Jira could not confirm this service space. If this is a Jira Service Management space, check that you can administer it, then reopen Request Replay and retry. Otherwise, use an existing authorized Jira Service Management space or stop here. No checks ran.';
const serviceSpaceUnverified = 'Jira returned service space details that Request Replay could not verify. Reopen Request Replay in this space and retry. If it keeps happening, ask your site admin to check the space and your access. No checks ran.';
const adminUnverified = 'Jira could not verify your permission to administer this service space. Reopen Request Replay and retry. If it keeps happening, ask your site admin to check your access. No checks ran.';
const adminDeniedHelp = 'Open an existing Jira Service Management space where you have Administer Projects permission, or ask an authorized space admin to run the checks. No checks ran.';

async function readJira(path, resource, { notFound, invalidJson, forbiddenHelp } = {}) {
  const response = await asUser().requestJira(path, readOptions);
  if (response.ok) {
    const data = response.json();
    return invalidJson ? data.catch(() => { throw new Error(invalidJson); }) : data;
  }
  const status = response.status;
  if (status === 404 && notFound) throw new Error(notFound);
  if (status === 403 && forbiddenHelp) throw new Error(`Jira denied access to ${resource}. ${forbiddenHelp}`);
  if (status === 401 || status === 403) {
    throw new Error(`Jira denied access to ${resource}. Reopen Request Replay and check your Jira permissions.`);
  }
  throw new Error(`Jira could not read ${resource} (HTTP ${status}).`);
}

export async function openProject(context) {
  const projectId = String(context?.extension?.project?.id ?? '');
  if (!context?.accountId || !/^\d+$/.test(projectId)) {
    throw new Error(serviceSpaceRequired);
  }

  const permission = 'ADMINISTER_PROJECTS';
  const access = await readJira(
    route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${permission}`,
    'project permissions',
    { invalidJson: adminUnverified, forbiddenHelp: adminDeniedHelp },
  );
  const granted = access?.permissions?.[permission]?.havePermission;
  if (typeof granted !== 'boolean') throw new Error(adminUnverified);
  if (!granted) throw new Error('You need permission to administer this Jira Service Management project. ' + adminDeniedHelp);

  const serviceDesk = await readJira(
    route`/rest/servicedeskapi/servicedesk/projectId:${projectId}`,
    'this service project',
    { notFound: serviceSpaceNotFound, invalidJson: serviceSpaceUnverified, forbiddenHelp: adminDeniedHelp },
  );
  const serviceDeskId = String(serviceDesk?.id ?? '');
  if (!/^\d+$/.test(serviceDeskId) || String(serviceDesk?.projectId) !== projectId) {
    throw new Error(serviceSpaceUnverified);
  }

  return {
    projectId,
    serviceDesk: { id: serviceDeskId, name: serviceDesk.projectName, projectKey: serviceDesk.projectKey },
  };
}

export async function readRepairLinkOrigin() {
  // This constant request uses the current installation, never a URL supplied by the browser.
  const server = await readJira(route`/rest/api/3/serverInfo`, 'the Jira site address');
  return canonicalJiraOrigin(server?.baseUrl);
}

export async function listRequestTypes(serviceDeskId) {
  const requestTypes = [];
  const seen = new Set();
  const incomplete = () => new Error('Jira did not return a complete request type list. Retry before relying on coverage.');
  let start = 0;
  while (true) {
    const page = await readJira(
      route`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype?start=${start}&limit=50`,
      'request types',
    );
    if (!Array.isArray(page?.values) || typeof page.isLastPage !== 'boolean'
      || (page.start !== undefined && page.start !== start)
      || (page.size !== undefined && page.size !== page.values.length)) throw incomplete();
    for (const item of page.values) {
      const id = String(item?.id ?? '');
      if (!/^\d+$/.test(id) || seen.has(id)) throw incomplete();
      seen.add(id);
      const workTypeId = String(item.issueTypeId ?? '');
      requestTypes.push({ id, name: typeof item.name === 'string' ? item.name : id,
        ...(/^\d+$/.test(workTypeId) ? { workTypeId } : {}) });
    }
    const next = page._links?.next;
    if (page.isLastPage && !next) return requestTypes;
    if (page.isLastPage || typeof next !== 'string' || !next.trim()) throw incomplete();
    let rawStart;
    try {
      // Use the next cursor only; always request the same Jira service-desk endpoint.
      rawStart = new URL(next, 'https://jira.invalid').searchParams.get('start');
    } catch {
      throw incomplete();
    }
    const nextStart = /^\d+$/.test(rawStart ?? '') ? Number(rawStart) : NaN;
    // The effective page can be shorter than the requested limit. Do not skip unseen indices.
    if (!page.values.length || !Number.isSafeInteger(nextStart) || nextStart !== start + page.values.length) {
      throw incomplete();
    }
    start = nextStart;
  }
}

export async function getRequestType(serviceDeskId, requestTypeId) {
  if (typeof requestTypeId !== 'string' || !/^\d+$/.test(requestTypeId)) {
    throw new Error('Choose a request type in this project.');
  }
  const requestType = await readJira(
    route`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}`,
    'the selected request type',
  );
  return { id: String(requestType.id), name: requestType.name };
}

export async function readTemplate(serviceDeskId, requestTypeId) {
  const response = await asUser().requestJira(
    route`/forms/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}/form`,
    readOptions,
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Jira could not read the attached form (HTTP ${response.status}).`);
  }
  const template = await response.json();
  if (!template.design?.questions || !(template.id ?? template.uuid)) {
    throw new Error('Jira returned an unexpected attached form.');
  }
  return template;
}

export async function readJiraFields(serviceDeskId, requestTypeId) {
  const response = await readJira(
    route`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}/field`,
    'request fields',
  );
  if (!Array.isArray(response.requestTypeFields)) throw new Error('Jira did not return request fields.');
  return response.requestTypeFields;
}

export async function readHiddenRequestFields(serviceDeskId, requestTypeId) {
  const response = await readJira(
    route`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}/field?expand=hiddenFields`,
    'hidden request fields',
  );
  if (!Array.isArray(response.requestTypeFields)) throw new Error('Jira did not return request fields.');
  return response.requestTypeFields;
}

export function requestFieldLabels(fields) {
  return Object.fromEntries(fields
    .filter(({ fieldId, name }) => typeof fieldId === 'string' && typeof name === 'string' && name.trim())
    .map(({ fieldId, name }) => [fieldId, name]));
}

export async function validateRequest(payload) {
  const response = await asUser().requestJira(route`/rest/servicedeskapi/request/validate`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}
