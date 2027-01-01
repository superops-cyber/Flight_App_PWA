const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const backend = process.env.FLIGHT_APP_BACKEND || path.join(root, '..', 'Flight_App_Offline_Integration');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const A = 'TEST27-001-01';
const B = 'TEST27-001-02';
const missionId = 'TEST27-001';
const outbox = 'mba_outbox_v1';
const first = { flightLegId: A, startTach: 410.2, fuelTotal: 118, from: 'SBGR', to: 'SBRJ',
  actualLoadJSON: JSON.stringify({ tanks: { LM: 59, RM: 59 } }) };
const second = { ...first, flightLegId: B, from: 'SBRJ', to: 'SBGR', startTach: 411.4 };

function extract(source, name) {
  const start = source.match(new RegExp(`^( *)(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start, name);
  const tail = source.slice(start.index);
  for (const end of tail.matchAll(new RegExp(`^${start[1]}\\}[ \\t]*\\r?$`, 'gm'))) {
    const candidate = tail.slice(0, end.index + end[0].length);
    try { new vm.Script(candidate); return candidate; } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
    }
  }
  assert.fail('Unable to parse function: ' + name);
}

function disk(file, initial) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(initial));
  return {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: data => {
      fs.writeFileSync(file + '.tmp', JSON.stringify(data), { flush: true });
      fs.renameSync(file + '.tmp', file);
    }
  };
}

function client(dir, options = {}) {
  const storage = disk(path.join(dir, 'browser.json'), {});
  const callbacks = [];
  const input = { id: 'brief_startTach', value: '', tagName: 'INPUT', type: 'text',
    dispatchEvent() { assert.fail('Restoration dispatched a form event'); } };
  const status = {};
  const context = {
    window: {}, activeMission: null, currentTab: 1, TAB_FIELD_STATE_PREFIX: 'mba_tab_field_state_v2',
    ACTIVE_FLIGHT_KEY: 'mba_active_flight_v1',
    FLIGHT_SYNC_METHODS: new Set(['localOfflineFlight', 'submitCompletedOfflineFlight', 'createOfflineFlight',
      'saveMissionToLog', 'recordDebriefLog', 'recordArrivalOnBlocks', 'releaseBrakes',
      'saveTakeoffRollToLog', 'saveWBToLog', 'logFuelChange', 'submitRunwayApprovalRequest']),
    crypto, navigator: { onLine: !!options.online },
    flightSyncCompleted: false, flightSyncRetryTimer: null, flightSyncRetryCount: 0,
    _refreshFlightSyncReview_() {},
    processPendingFlightNotifications: async () => {},
    _restoringFlightDraft: false, _recoveredReleaseNeedsReview: '', _isLocalFlightTest_: () => false,
    _offlinePackageSnapshot: { state: 'absent' }, _tab1AircraftCheck: null, _packageLegData_: () => null,
    missionCacheKey: id => 'mission:' + id,
    _missionProgressBlock_: () => options.blocked ? 'Not ready' : '',
    checkMissionLegality: (id, done) => done(),
    OFFLINE_CACHE_KEYS: { OUTBOX: outbox }, OUTBOX_MAX_ATTEMPTS: 5, outboxSyncInProgress: false,
    passengerReceiptReplayRequested: false,
    isServerAvailable: () => !!options.online, updateOutboxButtonState() {},
    isMissionCacheKey: () => false, pruneMissionCache() {}, console: { warn() {} },
    _tabCollectExtraState_: () => ({}), _tabRestoreExtraState_() {}, Event: class {},
    localStorage: {
      getItem: key => storage.read()[key] ?? null,
      setItem(key, value) {
        if (options.quota) throw new Error('test quota exhausted');
        storage.write({ ...storage.read(), [key]: value });
      }
    },
    document: { getElementById: id => id === 'offline-recovery-status' ? status :
      id === input.id ? input : { querySelectorAll: () => [input], classList: { add() {} }, style: {} },
    querySelectorAll: () => [] },
    updateFooterButton() {},
    setTimeout: fn => callbacks.push(fn)
  };
  Object.assign(context.window, { currentBriefingMission: { id: missionId, legs: [
    { flightLegId: A, from: 'SBGR', to: 'SBRJ' }, { flightLegId: B, from: 'SBRJ', to: 'SBGR' }
  ] } });
  context.window.setupBriefing = () => { input.value = ''; context._tabRestoreFieldState_(2); };
  context.initiateBriefing = () => context.window.setupBriefing();
  context.initiateDebrief = () => { input.value = ''; context._tabRestoreFieldState_(8); };
  if (!storage.read()['mission:' + missionId]) {
    storage.write({ ...storage.read(), ['mission:' + missionId]: JSON.stringify({ value: context.window.currentBriefingMission }) });
  }
  const names = ['cacheSet', 'cacheGet', 'getCacheEnvelope', 'getOutboxItems', 'setOutboxItems', 'getFailedOutboxCount',
    '_flightSyncLegId_', '_localFlightLegForAction_', '_flightSyncEligible_', '_missionIdFromLegId_', '_outboxMissionKey_', '_outboxMissionHeads_', '_flightSyncBaselineKey_',
    '_syncCanonical_', '_syncRequestParts_', '_flightSyncWire_', '_acknowledgeOutboxItem_', '_acknowledgeOfflineCreation_',
    '_acknowledgeCompletedOfflineFlight_', '_buildCompletedOfflineSubmission_', 'reconcileOutboxReceipts',
    'retryFailedOutboxItems', 'executeServerMethod', 'enqueueOutboxAction', 'runOrQueueServerAction',
    'processOutboxQueue', '_passengerDependenciesReady_', '_resumePassengerReceiptReplay_',
    '_tabFieldStateKey_', '_tabCollectFieldState_', '_tabPersistFieldState_',
    '_tabRestoreFieldState_', '_isLegComplete_', '_firstPendingLeg_', 'getActiveLeg_',
    '_flightRecoveryMessage_', '_writeFlightLocal_', '_persistActiveFlight_', '_queuedLegActions_',
    '_pendingFlightLog_', '_resumeOfflineFlight_', 'switchTab'];
  const selectLeg = html.match(/^window\.briefSetActiveLeg_ = function[\s\S]*?^};/m)[0];
  vm.createContext(context);
  vm.runInContext(names.map(name => extract(html, name)).join('\n') + '\n' + selectLeg, context);
  context.window.__PWA_FLIGHT_SYNC_READY__ = !!options.sync;
  context.window.__PWA_COMPLETED_FLIGHT_CAPABLE__ = () => !!options.capability;
  context.window.__PWA_HTTP_TRANSPORT__ = options.transport;
  if (options.send) {
    let success, failure;
    context.google = { script: { run: new Proxy({
      withSuccessHandler(fn) { success = fn; return this; },
      withFailureHandler(fn) { failure = fn; return this; }
    }, { get(target, key) {
      return target[key] || ((...args) => {
        let result;
        try { result = options.send(key, args); } catch (error) { failure(error); return; }
        success(result);
      });
    } }) } };
  }
  return { context, input, status, pending: () => JSON.parse(JSON.stringify(context.getOutboxItems())),
    drain() { for (let i = 0; callbacks.length; i++) { assert.ok(i < 100); callbacks.shift()(); } },
    queue(method, ...args) { context.runOrQueueServerAction({ method, args }); },
    baseline(result) { context._writeFlightLocal_(context._flightSyncBaselineKey_(result.flightLegId), result, 'baseline'); } };
}

function server(dir, enableSync = false) {
  const headers = ['Flight_ID', 'DATE', 'PILOT', 'AIRCRAFT', 'FROM', 'TO', 'DISTANCE_NM', 'START_TACH', 'END_TACH',
    'TOTAL_TIME', 'FUEL_START', 'FUEL_END', 'FUEL_USED', 'OIL_ADDED', 'BATTERY_VOLTS', 'SQUAWKS', 'TO_RISK_MATRIX',
    'BRAKES_RELEASE', 'ACTUAL_LOAD_JSON', 'LANDING_RISK_MATRIX', 'NUMBER_LDGS', 'AIRBORNE', 'LANDED',
    'BRAKES_APPLIED', 'ACTUAL_TO_ROLL', 'NUMBER_TOUCH_AND_GOS'];
  const store = disk(path.join(dir, 'sheet.json'), {
    log: [headers],
    dispatch: [['FLIGHT_ID', 'MISSION_ID', 'DATE', 'AIRCRAFT', 'PILOT', 'COPILOT', 'ROUTE',
      'FLIGHT_TIME', 'TYPE', 'RAW_DATA', 'NOTES', 'STATUS'],
      [A, missionId, '', 'FIXTURE', 'Test Pilot', '', '', '', '', '', '', 'APPROVED'],
      [B, missionId, '', 'FIXTURE', 'Test Pilot', '', '', '', '', '', '', 'APPROVED']],
    review: [['Operation_ID', 'Flight_Leg_ID', 'Actor', 'Request_Digest', 'Revision', 'Committed_At',
      'Method', 'Review_Status', 'Deferred_Effects', 'Review_Payload']],
    metadata: []
  });
  const log = { read: () => store.read().log, write: rows => store.write({ ...store.read(), log: rows }) };
  function write(row, col, values) {
    const data = log.read();
    values.forEach((value, i) => { data[row - 1][col - 1 + i] = value; });
    log.write(data);
  }
  const sheet = {
    getSheetId: () => 1,
    getDataRange: () => ({ getValues: () => log.read().map((row, i) => row.map((value, col) =>
      enableSync && i > 0 && [17, 21, 22, 23].includes(col) && /^\d{4}-\d\d-\d\dT/.test(value)
        ? new Date(value) : value)) }),
    appendRow(row) { log.write([...log.read(), row]); },
    getRange(row, col) { return { setValues: ([values]) => write(row, col, values), setValue: value => write(row, col, [value]) }; }
  };
  const effects = [];
  let actorEmail = 'fixture@example.test';
  let failBatch;
  const openedIds = [];
  const sheets = { LOG_Flights: sheet, DB_Dispatch: {
    getSheetId: () => 2, getDataRange: () => ({ getValues: () => store.read().dispatch })
  }, DB_Pilots: {
    getDataRange: () => ({ getValues: () => [
      ['PILOT_NAME', 'PILOT_EMAIL', 'ACTIVE', 'PERSON_TYPE', 'WEIGHT_KGS'],
      ['Test Pilot', 'fixture@example.test', true, 'PILOT', 82],
      ['Other Pilot', 'other@example.test', true, 'STUDENT', 68],
      ['Instructor Three', 'instructor@example.org', true, 'PILOT', 75],
      ['Student Two', 'student@example.org', true, 'STUDENT', 65]
    ] })
  }, DB_Aircraft: {
    getDataRange: () => ({ getValues: () => [['REGISTRATION'], ['PT-TEST'], ['PT-ONE'], ['PT-TWO']] })
  }, OFFLINE_SYNC_REVIEW: {
    getSheetId: () => 3, getDataRange: () => ({ getValues: () => store.read().review })
  } };
  const properties = { OFFLINE_SYNC_DEV_SPREADSHEET_ID: 'fixture', ENABLE_OFFLINE_FLIGHT_SYNC: enableSync ? '1' : null };
  const fixtureSpreadsheet = () => ({
    getSheetByName: name => sheets[name] || null, getId: () => 'fixture', getSpreadsheetTimeZone: () => 'UTC'
  });
  const context = { SpreadsheetApp: {
    getActiveSpreadsheet: fixtureSpreadsheet,
    openById(id) {
      openedIds.push(id);
      if (id !== 'fixture') throw Error('Spreadsheet inaccessible');
      return fixtureSpreadsheet();
    }
  }, ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ setMimeType: () => JSON.parse(text) }) },
    Date, console: { warn() {} },
    Session: { getActiveUser: () => ({ getEmail: () => actorEmail }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => properties[key] }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (algorithm, value) => crypto.createHash(algorithm).update(value).digest(),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      formatDate: (date, zone, pattern) => date.toISOString().slice(0, pattern.endsWith('SSS') ? 23 : 19) },
    Sheets: { Spreadsheets: { batchUpdate({ requests }, spreadsheet) {
      assert.equal(spreadsheet, 'fixture');
      if (failBatch === 'before') { failBatch = null; throw Error('Simulated batch failure'); }
      const state = store.read();
      const table = id => [null, state.log, state.dispatch, state.review][id];
      const value = cell => {
        const v = cell.userEnteredValue;
        if (cell.userEnteredFormat) return new Date(Math.round(v.numberValue * 86400000) + Date.UTC(1899, 11, 30));
        return v?.stringValue ?? v?.numberValue ?? v?.boolValue ?? '';
      };
      for (const request of requests) {
        if (request.createDeveloperMetadata) {
          const id = request.createDeveloperMetadata.developerMetadata.metadataId;
          if (state.metadata.includes(id)) throw Error('Duplicate metadata ID');
          state.metadata.push(id);
        } else if (request.updateCells) {
          const { start, rows } = request.updateCells;
          table(start.sheetId)[start.rowIndex][start.columnIndex] = value(rows[0].values[0]);
        } else {
          const { sheetId, rows } = request.appendCells;
          table(sheetId).push(rows[0].values.map(value));
        }
      }
      store.write(state);
      if (failBatch === 'after') { failBatch = null; throw Error('Simulated batch acknowledgement loss'); }
    } } },
    _toolsAddDebriefSquawksToAircraft_: () => { effects.push('squawks'); return { added: 1 }; },
    _dutyPersistOnboardAlunoRowsFromFlight_: () => { effects.push('duty'); return []; },
    invalidateScheduledMissionsCache_: () => effects.push('invalidate'),
    _syncDispatchMissionStatusForFlightLeg_: () => effects.push('dispatch'),
    _sendPostFlightReportToStudent_: () => effects.push('post-flight report')
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(backend, 'AppUtils.js'), 'utf8'), context);
  for (const [file, names] of [
    ['Backend_Dispatch.js', ['saveMissionToLog', '_saveMissionToLog_', '_missionCreationIdFromRows_']],
    ['Backend_Flight.js', ['getFlightLogData', '_getFlightLogDataFromSpreadsheet_', 'recordDebriefLog', '_recordDebriefLog_',
      '_recordArrivalOnBlocks_', 'getFlightRouteData', '_getFlightRouteDataFromSpreadsheet_', 'normalizeWaypointList_', 'routeWaypointsFromRouteString_']],
    ['Backend_Pilot.js', ['submitBriefingToLog', 'saveWBToLog', '_saveWBToLog_', 'initializeWB', '_initializeWBFromSpreadsheet_']],
    ['Backend_API.js', ['doPost']], ['Backend_OfflinePackage.js', ['_offlinePackageTable_']],
    ['Backend_Utils.js', ['getRequiredSheet_', '_toolsLoadStaffRows_', '_toolsLoadStaffRowsFromSpreadsheet_', '_toolsStaffRecordFromRow_',
      '_toolsHeaderIndexFromCandidates_', '_toolsNormHeader_', '_toolsTruthyFlag_', '_parseJsonLoose_',
      '_flightCrewValidateBriefing_', '_flightCrewKey_', '_flightCrewSame_', '_flightCrewUnassigned_', '_flightCrewResolve_']],
    ['Backend_Other.js', ['_releaseBrakes_', '_recordAirborne_', '_recordLanded_', '_clearAutoLoggedLanded_',
      '_recordTouchAndGo_', '_saveTakeoffRollToLog_']]
  ]) {
    const source = fs.readFileSync(path.join(backend, file), 'utf8');
    vm.runInContext(names.map(name => extract(source, name)).join('\n'), context);
  }
  vm.runInContext(fs.readFileSync(path.join(backend, 'Backend_OfflineSync.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(backend, 'Backend_OfflineNotifications.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(backend, 'Backend_OfflineSyncAPI.js'), 'utf8'), context);
  if (enableSync) vm.runInContext(extract(fs.readFileSync(path.join(backend, 'Backend_Sync.js'), 'utf8'),
    '_syncDispatchMissionStatusForFlightLeg_'), context);
  for (const name of ['ingestHistoricalFlightDocument', 'testHistoricalGeminiConnectivity', 'getPilotStartupData',
    'getDropdownData', 'getPilotAirportData', 'getPilotAirportDataChunk', 'getScheduledMissions', 'getMissionById',
    'getPerformanceSetup', 'getAircraftDocsForTools']) {
    context[name] = () => { throw new Error('Unrelated endpoint invoked: ' + name); };
  }
  const post = (action, args) => context.doPost({ postData: { contents: JSON.stringify({ action, args }) } });
  return { context, log, effects, store, post, openedIds, properties, failNextBatch: when => { failBatch = when; },
    actAs: email => { actorEmail = email; },
    transport(action, args) {
      const response = post(action, args);
      if (!response.success) throw Object.assign(Error(response.error), { backendRejected: true });
      return response.data;
    }, send(method, args) { return context[method](...args); } };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flightapp-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

if (!['--fixture-child', '--completed-init', '--completed-request'].includes(process.argv[2])) {
test('local offline mission caches are excluded from pruning', () => {
  const data = new Map([
    ['mba_cache_mission_OFL261220-abcdef0123456789abcdef0123456789', JSON.stringify({ savedAt: 1 })],
    ['mba_cache_mission_ADS26-001', JSON.stringify({ savedAt: 2 })],
    ['mba_cache_mission_ADS26-002', JSON.stringify({ savedAt: 3 })]
  ]);
  const localStorage = { get length() { return data.size; }, key: i => [...data.keys()][i],
    getItem: key => data.get(key) || null, removeItem: key => data.delete(key) };
  const context = vm.createContext({ localStorage, console, activeMission: null,
    ACTIVE_FLIGHT_KEY: 'active', missionCacheKey: id => 'mba_cache_mission_' + id });
  vm.runInContext(['getCacheEnvelope', 'isMissionCacheKey', 'listMissionCacheEntries', 'pruneMissionCache']
    .map(name => extract(html, name)).join('\n'), context);
  assert.equal(context.pruneMissionCache(1), 1);
  assert.equal(data.has('mba_cache_mission_OFL261220-abcdef0123456789abcdef0123456789'), true);
  assert.equal(data.has('mba_cache_mission_ADS26-002'), true);
});

test('local offline flight live position is never sent when online', () => {
  let pushes = 0;
  const runner = { withSuccessHandler() { return this; }, withFailureHandler() { return this; },
    pushLivePosition() { pushes++; } };
  const context = vm.createContext({ window: { enroute6: {
    flightLegId: 'OFL261220-12345-01', lat: 1, lon: 2 }, currentBriefingMission: { acft: 'PT-TEST' } },
    navigator: { onLine: true }, google: { script: { run: runner } }, Date, isFinite });
  context.window.google = context.google;
  vm.runInContext(extract(html, '_enrouteMaybePushLivePosition_'), context);
  context._enrouteMaybePushLivePosition_();
  assert.equal(pushes, 0);
  context.window.enroute6.flightLegId = 'ADS26-001-1';
  context._enrouteMaybePushLivePosition_();
  assert.equal(pushes, 1);
});

test('notification endpoints require authenticated enabled synchronization on both transports', t => {
  const s = server(fixture(t));
  for (const action of ['deliverFlightNotification', 'resolveFlightNotification']) {
    assert.throws(() => s.send('pwaOfflineSyncAPI', [action, [{}]]), /disabled/);
    assert.match(s.post(action, [{}]).error, /disabled/);
  }
  s.properties.ENABLE_OFFLINE_FLIGHT_SYNC = '1';
  assert.equal(s.send('pwaOfflineSyncAPI', ['deliverFlightNotification', [{}]]).status, 'disabled');
  assert.equal(s.post('deliverFlightNotification', [{}]).data.status, 'disabled');
  assert.equal(s.send('pwaOfflineSyncAPI', ['resolveFlightNotification', [{}]]).status, 'rejected');
  assert.equal(s.post('resolveFlightNotification', [{}]).data.status, 'rejected');
  assert.match(s.post('deliverFlightNotification', []).error, /argument count/);
  s.actAs('');
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['deliverFlightNotification', [{}]]), /authenticated/);
  assert.match(s.post('resolveFlightNotification', [{}]).error, /authenticated/);
});

test('Execution API synchronization handshake and baseline are authorized read-only with writes disabled', t => {
  const s = server(fixture(t));
  s.send('saveMissionToLog', [first]);
  const before = s.store.read();
  s.context.SpreadsheetApp.getActiveSpreadsheet = () => { throw Error('API has no active spreadsheet'); };
  const ready = s.send('pwaOfflineSyncAPI', ['flightSyncReady', []]);
  assert.equal(ready.authenticated, true);
  assert.equal(ready.writesEnabled, false);
  const baseline = s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]);
  assert.equal(baseline.flightLegId, A);
  assert.equal(baseline.actorKey, ready.actorKey);
  assert.ok(baseline.revision);
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['applyFlightSyncOperation', [{}]]), /disabled/);
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['saveMissionToLog', [first]]), /Unsupported/);
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A, B]]), /argument count/);
  s.actAs('other@example.test');
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]), /not assigned/);
  s.actAs('');
  assert.throws(() => s.send('pwaOfflineSyncAPI', ['flightSyncReady', []]), /authenticated/);
  assert.deepEqual(s.store.read(), before);
});

test('authentication expiry during replay preserves the pending operation byte-for-byte and consumes no retry', async t => {
  const dir = fixture(t);
  const c = client(dir);
  c.queue('saveMissionToLog', first);
  const before = JSON.stringify(c.pending());
  let calls = 0;
  const connected = client(dir, { online: true, sync: true, transport: async () => {
    calls++;
    throw Object.assign(Error('Authorize again'), { authRequired: true });
  } });
  await connected.context.processOutboxQueue();
  assert.equal(JSON.stringify(connected.pending()), before);
  assert.equal(calls, 1);
});

test('standalone fuel transactions persist offline, bind to the downloaded account and replay in cache order without a flight baseline', async t => {
  const dir = fixture(t), offline = client(dir);
  offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: 'fixture-actor' } };
  offline.queue('logFuelChange', 'CACHE-A', -20, 'PT-TEST', 'Test Pilot');
  offline.queue('logFuelChange', 'CACHE-A', -30, 'PT-TEST', 'Test Pilot');
  offline.queue('logFuelChange', 'CACHE-B', 100, 'PT-TEST', 'Test Pilot');
  const before = offline.pending();
  assert.ok(before.every(item => item.actorKey === 'fixture-actor' && item.flightLegId === ''));
  assert.equal(offline.context._flightSyncLegId_({ method: 'logFuelChange', args: ['A', 1, 'PT', 'Pilot', A] }), A);
  assert.equal(client(dir).pending().length, 3);
  const calls = [];
  const connected = client(dir, { online: true, sync: true, transport: async (method, [op]) => {
    assert.equal(method, 'applyFlightSyncOperation');
    calls.push(op.args[1]);
    return { status: 'persisted', operationId: op.id, flightLegId: '', revision: 'fuel:' + op.id };
  } });
  await connected.context.processOutboxQueue();
  assert.deepEqual(calls, [-20, -30, 100]);
  assert.equal(connected.pending().length, 0);
  assert.equal(connected.context.getCacheEnvelope(connected.context._flightSyncBaselineKey_('')), null);
});

test('Execution API replay refuses an operation from another account or without identity binding', t => {
  const s = server(fixture(t), true);
  s.send('saveMissionToLog', [first]);
  const before = s.store.read();
  const { revision } = s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]);
  for (const actorKey of ['', 'another-account']) {
    const result = s.send('pwaOfflineSyncAPI', ['applyFlightSyncOperation', [{
      id: 'bound_operation_fixture', method: 'saveMissionToLog', flightLegId: A, actorKey,
      revision, queuedAt: new Date().toISOString(), args: [{ ...first, startTach: 440 }]
    }]]);
    assert.equal(result.status, 'conflict');
  }
  assert.deepEqual(s.store.read(), before);
});

test('standalone Execution API probe bundle validates the configured test leg without writes or an active spreadsheet', t => {
  const s = server(fixture(t));
  s.send('saveMissionToLog', [first]);
  const before = s.store.read();
  const { buildSource } = require(path.join(backend, 'scripts', 'build-offline-sync-probe.js'));
  const source = buildSource();
  const context = vm.createContext({
    SpreadsheetApp: {
      openById: s.context.SpreadsheetApp.openById,
      getActiveSpreadsheet() { throw Error('No active spreadsheet'); }
    },
    PropertiesService: s.context.PropertiesService, Session: s.context.Session, console: { warn() {} }
  });
  vm.runInContext(source, context);
  const nonce = crypto.randomUUID();
  const check = id => JSON.parse(JSON.stringify(context.pwaOfflineSyncSpreadsheetTest(nonce, id)));
  const result = check(A);
  assert.equal(result.success, true);
  assert.equal(result.writesEnabled, false);
  assert.deepEqual(result.checks, { authenticatedIdentity: true, developmentSpreadsheet: true,
    activeStaff: true, authorizedLeg: true, flightLog: true });
  assert.equal(JSON.stringify(result).includes(first.startTach.toString()), false);
  assert.equal(check('MISSING-LEG').success, false);
  s.actAs('other@example.test');
  assert.equal(check(A).success, false);
  s.actAs('');
  assert.equal(check(A).stage, 'identity');
  s.actAs('fixture@example.test');
  delete s.properties.OFFLINE_SYNC_DEV_SPREADSHEET_ID;
  assert.match(check(A).error, /not configured/);
  s.properties.OFFLINE_SYNC_DEV_SPREADSHEET_ID = 'inaccessible';
  assert.match(check(A).error, /Could not open/);
  s.properties.ENABLE_OFFLINE_FLIGHT_SYNC = '1';
  const opens = s.openedIds.length;
  assert.equal(check(A).stage, 'writes-enabled');
  assert.equal(s.openedIds.length, opens);
  assert.deepEqual(s.store.read(), before);
  assert.deepEqual(s.effects, []);
  assert.doesNotMatch(source, /\b(getActiveSpreadsheet|batchUpdate|setValues|setValue|appendRow|applyFlightSyncOperation)\b/);
});

test('standalone spreadsheet probe refuses missing, duplicate or malformed LOG_FLIGHTS records', t => {
  const s = server(fixture(t));
  s.send('saveMissionToLog', [first]);
  const { buildSource } = require(path.join(backend, 'scripts', 'build-offline-sync-probe.js'));
  const context = vm.createContext({
    SpreadsheetApp: s.context.SpreadsheetApp, PropertiesService: s.context.PropertiesService,
    Session: s.context.Session, console: { warn() {} }
  });
  vm.runInContext(buildSource(), context);
  const original = s.log.read();
  for (const grid of [
    [original[0]], [...original, original[1]],
    [original[0].map((value, index) => index === 0 ? 'WRONG_HEADER' : value), original[1]]
  ]) {
    s.log.write(grid);
    const result = context.pwaOfflineSyncSpreadsheetTest(crypto.randomUUID(), A);
    assert.equal(result.success, false);
    assert.equal(result.checks.flightLog, false);
    assert.equal(result.stage, 'leg-or-flight-log');
    assert.deepEqual(s.log.read(), grid);
  }
});

}

if (process.argv[2] === '--completed-init') {
  const s = server(process.argv[3], true), state = s.store.read();
  state.dispatch = state.dispatch.slice(0, 1);
  s.store.write(state);
  process.stdout.write('ready');
} else if (process.argv[2] === '--completed-request') {
  const s = server(process.argv[3], true), request = JSON.parse(fs.readFileSync(0, 'utf8'));
  s.actAs('instructor@example.org');
  if (request.loseResponse) s.failNextBatch('after');
  try { process.stdout.write(JSON.stringify(s.transport(request.action, request.args))); }
  catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); }
} else if (process.argv[2] === '--fixture-child') {
  const c = client(process.argv[3]);
  if (process.argv[4] === 'write') {
    c.context.activeMission = missionId;
    c.context.currentTab = 8;
    c.context.window.briefSetActiveLeg_(1);
    c.input.value = '411.4';
    c.context._tabPersistFieldState_(8);
    c.queue('saveMissionToLog', second);
    process.stdout.write('saved\n');
    setInterval(() => {}, 1000);
  } else {
    c.context._resumeOfflineFlight_();
    c.drain();
    process.stdout.write(JSON.stringify({
      activeMission: c.context.activeMission, tab: c.context.currentTab,
      formValue: c.input.value,
      selectedOnReload: c.context.getActiveLeg_(c.context.window.currentBriefingMission).flightLegId,
      queued: c.pending()
    }));
  }
} else {
  test('leg activation and serial repeat save use the existing log row and reader', t => {
    const dir = fixture(t);
    const c = client(dir);
    const s = server(dir);
    c.context.activeMission = missionId;
    c.context.window.briefSetActiveLeg_(1);
    assert.equal(c.context.getActiveLeg_(c.context.window.currentBriefingMission).flightLegId, B);
    s.send('saveMissionToLog', [second]);
    const result = s.send('saveMissionToLog', [{ ...second, fuelTotal: 121 }]);
    assert.equal(result.updated, true);
    assert.equal(s.log.read().length, 2);
    assert.equal(s.send('getFlightLogData', [B]).fuelStart, 121);
    assert.equal(s.send('getFlightLogData', [A]), null);
  });

  test('successive offline edits, selected tab and queued debrief survive reload', t => {
    const dir = fixture(t);
    const c = client(dir);
    c.context.activeMission = missionId;
    c.context.currentTab = 2;
    c.context.window.briefSetActiveLeg_(0);
    c.input.value = '410.2';
    c.context._tabPersistFieldState_(2);
    c.input.value = '410.4';
    c.context._tabPersistFieldState_(2);
    c.queue('saveMissionToLog', first);
    c.queue('saveMissionToLog', { ...first, startTach: 410.4 });
    c.queue('recordDebriefLog', { flightLegId: B, endTach: 411.4, fuelEnd: 78,
      airborne: '12:10', landed: '13:08', brakesApplied: '13:13', numLdgs: 1, squawks: 'Fixture latch check' });
    const restarted = client(dir);
    assert.equal(restarted.context.activeMission, null);
    restarted.context._resumeOfflineFlight_();
    restarted.drain();
    assert.equal(restarted.context.activeMission, missionId);
    assert.equal(restarted.context.currentTab, 2);
    assert.equal(restarted.context.window.activeLegFlightId, A);
    assert.equal(restarted.input.value, '410.4');
    assert.deepEqual(restarted.pending().map(item => item.args[0].startTach || item.args[0].endTach),
      [410.2, 410.4, 411.4]);
  });

  test('abrupt process termination preserves the selected leg, tab and form data', { timeout: 10000 }, async t => {
    const dir = fixture(t);
    const proc = spawn(process.execPath, [__filename, '--fixture-child', dir, 'write']);
    const exited = once(proc, 'exit');
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
    const [chunk] = await once(proc.stdout, 'data');
    assert.match(String(chunk), /saved/);
    proc.kill();
    await exited;
    const read = spawnSync(process.execPath, [__filename, '--fixture-child', dir, 'read'], { encoding: 'utf8' });
    assert.equal(read.status, 0, read.stderr);
    const restored = JSON.parse(read.stdout);
    assert.equal(restored.activeMission, missionId);
    assert.equal(restored.tab, 8);
    assert.equal(restored.selectedOnReload, B);
    assert.equal(restored.formValue, '411.4');
    assert.equal(restored.queued[0].args[0].flightLegId, B);
  });

  test('two offline legs restore separate tab drafts after restart', t => {
    const dir = fixture(t);
    const c = client(dir);
    c.context.activeMission = missionId;
    c.context.currentTab = 2;
    c.context.window.briefSetActiveLeg_(0);
    const keyA = c.context._tabFieldStateKey_(2);
    c.input.value = '410.2';
    c.context._tabPersistFieldState_(2);
    c.queue('saveMissionToLog', first);
    c.context.window.briefSetActiveLeg_(1);
    assert.notEqual(c.context._tabFieldStateKey_(2), keyA);
    c.input.value = '411.4';
    c.context._tabPersistFieldState_(2);
    c.queue('saveMissionToLog', second);
    const restarted = client(dir);
    restarted.context._resumeOfflineFlight_();
    restarted.drain();
    assert.equal(restarted.input.value, '411.4');
    restarted.context.window.briefSetActiveLeg_(0);
    assert.equal(restarted.input.value, '410.2');
    assert.deepEqual(client(dir).pending().map(item => item.args[0].flightLegId), [A, B]);
  });

  function syncFixture(t) {
    const dir = fixture(t);
    const s = server(dir, true);
    s.send('saveMissionToLog', [first]);
    s.send('saveMissionToLog', [second]);
    const offline = client(dir);
    for (const id of [A, B]) offline.baseline(s.transport('getFlightSyncBaseline', [id]));
    const connected = (transport = s.transport) => client(dir, { online: true, sync: true, transport });
    return { dir, s, offline, connected };
  }

  test('local OFL queue remains untouched while scheduled flight operations replay', async t => {
    const { offline, s, connected } = syncFixture(t);
    const id = 'OFL261220-abcdef0123456789abcdef0123456789-01';
    offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: 'fixture-actor' } };
    offline.context.runOrQueueServerAction({ method: 'createOfflineFlight', flightLegId: id,
      args: [{ mission: { legs: [{ flightLegId: id }] }, acknowledgements: {
        license: true, duty: true, runwayAuthorization: true } }] });
    offline.queue('saveMissionToLog', { ...first, flightLegId: id });
    const preserved = offline.pending();
    offline.queue('saveMissionToLog', { ...first, startTach: 410.9 });
    const dispatch = structuredClone(s.store.read().dispatch);
    const calls = [];
    const online = connected((action, args) => { calls.push(args[0]); return s.transport(action, args); });
    await online.context.processOutboxQueue();
    assert.deepEqual(online.pending(), preserved);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].flightLegId, A);
    assert.deepEqual(s.store.read().dispatch, dispatch);
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.9);
  });

  test('new OFL events remain local and completed payload survives lost response and restart', async t => {
    const dir = fixture(t), id = 'OFL261220-abcdef0123456789abcdef0123456789-01';
    const actorKey = 'fixture-actor', offline = client(dir);
    offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: actorKey } };
    const mission = { date: '2026-12-20', acft: 'PT-TEST', pilot: 'Test Pilot', copilot: '',
      legs: [{ flightLegId: id, waypoints: ['SBGR', 'SBRJ'] }] };
    offline.context.runOrQueueServerAction({ method: 'localOfflineFlight', flightLegId: id, args: [{
      mission, acknowledgements: { license: true, duty: true, runwayAuthorization: true }
    }] });
    offline.queue('saveMissionToLog', { ...first, flightLegId: id });
    offline.queue('saveWBToLog', id, { flightId: id, isSafe: true,
      seats: { passenger: { passenger: { name: 'Maria', toolRegistrationId: 'tool_fixture' } } } });
    offline.queue('releaseBrakes', { flightLegId: id, riskTotal: 7,
      runwaySnapshot: { takeoffRollM: 420 }, wbSnapshot: { weightKg: 950 } });
    offline.queue('saveTakeoffRollToLog', id, { distanceAtVrM: 390 });
    const requests = [];
    const transport = async (method, args) => { requests.push({ method, op: structuredClone(args[0]) }); throw Error('unexpected'); };
    await client(dir, { online: true, sync: true, capability: true, transport }).context.processOutboxQueue();
    assert.deepEqual(requests, []);
    offline.queue('recordArrivalOnBlocks', { flightLegId: id, riskTotal: 9, arrivalJson: { runwayIdent: '27' } });
    offline.context.localStorage.setItem('mba_tab_field_state_v2:' + id.slice(0, -3) + ':' + id + ':tab4',
      JSON.stringify({ extra: { lastPerformanceResult: { success: true, blocking: false, takeoffRollM: 420, landingRollM: 350 } } }));
    offline.queue('recordDebriefLog', { flightLegId: id, brakesRelease: '12:00', airborne: '12:05',
      landed: '12:55', brakesApplied: '13:00', debriefAt: '2026-12-20T13:30:00.000Z' });
    const submission = offline.pending().find(item => item.method === 'submitCompletedOfflineFlight');
    assert.ok(submission);
    assert.equal(submission.args[0].release.riskTotal, 7);
    assert.equal(submission.args[0].arrival.riskTotal, 9);
    assert.equal(submission.args[0].takeoffRoll.distanceAtVrM, 390);
    assert.equal(submission.args[0].recordedOperations.at(-1).method, 'recordDebriefLog');
    assert.deepEqual(Array.from(submission.passengerRegistrationIds), ['tool_fixture']);
    let lost = true;
    const submit = async (method, args) => {
      requests.push({ method, op: structuredClone(args[0]) });
      if (method === 'submitCompletedOfflineFlight' && lost) { lost = false; throw Error('lost response'); }
      assert.ok(['submitCompletedOfflineFlight', 'reconcileFlightSyncOperation'].includes(method));
      return { status: 'persisted', operationId: submission.id, flightLegId: id, revision: 'completed:fixture' };
    };
    const blocked = client(dir, { online: true, sync: true, capability: true, transport: submit });
    blocked.context.window.passengerDependenciesReady = () => false;
    await blocked.context.processOutboxQueue();
    assert.equal(requests.length, 0);
    blocked.context.window.passengerDependenciesReady = () => true;
    await blocked.context.processOutboxQueue();
    assert.equal(offline.pending().find(item => item.id === submission.id).attempts, 1);
    const restarted = client(dir, { online: true, sync: true, capability: true, transport: submit });
    restarted.context.window.passengerDependenciesReady = () => true;
    await restarted.context.processOutboxQueue();
    assert.deepEqual(requests[0].op, requests[1].op);
    assert.deepEqual(requests.map(request => request.method),
      ['submitCompletedOfflineFlight', 'submitCompletedOfflineFlight', 'reconcileFlightSyncOperation']);
    assert.ok(!restarted.pending().some(item => item.id === submission.id));
    assert.ok(restarted.pending().some(item => item.method === 'localOfflineFlight'));
    assert.equal(restarted.context.getCacheEnvelope('mba_completed_offline_receipt_v1:' + id).receipt.revision, 'completed:fixture');
  });

  test('local completed solo and training submissions use the actual backend and recover a lost commit', async t => {
    for (const training of [false, true]) {
      const dir = fixture(t), s = server(dir, true), offline = client(dir);
      const id = 'OFL261220-abcdef0123456789abcdef0123456789-01';
      const actorKey = s.context._offlineSyncDigest_(['fixture', 'fixture@example.test']);
      offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: actorKey } };
      const mission = { date: '2026-12-20', acft: 'PT-TEST', pilot: 'Test Pilot', copilot: training ? 'Other Pilot' : '',
        legs: [{ flightLegId: id, waypoints: ['SBGR', 'SBRJ'] }] };
      offline.context.runOrQueueServerAction({ method: 'localOfflineFlight', flightLegId: id, args: [{
        mission, acknowledgements: { license: true, duty: true, runwayAuthorization: true }
      }] });
      offline.queue('saveMissionToLog', { flightLegId: id, date: mission.date, acft: mission.acft, pilot: mission.pilot,
        copilot: mission.copilot, from: 'SBGR', to: 'SBRJ', startTach: 410, fuelTotal: 118,
        actualLoadJSON: JSON.stringify({ pilot: mission.pilot, copilot: mission.copilot }) });
      const wb = { flightId: id, isSafe: true, grossWeight: 950, cgPosition: 2.2, items: [],
        crew: { pic: mission.pilot, copilot: mission.copilot, members: [
          { name: mission.pilot, role: 'PIC' }, ...(training ? [{ name: mission.copilot, role: 'COPILOT' }] : [])
        ] },
        seats: { pilot: { status: 'installed', passenger: { name: mission.pilot, actualWeight: 82, verified: true } },
          ...(training ? { copilot: { status: 'installed', passenger: { name: mission.copilot, actualWeight: 68, verified: true } } } : {}) } };
      offline.queue('saveWBToLog', id, wb);
      offline.queue('releaseBrakes', { flightLegId: id, riskTotal: 7,
        runwaySnapshot: { runwayIdent: '09', takeoffRollM: 420 }, wbSnapshot: { weightKg: 950 } });
      offline.queue('saveTakeoffRollToLog', id, { distanceAtVrM: 390, capturedAt: '2026-12-20T12:05:00.000Z' });
      const calls = [], transport = async (action, args) => { calls.push(action); return s.transport(action, args); };
      await client(dir, { online: true, sync: true, capability: true, transport }).context.processOutboxQueue();
      assert.deepEqual(calls, []);
      offline.queue('recordArrivalOnBlocks', { flightLegId: id, riskTotal: 9, arrivalJson: { runwayIdent: '27' } });
      offline.context.localStorage.setItem('mba_tab_field_state_v2:' + id.slice(0, -3) + ':' + id + ':tab4',
        JSON.stringify({ extra: { lastPerformanceResult: { success: true, blocking: false, takeoffRollM: 420, landingRollM: 350 } } }));
      offline.queue('recordDebriefLog', { flightLegId: id, endTach: 411, fuelEnd: 78, fuelUsed: 40,
        brakesRelease: '12:00', airborne: '12:05', landed: '12:55', brakesApplied: '13:00',
        debriefAt: '2026-12-20T13:30:00.000Z', numLdgs: 1, landingLog: [{ icao: 'SBRJ', timeZ: '12:55' }] });
      const before = s.store.read(), submission = offline.pending().find(item => item.method === 'submitCompletedOfflineFlight');
      assert.ok(submission);
      s.failNextBatch('after');
      await client(dir, { online: true, sync: true, capability: true, transport }).context.processOutboxQueue();
      assert.equal(s.store.read().log.length, 2);
      assert.ok(offline.pending().some(item => item.id === submission.id));
      const restarted = client(dir, { online: true, sync: true, capability: true, transport });
      await restarted.context.processOutboxQueue();
      assert.deepEqual(s.store.read().dispatch, before.dispatch);
      assert.equal(s.store.read().log.length, 2);
      const row = s.store.read().log[1], load = JSON.parse(row[18]);
      assert.equal(row[16], 7); assert.equal(row[19], 9); assert.equal(row[24], 390);
      assert.deepEqual(load.arrival, { runwayIdent: '27' });
      assert.equal(load.wb.crew.copilot, mission.copilot);
      assert.equal(load.offlineFlight.events.airborne, '12:05');
      assert.ok(!restarted.pending().some(item => item.id === submission.id));
      assert.deepEqual(calls, ['submitCompletedOfflineFlight', 'submitCompletedOfflineFlight', 'reconcileFlightSyncOperation']);
      assert.deepEqual(s.effects, []);
    }
  });

  test('targeted development briefing recovery verifies fields and current revision without modifying receipts', t => {
    const dir = fixture(t), s = server(dir, true);
    const id = 'ADS26-003-2', creation = crypto.randomUUID();
    const state = s.store.read();
    state.dispatch = [state.dispatch[0], [id, 'ADS26-003', '', 'FIXTURE', 'Test Pilot', '', '', '', '',
      JSON.stringify({ missionCreationId: creation }), '', 'APPROVED']];
    s.store.write(state);
    const payload = { ...first, flightLegId: id, actualLoadJSON: JSON.stringify({ tanks: { RM: 59, LM: 59 }, fuelTotal: 118 }) };
    s.send('saveMissionToLog', [payload]);
    const baseline = s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [id]]);
    const op = { id: 'outbox_e3dffe7a-a525-48bd-9c9c-f84a687cc6b5', method: 'saveMissionToLog',
      flightLegId: id, args: [payload], queuedAt: '2026-12-01T10:00:00Z', ...baseline };
    const committed = s.send('pwaOfflineSyncAPI', ['applyFlightSyncOperation', [op]]);
    assert.equal(committed.status, 'persisted');
    const receiptState = s.store.read();
    receiptState.review[1][3] = 'legacy-mismatch-fixture';
    s.store.write(receiptState);
    const before = s.store.read();
    const recover = request => s.send('pwaOfflineSyncAPI', ['recoverLegacyBriefingReceipt', [request]]);
    assert.equal(s.send('pwaOfflineSyncAPI', ['reconcileFlightSyncOperation', [op]]).status, 'conflict');
    const verified = recover({ operation: op });
    assert.equal(verified.status, 'verified', verified.error);
    const confirmed = { operation: op, authorized: true, revision: verified.revision, evidence: verified.evidence };
    assert.equal(recover(confirmed).status, 'persisted');
    assert.deepEqual(s.store.read(), before);
    for (const key of ['pilot', 'acft', 'from', 'to', 'fuelTotal', 'oil', 'volts', 'totalDist']) {
      const changed = { ...payload, [key]: ['fuelTotal', 'oil', 'volts', 'totalDist'].includes(key) ? 999 : 'wrong' };
      assert.equal(recover({ operation: { ...op, args: [changed] } }).status, 'conflict');
    }
    for (const changed of [
      { ...op, actorKey: 'wrong' }, { ...op, missionCreationId: 'wrong' },
      { ...op, id: crypto.randomUUID() }, { ...op, method: 'saveWBToLog' },
      { ...op, args: [{ ...payload, startTach: 99 }] },
      { ...op, args: [{ ...payload, actualLoadJSON: '{"tanks":{"LM":1}}' }] }
    ]) assert.equal(recover({ operation: changed }).status, 'conflict');
    assert.equal(recover({ ...confirmed, evidence: 'wrong' }).status, 'conflict');
    const later = s.store.read();
    later.log[1][8] = 999;
    s.store.write(later);
    assert.equal(recover(confirmed).status, 'conflict');
    const current = recover({ operation: op });
    assert.equal(current.status, 'verified');
    assert.notEqual(current.revision, verified.revision);
    const withoutReceipt = { ...later, review: [later.review[0]] };
    s.store.write(withoutReceipt);
    assert.equal(recover({ operation: op }).status, 'conflict');
    s.store.write({ ...later, log: [later.log[0]] });
    assert.equal(recover({ operation: op }).status, 'conflict');
    later.review.push(later.review[1]);
    s.store.write(later);
    assert.equal(recover({ operation: op }).status, 'conflict');
    s.properties.ENABLE_OFFLINE_FLIGHT_SYNC = '0';
    assert.equal(recover({ operation: op }).status, 'conflict');
  });

  test('canonical fingerprints ignore nested object order but preserve array order', t => {
    const { offline, s } = syncFixture(t);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', { ...first, extra: { b: 2, a: { y: 1, x: [1, 2] } } });
    const operation = offline.pending()[0];
    const reordered = { ...operation, args: [{ extra: { a: { x: [1, 2], y: 1 }, b: 2 },
      ...first }] };
    const api = (action, op) => s.send('pwaOfflineSyncAPI', [action, [op]]);
    assert.equal(api('applyFlightSyncOperation', operation).status, 'persisted');
    assert.equal(api('applyFlightSyncOperation', reordered).duplicate, true);
    assert.equal(api('reconcileFlightSyncOperation', reordered).status, 'persisted');
    reordered.args[0].extra.a.x.reverse();
    assert.equal(api('applyFlightSyncOperation', reordered).status, 'conflict');
    assert.equal(api('reconcileFlightSyncOperation', reordered).status, 'conflict');
    assert.match(s.store.read().review[1][3], /^c1:/);
  });

  test('legacy receipts require exact digest or provable original payload, never an assumed match', t => {
    const { offline, s } = syncFixture(t);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', { ...first, extra: { b: 2, a: 1 } });
    const op = offline.pending()[0];
    const api = (action, item) => s.send('pwaOfflineSyncAPI', [action, [item]]);
    assert.equal(api('applyFlightSyncOperation', op).status, 'persisted');
    const state = s.store.read();
    state.review[1][3] = s.context._offlineSyncDigest_(s.context._offlineSyncRequestParts_(op));
    state.review[1][9] = '';
    s.store.write(state);
    assert.equal(api('reconcileFlightSyncOperation', op).duplicate, true);
    const reordered = { ...op, args: [{ extra: { a: 1, b: 2 }, ...first }] };
    assert.equal(api('reconcileFlightSyncOperation', reordered).status, 'conflict');
    const withPayload = s.store.read();
    withPayload.review[1][9] = JSON.stringify(op.args);
    s.store.write(withPayload);
    assert.equal(api('reconcileFlightSyncOperation', reordered).duplicate, true);
    reordered.args[0].extra.a = 8;
    assert.equal(api('reconcileFlightSyncOperation', reordered).status, 'conflict');
    assert.equal(api('reconcileFlightSyncOperation', { ...op, actorKey: 'wrong' }).status, 'conflict');
    assert.equal(s.store.read().review.length, 2);
  });

  test('verified reconciliation removes only a matching committed head and advances its successor', async t => {
    const { offline, s, dir } = syncFixture(t);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', { ...first, startTach: 410.3 });
    offline.queue('saveMissionToLog', { ...first, startTach: 410.4 });
    const op = offline.pending()[0];
    const receipt = s.send('pwaOfflineSyncAPI', ['applyFlightSyncOperation', [op]]);
    assert.equal(receipt.status, 'persisted');
    const items = offline.pending();
    items[0].status = 'conflict';
    offline.context.setOutboxItems(items);
    const c = client(dir, { online: true, transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) });
    c.context.window.__PWA_FLIGHT_SYNC_READ_READY__ = true;
    await c.context.reconcileOutboxReceipts();
    assert.equal(c.pending().length, 1);
    assert.equal(c.pending()[0].revision, receipt.revision);
    assert.equal(s.store.read().review.length, 2);
    c.context.window.__PWA_FLIGHT_SYNC_READY__ = true;
    await c.context.processOutboxQueue();
    assert.equal(c.pending().length, 0);
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.4);
  });

  test('unverified or interrupted receipt checks leave queued data unchanged', async t => {
    const { offline, s, dir } = syncFixture(t);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', first);
    const original = offline.pending();
    const c = client(dir, { online: true, transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) });
    c.context.window.__PWA_FLIGHT_SYNC_READ_READY__ = true;
    await c.context.reconcileOutboxReceipts();
    assert.deepEqual(c.pending(), original);
    c.context.window.__PWA_HTTP_TRANSPORT__ = async () => { throw Error('Interrupted connection'); };
    await c.context.reconcileOutboxReceipts();
    assert.deepEqual(c.pending(), original);
    assert.match(c.status.textContent, /Interrupted connection/);
    c.context.localStorage.setItem(outbox, '{"value":');
    await c.context.reconcileOutboxReceipts();
    assert.equal(c.context.localStorage.getItem(outbox), '{"value":');
    assert.match(c.status.textContent, /Receipt verification stopped/);
  });

  test('a mission conflict preserves later legs while unrelated missions replay in order', async t => {
    const dir = fixture(t), offline = client(dir);
    const other = 'TEST27-002-01';
    offline.queue('saveMissionToLog', { ...first, flightLegId: A });
    offline.queue('saveMissionToLog', { ...second, flightLegId: B });
    offline.queue('saveMissionToLog', { ...first, flightLegId: other, startTach: 1 });
    offline.queue('saveMissionToLog', { ...first, flightLegId: other, startTach: 2 });
    const calls = [];
    const connected = client(dir, { online: true, sync: true, transport: async (action, [op]) => {
      calls.push(op.args[0].startTach);
      return op.flightLegId === A ? { status: 'conflict', error: 'fixture conflict' }
        : { status: 'persisted', operationId: op.id, flightLegId: op.flightLegId, revision: 'next' };
    } });
    await connected.context.processOutboxQueue();
    assert.deepEqual(calls, [first.startTach, 1, 2]);
    assert.deepEqual(connected.pending().map(item => [item.flightLegId, item.status]), [[A, 'conflict'], [B, 'pending']]);
    await connected.context.processOutboxQueue();
    assert.equal(calls.length, 3);
  });

  test('replay rejects previous mission creations, including duplicate acknowledgements after immediate ID reuse', t => {
    const dir = fixture(t), s = server(dir, true), offline = client(dir);
    const original = crypto.randomUUID(), replacement = crypto.randomUUID();
    const setCreation = id => {
      const state = s.store.read();
      state.dispatch.slice(1).forEach(row => { row[9] = JSON.stringify({ missionCreationId: id }); });
      s.store.write(state);
    };
    setCreation(original);
    offline.baseline(s.transport('getFlightSyncBaseline', [A]));
    offline.queue('saveMissionToLog', first);
    const operation = offline.pending()[0];
    assert.equal(operation.missionCreationId, original);
    assert.equal(s.transport('applyFlightSyncOperation', [operation]).status, 'persisted');
    assert.equal(s.transport('applyFlightSyncOperation', [operation]).duplicate, true);
    setCreation(replacement);
    const before = JSON.stringify(s.store.read());
    const rejected = s.transport('applyFlightSyncOperation', [operation]);
    assert.equal(rejected.status, 'conflict');
    assert.match(rejected.error, /different mission creation/);
    const freshBaseline = s.transport('getFlightSyncBaseline', [A]);
    const staleWithFreshRevision = { ...operation, id: crypto.randomUUID(), revision: freshBaseline.revision };
    assert.equal(s.transport('applyFlightSyncOperation', [staleWithFreshRevision]).status, 'conflict');
    assert.equal(s.transport('applyFlightSyncOperation', [{ ...staleWithFreshRevision, missionCreationId: '' }]).status, 'conflict');
    assert.equal(JSON.stringify(s.store.read()), before);
    // An ordinary source edit retains the UUID; revision conflicts still protect changed assignments.
    const valid = { ...staleWithFreshRevision, missionCreationId: replacement };
    assert.equal(s.transport('applyFlightSyncOperation', [valid]).status, 'persisted');
  });

  test('absent logs create atomically, replay updates, and lost create acknowledgment retries without duplicates', async t => {
    const dir = fixture(t), s = server(dir, true), offline = client(dir);
    const ready = s.send('pwaOfflineSyncAPI', ['flightSyncReady', []]);
    for (const id of [A, B]) offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [id]]));
    offline.queue('saveMissionToLog', first);
    offline.queue('saveMissionToLog', { ...first, startTach: 410.7 });
    offline.queue('saveWBToLog', A, { weightKg: 1220 });
    offline.queue('saveMissionToLog', second);
    const connection = () => client(dir, { online: true, sync: true,
      transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) });
    assert.ok(offline.pending().every(item => item.actorKey === ready.actorKey && item.revision));
    s.failNextBatch('after');
    await connection().context.processOutboxQueue();
    assert.equal(s.log.read().length, 2);
    assert.equal(offline.pending().length, 4);
    await connection().context.processOutboxQueue();
    assert.deepEqual(offline.pending(), []);
    assert.equal(s.log.read().length, 3);
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.7);
    assert.equal(JSON.parse(s.send('getFlightLogData', [A]).actualLoadJSON).wb.weightKg, 1220);
    assert.equal(s.send('getFlightLogData', [B]).startTach, second.startTach);
    assert.equal(s.store.read().review.length, 5);
  });

  test('a row created after an absent baseline conflicts without overwriting it', async t => {
    const dir = fixture(t), s = server(dir, true), offline = client(dir);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', first);
    s.send('saveMissionToLog', [{ ...first, startTach: 500 }]);
    const connected = client(dir, { online: true, sync: true,
      transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) });
    await connected.context.processOutboxQueue();
    assert.equal(connected.pending()[0].status, 'conflict');
    assert.equal(s.send('getFlightLogData', [A]).startTach, 500);
    assert.equal(s.log.read().length, 2);
  });

  test('package revisions bind new work and advance only after an acknowledgement', async t => {
    const dir = fixture(t), s = server(dir, true), offline = client(dir);
    const baseline = s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]);
    offline.baseline({ flightLegId: A, revision: 'unrelated-old-revision', actorKey: 'old-actor' });
    const configure = c => {
      c.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: baseline.actorKey } };
      c.context._packageLegData_ = id => id === A ? { syncRevision: baseline.revision } : null;
      return c;
    };
    configure(offline).queue('saveMissionToLog', first);
    assert.equal(offline.pending()[0].revision, baseline.revision);
    const connected = configure(client(dir, { online: true, sync: true,
      transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) }));
    await connected.context.processOutboxQueue();
    assert.equal(connected.pending().length, 0);
    const acknowledged = connected.context.getCacheEnvelope(connected.context._flightSyncBaselineKey_(A));
    assert.equal(acknowledged.packageRevision, baseline.revision);
    assert.notEqual(acknowledged.revision, baseline.revision);
    configure(client(dir)).queue('saveMissionToLog', { ...first, startTach: 411 });
    assert.equal(offline.pending()[0].revision, acknowledged.revision);
    await connected.context.processOutboxQueue();
    assert.equal(s.send('getFlightLogData', [A]).startTach, 411);
  });

  test('missing package metadata leaves local flight work unbound rather than reusing a stale baseline', t => {
    const c = client(fixture(t));
    c.baseline({ flightLegId: A, revision: 'stale-revision', actorKey: 'stale-actor' });
    c.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: 'current-actor' } };
    c.context._packageLegData_ = () => ({});
    c.queue('saveMissionToLog', first);
    assert.equal(c.pending().length, 1);
    assert.equal(c.pending()[0].revision, '');
    assert.equal(c.pending()[0].actorKey, '');
  });

  test('failed creation batch leaves no log or receipt and can be retried', async t => {
    const dir = fixture(t), s = server(dir, true), offline = client(dir);
    offline.baseline(s.send('pwaOfflineSyncAPI', ['getFlightSyncBaseline', [A]]));
    offline.queue('saveMissionToLog', first);
    const before = s.store.read();
    const connected = client(dir, { online: true, sync: true,
      transport: (action, args) => s.send('pwaOfflineSyncAPI', [action, args]) });
    s.failNextBatch('before');
    await connected.context.processOutboxQueue();
    assert.deepEqual(s.store.read(), before);
    assert.equal(connected.pending().length, 1);
    await connected.context.processOutboxQueue();
    assert.equal(connected.pending().length, 0);
    assert.equal(s.send('getFlightLogData', [A]).startTach, first.startTach);
    assert.equal(s.store.read().review.length, 2);
  });

  test('three successive edits replay in order and reconnecting twice leaves no duplicate rows', async t => {
    const { offline, s, connected } = syncFixture(t);
    for (const tach of [410.2, 410.4, 410.6]) offline.queue('saveMissionToLog', { ...first, startTach: tach });
    const applied = [];
    const online = connected((action, args) => {
      applied.push(args[0].args[0].startTach);
      return s.transport(action, args);
    });
    await online.context.processOutboxQueue();
    await connected().context.processOutboxQueue();
    assert.deepEqual(applied, [410.2, 410.4, 410.6]);
    assert.deepEqual(online.pending(), []);
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.6);
    assert.equal(s.log.read().length, 3);
    assert.equal(s.store.read().review.length, 4);
  });

  test('a rejected second operation stays queued and prevents the dependent third edit', async t => {
    const { offline, s, connected } = syncFixture(t);
    offline.queue('saveMissionToLog', { ...first, startTach: 410.3 });
    offline.queue('saveMissionToLog', { ...first, actualLoadJSON: '{invalid', startTach: 410.4 });
    offline.queue('saveMissionToLog', { ...first, startTach: 410.6 });
    await connected().context.processOutboxQueue();
    const [item, next] = offline.pending();
    assert.equal(item.status, 'failed');
    assert.equal(next.status, 'pending');
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.3);
  });

  test('lost acknowledgement survives restart and the same operation is acknowledged without a second write', async t => {
    const { offline, s, connected } = syncFixture(t);
    offline.queue('saveMissionToLog', { ...first, startTach: 410.6 });
    offline.queue('saveMissionToLog', { ...second, startTach: 411.7 });
    s.failNextBatch('after');
    await connected().context.processOutboxQueue();
    assert.equal(offline.pending()[0].attempts, 1);
    assert.equal(s.store.read().review.length, 2);
    const restarted = connected();
    await restarted.context.processOutboxQueue();
    assert.deepEqual(restarted.pending(), []);
    assert.equal(s.send('getFlightLogData', [A]).startTach, 410.6);
    assert.equal(s.send('getFlightLogData', [B]).startTach, 411.7);
    assert.equal(s.store.read().review.length, 3);
  });

  test('legacy creation and dependent operations remain queued across restart', async t => {
    const dir = fixture(t), id = 'OFL261220-abcdef0123456789abcdef0123456789-01';
    const actorKey = 'fixture-actor', creationId = 'server-creation-id', calls = [];
    const offline = client(dir);
    offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: actorKey } };
    const action = { method: 'createOfflineFlight', flightLegId: id, args: [{
      mission: { date: '2026-12-20', type: 'Offline Flight', legs: [{ flightLegId: id }] },
      acknowledgements: { license: true, duty: true, runwayAuthorization: true }
    }] };
    offline.context.runOrQueueServerAction(action);
    offline.queue('saveMissionToLog', { ...first, flightLegId: id });
    offline.queue('saveWBToLog', id, { actualLoadJSON: '{}' });
    const original = offline.pending()[0], committed = { status: 'persisted', operationId: original.id,
      flightLegId: id, missionId: id.slice(0, -3), missionCreationId: creationId, revision: 'creation:receipt' };
    let lost = true, revision = 'actual-baseline';
    const transport = async (method, args) => {
      calls.push({ method, operation: structuredClone(args[0]) });
      if (method === 'createOfflineFlight') {
        if (lost) { lost = false; throw Error('Lost committed response'); }
        return { ...committed, duplicate: true };
      }
      if (method === 'reconcileFlightSyncOperation') return { ...committed, duplicate: true };
      if (method === 'getFlightSyncBaseline') return { flightLegId: id, actorKey, missionCreationId: creationId, revision };
      assert.equal(method, 'applyFlightSyncOperation');
      assert.equal(args[0].missionCreationId, creationId);
      assert.equal(args[0].revision, revision);
      revision += '-next';
      return { status: 'persisted', operationId: args[0].id, flightLegId: id, revision };
    };
    await client(dir, { online: true, sync: true, transport }).context.processOutboxQueue();
    assert.equal(offline.pending()[0].attempts, 0);
    const restarted = client(dir, { online: true, sync: true, transport });
    await restarted.context.processOutboxQueue();
    assert.equal(restarted.pending().length, 3);
    assert.deepEqual(calls, []);
  });

  test('creation never rewrites an already transmitted dependent operation', async t => {
    const dir = fixture(t), id = 'OFL261220-1234567890abcdef1234567890abcdef-01';
    const offline = client(dir);
    offline.context._offlinePackageSnapshot = { state: 'complete', pack: { syncActorKey: 'fixture-actor' } };
    offline.context.runOrQueueServerAction({ method: 'createOfflineFlight', flightLegId: id,
      args: [{ mission: { legs: [{ flightLegId: id }] }, acknowledgements: {
        license: true, duty: true, runwayAuthorization: true } }] });
    offline.queue('saveMissionToLog', { ...first, flightLegId: id });
    const items = offline.pending();
    items[1].sentAt = '2026-12-20T14:00:00.000Z';
    offline.context.setOutboxItems(items);
    const before = offline.pending()[1];
    const receipt = { status: 'persisted', operationId: items[0].id, flightLegId: id,
      missionId: id.slice(0, -3), missionCreationId: 'creation-identity', revision: 'creation:receipt' };
    const online = client(dir, { online: true, sync: true, transport: async method => {
      if (method === 'getFlightSyncBaseline') return { flightLegId: id, actorKey: 'fixture-actor',
        missionCreationId: receipt.missionCreationId, revision: 'real-baseline' };
      assert.ok(['createOfflineFlight', 'reconcileFlightSyncOperation'].includes(method));
      return receipt;
    } });
    await online.context.processOutboxQueue();
    assert.equal(online.pending().length, 2);
    assert.deepEqual(online.pending()[1], before);
  });

  test('legacy queued saveMission remains unchanged for manual review', async t => {
    const dir = fixture(t), offline = client(dir);
    const legacy = { id: 'outbox_legacy-fixture', method: 'saveMission', status: 'pending',
      args: [{ date: '2026-12-20', legs: [{ flightLegId: 'OFL261220-12345-01' }] }] };
    offline.context.setOutboxItems([legacy]);
    const connected = client(dir, { online: true, sync: true, transport: () => assert.fail('Legacy mission was sent') });
    await connected.context.processOutboxQueue();
    assert.deepEqual(connected.pending(), [legacy]);
  });

  test('a failed atomic batch leaves both Sheets and the persistent review list unchanged', async t => {
    const { offline, s, connected } = syncFixture(t);
    offline.queue('releaseBrakes', { flightLegId: A, missionId, riskTotal: 7, chatMessage: 'Fixture dispatch' });
    const before = s.store.read();
    s.failNextBatch('before');
    await connected().context.processOutboxQueue();
    assert.deepEqual(s.store.read(), before);
    assert.equal(offline.pending().length, 1);
    await connected().context.processOutboxQueue();
    assert.equal(s.store.read().dispatch[1][11], 'In-Flight');
    assert.equal(s.transport('getFlightSyncReview', []).length, 1);
  });

  test('disabled development sync does not expose flight methods or allow raw mutations', t => {
    const s = server(fixture(t));
    for (const action of ['getFlightLogData', 'initializeWB', 'saveMissionToLog', 'saveWBToLog', 'releaseBrakes',
      'recordAirborne', 'recordLanded', 'recordTouchAndGo', 'saveTakeoffRollToLog', 'recordArrivalOnBlocks', 'recordDebriefLog']) {
      const response = s.context.doPost({ postData: { contents: JSON.stringify({ action, args: [first], payload: first }) } });
      assert.equal(response.success, false);
      assert.match(response.error, /disabled|Unknown or unauthorized action/);
    }
    assert.equal(s.log.read().length, 1);
  });

  test('read-only connectivity probe verifies assigned staff with writes disabled and returns no flight data', t => {
    const s = server(fixture(t));
    s.send('saveMissionToLog', [first]);
    s.context.SpreadsheetApp.getActiveSpreadsheet = () => { throw Error('No active spreadsheet in API execution'); };
    const before = s.store.read();
    const nonce = crypto.randomUUID();
    const check = () => s.post('flightSyncConnectivityProbe', [nonce, A]);
    const expected = { probe: 'flight-sync-connectivity-v1', nonce, writesEnabled: false };
    assert.deepEqual(check(), { success: true, data: { ...expected, outcome: 'authorized' } });
    assert.deepEqual(s.post('flightSyncConnectivityProbe', [nonce, 'MISSING-01']),
      { success: true, data: { ...expected, outcome: 'leg-denied' } });
    assert.equal(s.post('flightSyncConnectivityProbe', [nonce]).success, false);
    s.actAs('other@example.test');
    assert.deepEqual(check(), { success: true, data: { ...expected, outcome: 'leg-denied' } });
    s.actAs('');
    assert.deepEqual(check(), { success: true, data: { ...expected, outcome: 'staff-denied' } });
    assert.equal(s.post('getFlightLogData', [A]).success, false);
    assert.equal(s.post('applyFlightSyncOperation', [{}]).success, false);
    assert.deepEqual(s.store.read(), before);
    assert.deepEqual(s.effects, []);
    assert.deepEqual(s.openedIds, ['fixture', 'fixture', 'fixture']);
  });

  test('read-only connectivity probe refuses to run with writes enabled', t => {
    const s = server(fixture(t), true);
    const nonce = crypto.randomUUID();
    assert.deepEqual(s.post('flightSyncConnectivityProbe', [nonce, A]),
      { success: true, data: { probe: 'flight-sync-connectivity-v1', nonce, writesEnabled: true, outcome: 'writes-enabled' } });
    assert.deepEqual(s.openedIds, []);
  });

  test('HTTP bridge refuses an offline flight bound to another account', t => {
    const s = server(fixture(t), true);
    const operation = { id: 'outbox_wrong_actor_123', actorKey: 'wrong-account',
      flightLegId: 'OFL261220-12345-01', method: 'saveMissionToLog', args: [] };
    const before = s.store.read();
    for (const action of ['createOfflineFlight', 'applyFlightSyncOperation', 'reconcileFlightSyncOperation']) {
      const result = s.post(action, [operation]);
      assert.equal(result.success, true);
      assert.equal(result.data.status, 'conflict');
    }
    assert.deepEqual(s.store.read(), before);
  });

  test('offline sync fails closed without a usable development spreadsheet ID; online readers remain bound', t => {
    const s = server(fixture(t), true);
    s.send('saveMissionToLog', [first]);
    const before = s.store.read();
    delete s.properties.OFFLINE_SYNC_DEV_SPREADSHEET_ID;
    assert.match(s.post('flightSyncReady', []).error, /OFFLINE_SYNC_DEV_SPREADSHEET_ID is not configured/);
    s.properties.OFFLINE_SYNC_DEV_SPREADSHEET_ID = 'https://docs.google.com/spreadsheets/d/fixture';
    assert.match(s.post('flightSyncReady', []).error, /spreadsheet ID, not a URL/);
    assert.deepEqual(s.openedIds, []);
    s.properties.OFFLINE_SYNC_DEV_SPREADSHEET_ID = 'inaccessible-fixture';
    assert.match(s.post('flightSyncReady', []).error, /Could not open the configured/);
    assert.equal(s.send('getFlightLogData', [A]).startTach, first.startTach);
    assert.equal(s.send('_toolsLoadStaffRows_', [])[0].staffName, 'Test Pilot');
    assert.deepEqual(s.openedIds, ['inaccessible-fixture']);
    assert.deepEqual(s.store.read(), before);
  });

  test('offline sync uses the configured spreadsheet for protected reads, commits and review without an active container', t => {
    const s = server(fixture(t), true);
    s.send('saveMissionToLog', [first]);
    s.context.SpreadsheetApp.getActiveSpreadsheet = () => { throw Error('No active spreadsheet in API execution'); };
    assert.equal(s.transport('flightSyncReady', []).authenticated, true);
    assert.equal(s.transport('getFlightLogData', [A]).startTach, first.startTach);
    assert.equal(s.transport('getFlightRouteData', [A]).from, '');
    assert.match(s.post('initializeWB', [A]).error, /REF_Airframes.*not found/);
    const { revision } = s.transport('getFlightSyncBaseline', [A]);
    const ack = s.transport('applyFlightSyncOperation', [{
      id: 'configured_sheet_operation', method: 'saveMissionToLog', flightLegId: A,
      revision, queuedAt: new Date().toISOString(), args: [{ ...first, startTach: 432 }]
    }]);
    assert.equal(ack.status, 'persisted');
    assert.equal(s.transport('getFlightLogData', [A]).startTach, 432);
    assert.deepEqual(s.transport('getFlightSyncReview', []), []);
    assert.deepEqual(s.openedIds, Array(8).fill('fixture'));
  });

  test('serial retry targets one row but the append function itself does not deduplicate', t => {
    const s = server(fixture(t));
    s.send('saveMissionToLog', [first]);
    s.send('saveMissionToLog', [first]); // Simulates retry after lost acknowledgement.
    assert.equal(s.log.read().length, 2);
    s.send('submitBriefingToLog', [first]);
    assert.equal(s.log.read().slice(1).filter(row => row[0] === A).length, 2);
  });

  test('flight and Dispatch commit while database effects run and unavailable effects remain explicitly failed', async t => {
    const { dir, offline, s, connected } = syncFixture(t);
    offline.queue('saveWBToLog', A, { weightKg: 1220 });
    offline.queue('releaseBrakes', { flightLegId: A, missionId, riskTotal: 7, chatMessage: 'Fixture dispatch' });
    offline.queue('recordArrivalOnBlocks', { flightLegId: A, riskTotal: 7 });
    const completion = { flightLegId: A, endTach: '411.4', fuelEnd: 78, fuelUsed: 40,
      brakesRelease: '12:05', airborne: '12:10', landed: '13:08', brakesApplied: '13:13',
      numLdgs: 1, squawks: 'Fixture latch check', trainingDebrief: { flightResult: 'PASS' } };
    offline.queue('recordDebriefLog', completion);
    const replay = connected();
    await replay.context.processOutboxQueue();
    assert.deepEqual(replay.pending(), []);
    assert.deepEqual(client(dir).pending(), []);
    const saved = server(dir).send('getFlightLogData', [A]);
    assert.equal(saved.endTach, '411.4');
    assert.equal(saved.fuelEnd, 78);
    assert.equal(saved.landed, '13:08');
    assert.equal(saved.squawks, 'Fixture latch check');
    assert.equal(JSON.parse(saved.actualLoadJSON).wb.weightKg, 1220);
    assert.equal(s.send('getFlightLogData', [B]).endTach, '');
    assert.equal(s.store.read().dispatch[1][11], 'In-Flight');
    assert.equal(s.store.read().dispatch[2][11], 'In-Flight');
    assert.equal(s.log.read().length, 3);
    assert.ok(s.effects.every(effect => ['invalidate', 'squawks', 'duty'].includes(effect)));
    const review = s.transport('getFlightSyncReview', []);
    assert.equal(review.length, 2);
    assert.ok(review.every(entry => entry.flightLegId === A && entry.operationId));
    const effects = review.flatMap(entry => entry.effects.items);
    assert.equal(effects.find(item => item.key === 'maintenance_discrepancies').status, 'completed');
    assert.equal(effects.find(item => item.key === 'aircraft_tach').status, 'failed');
    assert.equal(effects.find(item => item.key === 'training_evaluation').status, 'failed');
    assert.ok(effects.filter(item => item.key === 'external_notifications').every(item => item.status === 'review_required'));
  });

  test('stale and legacy no-baseline entries conflict without changing the existing row', async t => {
    const { offline, s, connected } = syncFixture(t);
    offline.queue('saveMissionToLog', { ...first, startTach: 410.6 });
    s.send('saveMissionToLog', [{ ...first, startTach: 415 }]);
    await connected().context.processOutboxQueue();
    assert.equal(offline.pending()[0].status, 'conflict');
    assert.equal(s.send('getFlightLogData', [A]).startTach, 415);
    assert.equal(s.store.read().review.length, 1);
    const legacy = { ...offline.pending()[0], revision: '' };
    assert.equal(s.transport('applyFlightSyncOperation', [legacy]).status, 'conflict');
  });

  test('authorized HTTP reads and mutations reject wrong users and malformed argument lists', t => {
    const { s } = syncFixture(t);
    assert.equal(s.transport('flightSyncReady', []).authenticated, true);
    assert.equal(s.transport('getFlightLogData', [A]).startTach, first.startTach);
    assert.equal(s.post('getFlightLogData', [A, B]).success, false);
    s.actAs('other@example.test');
    assert.match(s.post('getFlightSyncBaseline', [A]).error, /not assigned/);
    s.actAs('');
    assert.equal(s.post('flightSyncReady', []).success, false);
  });

  test('briefing preserves unrelated columns but replaces nested W&B; stale data wins without a conflict', t => {
    const s = server(fixture(t));
    s.send('saveMissionToLog', [first]);
    s.context.SpreadsheetApp.getActiveSpreadsheet().getSheetByName('LOG_Flights').getRange(2, 16).setValue('Existing squawk');
    s.send('saveWBToLog', [A, { weightKg: 1220 }]);
    assert.equal(JSON.parse(s.send('getFlightLogData', [A]).actualLoadJSON).wb.weightKg, 1220);
    s.send('saveMissionToLog', [{ ...first, startTach: 415 }]);
    const result = s.send('saveMissionToLog', [{ ...first, startTach: 411, expectedRevision: 'stale-fixture' }]);
    const saved = s.send('getFlightLogData', [A]);
    assert.equal(result.success, true);
    assert.equal(saved.startTach, 411);
    assert.equal(saved.squawks, 'Existing squawk');
    assert.equal(JSON.parse(saved.actualLoadJSON).wb, undefined);
  });

  test('storage failure does not acknowledge a queued save or a leg draft', t => {
    const dir = fixture(t);
    const c = client(dir, { quota: true });
    let acknowledged = false;
    let failure;
    c.context.runOrQueueServerAction({ method: 'saveMissionToLog', args: [first] }, {
      onQueued() { acknowledged = true; }, onFailure(err) { failure = err; }
    });
    assert.equal(acknowledged, false);
    assert.match(failure.message, /Local save failed/);
    c.context.activeMission = missionId;
    c.context.window.activeLegFlightId = A;
    assert.equal(c.context._tabPersistFieldState_(2), false);
    assert.match(c.status.textContent, /Not saved on this device/);
    assert.deepEqual(client(dir).pending(), []);
  });

  test('recovery respects readiness gating; general connectivity alone does not replay the queue', async t => {
    const dir = fixture(t);
    const c = client(dir);
    c.context.activeMission = missionId;
    c.context.currentTab = 2;
    c.context.window.briefSetActiveLeg_(1);
    c.queue('saveMissionToLog', second);
    const blocked = client(dir, { blocked: true });
    blocked.context._resumeOfflineFlight_();
    assert.equal(blocked.context.currentTab, 1);
    assert.match(blocked.status.textContent, /blocked/);
    const online = client(dir, { online: true, send() { assert.fail('Queue must not upload'); } });
    await online.context.processOutboxQueue();
    online.context.retryFailedOutboxItems();
    assert.deepEqual(online.pending(), c.pending());
  });

  test('a corrupt outbox is retained byte-for-byte; no new save is acknowledged', t => {
    const c = client(fixture(t));
    c.context.localStorage.setItem(outbox, '{"value":');
    let failed = false;
    c.context.runOrQueueServerAction({ method: 'saveMissionToLog', args: [first] }, {
      onQueued() { assert.fail('Corrupt queue must not be overwritten'); },
      onFailure() { failed = true; }
    });
    assert.equal(failed, true);
    assert.equal(c.context.localStorage.getItem(outbox), '{"value":');
  });

  test('an On Blocks leg may resume its own debrief but a queued final debrief cannot reopen it', t => {
    const dir = fixture(t);
    const c = client(dir);
    c.context.activeMission = missionId;
    c.context.currentTab = 8;
    c.context.window.briefSetActiveLeg_(1);
    const mission = c.context.window.currentBriefingMission;
    Object.assign(mission.legs[1], { logStatus: 'COMPLETE', onBlocks: '13:13' });
    c.context.cacheSet('mission:' + missionId, mission);
    const restarted = client(dir);
    restarted.context._resumeOfflineFlight_();
    assert.equal(restarted.context.currentTab, 8);
    assert.equal(restarted.context.window.activeLegFlightId, B);
    c.queue('recordDebriefLog', { flightLegId: B });
    const submitted = client(dir);
    submitted.context._resumeOfflineFlight_();
    assert.equal(submitted.context.currentTab, 1);
    assert.equal(submitted.pending().length, 1);
  });
}
