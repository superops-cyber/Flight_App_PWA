"""Verify zero-mission reference transfer and offline restart with mocked services."""
import hashlib
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright


URL = "http://localhost:18744/index.html"
backend = Path(os.environ["FLIGHT_APP_BACKEND"])
generator = r"""
const fs = require('fs'), path = require('path');
const file = path.join(process.argv[1], 'scripts', 'test-offline-package.js');
let source = fs.readFileSync(file, 'utf8');
source = source.slice(0, source.indexOf("test('Execution API"));
source += `
  const tables = fixture(0), headers = tables.DB_Pilots[0];
  for (const row of tables.REF_Envelopes.slice(1)) if (row[3] === 1000) row[3] = 850;
  tables.REF_Airframes.push(['C172', 'COPILOT', 43, 300], ['C206', 'COPILOT', 43, 300]);
  for (const row of tables.REF_Airframes.slice(1)) {
    const arms = {PILOT:42, COPILOT:43, MID:85, AFT:110, CARGO:120, FUEL:55};
    row[2] = arms[row[1]];
  }
  tables.DB_Airports[0].push('KNOWN_FEATURES', 'SLOPE_PROFILE');
  tables.DB_Airports.slice(1).forEach(row => row.push(JSON.stringify({
    slopeProfile:[{distance:100,slope:1},{distance:200,slope:4}],
    verifiedOperational:{lengthM:1800,widthM:25,surface:'Paved',
      slopeSegments:[{distanceM:200,slopePercent:2},{distanceM:100,slopePercent:5}]},
    briefingCard:{cutdownAreaM:20}
  }), ''));
  headers.push('PERSON_TYPE');
  tables.DB_Pilots[1].push('STAFF');
  const student = {NAME:'Student Two',EMAIL:'student@example.org',STAFF_ID:'P2',
    ACTIVE:'Y',PRIMARY_ROLE:'STUDENT',PERSON_TYPE:'STUDENT',WEIGHT_KGS:65,MEDICAL_EXPIRY:'2027-01-01'};
  const instructor = {NAME:'Instructor Three',EMAIL:'instructor@example.org',STAFF_ID:'P3',
    ACTIVE:'Y',PRIMARY_ROLE:'PILOT',PERSON_TYPE:'STAFF',WEIGHT_KGS:75,MEDICAL_EXPIRY:'2027-01-01'};
  tables.DB_Pilots.push(headers.map(header => student[header] ?? ''));
  tables.DB_Pilots.push(headers.map(header => instructor[header] ?? ''));
  const h = harness(tables);
  const result = h.export(7);
  result.syncActorKey = 'fixture-actor';
  result.testOnlineSetup = h.context._getPerformanceSetupFromSpreadsheet_(h.ss, 'SBGR', 'C172');
  const rows = fixture(1).DB_Dispatch.slice(1);
  for (const row of rows) {
    row[tables.DB_Dispatch[0].indexOf('PILOT')] = 'Instructor Three';
    row[tables.DB_Dispatch[0].indexOf('COPILOT')] = 'Student Two';
    row[tables.DB_Dispatch[0].indexOf('RAW_DATA')] = JSON.stringify({pax:[]});
    tables.DB_Dispatch.push(row);
  }
  result.testOnlineWB = h.context._initializeWBFromSpreadsheet_(h.ss, 'ADS26-001-01');
  const copilotIndex = tables.REF_Airframes.findIndex(row => row[0] === 'C172' && row[1] === 'COPILOT');
  const removedStation = tables.REF_Airframes.splice(copilotIndex, 1)[0];
  result.testSharedFrontWB = h.context._initializeWBFromSpreadsheet_(h.ss, 'ADS26-001-01');
  const frontStation = tables.REF_Airframes.find(row => row[0] === 'C172' && row[1] === 'PILOT');
  frontStation[1] = 'FRONT';
  result.testNamedFrontWB = h.context._initializeWBFromSpreadsheet_(h.ss, 'ADS26-001-01');
  frontStation[1] = 'PILOT';
  tables.REF_Airframes.splice(copilotIndex, 0, removedStation);
  result.testPerformance = h.context.calculatePerformanceRolls({
    aircraftType:'C172',weightKg:1200,runwayLengthM:2000,slopePercent:0,
    elevationFt:100,surface:'Paved',surfaceCondition:'DRY',qnhHpa:1013,
    tempC:25,humidityPct:50,windSpeedKts:0,runwayHeadingDeg:90,flapSetting:0
  });
  return result;
`;
const result = new Function('__dirname', 'require', source)(path.dirname(file), require);
process.stdout.write(JSON.stringify(result));
"""
package = json.loads(subprocess.check_output(["node", "-e", generator, str(backend)], text=True, encoding="utf-8"))
assert package["completeness"]["referenceReady"], package["completeness"]
actor_key = base64.urlsafe_b64encode(hashlib.sha256(
    json.dumps(["fixture", "instructor@example.org"], separators=(",", ":")).encode()).digest()).decode().rstrip("=")
package["syncActorKey"] = actor_key
data = json.dumps(package, separators=(",", ":")).encode()
transfer = {"json": data.decode(), "bytes": len(data), "digest": hashlib.sha256(data).hexdigest(),
            "actorKey": actor_key}

with tempfile.TemporaryDirectory(prefix="flightapp-zero-missions-") as profile, \
     tempfile.TemporaryDirectory(prefix="flightapp-completed-backend-") as backend_dir, sync_playwright() as pw:
    fixture_script = str(Path(__file__).with_name("offline-lifecycle-audit.test.cjs"))
    subprocess.run(["node", fixture_script, "--completed-init", backend_dir], check=True, capture_output=True)
    sync_state = {"enabled": False, "lost": False, "calls": [], "tool_calls": [], "tool_receipts": {}, "tool_lost": False}
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
    context.add_init_script("""
      window.google = {accounts:{oauth2:{
        initTokenClient(config) {return {requestAccessToken() {config.callback({access_token:'fixture',expires_in:3600});}};},
        hasGrantedAllScopes() {return true;}
      }}};
    """)
    def api(route):
        action, args = route.request.post_data_json["parameters"]
        if action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1, "actorKey": actor_key,
                      "writesEnabled": sync_state["enabled"], "toolSyncWritesEnabled": sync_state["enabled"],
                      "capabilities": {"completedOfflineFlight": 1, "toolSync": 1, "toolPassenger": 1}}
        elif action == "exportOfflineMissionPackage":
            result = transfer
        elif action == "getFlightSyncReview":
            result = []
        elif action in ["applyToolSyncOperation", "reconcileToolSyncOperation"]:
            op = args[0]
            sync_state["tool_calls"].append({"action": action, "operation": op})
            assert op["method"] == "savePassengerToDB" and op["actorKey"] == actor_key
            previous = sync_state["tool_receipts"].get(op["id"])
            if previous is not None:
                assert previous == op
            elif action == "applyToolSyncOperation":
                sync_state["tool_receipts"][op["id"]] = op
            else:
                raise AssertionError("Receipt verification before registration")
            if action == "applyToolSyncOperation" and not sync_state["tool_lost"]:
                sync_state["tool_lost"] = True
                result = {"status": "retry", "error": "simulated lost committed response"}
            else:
                result = {"status": "persisted", "operationId": op["id"], "revision": "tool:fixture"}
        elif action in ["submitCompletedOfflineFlight", "reconcileFlightSyncOperation"]:
            occupant = args[0]["args"][0]["wb"]["seats"].get("Copilot Seat", {}).get("passenger") or {}
            if action == "submitCompletedOfflineFlight" and occupant.get("name") == "Maria Teste":
                assert sync_state["tool_calls"][-1]["action"] == "reconcileToolSyncOperation"
            sync_state["calls"].append({"action": action, "operation": args[0]})
            lose = action == "submitCompletedOfflineFlight" and not sync_state["lost"]
            if lose:
                sync_state["lost"] = True
            result = json.loads(subprocess.check_output(
                ["node", fixture_script, "--completed-request", backend_dir],
                input=json.dumps({"action": action, "args": args, "loseResponse": lose}), text=True, encoding="utf-8"))
        else:
            raise AssertionError("Unexpected API action: " + action)
        route.fulfill(json={"done": True, "response": {"result": result}})

    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    assert page.evaluate("""() => {
      const ids = Array.from({length: 1000}, () => buildOfflineFlightIds('2026-12-30'));
      return new Set(ids.map(id => id.missionId)).size === ids.length &&
        ids.every(id => /^OFL261230-[a-f0-9]{32}$/.test(id.missionId) &&
          id.flightLegId === id.missionId + '-01');
    }""")
    assert page.evaluate("""() => ['abcdef0123456789abcdef0123456789', '1234567890abcdef1234567890abcdef', '12345']
      .every(suffix => ['mba_cache_mission_', 'mba_flight_sync_baseline_v1:', 'mba_autolog_ldglog_', 'mba_lesson_eval_'].every(prefix =>
        ['-01', '_record', ''].every(ending =>
          _missionLocalKey_(prefix + 'OFL261230-' + suffix + ending) === 'OFL261230-' + suffix))) &&
      _missionLocalKey_('mba_autolog_ldglog_ADS26-001_ADS26-001-1') === 'ADS26-001' &&
      _missionLocalKey_('mba_lesson_eval_ADS26-001_LESSON') === 'ADS26-001'""")
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    page.evaluate("""() => {
      localStorage.setItem('mba_outbox_v1', JSON.stringify({value:[
        {id:'conflict-operation',method:'saveMissionToLog',flightLegId:'OLD-001-1',
         actorKey:'different-actor',status:'conflict',args:[{flightLegId:'OLD-001-1'}]}
      ]}));
      cacheSet('mba_aircraft_refresh_required_v1', ['completed-operation']);
      window.originalQueue = localStorage.getItem('mba_outbox_v1');
    }""")
    page.locator("#btn-refresh-offline-cache").click()
    page.wait_for_function("document.querySelector('#offline-package-download-status').textContent.includes('Package downloaded')")
    assert "0 missions" in page.locator("#offline-package-download-status").inner_text()
    assert "incomplete" not in page.locator("#offline-package-download-status").inner_text().lower()
    assert "no scheduled missions" in page.locator("#rlabel-missions").inner_text().lower()
    assert page.locator("#readiness-overall-icon").inner_text() == "REFERENCE READY"
    assert page.evaluate("(cacheGet('mba_aircraft_refresh_required_v1') || []).length") == 0
    assert page.evaluate("localStorage.getItem('mba_outbox_v1') === window.originalQueue")
    assert page.evaluate("""() => {
      activeMission = 'ADS26-001';
      const blocked = _missionProgressBlock_().includes('no longer present in Dispatch');
      activeMission = null;
      return blocked;
    }""")
    assert page.evaluate("""() => {
      const source = _offlinePackageSnapshot.pack;
      const mutations = [
        p => { p.references.airframeStations.C172 = []; },
        p => { p.references.aircraftRecords['PT-ONE'].CURRENT_TACH = ''; },
        p => { p.references.airportRecords = []; },
        p => { p.references.performanceReferences.global.perfRows = []; },
        p => { p.references.pilotAircraftAuthorizations = null; }
      ];
      return mutations.every(mutate => {
        const damaged = structuredClone(source);
        mutate(damaged);
        return !_inspectOfflinePackage_(damaged).referenceReady;
      });
    }""")
    assert page.evaluate("""() => {
      const damagedMission = structuredClone(_offlinePackageSnapshot.pack);
      damagedMission.completeness.ready = false;
      damagedMission.completeness.errors = ['Inconsistent mission creation identity'];
      const result = _inspectOfflinePackage_(damagedMission);
      return result.referenceReady && result.state === 'incomplete';
    }""")
    actions = ["openOfflineFlightModal", "openFuelModal", "openPaxModal", "openWaypointModal",
               "openRunwaySurveyTool", "openWaterRunwaySurveyTool", "openTab1Inclinometer"]
    assert page.evaluate("""actions => {
      const called = [];
      for (const action of actions) {
        const original = window[action];
        window[action] = () => called.push(action);
        tab1GuardedAction_(action);
        window[action] = original;
      }
      return called;
    }""", actions) == actions
    page.evaluate("openOfflineFlightModal()")
    assert page.locator("#offflt_acft option").count() == 3
    assert page.locator("#offflt_pilot option").count() == 5
    assert page.locator("#offflt_copilot option").count() == 4
    assert page.locator("#offflt_copilot option[value='Instructor Three']").count() == 1
    assert page.locator("#offflt_copilot option[value='Student Two']").count() == 1
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("_offlinePackageSnapshot && _offlinePackageSnapshot.referenceReady")
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("_offlinePackageSnapshot && _offlinePackageSnapshot.referenceReady")
    page.evaluate("openOfflineFlightModal()")
    assert page.locator("#offflt_acft option").count() == 3
    assert page.locator("#offflt_pilot option").count() == 5
    assert page.locator("#offflt_copilot option").count() == 4
    assert page.locator("#offflt_pilot option[value='Instructor Three']").count() == 1
    assert page.locator("#offflt_copilot option[value='Student Two']").count() == 1
    assert page.evaluate("_offfltHasRealEnvelope('PT-ONE')")
    page.locator("#offflt_date").fill("2026-12-31")
    page.locator("#offflt_acft").select_option("PT-ONE")
    page.locator("#offflt_pilot").select_option("Instructor Three")
    page.locator("#offflt_copilot").select_option("Student Two")
    page.locator("#offflt_from").fill("SBGR")
    page.locator("#offflt_to").fill("SBRJ")
    for ack in ["license", "duty", "auth"]:
        page.locator("label:has(#offflt_ack_" + ack + ") span").click()
    page.locator("#btn-offflt-save").click()
    page.wait_for_function("document.querySelector('[id^=\"row-OFL\"]') !== null", timeout=10000)
    assert page.evaluate("""actorKey => {
      const item = getOutboxItems().find(item => item.method === 'localOfflineFlight');
      return item && item.actorKey === actorKey && item.args[0].mission.legs[0].flightLegId === item.flightLegId &&
        Object.values(item.args[0].acknowledgements).every(value => value === true);
    }""", actor_key)
    row = page.locator("[id^='row-OFL']").first
    row.click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled", timeout=10000)
    page.locator("#btnNext").click()
    page.locator("#brief_startTach").wait_for()
    print("PASS: training flight created offline and Tab 2 opened")
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el => {
        el.value = '40'; el.dispatchEvent(new Event('input', {bubbles:true}));
      });
      briefSetStartupTank_('LM');
      const tach = document.querySelector('#brief_startTach');
      tach.value = '100.5'; tach.dispatchEvent(new Event('input', {bubbles:true}));
      window.flightAppConfirm = async () => true;
    }""")
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 3 && window.wbData && window.wbData.flightId", timeout=10000)
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Student Two"
    assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['Pilot Seat'].arm") == 42
    assert page.evaluate("window.wbData.seats['Copilot Seat'].arm") == 43
    for seat in ["Pilot Seat", "Copilot Seat", "LH Mid Seat", "RH Mid Seat", "LH Aft Seat", "RH Aft Seat"]:
        actual = page.evaluate("name => window.wbData.seats[name]", seat)
        expected = package["testOnlineWB"]["seats"][seat]
        assert actual["arm"] == expected["arm"] and actual["weight"] == expected["weight"]
        if expected["passenger"]:
            assert actual["passenger"]["name"] == expected["passenger"]["name"]
            assert actual["passenger"]["weight"] == expected["passenger"]["weight"]
    for field in ["Empty_Weight", "Empty_Arm", "MTOW", "Fuel_Burn_Per_Hour"]:
        actual = page.evaluate("field => window.wbData.airframeData[field]", field)
        expected = package["testOnlineWB"]["airframeData"][field]
        assert actual == expected, (field, actual, expected)
    assert page.evaluate("window.wbData.fuelArm") == package["testOnlineWB"]["fuelArm"]
    assert page.evaluate("window.wbData.cargoAreas") == package["testOnlineWB"]["cargoAreas"]
    assert page.evaluate("window.wbData.envelopeData") == page.evaluate("wbNormalizeEnvelope_", package["testOnlineWB"]["envelopeData"])
    shared = page.evaluate("""() => {
      const rows = _offlinePackageSnapshot.pack.references.airframeStations.C172;
      const index = rows.findIndex(row => row.STATION_NAME === 'COPILOT');
      const removed = rows.splice(index, 1)[0];
      try {
        const payload = wbBuildOfflinePayload_(window.activeLegFlightId);
        const front = rows.find(row => row.STATION_NAME === 'PILOT');
        const pilot = {pilot: payload.seats['Pilot Seat'].arm, copilot: payload.seats['Copilot Seat'].arm};
        front.STATION_NAME = 'FRONT';
        const named = wbBuildOfflinePayload_(window.activeLegFlightId);
        const result = {pilot, named: {pilot: named.seats['Pilot Seat'].arm, copilot: named.seats['Copilot Seat'].arm}};
        front.ARM = '';
        result.invalidBlocked = wbBuildOfflinePayload_(window.activeLegFlightId) === null;
        front.ARM = 42;
        front.STATION_NAME = 'PILOT';
        return result;
      } finally { rows.splice(index, 0, removed); }
    }""")
    assert shared["pilot"] == {"pilot": package["testSharedFrontWB"]["seats"]["Pilot Seat"]["arm"],
                               "copilot": package["testSharedFrontWB"]["seats"]["Copilot Seat"]["arm"]}
    assert shared["named"] == {"pilot": package["testNamedFrontWB"]["seats"]["Pilot Seat"]["arm"],
                               "copilot": package["testNamedFrontWB"]["seats"]["Copilot Seat"]["arm"]}
    assert shared["invalidBlocked"]
    before_wb = page.evaluate("window.calculateWB()")
    page.get_by_label("Move occupant to Pilot Seat").select_option(label="Instructor Three (crew)")
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger.name") == "Student Two"
    after_wb = page.evaluate("window.calculateWB()")
    assert after_wb["totalWeight"] == before_wb["totalWeight"]
    assert after_wb["cg"] != before_wb["cg"]
    page.locator("#wb-manifest-rows .manifest-row").filter(has_text="LH Mid Seat").get_by_role("button", name="BASE").click()
    page.get_by_label("Move occupant to LH Mid Seat").select_option(label="Student Two (crew)")
    assert page.evaluate("window.wbData.seats['LH Mid Seat'].passenger.name") == "Student Two"
    assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger") is None
    print("PASS: cached references initialize training W&B")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("window.wbData && window.wbData.flightId && currentTab === 3", timeout=10000)
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['LH Mid Seat'].passenger.name") == "Student Two"
    for seat in ["Pilot Seat", "LH Mid Seat"]:
        page.locator("[id='verify-btn-" + seat + "']").click()
    assert page.evaluate("wbCrewWeightsValid_()")
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 4 && window.performanceTab4 && window.performanceTab4.calcReference", timeout=10000)
    assert page.evaluate("window.performanceTab4.calcReference.baseRows.length") > 0
    local_runway = page.evaluate("buildLocalPerformanceSetup_('SBGR').runways[0]")
    online_runway = package["testOnlineSetup"]["runways"][0]
    for field in ["length", "width", "surface", "slope", "slopeProfile", "cutdownAreaM"]:
        assert local_runway[field] == online_runway[field], (field, local_runway[field], online_runway[field])
    page.locator("#perf-runway").select_option(index=1)
    page.locator("#perf-flaps").select_option(index=1)
    page.locator("#perf-surface-condition").select_option("DRY")
    page.locator("#perf-humidity-low").click()
    page.locator("#perf-calm-wind-btn").click()
    page.evaluate("""() => {
      for (const [id, value] of [['perf-qnh', '1013'], ['perf-temp', '25']]) {
        const field = document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new Event('input', {bubbles:true}));
        field.dispatchEvent(new Event('change', {bubbles:true}));
      }
    }""")
    page.wait_for_function("getComputedStyle(document.getElementById('perf-results')).display !== 'none'", timeout=10000)
    assert page.locator("#perf-to-roll").inner_text() != "0 m"
    result = page.evaluate("""() => calculatePerformanceLocally_({
      aircraftType:'C172',weightKg:1200,runwayLengthM:2000,slopePercent:0,
      elevationFt:100,surface:'Paved',surfaceCondition:'DRY',qnhHpa:1013,
      tempC:25,humidityPct:50,windSpeedKts:0,runwayHeadingDeg:90,flapSetting:0
    }, window.performanceTab4.calcReference)""")
    assert {key: result[key] for key in package["testPerformance"]} == package["testPerformance"]
    print("PASS: seating survives refresh and performance references initialize")
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("currentTab === 4 && window.performanceTab4 && window.performanceTab4.calcReference", timeout=10000)
    assert page.evaluate("actorKey => getOutboxItems().some(item => item.method === 'localOfflineFlight' && item.actorKey === actorKey)", actor_key)
    page.locator("#step3").click()
    page.wait_for_function("currentTab === 3 && window.wbData && window.wbData.flightId", timeout=10000)
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['LH Mid Seat'].passenger.name") == "Student Two"
    print("PASS: training flight, crew seating and performance survive offline restart")
    page.locator("#step1").click()
    page.locator("#btn-offline-flight").click()
    page.locator("#offflt_date").fill("2026-12-30")
    page.locator("#offflt_acft").select_option("PT-TWO")
    page.locator("#offflt_pilot").select_option("Instructor Three")
    page.locator("#offflt_from").fill("SBGR")
    page.locator("#offflt_to").fill("SBRJ")
    for ack in ["license", "duty", "auth"]:
        page.locator("label:has(#offflt_ack_" + ack + ") span").click()
    page.locator("#btn-offflt-save").click()
    page.wait_for_function("document.querySelectorAll('[id^=\"row-OFL\"]').length === 2", timeout=10000)
    page.locator("[id^='row-OFL']").first.click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled", timeout=10000)
    page.locator("#btnNext").click()
    page.locator("#brief_startTach").wait_for()
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el => {
        el.value = '40'; el.dispatchEvent(new Event('input', {bubbles:true}));
      });
      briefSetStartupTank_('LM');
      const tach = document.querySelector('#brief_startTach');
      tach.value = '100.5'; tach.dispatchEvent(new Event('input', {bubbles:true}));
      window.flightAppConfirm = async () => true;
    }""")
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 3 && window.wbData && window.wbData.aircraft === 'PT-TWO'", timeout=10000)
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger") is None
    page.evaluate("""() => {
      openPaxModal();
      document.getElementById('pax_name').value = 'Maria Teste';
      document.getElementById('pax_weight').value = '67';
      document.getElementById('pax_id_type').value = 'CPF';
      document.getElementById('pax_id_num').value = '123456';
      saveNewPax();
    }""")
    assert page.evaluate("currentTab === 3")
    assert page.evaluate("""() => {
      const refs = _offlinePackageSnapshot.pack.references;
      const row = refs.aircraftRecords['PT-TWO'];
      const prior = row.EMPTY_WEIGHT;
      row.EMPTY_WEIGHT = '';
      try { return wbBuildOfflinePayload_(window.activeLegFlightId) === null; }
      finally { row.EMPTY_WEIGHT = prior; }
    }""")
    assert page.evaluate("""() => {
      const rows = _offlinePackageSnapshot.pack.references.airframeStations.C206;
      const seat = rows.find(row => row.STATION_NAME === 'COPILOT');
      const prior = seat.ARM;
      seat.ARM = '';
      try { return wbBuildOfflinePayload_(window.activeLegFlightId) === null; }
      finally { seat.ARM = prior; }
    }""")
    assert page.evaluate("""async () => {
      const row = _offlinePackageSnapshot.pack.references.aircraftRecords['PT-TWO'];
      const prior = row.EMPTY_WEIGHT;
      const originalAlert = window.flightAppAlert;
      let shown = false;
      window.flightAppAlert = () => { shown = true; };
      row.EMPTY_WEIGHT = '';
      try {
        await window.setupWB(window.activeLegFlightId);
        const blocked = shown && window.wbData === null && !window.tab3ValidateBeforeProceed();
        row.EMPTY_WEIGHT = prior;
        await window.setupWB(window.activeLegFlightId);
        return blocked && window.wbData?.aircraft === 'PT-TWO';
      } finally {
        row.EMPTY_WEIGHT = prior;
        window.flightAppAlert = originalAlert;
      }
    }""")
    page.evaluate("""() => {
      refreshOfflineLoadTools();
      const select = document.getElementById('wb-add-pax-select');
      select.value = [...select.options].find(option => option.dataset.wbName === 'Maria Teste').value;
      addOfflinePaxToWb();
      changeSeatStatus('Copilot Seat', 'installed');
      assignPassengerToSeat('Copilot Seat', 'Maria Teste');
    }""")
    assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger.toolRegistrationId.startsWith('tool_')")
    assert not page.evaluate("window.wbData.seats['Copilot Seat'].passenger.verified")
    page.locator("[id='verify-btn-Pilot Seat']").click()
    page.locator("[id='verify-btn-Copilot Seat']").click()
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 4 && window.performanceTab4 && window.performanceTab4.aircraftReg === 'PT-TWO'", timeout=10000)
    assert page.evaluate("window.performanceTab4.calcReference.baseRows.length") > 0
    assert page.evaluate("""() => {
      const refs = _offlinePackageSnapshot.pack.references.performanceReferences;
      const prior = refs.global;
      refs.global = null;
      try {
        window.setupPerformanceTab({...window.performanceTab4});
        window.calculatePerformanceTab4(false);
        return window.performanceTab4.localReferenceInvalid &&
          window.performanceTab4.runways.length === 0 &&
          getComputedStyle(document.getElementById('perf-results')).display === 'none';
      } finally {
        refs.global = prior;
        window.setupPerformanceTab({...window.performanceTab4});
      }
    }""")
    print("PASS: solo offline flight reaches performance without a scheduled mission")
    context.set_offline(False)
    result = page.evaluate("""async () => {
      const calls = [];
      window.__PWA_FLIGHT_SYNC_READY__ = false;
      window.runOrQueueServerAction({method:'logFuelChange',
        args:['SBXX', 10, 'PT-TWO', 'Instructor One'], label:'Fuel change'});
      window.__PWA_FLIGHT_SYNC_READY__ = true;
      window.__PWA_COMPLETED_FLIGHT_CAPABLE__ = () => true;
      window.__PWA_HTTP_TRANSPORT__ = async (method, args) => {
        calls.push({ method, op: structuredClone(args[0]) });
        throw new Error('Unexpected mocked action ' + method);
      };
      _refreshFlightSyncReview_ = async () => {};
      _refreshAircraftAfterSync_ = async () => {};
      processPendingFlightNotifications = async () => {};
      await processOutboxQueue();
      await processOutboxQueue();
      return { calls, remaining:getOutboxItems(), activeLeg:window.activeLegFlightId };
    }""")
    assert result["calls"] == []
    assert any(item["id"] == "conflict-operation" for item in result["remaining"])
    assert sum(item["method"] == "localOfflineFlight" for item in result["remaining"]) == 2
    assert any(item["method"] == "logFuelChange" and item["status"] == "local"
               and item["flightLegId"] == result["activeLeg"] for item in result["remaining"])
    assert page.evaluate("""legId => {
      const missionId = _missionIdFromLegId_(legId), key = missionCacheKey(missionId);
      const saved = localStorage.getItem(key);
      localStorage.removeItem(key);
      let restored = false;
      try {
        fetchMissionDetails(missionId, mission => { restored = mission.id === missionId &&
          mission.legs[0].flightLegId === legId; }, () => {});
      } finally {
        if (saved !== null) localStorage.setItem(key, saved);
      }
      return restored;
    }""", result["activeLeg"])
    print("PASS: reconnect during unfinished local flights transmits no flight operations")
    saved_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    for _ in range(2):
        page.evaluate("""async transfer => {
          await saveVerifiedFlightPackage(transfer, _inspectPackageRefresh_);
          await _loadOfflinePackageReadiness_(true);
        }""", transfer)
        assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == saved_queue
        assert page.evaluate("window.getLocalToolPassengers().some(p => p.name === 'Maria Teste' && p.toolRegistrationStatus === 'local')")
    context.set_offline(True)
    page.locator("#perf-runway").select_option(index=1)
    page.locator("#perf-flaps").select_option(index=1)
    page.locator("#perf-surface-condition").select_option("DRY")
    page.locator("#perf-humidity-low").click()
    page.locator("#perf-calm-wind-btn").click()
    page.evaluate("""() => {
      for (const [id, value] of [['perf-qnh', '1013'], ['perf-temp', '25']]) {
        const field = document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new Event('input', {bubbles:true}));
        field.dispatchEvent(new Event('change', {bubbles:true}));
      }
    }""")
    page.wait_for_function("window.performanceTab4.lastPerformanceResult?.success === true")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 5")
    page.evaluate("""() => {
      document.querySelectorAll('#tab5 .risk-btn[data-level="1"]').forEach(button => button.click());
      nextTab();
    }""")
    page.wait_for_function("currentTab === 6")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 7")
    page.evaluate("""() => {
      document.querySelector('#arr7-runway').value='0'; _arr7ApplySelectedRunwayData_();
      const inputs={'arr7-qnh':'1013','arr7-temp':'25','arr7-wind-dir-input':'90','arr7-wind-spd-input':'5','arr7-cond':'DRY'};
      for (const [id,value] of Object.entries(inputs)) document.getElementById(id).value=value;
      window.calculateArrivalPerformance(true);
    }""")
    page.wait_for_function("window.arrival7.lastResult?.success === true")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 8")
    page.evaluate("""() => {
      const inputs={'debr8_endTach':'101.5','debr8_fuelEnd':'50','debr8_brakesReleaseInput':'09:00',
        'debr8_airborne':'09:10','debr8_landed':'10:00','debr8_onBlocks':'10:05',
        'debr8_nightLdgs':'0','debr8_nightHrs':'0','debr8_ifrHrs':'0','debr8_dualRecvd':'0','debr8_dualGiven':'0'};
      for(const [id,value] of Object.entries(inputs)){const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));}
      for(const key of _debr8TimelineKeys_()){window.debr8SyncTimelineField_(key);window.debr8SetTimelineVerified_(key,true);}
      window.debrief8.landingLog=[{timeZ:'10:00',icao:'SBRJ',type:'FULL'}];window.debr8VerifyLandingLog_();
      window.submitDebriefLog();
    }""")
    page.wait_for_function("currentTab === 1", timeout=10000)
    assert page.evaluate("getOutboxItems().some(item => item.method === 'submitCompletedOfflineFlight')")
    print("PASS: solo Offline Flight reaches Tab 8 and persists a completed submission")
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    context.add_init_script("""
      window.google = {accounts:{oauth2:{
        initTokenClient(config) {return {requestAccessToken() {config.callback({access_token:'fixture',expires_in:3600});}};},
        hasGrantedAllScopes() {return true;}
      }}};
    """)
    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("getOutboxItems().some(item => item.method === 'submitCompletedOfflineFlight')")
    queued_before_sync = page.evaluate("getOutboxItems().find(item => item.method === 'submitCompletedOfflineFlight')")
    assert len(queued_before_sync["passengerRegistrationIds"]) == 1
    sync_state["enabled"] = True
    context.set_offline(False)
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    try:
        page.wait_for_function("!getOutboxItems().some(item => item.method === 'submitCompletedOfflineFlight')", timeout=30000)
    except Exception:
        print("Sync status:", page.evaluate("getOutboxItems().filter(item => item.method === 'submitCompletedOfflineFlight').map(item => ({status:item.status,error:item.lastError,attempts:item.attempts}))"))
        print("Sync actions:", [item["action"] for item in sync_state["calls"]])
        body = queued_before_sync["args"][0]
        print("W&B/performance:", {key: body["wb"].get(key) for key in ["flightId", "isSafe", "grossWeight", "cgPosition"]},
              {key: body["performance"].get(key) for key in ["flightId", "lastPerformanceResult"]})
        raise
    state = json.loads((Path(backend_dir) / "sheet.json").read_text(encoding="utf-8"))
    assert len(state["dispatch"]) == 1
    assert len(state["log"]) == 2
    row, body = state["log"][1], queued_before_sync["args"][0]
    assert row[0] == queued_before_sync["flightLegId"]
    assert row[16] == body["release"]["riskTotal"] and row[19] == body["arrival"]["riskTotal"]
    measured = body.get("takeoffRoll", {}).get("distanceAtVrM")
    if measured not in (None, ""):
        assert row[24] == round(float(measured))
    else:
        assert row[24] in (None, ""), (row[24], body.get("takeoffRoll"))
    load = json.loads(row[18])
    assert load["runwaySnapshot"] == body["release"]["runwaySnapshot"]
    assert load["wbSnapshot"] == body["release"]["wbSnapshot"]
    assert load["arrival"] == body["arrival"]["arrivalJson"]
    assert load["offlineFlight"]["events"] == body["events"]
    for field in ("wb", "performance"):
        assert load[field] == body[field], (field, load[field], body[field])
    assert load["offlineFlight"]["mission"] == body["mission"]
    assert load["offlineFlight"]["briefing"] == body["briefing"]
    assert load["offlineFlight"]["debrief"] == body["debrief"]
    assert load["offlineFlight"]["acknowledgements"] == body["acknowledgements"]
    assert load["offlineFlight"]["recordedOperations"] == body["recordedOperations"]
    assert sync_state["calls"][0]["operation"] == sync_state["calls"][1]["operation"]
    assert [call["action"] for call in sync_state["tool_calls"]] == [
        "applyToolSyncOperation", "applyToolSyncOperation", "reconcileToolSyncOperation"]
    assert sync_state["tool_calls"][0]["operation"] == sync_state["tool_calls"][1]["operation"]
    assert len(sync_state["tool_receipts"]) == 1
    print("PASS: restarted solo flight retries a lost commit against real backend; Dispatch stays empty")
    context.set_offline(True)
    page.wait_for_function("document.querySelector('[id^=\"row-OFL\"]') !== null", timeout=10000)
    page.locator("[id^='row-OFL']").first.click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled", timeout=10000)
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 2")
    page.evaluate("window.flightAppConfirm = async () => true")
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 3 && window.wbData?.aircraft === 'PT-ONE'", timeout=10000)
    assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Instructor Three"
    assert page.evaluate("window.wbData.seats['LH Mid Seat'].passenger.name") == "Student Two"
    for seat in ["Pilot Seat", "LH Mid Seat"]:
        if not page.evaluate("seat => window.wbData.seats[seat].passenger.verified", seat):
            page.locator("[id='verify-btn-" + seat + "']").click()
    page.locator("#btnNext").click()
    page.wait_for_function("currentTab === 4 && window.performanceTab4?.flightId")
    page.locator("#perf-runway").select_option(index=1)
    page.locator("#perf-flaps").select_option(index=1)
    page.locator("#perf-surface-condition").select_option("DRY")
    page.locator("#perf-humidity-low").click()
    page.locator("#perf-calm-wind-btn").click()
    page.evaluate("""() => {
      for (const [id, value] of [['perf-qnh', '1013'], ['perf-temp', '25']]) {
        const field = document.getElementById(id); field.value = value;
        field.dispatchEvent(new Event('input', {bubbles:true}));
        field.dispatchEvent(new Event('change', {bubbles:true}));
      }
    }""")
    page.wait_for_function("window.performanceTab4.lastPerformanceResult?.success === true")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 5")
    page.evaluate("""() => {
      document.querySelectorAll('#tab5 .risk-btn[data-level="1"]').forEach(button => button.click());
      nextTab();
    }""")
    page.wait_for_function("currentTab === 6")
    page.evaluate("""() => {
      _enrouteFindMissionAircraft_().Vr0 = 55;
      window.enroute6.lat = 0; window.enroute6.lon = 0; window.enroute6.gsKts = 0;
      window.startTakeoffRollMeasurement();
      window.enroute6.lat = 0.001; window.enroute6.gsKts = 100;
      _enrouteUpdateTakeoffRoll_();
    }""")
    assert page.evaluate("window.enroute6.takeoffRoll.vrHit"), page.evaluate("window.enroute6.takeoffRoll")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("currentTab === 6 && window.enroute6?._recoveredDraft", timeout=10000)
    assert page.evaluate("window.enroute6.takeoffRoll.vrHit")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 7")
    page.evaluate("""() => {
      document.querySelector('#arr7-runway').value='0'; _arr7ApplySelectedRunwayData_();
      const inputs={'arr7-qnh':'1013','arr7-temp':'25','arr7-wind-dir-input':'90','arr7-wind-spd-input':'5','arr7-cond':'DRY'};
      for (const [id,value] of Object.entries(inputs)) document.getElementById(id).value=value;
      window.calculateArrivalPerformance(true);
    }""")
    page.wait_for_function("window.arrival7.lastResult?.success === true")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab === 8")
    page.evaluate("""() => {
      const inputs={'debr8_endTach':'101.5','debr8_fuelEnd':'50','debr8_brakesReleaseInput':'09:00',
        'debr8_airborne':'09:10','debr8_landed':'10:00','debr8_onBlocks':'10:05',
        'debr8_nightLdgs':'0','debr8_nightHrs':'0','debr8_ifrHrs':'0','debr8_dualRecvd':'1','debr8_dualGiven':'0'};
      for(const [id,value] of Object.entries(inputs)){const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));}
      for(const key of _debr8TimelineKeys_()){window.debr8SyncTimelineField_(key);window.debr8SetTimelineVerified_(key,true);}
      window.debrief8.landingLog=[{timeZ:'10:00',icao:'SBRJ',type:'FULL'}];window.debr8VerifyLandingLog_();
      window.submitDebriefLog();
    }""")
    page.wait_for_function("currentTab === 1", timeout=10000)
    training = page.evaluate("getOutboxItems().find(item => item.method === 'submitCompletedOfflineFlight')")
    assert training["args"][0]["mission"]["copilot"] == "Student Two"
    assert training["args"][0]["takeoffRoll"]["distanceAtVrM"] > 0
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    context.add_init_script("""
      window.google = {accounts:{oauth2:{
        initTokenClient(config) {return {requestAccessToken() {config.callback({access_token:'fixture',expires_in:3600});}};},
        hasGrantedAllScopes() {return true;}
      }}};
    """)
    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("getOutboxItems().some(item => item.method === 'submitCompletedOfflineFlight')")
    sync_state["lost"] = False
    context.set_offline(False)
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("!getOutboxItems().some(item => item.method === 'submitCompletedOfflineFlight')", timeout=30000)
    state = json.loads((Path(backend_dir) / "sheet.json").read_text(encoding="utf-8"))
    assert len(state["dispatch"]) == 1 and len(state["log"]) == 3
    row, body = state["log"][2], training["args"][0]
    assert row[0] == training["flightLegId"] and row[24] == body["takeoffRoll"]["distanceAtVrM"]
    assert row[16] == body["release"]["riskTotal"] and row[19] == body["arrival"]["riskTotal"]
    load = json.loads(row[18])
    assert load["wb"]["crew"]["copilot"] == "Student Two"
    assert load["runwaySnapshot"] == body["release"]["runwaySnapshot"]
    assert load["arrival"] == body["arrival"]["arrivalJson"]
    assert load["offlineFlight"]["events"] == body["events"]
    assert load["wb"] == body["wb"] and load["performance"] == body["performance"]
    assert load["offlineFlight"]["briefing"] == body["briefing"]
    assert load["offlineFlight"]["debrief"] == body["debrief"]
    assert load["offlineFlight"]["recordedOperations"] == body["recordedOperations"]
    print("PASS: training flight retains crew, timestamps and measured roll through restart and synchronization")
    context.close()

print("PASS: zero missions, reference dropdowns, refresh and offline browser restart")
