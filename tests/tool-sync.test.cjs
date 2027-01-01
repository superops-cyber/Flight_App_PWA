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
    __PWA_TOOL_PACKAGE_ACTOR__: () => 'actor', __PWA_OAUTH_ACTOR_KEY__: () => 'actor',
    __PWA_TOOL_SYNC_READY__: false };
  const context = vm.createContext({ window, localStorage: {
    getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; }
  }, document: { getElementById: () => status }, navigator: { onLine: true }, crypto,
  console, setTimeout: () => 1 });
  vm.runInContext(sync, context);
  return { window, data, listeners, status };
}
const waypoint = { wp_id: 'TEST', latitude: -3.5, longitude: -60.25, type: 'FIX' };
const state = f => JSON.parse(f.data.mba_tool_sync_v1);
const tick = () => new Promise(resolve => setImmediate(resolve));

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
