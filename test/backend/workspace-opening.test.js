import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const key = 'request-replay.workspace-opening-test';
const jira = Symbol.for(key);
const context = { accountId: 'test-admin', extension: { project: { id: '1000' } } };
const permissionsPath = '/rest/api/3/mypermissions?projectId=1000&permissions=ADMINISTER_PROJECTS';
const serviceDeskPath = '/rest/servicedeskapi/servicedesk/projectId:1000';
const requestTypesPath = '/rest/servicedeskapi/servicedesk/1/requesttype?start=0&limit=50';

const modules = new Map(Object.entries({
  '@forge/api': 'export const asUser = () => ({ requestJira: h().requestJira }); export const route = String.raw.bind(String);',
  '@forge/resolver': 'export const makeResolver = (resolver) => resolver;',
  '@forge/kvs': 'export const kvs = { entity: (...args) => h().entity(...args), transact: () => { throw new Error("Unexpected workspace write."); } }; export class Filter {}; export const FilterConditions = {};',
}).map(([name, source]) => [
  name, 'data:text/javascript,' + encodeURIComponent('const h = () => globalThis[Symbol.for(' + JSON.stringify(key) + ')];\n' + source),
]));
const hooks = registerHooks({
  resolve(specifier, lookupContext, nextResolve) {
    const url = modules.get(specifier);
    return url ? { url, shortCircuit: true } : nextResolve(specifier, lookupContext);
  },
});
const { handler } = await import('../../src/index.js').finally(() => hooks.deregister());

function fixture(t, {
  permissionBody = { permissions: { ADMINISTER_PROJECTS: { havePermission: true } } },
  status = 200,
  permissionStatus = 200,
  desk = { id: '1', projectId: '1000', projectKey: 'TEST' },
  invalidPermissionJson = false,
  invalidServiceJson = false,
} = {}) {
  const calls = [];
  const reads = [];
  globalThis[jira] = {
    async requestJira(path, options) {
      assert.equal(options.method ?? 'GET', 'GET');
      calls.push(path);
      if (path === permissionsPath) {
        return invalidPermissionJson ? new Response('{broken') : Response.json(permissionBody, { status: permissionStatus });
      }
      if (path === serviceDeskPath) {
        return invalidServiceJson ? new Response('{broken') : Response.json(desk, { status });
      }
      if (path === requestTypesPath) {
        return Response.json({ values: [{ id: 6, issueTypeId: 22 }], isLastPage: true });
      }
      assert.fail('Unexpected Jira read: ' + path);
    },
    entity(name) {
      assert.equal(name, 'replay-workspace');
      return { async get(key) { reads.push(key); } };
    },
  };
  t.after(() => { delete globalThis[jira]; });
  return { calls, reads };
}

test('the workspace opens for a service space admin without a Jira write or a preexisting case', async (t) => {
  const { calls, reads } = fixture(t);
  const workspace = await handler.getWorkspace({ context });
  assert.equal(workspace.serviceDesk.projectKey, 'TEST');
  assert.deepEqual(workspace.requestTypes, [{ id: '6', name: '6', workTypeId: '22' }]);
  assert.deepEqual(workspace.cases, []);
  assert.equal(workspace.baseline, null);
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath, requestTypesPath]);
  assert.deepEqual(reads, ['project:1000']);
});

test('a missing service space tells the Jira-only admin what to do, before any workspace or validation access', async (t) => {
  const { calls, reads } = fixture(t, { status: 404 });
  for (const method of ['getWorkspace', 'discoverIntake', 'runSuite', 'pinObservedPresets']) {
    await assert.rejects(handler[method]({ context }), {
      message: /could not confirm this service space.*If this is a Jira Service Management space.*check that you can administer it.*retry.*use an existing authorized Jira Service Management space or stop here.*No checks ran/,
    });
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => [permissionsPath, serviceDeskPath]).flat());
  assert.deepEqual(reads, []);
});

test('outside a project, the same setup guidance needs no Jira or workspace calls', async (t) => {
  const { calls, reads } = fixture(t);
  await assert.rejects(handler.getWorkspace({ context: { accountId: 'test-admin' } }), /only in Jira Service Management.*existing service space you are authorized to administer.*stop here.*No checks ran/);
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

test('a mismatched service space never grants access to a workspace', async (t) => {
  const { calls, reads } = fixture(t, { desk: { id: '1', projectId: '2000' } });
  await assert.rejects(handler.getWorkspace({ context }), /service space details that Request Replay could not verify.*retry.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath]);
  assert.deepEqual(reads, []);
});

test('a malformed service response fails to verify the space rather than suggesting JSM is missing', async (t) => {
  const { calls, reads } = fixture(t, { invalidServiceJson: true });
  await assert.rejects(handler.getWorkspace({ context }), /service space details that Request Replay could not verify.*retry.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath]);
  assert.deepEqual(reads, []);
});

test('an empty successful service response is not mistaken for a confirmed Jira-only project', async (t) => {
  const { calls, reads } = fixture(t, { desk: null });
  await assert.rejects(handler.getWorkspace({ context }), /service space details that Request Replay could not verify.*retry.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath]);
  assert.deepEqual(reads, []);
});

test('a null permission response fails closed before reading the service space', async (t) => {
  const { calls, reads } = fixture(t, { permissionBody: null });
  await assert.rejects(handler.getWorkspace({ context }), /could not verify your permission.*retry.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath]);
  assert.deepEqual(reads, []);
});

test('malformed permission JSON has a safe, actionable retry message and no further reads', async (t) => {
  const { calls, reads } = fixture(t, { invalidPermissionJson: true });
  await assert.rejects(handler.getWorkspace({ context }), /could not verify your permission.*retry.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath]);
  assert.deepEqual(reads, []);
});

test('an existing service space with insufficient access is not mistaken for a missing JSM product', async (t) => {
  const { calls, reads } = fixture(t, { status: 403 });
  await assert.rejects(handler.getWorkspace({ context }), {
    message: /^Jira denied access to this service project\..*Administer Projects.*ask an authorized space admin.*No checks ran/,
  });
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath]);
  assert.deepEqual(reads, []);
});

test('a transient service-desk outage has a distinct retry reason and never opens storage', async (t) => {
  const { calls, reads } = fixture(t, { status: 503 });
  await assert.rejects(handler.getWorkspace({ context }), { message: /^Jira could not read this service project \(HTTP 503\)\./ });
  assert.deepEqual(calls, [permissionsPath, serviceDeskPath]);
  assert.deepEqual(reads, []);
});


test('explicit project-admin denial identifies the permitted role without requesting more access', async (t) => {
  const { calls, reads } = fixture(t, { permissionBody: { permissions: { ADMINISTER_PROJECTS: { havePermission: false } } } });
  await assert.rejects(handler.getWorkspace({ context }), /permission to administer.*existing Jira Service Management space.*Administer Projects.*authorized space admin.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath]);
  assert.deepEqual(reads, []);
});

test('HTTP 403 for permission read provides authorized-admin guidance without assuming which policy caused it', async (t) => {
  const { calls, reads } = fixture(t, { permissionStatus: 403 });
  await assert.rejects(handler.getWorkspace({ context }), /denied access to project permissions.*Administer Projects.*authorized space admin.*No checks ran/);
  assert.deepEqual(calls, [permissionsPath]);
  assert.deepEqual(reads, []);
});
