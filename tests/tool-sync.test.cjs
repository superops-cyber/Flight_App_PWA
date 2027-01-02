const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const coordinates = fs.readFileSync(path.join(root, 'tool-coordinates.js'), 'utf8');
const sync = fs.readFileSync(path.join(root, 'tool-sync.js'), 'utf8');

test('shared coordinate parser handles supported formats and rejects ambiguous or invalid inputs', () => {
  const c = vm.createContext({ window: {} });
  vm.runInContext(coordinates, c);
  const examples = [
    ['-3.5, -60.25', -3.5, -60.25], ['-3,5; -60,25', -3.5, -60.25],
    [`3°30.0'S 60°15.0'O`, -3.5, -60.25], [`3°30'00"S, 60°15'00"W`, -3.5, -60.25],
    ['S 3°30 W 60°15', -3.5, -60.25], ['https://maps.google.com/maps/@-3.5,-60.25,12z', -3.5, -60.25]
  ];
  for (const [input, lat, lon] of examples) {
    const point = c.window.parseToolCoordinates(input);
    assert.equal(point.latitude, lat, input); assert.equal(point.longitude, lon, input);
  }
  for (const input of ['3,5, 60,2', '-3° S 60° W', `3°60'S 60°W`, '91, 0',
    '0, 181', '3° S 60° S', 'garbage -3,-60', '']) {
    assert.throws(() => c.window.parseToolCoordinates(input), undefined, input);
  }
});

function harness(initial = {}) {
  const data = { ...initial }, listeners = {}, status = { textContent: '' };
  const window = { addEventListener: (event, fn) => { listeners[event] = fn; },
    dispatchEvent: event => listeners[event.type]?.(event),
    __PWA_TOOL_PACKAGE_ACTOR__: () => 'actor', __PWA_OAUTH_ACTOR_KEY__: () => 'actor',
    __PWA_TOOL_SYNC_READY__: false };
  const context = vm.createContext({ window, localStorage: {
    getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; }
  }, document: { getElementById: () => status }, navigator: { onLine: true }, crypto,
  console, setTimeout: () => 1, Event: class { constructor(type) { this.type = type; } } });
  vm.runInContext(sync, context);
  return { window, data, listeners, status };
}
const waypoint = { wp_id: 'TEST', latitude: -3.5, longitude: -60.25, type: 'FIX' };
const state = f => JSON.parse(f.data.mba_tool_sync_v1);
const tick = () => new Promise(resolve => setImmediate(resolve));

test('water registrations share validation, account binding, identity and duplicate protection', async () => {
  const f = harness();
  const data = f.window.prepareWaterRunwayRegistration({ waterName: 'São José', runwayDesignators: '9,18L,36',
    elevationFt: '0', midpointLat: -3, midpointLon: -60 });
  assert.equal(f.window.waterRunwayLocationId(data.waterName), 'W-SAO-JOSE');
  assert.equal(data.runwayDesignators, '09,18L,36');
  assert.throws(() => f.window.prepareWaterRunwayRegistration({ ...data, runwayDesignators: '09,9' }), /repetidas/);
  assert.throws(() => f.window.prepareWaterRunwayRegistration({ ...data, runwayDesignators: '37' }), /cabeceiras/);
  assert.throws(() => f.window.prepareWaterRunwayRegistration({ ...data, elevationFt: '' }), /elevação/);
  assert.throws(() => f.window.prepareWaterRunwayRegistration({ ...data, midpointLat: 91 }), /Coordenadas/);
  const id = f.window.enqueueToolAction('addWaterRunwayToDatabase', data);
  assert.throws(() => f.window.enqueueToolAction('addWaterRunwayToDatabase', { ...data, midpointLat: -4 }), /cadastro local/);
  assert.equal(f.window.getLocalWaterRunwayRegistrations()[0].operation.id, id);
  assert.equal(f.window.getLocalWaterRunwayRegistrations()[0].status, 'pending');
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) =>
    ({ status: 'persisted', operationId: operation.id, revision: 'tool:verified' });
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(f).operations.length; i++) await tick();
  assert.equal(f.window.getLocalWaterRunwayRegistrations()[0].status, 'confirmed');
  assert.throws(() => f.window.enqueueToolAction('addWaterRunwayToDatabase', data), /cadastro local/);
  f.window.__PWA_OAUTH_ACTOR_KEY__ = () => 'another';
  assert.throws(() => f.window.getLocalWaterRunwayRegistrations(), /conta autenticada/);
});

test('conflicting water registration remains available for review without replay', async () => {
  const f = harness();
  const data = f.window.prepareWaterRunwayRegistration({ waterName: 'Aldeia', runwayDesignators: '18',
    elevationFt: 5, midpointLat: -3, midpointLon: -60 });
  const id = f.window.enqueueToolAction('addWaterRunwayToDatabase', data);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_HTTP_TRANSPORT__ = async () => ({ status: 'conflict', error: 'colisão' });
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(f).operations[0].status === 'pending'; i++) await tick();
  assert.equal(f.window.getLocalWaterRunwayRegistrations()[0].status, 'review');
  assert.equal(state(f).operations[0].id, id);
  assert.throws(() => f.window.enqueueToolAction('addWaterRunwayToDatabase', { ...data, midpointLat: -4 }), /cadastro local/);
});

test('offline entries survive restart, retain actor binding, and reject pending identity duplicates', async () => {
  const f = harness();
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  assert.equal(state(f).operations.length, 1);
  assert.throws(() => f.window.enqueueToolAction('addWaypointToDatabase', { ...waypoint, latitude: -4 }), /pendente/);
  const reopened = harness(f.data);
  const sent = [];
  reopened.window.__PWA_TOOL_SYNC_READY__ = true;
  reopened.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
    sent.push({ action, operation });
    return { status: 'persisted', operationId: operation.id, revision: 'tool:receipt' };
  };
  reopened.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(reopened).operations.length; i++) await tick();
  assert.equal(state(reopened).operations.length, 0);
  assert.equal(state(reopened).receipts.length, 1);
  assert.deepEqual(sent.map(entry => entry.action), ['applyToolSyncOperation', 'reconcileToolSyncOperation']);
  assert.deepEqual(sent[0].operation, sent[1].operation);
});

test('lost response retains the identical operation for retry; mismatched receipt is not acknowledged', async () => {
  const f = harness(), sent = [];
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
    sent.push(JSON.stringify(operation));
    if (sent.length === 1) throw Error('lost response');
    return { status: 'persisted', operationId: operation.id,
      revision: action === 'reconcileToolSyncOperation' ? 'wrong' : 'tool:receipt' };
  };
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(state(f).operations.length, 1);
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(state(f).operations.length, 1);
  assert.equal(state(f).receipts.length, 0);
  assert.ok(sent.every(value => value === sent[0]));
});

test('account mismatch and disabled capability preserve pending entries without network writes', async () => {
  const f = harness();
  f.window.enqueueToolAction('addWaterRunwayToDatabase', { waterName: 'Local' });
  let calls = 0;
  f.window.__PWA_HTTP_TRANSPORT__ = async () => { calls++; };
  f.listeners['pwa-tool-sync-ready'](); await tick();
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_OAUTH_ACTOR_KEY__ = () => 'another';
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(calls, 0); assert.equal(state(f).operations.length, 1);
});

test('corrupt local queue is not overwritten or reported as saved', () => {
  const f = harness({ mba_tool_sync_v1: '{"operations":' });
  assert.throws(() => f.window.enqueueToolAction('addWaypointToDatabase', waypoint));
  assert.equal(f.data.mba_tool_sync_v1, '{"operations":');
});

test('passenger receipt gates flight, survives restart, and retains account isolation', async () => {
  const f = harness();
  const id = f.window.enqueueToolAction('savePassengerToDB', { name: 'Maria', weight: 67 });
  const flight = { actorKey: 'actor', passengerRegistrationIds: [id] };
  assert.equal(f.window.passengerDependenciesReady(flight), false);
  assert.equal(f.window.getLocalToolPassengers()[0].toolRegistrationStatus, 'local');
  const reopened = harness(f.data);
  const calls = [];
  reopened.window.__PWA_TOOL_SYNC_READY__ = true;
  reopened.window.__PWA_TOOL_PASSENGER_CAPABILITY__ = true;
  reopened.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
    calls.push(action);
    return { status: 'persisted', operationId: operation.id, revision: 'tool:verified' };
  };
  reopened.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(reopened).operations.length; i++) await tick();
  assert.deepEqual(calls, ['applyToolSyncOperation', 'reconcileToolSyncOperation']);
  assert.equal(reopened.window.passengerDependenciesReady(flight), true);
  assert.equal(reopened.window.getLocalToolPassengers()[0].toolRegistrationStatus, 'confirmed');
  reopened.window.__PWA_OAUTH_ACTOR_KEY__ = () => 'another';
  assert.throws(() => reopened.window.getLocalToolPassengers(), /conta autenticada/);
  assert.equal(reopened.window.passengerDependenciesReady({ ...flight, actorKey: 'another' }), false);
});

test('unsupported passenger entries do not block independent supported tools', async () => {
  const f = harness();
  f.window.enqueueToolAction('savePassengerToDB', { name: 'Maria', weight: 67 });
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_TOOL_PASSENGER_CAPABILITY__ = false;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) =>
    ({ status: 'persisted', operationId: operation.id, revision: 'tool:verified' });
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(f).receipts.length === 0; i++) await tick();
  assert.equal(state(f).receipts.length, 1);
  assert.equal(state(f).operations.length, 1);
  assert.equal(state(f).operations[0].method, 'savePassengerToDB');
});

test('passenger references and mission passengers are hidden from a different authenticated account', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const functionText = name => {
    const match = html.match(new RegExp(`^function ${name}\\([^\\n]*\\n[\\s\\S]*?^\\}`, 'm'));
    assert.ok(match, name);
    return match[0];
  };
  let actor = 'another';
  const context = vm.createContext({
    window: { appData: {}, __PWA_TOOL_PACKAGE_ACTOR__: () => 'original',
      __PWA_OAUTH_ACTOR_KEY__: () => actor, currentBriefingMission: { legs: [{ pax: [{ name: 'Local', weight: 67 }] }] },
      getLocalToolPassengers: () => { if (actor !== 'original') throw Error('different account'); return []; } },
    _offlinePackageSnapshot: { pack: { references: { startup: { passengers: [{ name: 'Reference', weight: 70 }] } } } },
    wbReadCachedDropdownData_: () => ({}), wbNormName_: value => String(value || '').trim(),
    wbNum_: (value, fallback) => Number(value) || fallback, console: { warn() {} }
  });
  vm.runInContext(['wbDropdownSource_', 'wbMissionPassengers_'].map(functionText).join('\n'), context);
  assert.equal(context.wbDropdownSource_().passengers.length, 0);
  assert.equal(context.wbMissionPassengers_().length, 0);
  actor = 'original';
  assert.equal(context.wbDropdownSource_().passengers[0].name, 'Reference');
  assert.equal(context.wbMissionPassengers_()[0].name, 'Local');
});
