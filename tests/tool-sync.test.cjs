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

test('survey stable identity retains immutable payload and rejects conflicting reuse', () => {
  const f = harness();
  const id = 'tool_survey_stable_0001';
  const payload = { icao: 'SBXX', rwyIdent: '09', survey: { points: [{ ts: 123 }] } };
  const operation = f.window.enqueueSurveyToolAction(id, payload);
  assert.equal(operation.id, id);
  payload.survey.points[0].ts = 456;
  assert.equal(state(f).operations[0].args[0].survey.points[0].ts, 123);
  assert.equal(JSON.stringify(f.window.enqueueSurveyToolAction(id, { survey: { points: [{ ts: 123 }] }, rwyIdent: '09', icao: 'SBXX' })),
    JSON.stringify(operation));
  assert.throws(() => f.window.enqueueSurveyToolAction(id, payload), /dados diferentes/);
  assert.throws(() => f.window.enqueueSurveyToolAction('short', payload), /inválidos/);
  assert.equal(state(f).operations.length, 1);
  assert.equal(f.window.getSurveyToolStatus(id).status, 'pending');
  f.window.__PWA_OAUTH_ACTOR_KEY__ = () => 'other';
  assert.throws(() => f.window.getSurveyToolStatus(id), /conta autenticada/);
});

test('survey dependency waits for the identical verified registration while unrelated work proceeds', async () => {
  const f = harness(), id = 'tool_survey_dependency_1';
  const registration = { id: 'tool_register_dependency', method: 'addWaterRunwayToDatabase',
    args: [{ waterName: 'Lake', runwayDesignators: '09' }], flightLegId: '', actorKey: 'actor',
    queuedAt: '2027-01-01T00:00:00.000Z' };
  f.window.enqueueSurveyToolAction(id, { icao: 'W-LAKE', rwyIdent: '09', registrationOperation: registration });
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  const calls = [];
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
    calls.push({ action, operation });
    return { status: 'persisted', operationId: operation.id, revision: 'tool:verified' };
  };
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(f).receipts.length < 1; i++) await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'waiting-for-registration');
  assert.deepEqual(calls.map(item => item.operation.method), ['addWaypointToDatabase', 'addWaypointToDatabase']);
  const saved = state(f);
  saved.receipts.push({ operation: { ...registration, args: [{ ...registration.args[0], waterName: 'Other' }] },
    receipt: { status: 'persisted', operationId: registration.id, revision: 'tool:verified' } });
  f.data.mba_tool_sync_v1 = JSON.stringify(saved);
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(calls.length, 2);
  saved.receipts[1].operation = registration;
  f.data.mba_tool_sync_v1 = JSON.stringify(saved);
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && !f.window.getSurveyToolStatus(id).receipt; i++) await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'persisted');
  assert.equal(calls[2].operation.args[0].registrationOperation.id, registration.id);
  assert.equal(calls[3].action, 'reconcileToolSyncOperation');
});

test('survey capability and tool switch gate writes without blocking other methods', async () => {
  const f = harness(), id = 'tool_survey_capability_1';
  f.window.enqueueSurveyToolAction(id, { icao: 'SBXX', rwyIdent: '09' });
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  const calls = [];
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => {
    calls.push(op.method); return { status: 'persisted', operationId: op.id, revision: 'tool:ok' };
  };
  f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(calls.length, 0);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = false;
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.deepEqual(calls, ['addWaypointToDatabase', 'addWaypointToDatabase']);
  assert.equal(f.window.getSurveyToolStatus(id).status, 'pending');
  f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'persisted');
});

test('waiting survey automatically follows verified registration from the same queue', async () => {
  const f = harness();
  const data = f.window.prepareWaterRunwayRegistration({ waterName: 'Lake', runwayDesignators: '09',
    elevationFt: 0, midpointLat: -3, midpointLon: -60 });
  const registrationId = f.window.enqueueToolAction('addWaterRunwayToDatabase', data);
  const registrationItem = state(f).operations[0];
  const { id, method, args, flightLegId, actorKey, queuedAt } = registrationItem;
  const registrationOperation = { id, method, args, flightLegId, actorKey, queuedAt };
  const surveyId = 'tool_survey_register_0001';
  f.window.enqueueSurveyToolAction(surveyId, { icao: 'W-LAKE', rwyIdent: '09', registrationOperation });
  const saved = state(f);
  saved.operations.reverse();
  f.data.mba_tool_sync_v1 = JSON.stringify(saved);
  const calls = [];
  f.window.__PWA_TOOL_SYNC_READY__ = true; f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => {
    calls.push([action, op.id]);
    return { status: 'persisted', operationId: op.id, revision: 'tool:' + op.id };
  };
  f.listeners['pwa-tool-sync-ready']();
  for (let i = 0; i < 10 && state(f).operations.length; i++) await tick();
  assert.deepEqual(calls, [
    ['applyToolSyncOperation', registrationId], ['reconcileToolSyncOperation', registrationId],
    ['applyToolSyncOperation', surveyId], ['reconcileToolSyncOperation', surveyId]
  ]);
  assert.equal(f.window.getSurveyToolStatus(surveyId).status, 'persisted');
});

test('uncertain survey reconciles identical operation after restart and stores only verified receipt', async () => {
  const f = harness(), id = 'tool_survey_lost_response';
  const payload = { icao: 'SBXX', rwyIdent: '09', survey: { capturedAt: '2027-01-01' } };
  f.window.enqueueSurveyToolAction(id, payload);
  f.window.__PWA_TOOL_SYNC_READY__ = true;
  f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  let original;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => { original = JSON.stringify(op); throw Error('lost response'); };
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'retry');
  const reopened = harness(f.data), calls = [];
  reopened.window.__PWA_TOOL_SYNC_READY__ = true;
  reopened.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  reopened.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => {
    calls.push([action, JSON.stringify(op)]);
    return { status: 'persisted', operationId: id, revision: 'tool:receipt', submissionDisposition: 'submitted-for-supervisor-review' };
  };
  reopened.listeners['pwa-tool-sync-ready'](); await tick();
  assert.deepEqual(calls, [['reconcileToolSyncOperation', original]]);
  const result = reopened.window.getSurveyToolStatus(id);
  assert.equal(result.status, 'persisted');
  assert.equal(result.receipt.submissionDisposition, 'submitted-for-supervisor-review');
  result.receipt.revision = 'changed';
  assert.equal(reopened.window.getSurveyToolStatus(id).receipt.revision, 'tool:receipt');
  assert.equal(reopened.window.enqueueSurveyToolAction(id, payload).id, id);
  assert.throws(() => reopened.window.enqueueSurveyToolAction(id, { ...payload, rwyIdent: '18' }), /dados diferentes/);
  assert.equal(state(reopened).operations.length, 0);
  assert.equal(state(reopened).receipts.length, 1);
});

test('survey reconciliation not-found reapplies; waiting, retry and failures do not block unrelated work', async () => {
  const f = harness(), id = 'tool_survey_waiting_0001', calls = [];
  f.window.enqueueSurveyToolAction(id, { icao: 'SBXX', rwyIdent: '09' });
  f.window.enqueueToolAction('addWaypointToDatabase', waypoint);
  f.window.__PWA_TOOL_SYNC_READY__ = true; f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  let attempt = 0;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => {
    calls.push([action, op.method, JSON.stringify(op)]);
    if (op.method !== 'submitRunwaySurvey') return { status: 'persisted', operationId: op.id, revision: 'tool:wp' };
    if (attempt === 0) { attempt++; return { status: 'waiting-for-registration', error: 'waiting' }; }
    if (action === 'reconcileToolSyncOperation') return { status: 'not-found' };
    return { status: 'conflict', error: 'review' };
  };
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'waiting-for-registration');
  assert.equal(state(f).receipts.length, 1);
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(f.window.getSurveyToolStatus(id).status, 'conflict');
  const surveyCalls = calls.filter(call => call[1] === 'submitRunwaySurvey');
  assert.deepEqual(surveyCalls.map(call => call[0]), ['applyToolSyncOperation', 'reconcileToolSyncOperation', 'applyToolSyncOperation']);
  assert.ok(surveyCalls.every(call => call[2] === surveyCalls[0][2]));
});

test('survey rejections and unverified receipt responses remain available for review or retry', async () => {
  const f = harness(), failed = 'tool_survey_rejected_001', uncertain = 'tool_survey_receipt_0001';
  f.window.enqueueSurveyToolAction(failed, { icao: 'SBXX', rwyIdent: '09' });
  f.window.enqueueSurveyToolAction(uncertain, { icao: 'SBXX', rwyIdent: '18' });
  f.window.__PWA_TOOL_SYNC_READY__ = true; f.window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
  f.window.__PWA_HTTP_TRANSPORT__ = async (action, [op]) => {
    if (op.id === failed) return { status: 'rejected', error: 'schema' };
    return { status: 'persisted', operationId: op.id,
      revision: action === 'applyToolSyncOperation' ? 'tool:one' : 'tool:different' };
  };
  f.listeners['pwa-tool-sync-ready'](); await tick();
  assert.equal(f.window.getSurveyToolStatus(failed).status, 'rejected');
  assert.equal(f.window.getSurveyToolStatus(uncertain).status, 'retry');
  assert.equal(state(f).receipts.length, 0);
  assert.equal(state(f).operations.length, 2);
});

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
