const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'flight-oauth-transport.js'), 'utf8');
function fixture() {
  let callbacks, clock = 1000, online = true, next, expiry;
  const states = [], requests = [];
  const context = { window: {}, console: { warn() {} }, setTimeout, clearTimeout };
  vm.runInNewContext(source, context);
  const transport = context.window.createFlightOAuthTransport({
    oauth: { initTokenClient(config) { callbacks = config; return { requestAccessToken() {} }; },
      hasGrantedAllScopes: () => true },
    now: () => clock, online: () => online,
    schedule: callback => { expiry = callback; return 1; }, cancel() {},
    onState: state => states.push(state),
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (next instanceof Error) throw next;
      const response = next || { status: 200, payload: { done: true, response: {
        result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: false }
      } } };
      return { status: response.status, ok: response.status >= 200 && response.status < 300,
        text: async () => response.raw || JSON.stringify(response.payload) };
    }
  });
  return { transport, requests, states, callbacks,
    grant() { callbacks.callback({ access_token: 'test-token', expires_in: 60 }); },
    expire() { clock += 61000; expiry(); },
    offline() { online = false; transport.disconnect(); },
    online() { online = true; },
    respond(value) { next = value; }
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('OAuth uses the verified client, full scopes and deployment, then performs only a readiness read', async () => {
  const f = fixture();
  assert.equal(f.requests.length, 0);
  assert.match(f.callbacks.scope, /https:\/\/mail\.google\.com\//);
  f.transport.authorize(); f.grant(); await flush();
  assert.equal(f.transport.getReadiness().writesEnabled, false);
  const { url, options } = f.requests[0];
  assert.match(url, /AKfycbwtCZ-J53L9e2254n_KknyocSVwejSU86kfAMOm03lDkPzriojq1k2U6xhIp0Yjjo-Gag:run$/);
  assert.deepEqual(JSON.parse(options.body), { function: 'pwaOfflineSyncAPI', parameters: ['flightSyncReady', []], devMode: false });
  assert.equal(options.headers.Authorization, 'Bearer test-token');
  assert.equal(options.credentials, 'omit');
  assert.equal(JSON.stringify(f.states).includes('test-token'), false);
  await assert.rejects(f.transport.call('applyFlightSyncOperation', [{}]), /writes are disabled/);
  assert.equal(f.requests.length, 1);
});

test('expiration and offline use pause calls until user reauthorizes, without any storage API', async () => {
  const f = fixture();
  f.grant(); await flush();
  f.expire();
  await assert.rejects(f.transport.call('getFlightSyncBaseline', ['TEST-1']), error => error.authRequired);
  assert.equal(f.requests.length, 1);
  f.offline(); f.transport.authorize();
  await assert.rejects(f.transport.call('flightSyncReady', []), error => error.kind === 'offline');
  f.online(); f.grant(); await flush();
  assert.equal(f.transport.getReadiness().authenticated, true);
  assert.doesNotMatch(source, /localStorage|indexedDB|sessionStorage/);
});

test('OAuth denial, HTTP errors, malformed responses, execution errors and failures cannot establish readiness', async () => {
  const denied = fixture();
  denied.callbacks.callback({ error: 'access_denied' });
  assert.equal(denied.transport.getReadiness(), null);
  assert.equal(denied.requests.length, 0);
  for (const response of [
    { status: 401 }, { status: 403, payload: { error: { message: 'Permission denied' } } },
    { status: 200, payload: { done: true, error: { message: 'Script failed' } } },
    { status: 200, raw: '<html>Login</html>' },
    { status: 200, payload: { done: false } },
    new TypeError('Failed to fetch')
  ]) {
    const f = fixture();
    f.respond(response); f.grant(); await flush();
    assert.equal(f.transport.getReadiness(), null);
    assert.equal(f.requests.length, 1);
  }
});

test('authenticated readiness permits replay only when backend writes are enabled', async () => {
  const f = fixture();
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: true }
  } } });
  f.grant(); await flush();
  const ack = { status: 'persisted', operationId: 'fixture', flightLegId: 'TEST-1', revision: 'rev' };
  f.respond({ status: 200, payload: { done: true, response: { result: ack } } });
  assert.deepEqual(JSON.parse(JSON.stringify(await f.transport.call('applyFlightSyncOperation', [{ id: 'fixture' }]))), ack);
  assert.deepEqual(JSON.parse(f.requests[1].options.body).parameters, ['applyFlightSyncOperation', [{ id: 'fixture' }]]);
  f.respond({ status: 200, payload: { done: true, response: { result: ack } } });
  assert.deepEqual(JSON.parse(JSON.stringify(await f.transport.call('createOfflineFlight', [{ id: 'creation' }]))), ack);
  f.offline();
  await assert.rejects(f.transport.call('applyFlightSyncOperation', [{}]), error => error.kind === 'writes-disabled');
  await assert.rejects(f.transport.call('createOfflineFlight', [{}]), error => error.kind === 'writes-disabled');
});

test('completed flight writes require the advertised backend capability', async () => {
  const f = fixture();
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: true }
  } } });
  f.grant(); await flush();
  await assert.rejects(f.transport.call('submitCompletedOfflineFlight', [{ id: 'fixture' }]),
    error => error.kind === 'unsupported-capability');
  assert.equal(f.requests.length, 1);
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: true,
      capabilities: { completedOfflineFlight: 1 } }
  } } });
  await f.transport.checkReady();
  f.respond({ status: 200, payload: { done: true, response: { result: { status: 'persisted' } } } });
  assert.equal((await f.transport.call('submitCompletedOfflineFlight', [{ id: 'fixture' }])).status, 'persisted');
  assert.equal(JSON.parse(f.requests.at(-1).options.body).parameters[0], 'submitCompletedOfflineFlight');
});

test('tool synchronization has an independent capability and write switch', async () => {
  const f = fixture();
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: false,
      capabilities: { toolSync: 1 }, toolSyncWritesEnabled: true }
  } } });
  f.grant(); await flush();
  f.respond({ status: 200, payload: { done: true, response: { result: { status: 'persisted' } } } });
  assert.equal((await f.transport.call('applyToolSyncOperation', [{}])).status, 'persisted');
  await assert.rejects(f.transport.call('applyFlightSyncOperation', [{}]), error => error.kind === 'writes-disabled');
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: true,
      capabilities: { toolSync: 1 }, toolSyncWritesEnabled: false }
  } } });
  await f.transport.checkReady();
  await assert.rejects(f.transport.call('applyToolSyncOperation', [{}]), error => error.kind === 'tools-disabled');
});

test('manual retrieval requires advertised support and is independent of flight writes', async () => {
  const f = fixture();
  f.grant(); await flush();
  await assert.rejects(f.transport.call('getOfflineManualsMetadata', []),
    error => error.kind === 'unsupported-capability');
  await assert.rejects(f.transport.downloadManual('fixtureFileId123'),
    error => error.kind === 'unsupported-capability');
  assert.equal(f.requests.length, 1);
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture',
      writesEnabled: false, capabilities: { offlineManuals: 1 } }
  } } });
  await f.transport.checkReady();
  f.respond({ status: 200, payload: { done: true, response: { result: { success: true, docs: [] } } } });
  assert.equal((await f.transport.call('getOfflineManualsMetadata', [])).success, true);
  assert.equal(f.requests.at(-1).options.headers.Authorization, 'Bearer test-token');
});

test('a rejected leg request does not disconnect unrelated authenticated requests', async () => {
  const f = fixture();
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture', writesEnabled: true }
  } } });
  f.grant(); await flush();
  for (const status of [200, 400]) {
    f.respond({ status, payload: { error: { message: 'Expected one authorized Dispatch leg.',
      details: [{ '@type': 'type.googleapis.com/google.apps.script.v1.ExecutionError' }] } } });
    await assert.rejects(f.transport.call('getFlightSyncBaseline', ['missing-leg']),
      error => error.backendRejected && /authorized Dispatch leg/.test(error.message));
    assert.equal(f.transport.getReadiness().actorKey, 'actor-fixture');
  }
  f.respond({ status: 200, payload: { done: true, response: { result: { json: 'fixture' } } } });
  assert.equal((await f.transport.call('exportOfflineMissionPackage', [7])).json, 'fixture');
  assert.equal(f.requests.length, 4);
});

test('notification delivery and resolution use the authenticated write gate', async () => {
  const f = fixture();
  f.grant(); await flush();
  for (const action of ['deliverFlightNotification', 'resolveFlightNotification']) {
    await assert.rejects(f.transport.call(action, [{}]), /writes are disabled/);
  }
  assert.equal(f.requests.length, 1);
  f.respond({ status: 200, payload: { done: true, response: {
    result: { authenticated: true, protocol: 1, actorKey: 'actor-fixture',
      writesEnabled: true, notificationsEnabled: true }
  } } });
  f.grant(); await flush();
  assert.match(f.states.at(-1).message, /notification delivery.*enabled/i);
  for (const action of ['deliverFlightNotification', 'resolveFlightNotification']) {
    const request = { operationId: 'fixture', key: 'notification_dispatch_email' };
    f.respond({ status: 200, payload: { done: true, response: { result: { status: 'accepted' } } } });
    assert.equal((await f.transport.call(action, [request])).status, 'accepted');
    assert.deepEqual(JSON.parse(f.requests.at(-1).options.body).parameters, [action, [request]]);
  }
});

test('mission packages use the same authenticated read-only Execution API transport and pause on failure', async () => {
  const f = fixture();
  await assert.rejects(f.transport.call('exportOfflineMissionPackage', [7]), error => error.authRequired);
  assert.equal(f.requests.length, 0);
  f.grant(); await flush();
  const transfer = { json: '{"kind":"flightapp.offline-package","schemaVersion":1}',
    bytes: 42, digest: 'a'.repeat(64), actorKey: 'actor-fixture' };
  f.respond({ status: 200, payload: { done: true, response: { result: transfer } } });
  assert.deepEqual(JSON.parse(JSON.stringify(await f.transport.call('exportOfflineMissionPackage', [14]))), transfer);
  assert.deepEqual(JSON.parse(f.requests[1].options.body), {
    function: 'pwaOfflineSyncAPI', parameters: ['exportOfflineMissionPackage', [14]], devMode: false
  });
  f.respond({ status: 401 });
  await assert.rejects(f.transport.call('exportOfflineMissionPackage', [7]), error => error.authRequired && error.httpStatus === 401);
  assert.equal(f.transport.getReadiness(), null);
  f.offline();
  await assert.rejects(f.transport.call('exportOfflineMissionPackage', [7]), error => error.kind === 'offline');
  assert.equal(f.requests.length, 3);
});
