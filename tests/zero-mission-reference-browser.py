"""Verify zero-mission reference transfer and offline restart with mocked services."""
import hashlib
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
  const student = {NAME:'Student Two',EMAIL:'student@example.org',STAFF_ID:'P2',
    ACTIVE:'Y',PRIMARY_ROLE:'STUDENT',WEIGHT_KGS:65,MEDICAL_EXPIRY:'2027-01-01'};
  const instructor = {NAME:'Instructor Three',EMAIL:'instructor@example.org',STAFF_ID:'P3',
    ACTIVE:'Y',PRIMARY_ROLE:'PILOT',WEIGHT_KGS:75,MEDICAL_EXPIRY:'2027-01-01'};
  tables.DB_Pilots.push(headers.map(header => student[header] ?? ''));
  tables.DB_Pilots.push(headers.map(header => instructor[header] ?? ''));
  const result = harness(tables).export(7);
  result.syncActorKey = 'fixture-actor';
  return result;
`;
const result = new Function('__dirname', 'require', source)(path.dirname(file), require);
process.stdout.write(JSON.stringify(result));
"""
package = json.loads(subprocess.check_output(["node", "-e", generator, str(backend)], text=True))
assert package["completeness"]["referenceReady"], package["completeness"]
data = json.dumps(package, separators=(",", ":")).encode()
transfer = {"json": data.decode(), "bytes": len(data), "digest": hashlib.sha256(data).hexdigest(),
            "actorKey": "fixture-actor"}

with tempfile.TemporaryDirectory(prefix="flightapp-zero-missions-") as profile, sync_playwright() as pw:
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
            result = {"authenticated": True, "protocol": 1, "actorKey": "fixture-actor", "writesEnabled": False}
        elif action == "exportOfflineMissionPackage":
            result = transfer
        else:
            raise AssertionError("Unexpected API action: " + action)
        route.fulfill(json={"done": True, "response": {"result": result}})

    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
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
    assert page.evaluate("""() => {
      window.currentBriefingMission = {
        id: 'LOCAL-001', acft: 'PT-ONE', pilot: 'Test Pilot',
        legs: [{flightLegId: 'LOCAL-001-01', pax: []}]
      };
      return wbBuildOfflinePayload_('LOCAL-001-01') === null;
    }""")
    context.close()

print("PASS: zero missions, reference dropdowns, refresh and offline browser restart")
