const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function extract(name) {
  const match = html.match(new RegExp(`^( *)(?:async )?function ${name}\\([^\\n]*\\n[\\s\\S]*?^\\1\\}`, 'm'));
  assert.ok(match, name);
  return match[0];
}

function client(type = 'STUDENT', copilot = 'Student') {
  const storage = {}, inputs = {}, messages = [];
  const context = { console, structuredClone, Set, Date,
    document: { getElementById: id => inputs[id] || null },
    localStorage: { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } },
    M: { toast() {} }, renderManifest() {}, renderAircraftDiagram() {}, renderSeatToggles() {}, renderCargoPodDiagram() {}, updateWBUI() {},
    wbPersistCurrentState_() { storage.wb = JSON.stringify(context.wbData); },
    _flightRecoveryMessage_: message => messages.push(message), navigator: { onLine: true },
    _updateMissionReadyLockUI_() {},
    cacheGet: key => storage[key], cacheSet: (key, value) => { storage[key] = value; return true; },
    appData: { pilots: [{ name: 'PIC', weight: 82, personType: 'PILOT' },
      { name: 'Student', weight: 68, personType: type }] },
    currentBriefingMission: { pilot: 'PIC', meta: { copilot }, legs: [{ pax: [
      { name: 'Student', weight: 68 }, { name: 'Pax One', weight: 60 },
      { name: 'Pax Two', weight: 60 }, { name: 'Pax Three', weight: 60 }, { name: 'FREIGHT', weight: 50 }
    ] }] },
    wbData: { flightId: 'TEST-1-1', pilot: 'PIC', aircraft: 'PT-TEST',
      airframeData: { Empty_Weight: 1000, Empty_Arm: 47, MTOW: 1800 }, fuelArm: 47,
      cargoAreas: [], cargoManifest: [], waitingPassengers: [],
      items: [{ type: 'empty', actualWeight: 1000, arm: 47 }, { type: 'fuel', actualWeight: 50, arm: 47 }],
      seats: {
        'Pilot Seat': { seatId: 'pilot', arm: 36, weight: 13, status: 'installed', locked: true,
          passenger: { name: 'PIC', weight: 82, actualWeight: 82, verified: false } },
        'Copilot Seat': { seatId: 'copilot', arm: 38, weight: 13, status: 'installed', locked: false },
        'LH Mid Seat': { seatId: 'lh-mid', arm: 60, weight: 11, status: 'installed',
          passenger: { name: 'Student', weight: 68, actualWeight: 68, verified: false } }
      }

    },
    wbSeatStowArm_: () => 70, wbNormName_: value => String(value || '').trim(),
    wbNum_: (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback
  };
  if (copilot) {
    context.wbData.seats['LH Mid Seat'].passenger = null;
    context.wbData.seats['Pilot Seat'].passenger = null;
  }
  context.window = context;
  context.persistWBState_ = context.wbPersistCurrentState_;
  vm.createContext(context);
  vm.runInContext(['flightCrewResolve', 'flightCrewIsName', 'flightCrewPassengers', 'flightCrewPOB',
    'wbEnsureCrew_', 'wbRebuildOccupantItems_', 'wbCrewWeightsValid_', 'wbBuildPaxForSync_',
    '_markAircraftRefreshRequired_', '_refreshAircraftAfterSync_'].map(extract).join('\n'), context);
  for (const name of ['calculateWB', 'swapCrewSeats', 'verifyPassengerWeight', 'reassignPassenger', 'assignPassengerToSeat']) {
    const match = html.match(new RegExp(`^window\\.${name} = function[^\\n]*\\n[\\s\\S]*?^};`, 'm'));
    assert.ok(match, name);
    vm.runInContext(match[0], context);
  }
  context.calculateMoment = (weight, arm) => weight * arm;
  return { context, storage, inputs, messages };
}

test('original GAS frontend and PWA share the same crew, seating, weight and persistence helpers', () => {
  const backend = process.env.FLIGHT_APP_BACKEND || path.join(__dirname, '..', '..', 'Flight_App_Offline_Integration');
  const shared = fs.readFileSync(path.join(backend, 'FlightCrew.html'), 'utf8').trim();
  assert.ok(html.includes(shared));
  const source = fs.readFileSync(path.join(backend, 'Tab3_WB.html'), 'utf8');
  for (const name of ['wbEnsureCrew_', 'wbRebuildOccupantItems_', 'wbCrewWeightsValid_', 'wbBuildPaxForSync_']) {
    const match = source.match(new RegExp(`^( *)(?:async )?function ${name}\\([^\\n]*\\n[\\s\\S]*?^\\1\\}`, 'm'));
    assert.ok(match, name);
    assert.equal(extract(name), match[0], name + ' online/offline parity');
  }
  const acorn = require(require.resolve('acorn', { paths: [backend] }));
  for (const file of ['FlightCrew.html', 'Tab2_Briefing.html', 'Tab3_WB.html', 'Tab5_Release.html',
    'Tab8_Debrief.html', 'PilotApp.html', 'View_Dispatch.html']) {
    const text = fs.readFileSync(path.join(backend, file), 'utf8');
    for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      acorn.parse(match[1].replace(/<\?[\s\S]*?\?>/g, 'null'), { ecmaVersion: 'latest' });
    }
  }
});

test('ordinary and training student crew are distinct from passengers and default left, with PIC right', () => {
  for (const type of ['STUDENT', 'ALUNO']) {
    const { context: c } = client(type);
    c.wbEnsureCrew_();
    assert.equal(c.wbData.seats['Pilot Seat'].passenger.name, 'Student');
    assert.equal(c.wbData.seats['Copilot Seat'].passenger.name, 'PIC');
    assert.equal(c.wbData.crew.pic, 'PIC');
    assert.equal(c.flightCrewPOB(c.currentBriefingMission, c.currentBriefingMission.legs[0]), 5);
    assert.equal(c.wbBuildPaxForSync_().filter(person => person.name === 'Student').length, 0);
    assert.equal(c.wbData.items.filter(item => item.type === 'passenger').length, 2);
  }
});

test('qualified copilot defaults right; solo PIC does not convert a registered pilot passenger to crew', () => {
  const qualified = client('PILOT').context;
  qualified.wbEnsureCrew_();
  assert.equal(qualified.wbData.seats['Pilot Seat'].passenger.name, 'PIC');
  assert.equal(qualified.wbData.seats['Copilot Seat'].passenger.name, 'Student');
  const solo = client('PILOT', '').context;
  solo.wbEnsureCrew_();
  assert.equal(solo.wbData.crew.members.length, 1);
  assert.ok(solo.wbBuildPaxForSync_().some(person => person.name === 'Student'));
  assert.equal(solo.wbData.seats['Copilot Seat'].locked, false);
});

test('similarly named passengers remain distinct, with complete weight and POB accounting', () => {
  const { context: c } = client();
  c.wbEnsureCrew_();
  c.currentBriefingMission.legs[0].pax.push({ name: 'PIC Junior', weight: 65 });
  c.wbData.seats['LH Mid Seat'].passenger = { name: 'PIC Junior', weight: 65, actualWeight: 65, verified: true };
  c.wbRebuildOccupantItems_();
  assert.equal(c.flightCrewIsName(c.wbData.crew, 'PIC Junior'), false);
  assert.equal(c.calculateWB().totalWeight, 1265);
  assert.equal(c.flightCrewPOB(c.currentBriefingMission, c.currentBriefingMission.legs[0]), 6);
  assert.ok(c.wbBuildPaxForSync_().some(person => person.name === 'PIC Junior'));
});

test('crew can occupy approved rear seats while retaining identity, CG, verified weights and restart seating', () => {
  for (const type of ['STUDENT', 'PILOT']) {
    const { context: c, storage } = client(type);
    c.wbEnsureCrew_();
    Object.values(c.wbData.seats).forEach(seat => { if (seat.passenger) seat.passenger.verified = true; });
    c.wbData.seats['LH Mid Seat'].passenger = { name: 'Pax One', actualWeight: 60, weight: 60, verified: true };
    c.wbRebuildOccupantItems_();
    const before = c.calculateWB();
    const oldArm = Object.values(c.wbData.seats).find(seat => seat.passenger?.name === 'Student').arm;
    c.reassignPassenger('LH Mid Seat', 'Student');
    assert.equal(c.wbData.seats['LH Mid Seat'].passenger.name, 'Student');
    assert.equal(c.wbData.crew.pic, 'PIC');
    assert.equal(c.wbData.crew.copilot, 'Student');
    assert.equal(c.wbCrewWeightsValid_(), true);
    const after = c.calculateWB();
    assert.equal(after.totalWeight, before.totalWeight);
    assert.equal(after.totalMoment - before.totalMoment, (68 - 60) * (60 - oldArm));
    assert.ok(c.wbBuildPaxForSync_().every(person => person.name !== 'Student'));
    c.wbData = JSON.parse(storage.wb);
    c.wbEnsureCrew_();
    assert.equal(c.wbData.seats['LH Mid Seat'].passenger.name, 'Student');
    assert.equal(c.calculateWB().cg, after.cg);
    c.wbData.seats['LH Mid Seat'].passenger.verified = false;
    assert.equal(c.wbCrewWeightsValid_(), false);
  }
});

test('TBD uses explicit provisional planning weight but cannot pass operational verification', () => {
  const c = client('PILOT', '').context;
  c.currentBriefingMission.pilot = 'TBD';
  c.wbData.seats['Pilot Seat'].passenger = null;
  c.wbEnsureCrew_();
  assert.equal(c.wbData.crew.members[0].plannedWeight, 90);
  assert.equal(c.wbData.crew.members[0].provisional, true);
  c.wbData.seats['Pilot Seat'].passenger.verified = true;
  assert.equal(c.wbCrewWeightsValid_(), false);
});

test('crew seat swap changes CG, not identity, weight, POB or installed seat accounting; restore preserves swap', () => {
  const { context: c, storage } = client();
  c.wbEnsureCrew_();
  const before = c.calculateWB();
  assert.equal(before.totalWeight, 1200, 'Empty aircraft includes installed seats exactly once');
  c.swapCrewSeats();
  const after = c.calculateWB();
  assert.equal(after.totalWeight, before.totalWeight);
  assert.equal(after.totalMoment - before.totalMoment, (68 - 82) * (38 - 36));
  assert.equal(c.wbData.crew.pic, 'PIC');
  c.wbData = JSON.parse(storage.wb);
  c.wbEnsureCrew_();
  assert.equal(c.wbData.seats['Pilot Seat'].passenger.name, 'PIC');
  assert.equal(c.calculateWB().cg, after.cg);
  assert.equal(c.flightCrewPOB(c.currentBriefingMission, c.currentBriefingMission.legs[0]), 5);
  c.reassignPassenger('LH Mid Seat', 'Student');
  assert.equal(c.wbData.seats['LH Mid Seat'].passenger.name, 'Student');
  assert.equal(c.wbData.crew.pic, 'PIC');
});

test('actual crew weight correction is verified, persisted and incorporated in gross weight without a second crew addition', () => {
  const { context: c, inputs } = client();
  c.wbEnsureCrew_();
  assert.equal(c.wbCrewWeightsValid_(), false);
  for (const [key, seat] of Object.entries(c.wbData.seats)) {
    if (!seat.passenger) continue;
    inputs['weight-input-' + key] = { value: seat.passenger.name === 'Student' ? '72' : '85' };
    c.verifyPassengerWeight(key);
  }
  c.wbRebuildOccupantItems_();
  assert.equal(c.wbCrewWeightsValid_(), true);
  assert.equal(c.calculateWB().totalWeight, 1207);
  assert.equal(c.wbBuildPaxForSync_().length, 0);
});

test('missing registered crew body weight remains explicit and unverified, not an average', () => {
  const c = client().context;
  c.appData.pilots[1].weight = null;
  c.wbEnsureCrew_();
  assert.equal(c.wbData.crew.members[1].plannedWeight, null);
  assert.equal(c.wbData.seats['Pilot Seat'].passenger.actualWeight, 0);
  assert.equal(c.wbCrewWeightsValid_(), false);
});

test('aircraft refresh failures retain the persistent obligation; success preserves unrelated operations and drafts', async () => {
  const { context: c, storage, messages } = client();
  const key = 'mba_aircraft_refresh_required_v1';
  storage.outbox = [{ id: 'other-mission-operation', status: 'pending' }];
  storage.draft = { pilotWeight: 85, seatSwap: true };
  c.__PWA_FLIGHT_SYNC_READ_READY__ = true;
  assert.equal(c._markAircraftRefreshRequired_('committed-debrief'), true);
  c._refreshOAuthMissionPackage_ = async () => false;
  assert.equal(await c._refreshAircraftAfterSync_(), false);
  assert.deepEqual(Array.from(storage[key]), ['committed-debrief']);
  c._refreshOAuthMissionPackage_ = async () => {
    c.appData.aircraft = [{ reg: 'PT-TEST', currentTach: 411, openSquawks: [{ description: 'Latch' }] }];
    c._markAircraftRefreshRequired_('newer-debrief');
    return true;
  };
  assert.equal(await c._refreshAircraftAfterSync_(), true);
  assert.deepEqual(Array.from(storage[key]), ['newer-debrief'], 'An acknowledgement arriving during refresh still needs a fresh download');
  assert.equal(c.appData.aircraft[0].currentTach, 411);
  assert.equal(storage.outbox[0].status, 'pending');
  assert.equal(storage.draft.pilotWeight, 85);
  assert.ok(messages.some(message => message.includes('still required')));
});

test('an unresolved authoritative refresh blocks new preflight, not restoration of an active flight', () => {
  const c = { activeMission: 'TEST-1', currentTab: 1, _tab1AircraftCheck: null, _offlinePackageSnapshot: null,
    cacheGet: () => ['committed-op'], _isMissionReadyForLock_: () => true,
    _tab1AircraftAllowsProgress_: () => true };
  vm.createContext(c);
  vm.runInContext(extract('_missionProgressBlock_'), c);
  assert.match(c._missionProgressBlock_(), /authoritative aircraft refresh/);
  c.currentTab = 2;
  assert.match(c._missionProgressBlock_(), /authoritative aircraft refresh/);
  c.currentTab = 6;
  assert.equal(c._missionProgressBlock_(), '');
  c.currentTab = 1;
  c.cacheGet = () => [];
  assert.equal(c._missionProgressBlock_(), '');
});

test('verified historical aircraft-effect reconciliation refreshes authoritative data without replaying flight operations', async () => {
  const { context: c, storage } = client();
  const calls = [];
  Object.assign(c, { outboxSyncInProgress: false, __PWA_FLIGHT_SYNC_READY__: true, __PWA_FLIGHT_SYNC_READ_READY__: true,
    flightAppConfirm: async () => true, updateOutboxButtonState() {}, _refreshFlightSyncReview_: async () => {},
    _refreshOAuthMissionPackage_: async () => { calls.push('package refresh'); return true; },
    __PWA_HTTP_TRANSPORT__: async (method, args) => {
      calls.push(method);
      if (method === 'getFlightSyncReview') return [{ operationId: 'old-receipt', method: 'recordDebriefLog' }];
      assert.equal(method, 'reconcileFlightSyncEffects');
      return args[0].authorized ? { status: 'completed', operationId: 'old-receipt',
        effects: { items: [{ key: 'aircraft_tach', status: 'completed' }] } }
        : { status: 'verified', evidence: 'unchanged-evidence' };
    } });
  c._resumePassengerReceiptReplay_ = () => {};
  vm.runInContext(extract('reconcileDeferredEffects'), c);
  await c.reconcileDeferredEffects();
  assert.deepEqual(calls, ['getFlightSyncReview', 'reconcileFlightSyncEffects',
    'reconcileFlightSyncEffects', 'package refresh']);
  assert.equal(storage.mba_aircraft_refresh_required_v1.length, 0);
});
