const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = readFileSync(path.join(root, 'index.html'), 'utf8');
const functions = [
  'cacheGet', '_isMissionReadyForLock_', '_missionProgressBlock_', '_updateMissionReadyLockUI_', 'tab1GuardedAction_', 'fetchMissionDetails',
  '_tab1MissionForAccept_', 'tab1AcceptMissionThenAdvance', '_offfltNormalizeReg_',
  'switchTab', 'nextTab', 'updateFooterButton', 'readOfflineMissionPackage_',
  '_verifyOfflineMissionPackage_', '_loadOfflinePackageReadiness_', 'readVerifiedOfflineMissionPackage_',
  '_packageMissionEntry_', '_packageLegData_', '_packageWbPayload_', '_packagePerformanceSetup_',
  '_isLegComplete_', '_reconcileScheduledMissionStatusFromLegs_',
  '_perfSurfaceNorm', '_perfResolveSurfaceValue_',
  '_inspectOfflinePackage_', '_renderDownloadedPackageReadiness_', '_syncReadinessMessage_', '_setReadinessDot_', '_recomputeOverallReadiness_',
  '_parseCoordinate', '_tab1AircraftAllowsProgress_', '_offlinePackageAircraft_', 'checkMissionLegality',
  'initiateBriefing', 'OLD_initiateBriefing'
];
const code = functions.map(name => {
  const match = html.match(new RegExp(`^( *)(?:async )?function ${name}\\([^\\n]*\\n[\\s\\S]*?^\\1\\}`, 'm'));
  assert.ok(match, name);
  return match[0];
}).join('\n');

function fixture() {
  return {
    completeness: { ready: false },
    missions: [['ADS26-002', ' pr-eib '], ['ADS26-011', 'PT - kps']].map(([id, acft]) => ({
      summary: { id }, detail: { id, acft, legs: [] }
    })),
    references: {
      startup: { aircraft: [{ reg: 'PR-EIB', techStatus: 'SERVICEABLE', currentTach: 410,
        nextDue: 450, hoursToInsp: 40, openSquawks: [{ status: 'OPEN', description: 'Inspect latch' }] }] },
      aircraftRecords: { 'pt-kps': { TECH_STATUS: 'SERVICEABLE', CURRENT_TACH: 600, NEXT_DUE_TACH: 625,
        HOURS_TO_INSPECTION: 25, OPEN_SQUAWKS: '[]' } }
    }
  };
}

function signed(pkg) {
  const json = JSON.stringify(pkg);
  return { package: pkg, bytes: Buffer.byteLength(json), digest: createHash('sha256').update(json).digest('hex') };
}

function harness({ saved, mission, aircraft, liveAircraft, beforeRead, ready = true } = {}) {
  const reads = [];
  const writes = [];
  const storage = {
    mba_outbox_v1: '{"value":[{"id":"pending-save","status":"pending"}]}',
    mba_cache_log_ADS26: '{"value":{"pilotDraft":"preserve"}}'
  };
  if (mission) storage['mission:' + mission.id] = JSON.stringify({ value: mission });
  if (aircraft) storage.dropdown = JSON.stringify({ value: { aircraft } });
  const baseline = { ...storage };
  const area = { innerHTML: '', textContent: '' };
  const next = { disabled: false, style: {} };
  const context = {
    currentTab: 1, activeMission: null, _tab1AircraftCheck: null, __tab1AcceptBusy: false,
    _activeLessonContext: null, appData: { aircraft: liveAircraft },
    _offlinePackageSnapshot: null, _offlinePackageRead: null,
    OFFLINE_CACHE_KEYS: { DROPDOWN_DATA: 'dropdown' },
    _readinessState: { missions: ready ? 'ok' : 'none', cg: 'ok', unknown: 'ok' },
    crypto: webcrypto, TextEncoder, structuredClone, console: { log() {}, warn() {} },
    document: {
      getElementById: id => ({ 'aircraft-status-area': area, btnNext: next })[id] || null,
      querySelectorAll: () => []
    },
    missionCacheKey: id => 'mission:' + id, isServerAvailable: () => false,
    getOutboxItems: () => JSON.parse(storage.mba_outbox_v1).value,
    _buildLessonContextFromMission_: () => null, renderLessonLinkBar_: () => {}, updateOfflineFlightButtonState: () => {},
    renderTab1MissionCommunication_: () => {},
    localStorage: {
      getItem: key => storage[key] ?? null,
      setItem: (...args) => writes.push(args), removeItem: key => writes.push(key),
      clear: () => writes.push('clear')
    },
    cacheSet: (...args) => writes.push(args), fetch: (...args) => writes.push(args),
    indexedDB: {
      open(name) {
        assert.equal(name, 'flightapp-transfer-test');
        const request = { result: {
          objectStoreNames: { contains: name => name === 'packages' },
          transaction(store, mode) {
            assert.equal(store, 'packages');
            assert.equal(mode, 'readonly');
            const tx = { objectStore: () => ({ get(key) {
              if (key === 'pending-reconciliation') {
                const request = {};
                queueMicrotask(() => tx.oncomplete());
                return request;
              }
              assert.equal(key, 'latest');
              reads.push(key);
              const req = {};
              Promise.resolve(beforeRead && beforeRead()).then(() => {
                req.result = structuredClone(saved);
                req.onsuccess();
              });
              return req;
            } }) };
            return tx;
          },
          close() {}
        } };
        queueMicrotask(() => request.onsuccess());
        return request;
      }
    }
  };
  context.window = context;
  const labels = Object.fromEntries([
    'offline-package-report', 'rlabel-missions', 'rlabel-cg', 'rlabel-unknown', 'readiness-overall-label'
  ].map(id => [id, { style: {}, textContent: '' }]));
  const originalGet = context.document.getElementById;
  context.document.getElementById = id => labels[id] || originalGet(id);
  vm.createContext(context);
  vm.runInContext(readFileSync(path.join(root, 'flight-package-storage.js'), 'utf8'), context);
  vm.runInContext(code, context);
  const actualCheck = context.checkMissionLegality;
  let checks = 0;
  context.checkMissionLegality = id => { checks++; actualCheck(id); };
  return { context, area, next, reads, labels, select(id) {
    context.activeMission = id;
    context.checkMissionLegality(id);
  }, assertUntouched(expectedChecks = 1) {
    assert.equal(checks, expectedChecks, 'checkMissionLegality must not recurse');
    assert.deepEqual(writes, []);
    assert.deepEqual(storage, baseline);
  } };
}

async function until(predicate) {
  for (let i = 0; i < 40; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for aircraft rendering');
}

test('all local JavaScript parses', () => {
  for (const name of readdirSync(root)) {
    const source = /\.(html|js)$/.test(name) && readFileSync(path.join(root, name), 'utf8');
    if (!source) continue;
    if (name.endsWith('.js')) new vm.Script(source, { filename: name });
    else for (const block of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      new vm.Script(block[1], { filename: name });
    }
  }
});

test('verified package renders both aircraft via normalized startup and raw-record lookup, read-only', async () => {
  for (const [id, reg, values] of [
    ['ADS26-002', 'PR-EIB', ['410.0', '450.0', '40.0', 'Inspect latch']],
    ['ADS26-011', 'PT-KPS', ['600.0', '625.0', '25.0']]
  ]) {
    const h = harness({ saved: signed(fixture()) });
    h.select(id);
    assert.equal(h.next.disabled, true);
    await until(() => h.area.innerHTML.includes('DOWNLOADED SNAPSHOT'));
    for (const label of [reg, 'SERVICEABLE', 'not flight-ready', ...values]) assert.ok(h.area.innerHTML.includes(label), label);
    assert.deepEqual(h.reads, ['latest']);
    h.context.updateFooterButton(1);
    h.context.nextTab();
    h.context.tab1AcceptMissionThenAdvance();
    h.context.switchTab(2);
    assert.equal(h.context.currentTab, 1);
    assert.equal(h.next.disabled, true);
    h.assertUntouched();
  }
});

test('mission and aircraft cache priority; a matching live result outranks the cache', () => {
  const id = 'ADS26-002';
  const mission = { id, acft: 'PT-KPS' };
  const aircraft = [{ reg: 'PT-KPS', techStatus: 'SERVICEABLE' }];
  for (const [liveAircraft, label, disabled] of [
    [[{ reg: 'PR-EIB', techStatus: 'SERVICEABLE' }], 'SERVICEABLE', false],
    [[{ reg: 'PT-KPS', techStatus: 'GROUNDED' }], 'GROUNDED - NO FLY', true]
  ]) {
    const h = harness({ saved: signed(fixture()), mission, aircraft, liveAircraft });
    h.select(id);
    assert.equal(h.context.currentBriefingMission.acft, 'PT-KPS');
    assert.match(h.area.innerHTML, new RegExp(label));
    assert.equal(h.next.disabled, disabled);
    assert.deepEqual(h.reads, []);
    h.assertUntouched();
  }
  const h = harness({ mission, aircraft, ready: false });
  h.select(id);
  assert.equal(h.next.disabled, true, 'serviceable cannot bypass existing readiness checks');
});

test('either package-sourced mission or package-sourced aircraft stays read-only', async () => {
  const id = 'ADS26-002';
  const saved = signed(fixture());
  for (const options of [{ mission: { id, acft: 'PR-EIB' } },
    { aircraft: [{ reg: 'PR-EIB', techStatus: 'SERVICEABLE' }] }]) {
    const h = harness({ saved, ...options });
    h.select(id);
    await until(() => h.area.innerHTML.includes('DOWNLOADED SNAPSHOT'));
    assert.equal(h.next.disabled, true);
    h.assertUntouched();
  }
});

test('missing, unknown and grounded package aircraft fail closed', async () => {
  for (const status of [null, '', 'UNRECOGNIZED', ' grounded ']) {
    const pkg = fixture();
    if (status === null) pkg.references.startup.aircraft = [];
    else {
      pkg.references.startup.aircraft[0].techStatus = status;
      if (status.trim() === 'grounded') pkg.references.aircraftRecords['PR-EIB'] = { TECH_STATUS: 'SERVICEABLE' };
    }
    const h = harness({ saved: signed(pkg) });
    h.select('ADS26-002');
    if (status === null) {
      await until(() => h.area.textContent.includes('not in the downloaded package or cache'));
    } else {
      const expected = status.trim() === 'grounded' ? 'GROUNDED - NO FLY' : 'UNKNOWN - NOT VERIFIED';
      await until(() => h.area.innerHTML.includes(expected));
      assert.doesNotMatch(h.area.innerHTML, /\bSERVICEABLE\b/);
    }
    assert.equal(h.next.disabled, true);
    h.assertUntouched();
  }
});

test('missing package, missing metadata, wrong byte length and wrong SHA-256 are rejected', async () => {
  const good = signed(fixture());
  for (const saved of [null, { package: good.package }, { ...good, bytes: good.bytes + 1 },
    { ...good, digest: '0'.repeat(64) }]) {
    for (const mission of [undefined, { id: 'ADS26-002', acft: 'PR-EIB' }]) {
      const h = harness({ saved, mission });
      h.select('ADS26-002');
      await until(() => h.area.textContent.includes('could not be verified'));
      assert.doesNotMatch(h.area.innerHTML, /\bSERVICEABLE\b/);
      assert.equal(h.next.disabled, true);
      h.assertUntouched();
    }
  }
});

test('a late package lookup cannot replace the current aircraft card or unlock Next', async () => {
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const id = 'ADS26-011';
  const h = harness({ saved: signed(fixture()), beforeRead: () => pending,
    mission: { id, acft: 'PT-KPS' }, aircraft: [{ reg: 'PT-KPS', techStatus: 'GROUNDED' }] });
  h.select('ADS26-002');
  await until(() => h.reads.length === 1);
  h.select(id);
  resume();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(h.area.innerHTML, /PT-KPS/);
  assert.match(h.area.innerHTML, /GROUNDED - NO FLY/);
  assert.equal(h.next.disabled, true);
  h.assertUntouched(2);
});

function completeFixture() {
  const pkg = fixture();
  pkg.kind = 'flightapp.offline-package';
  pkg.schemaVersion = 1;
  pkg.completeness = { ready: true, eligibleCount: 2, errors: [],
    missionResults: pkg.missions.map(entry => ({ missionId: entry.summary.id, ready: true, missing: [] })) };
  const refs = pkg.references;
  refs.startup.pilots = [{ name: 'Test Pilot', weight: 80, Medical_Expiry: '2027-01-01' }];
  refs.startup.airports = [{ icao: 'SBGR', lat: -23, lon: -46 }, { icao: 'SBRJ', lat: -22, lon: -43 }];
  refs.startup.waypoints = [];
  refs.envelopes = { C206: [{ CG_Arm_X: 40, Weight_Y: 1000 }, { CG_Arm_X: 45, Weight_Y: 1000 }, { CG_Arm_X: 43, Weight_Y: 1400 }] };
  refs.operationalSettings = { DUTY_LANDING_THRESHOLD_KTS: '30', DUTY_TOUCH_AND_GO_CONFIRM_KTS: '40' };
  refs.wbConfigurations = { wb: { airframeData: { Empty_Weight: 900, Empty_Arm: 41, MTOW: 1500 }, fuelArm: 47 } };
  refs.performanceReferences = { global: {
    baseRows: [{ AIRCRAFT_TYPE: 'C206', WEIGHT_KG: 1300, TO_ROLL_M: 400, LDG_ROLL_M: 350 }],
    perfRows: [{ AIRCRAFT_TYPE: 'C206', FLAP_SETTING: 0, TO_MULTIPLIER: 1, LDG_MULTIPLIER: 1,
      DA_FT: 0, WIND_KTS: 0, TAKEOFF_HEAD: 1, TAKEOFF_TAIL: 1, LANDING_HEAD: 1, LANDING_TAIL: 1,
      HUMIDITY: 50, HUMIDITY_FACTOR: 1, FLAP_FACTOR: 1, SLOPE: 0,
      TAKEOFF_UP: 1, TAKEOFF_DOWN: 1, LANDING_UP: 1, LANDING_DOWN: 1, SURFACE: 'Paved',
      TAKEOFF_DRY: 1, TAKEOFF_WET: 1, LANDING_DRY: 1, LANDING_WET: 1 }]
  } };
  refs.performanceSetups = Object.fromEntries(['SBGR', 'SBRJ'].map(code => [code + '|C206',
    { performanceReference: 'global', runways: [{ rwyIdent: '09', surface: 'Paved', length: 1800 }] }]));
  for (const entry of pkg.missions) {
    const fid = entry.detail.id + '-01';
    const route = { from: 'SBGR', to: 'SBRJ', waypoints: [] };
    const reg = entry.detail.acft.replace(/\s+/g, '').toUpperCase();
    Object.assign(entry.detail, { aircraftType: 'C206', pilot: 'Test Pilot',
      legs: [{ flightLegId: fid, ...route }] });
    entry.legs = { [fid]: { route, dispatchStatus: 'APPROVED', flightLog: null, envelopeRef: 'C206',
      wbConfigurationRef: 'wb', wb: { flightId: fid, aircraft: reg, seatAssignments: { pilot: { occupiedWeight: 80 } },
        items: [{ type: 'empty', actualWeight: 900, arm: 41 }] },
      performanceSetupRefs: ['SBGR|C206', 'SBRJ|C206'] } };
  }
  return pkg;
}

test('independent tools remain accessible without mission readiness', () => {
  const h = harness({ ready: false });
  const actions = ['openNewFlightApp', 'openOfflineFlightModal', 'openFuelModal', 'openPaxModal',
    'openWaypointModal', 'openRunwaySurveyTool', 'openWaterRunwaySurveyTool', 'openTab1Inclinometer'];
  const called = [];
  for (const action of actions) h.context.window[action] = () => called.push(action);
  for (const action of actions) h.context.tab1GuardedAction_(action);
  assert.deepEqual(called, actions);
  h.context.tab1GuardedAction_('notAnAction');
  assert.deepEqual(called, actions);
});

test('one shared load classifies four package states; legacy packages without pilot authorization stay blocked', async () => {
  const incomplete = completeFixture();
  incomplete.completeness.ready = false;
  incomplete.completeness.missionResults[0] = { missionId: 'ADS26-002', ready: false, missing: ['Missing runway references'] };
  delete incomplete.references.performanceSetups['SBGR|C206'];
  for (const [saved, state, label] of [
    [null, 'absent', 'No package downloaded'],
    [{ ...signed(completeFixture()), digest: '0'.repeat(64) }, 'invalid', 'Package corrupted or invalid'],
    [signed(incomplete), 'incomplete', 'Downloaded package incomplete'],
    [signed(completeFixture()), 'complete', 'Downloaded package validated']
  ]) {
    const h = harness({ saved, ready: false });
    h.context._renderDownloadedPackageReadiness_();
    h.select('ADS26-002');
    const result = await h.context._loadOfflinePackageReadiness_();
    await until(() => h.area.textContent.includes('could not be verified') || h.area.innerHTML.includes('DOWNLOADED SNAPSHOT'));
    assert.equal(result.state, state);
    assert.ok(h.labels['offline-package-report'].textContent.includes(label));
    if (result.pack) {
      assert.match(h.labels['rlabel-missions'].textContent, /2\/2 downloaded missions/);
      assert.match(h.labels['rlabel-cg'].textContent, /2\/2 package legs/);
      assert.doesNotMatch(h.labels['rlabel-unknown'].textContent, /waypoints|mission airports/);
      if (state === 'incomplete') {
        assert.match(h.labels['rlabel-unknown'].textContent, /runway performance setups/);
        assert.match(h.labels['offline-package-report'].textContent, /ADS26-002: Missing runway references/);
      }
    }
    assert.deepEqual(h.reads, ['latest']);
    // Even an otherwise ready legacy dashboard cannot unlock a package-backed selection.
    h.context._readinessState.missions = 'ok';
    h.context._updateMissionReadyLockUI_();
    h.context.nextTab();
    h.context.switchTab(2);
    h.context.switchTab(3);
    h.context.tab1AcceptMissionThenAdvance();
    h.context.initiateBriefing('ADS26-002');
    h.context.OLD_initiateBriefing('ADS26-002');
    assert.equal(h.context.currentTab, 1);
    assert.equal(h.next.disabled, true);
    h.assertUntouched();
  }
});

test('authorized complete packages accept APPROVED and IN-FLIGHT, but not unapproved missions or missing completed logs', async () => {
  for (const status of ['APPROVED', 'IN-FLIGHT', 'PENDING', 'CANCELLED']) {
    const pkg = completeFixture();
    pkg.exportedFor = 'pilot@example.org';
    for (const entry of pkg.missions) {
      entry.detail.status = status;
      for (const leg of Object.values(entry.legs)) {
        leg.authorizedFor = pkg.exportedFor;
        // A mission-wide IN-FLIGHT status does not activate every future leg.
        leg.dispatchStatus = 'IN-FLIGHT';
      }
    }
    const h = harness({ saved: signed(pkg), ready: false });
    h.select('ADS26-002');
    await h.context._loadOfflinePackageReadiness_();
    await until(() => h.area.innerHTML.includes('DOWNLOADED SNAPSHOT'));
    assert.equal(h.context._missionProgressBlock_(), ['APPROVED', 'IN-FLIGHT'].includes(status) ? '' : 'Mission has not been approved.');
    const future = pkg.missions[0].legs['ADS26-002-01'];
    future.dispatchStatus = 'COMPLETE';
    assert.ok(h.context._inspectOfflinePackage_(pkg).missing.includes('flight-log baselines'));
    h.assertUntouched();
  }
});

test('mission rollup stays approved through taxi, in-flight through remaining legs, and complete after all land', () => {
  const { context: ctx } = harness();
  const mission = { status: 'APPROVED', legs: [
    { logStatus: 'DEPARTED', bracesRelease: '2026-11-06T09:00:00Z' }, { logStatus: 'PENDING' }
  ] };
  assert.equal(ctx._reconcileScheduledMissionStatusFromLegs_(mission).status, 'APPROVED');
  mission.legs[0].airborne = '2026-11-06T09:05:00Z';
  assert.equal(ctx._reconcileScheduledMissionStatusFromLegs_(mission).status, 'IN-FLIGHT');
  mission.legs[0].landed = '2026-11-06T10:00:00Z';
  assert.equal(ctx._reconcileScheduledMissionStatusFromLegs_(mission).status, 'IN-FLIGHT');
  assert.equal(ctx._reconcileScheduledMissionStatusFromLegs_(mission).legsFlown, 1);
  mission.legs[1].landed = '2026-11-06T11:00:00Z';
  assert.equal(ctx._reconcileScheduledMissionStatusFromLegs_(mission).status, 'COMPLETE');
  // Summary completion must not prematurely switch the pilot out of Arrival/Log.
  assert.equal(mission.legs[0].logStatus, 'DEPARTED');
});

test('valid digest and ready flag do not excuse malformed schema or unusable references', async () => {
  const malformed = completeFixture();
  malformed.schemaVersion = 99;
  const invalid = harness({ saved: signed(malformed) });
  assert.equal((await invalid.context._loadOfflinePackageReadiness_()).state, 'invalid');
  const unusable = completeFixture();
  unusable.references.envelopes.C206 = [{}, {}, {}];
  unusable.references.startup.airports = [{ icao: 'SBGR' }, { icao: 'SBRJ' }];
  unusable.references.wbConfigurations.wb = {};
  unusable.references.performanceReferences.global.baseRows = [{}];
  const h = harness({ saved: signed(unusable) });
  const report = await h.context._loadOfflinePackageReadiness_();
  assert.equal(report.state, 'incomplete');
  assert.equal(report.envelopeCount, 0);
  for (const section of ['CG envelopes', 'mission airports', 'weight & balance', 'performance calculation references']) {
    assert.ok(report.missing.includes(section), section);
  }
  const missingFactor = completeFixture();
  delete missingFactor.references.performanceReferences.global.perfRows[0].LANDING_WET;
  assert.equal((await harness({ saved: signed(missingFactor) }).context._loadOfflinePackageReadiness_()).state, 'incomplete');
});

test('the legacy ready and serviceable path still opens Briefing with the backend available', () => {
  const id = 'ADS26-002';
  const mission = { id, acft: 'PR-EIB' };
  const h = harness({ aircraft: [{ reg: 'PR-EIB', techStatus: 'SERVICEABLE' }] });
  const { context: ctx } = h;
  const node = () => ({ style: {}, classList: { add() {}, toggle() {} } });
  const original = ctx.document.getElementById;
  ctx.document.getElementById = key => original(key) || node();
  ctx.isServerAvailable = () => true;
  ctx.M = { toast() {} };
  ctx.cacheSet = () => {}; // Existing online mission cache refresh is expected.
  ctx.prefetchWbForMission = ctx.prefetchPerformanceForMission = () => {};
  ctx._tabPersistFieldState_ = () => true;
  ctx._persistActiveFlight_ = () => true;
  ctx.setTimeout = () => {};
  let success;
  ctx.google = { script: { run: {
    withSuccessHandler(fn) { success = fn; return this; },
    withFailureHandler() { return this; },
    getMissionById(requested) { assert.equal(requested, id); success(structuredClone(mission)); }
  } } };
  let briefed;
  ctx.setupBriefing = value => { briefed = value.id; };
  h.select(id);
  assert.equal(h.next.disabled, false);
  ctx.nextTab();
  assert.equal(ctx.currentTab, 2);
  assert.equal(briefed, id);
  assert.deepEqual(h.reads, []);
});
