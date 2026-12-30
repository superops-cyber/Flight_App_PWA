"""Use the real exporter fixture and existing UI/calculators, with no live Google requests."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright


backend = Path(__file__).resolve().parents[2] / "Flight_App_Offline_Integration"
script = r"""
const fs=require('fs'),path=require('path');
const file=path.join(process.cwd(),'scripts','test-offline-package.js');
const prefix=fs.readFileSync(file,'utf8').split(/\ntest\(/)[0];
const {fixture,harness}=new Function('require','__dirname',prefix+'\nreturn {fixture,harness};')(require,path.dirname(file));
const tables=fixture(1);
const crewScenario=process.env.FLIGHT_CREW_SCENARIO||'solo';
if(crewScenario!=='solo'){
  const pilots=tables.DB_Pilots;
  pilots[0].push('PERSON_TYPE');pilots[1].push('PILOT');
  const student=pilots[0].map(header=>({
    NAME:'Test Student',EMAIL:'student@example.org',STAFF_ID:'S1',ACTIVE:'Y',PRIMARY_ROLE:'STUDENT',
    WEIGHT_KGS:68,PERSON_TYPE:'STUDENT'
  }[header]||''));
  pilots.push(student);
  tables.DB_Dispatch.slice(1).forEach(row=>{
    row[5]='Test Student';
    const raw=JSON.parse(row[9]);
    raw.pax=[{name:'Passenger',weight:70,cargo:5},{name:'Second Passenger',weight:60},{name:'Third Passenger',weight:60}];
    row[9]=JSON.stringify(raw);
  });
}
tables.DB_Dispatch.slice(1).forEach((row,i)=>{row[0]='ADS26-011-'+(i+1);row[1]='ADS26-011';row[11]='APPROVED';});
tables.SCHED_Config.push(['DUTY_TOUCH_AND_GO_CONFIRM_KTS','40','Y']);
const multipliers=tables.Performance_Multipliers;
const hi=multipliers[0].indexOf('HUMIDITY'),hf=multipliers[0].indexOf('HUMIDITY_FACTOR');
multipliers[1][hi]='Less than 80%';multipliers[1][hf]=1;
multipliers[2][hi]='More than 80%';multipliers[2][hf]=1.1;
const si=multipliers[0].indexOf('SURFACE');
multipliers.slice(1).forEach(row=>{row[si]='Asphalt';row[0]='';});
tables.DB_Airports.slice(1).forEach(row=>{row[7]='Asfalto';});
const headers=tables.LOG_Flights[0];
[[3,'AIRCRAFT'],[6,'DISTANCE_NM'],[13,'OIL_ADDED'],[14,'BATTERY_VOLTS'],[20,'NUMBER_LDGS']].forEach(([i,v])=>headers[i]=v);
headers.push('NUMBER_TOUCH_AND_GOS');
const h=harness(tables);
const ss={getSheetByName:n=>h.ss.getSheetByName(n),getSpreadsheetTimeZone:()=>h.ss.getSpreadsheetTimeZone(),getId:()=> 'fixture'};
h.context.SpreadsheetApp.openById=()=>ss;
h.context.PropertiesService={getScriptProperties:()=>({getProperty:key=>key==='OFFLINE_SYNC_DEV_SPREADSHEET_ID'?'fixture':'0'})};
h.context.Utilities.newBlob=text=>({getBytes:()=>Buffer.from(text,'utf8')});
for(const name of ['Backend_OfflineSync.js','Backend_OfflineSyncAPI.js'])require('vm').runInContext(fs.readFileSync(name,'utf8'),h.context);
const transfer=h.context.pwaOfflineSyncAPI('exportOfflineMissionPackage',[7]),pack=JSON.parse(transfer.json);
const payloads=[60,80,90].flatMap(humidityPct=>['DRY','WET'].map(surfaceCondition=>({
 aircraftType:'C172',weightKg:1250,runwayLengthM:2000,slopePercent:0,elevationFt:100,surface:'Asphalt',
 surfaceCondition,qnhHpa:1013.25,tempC:25,humidityPct,windSpeedKts:5,windType:'HEAD',
 windDirectionDeg:90,runwayHeadingDeg:90,flapSetting:0})));
console.log(JSON.stringify({pack,actorKey:transfer.actorKey,wb:h.context._initializeWBFromSpreadsheet_(h.ss,'ADS26-011-1'),
 payloads,onlineResults:payloads.map(payload=>h.context.calculatePerformanceRolls(payload))}));
"""
fixture = json.loads(subprocess.check_output(["node", "-e", script], cwd=backend, text=True, encoding="utf8"))
assert fixture["pack"]["completeness"]["ready"], fixture["pack"]["completeness"]
serialized = json.dumps(fixture["pack"], separators=(",", ":"), ensure_ascii=False).encode()
transfer = {"json": serialized.decode(), "bytes": len(serialized), "digest": hashlib.sha256(serialized).hexdigest(),
            "actorKey": fixture["actorKey"]}
assert all(leg["flightLog"] is None and leg.get("syncRevision") for leg in fixture["pack"]["missions"][0]["legs"].values())
url = "http://localhost:8000/index.html"
geo_mock = """Object.defineProperty(navigator, 'geolocation', {configurable:true, value:{
  watchPosition(ok) {window.testGpsWatches=(window.testGpsWatches||0)+1; window.testGpsCallback=ok; return window.testGpsWatches;},
  clearWatch() {}
}});"""
fix_mock = """() => {
  const coords={AAA:{lat:-20,lon:-40},ONE:{lat:-20,lon:-39.9},TWO:{lat:-20,lon:-39.8},ZZZ:{lat:-20,lon:-39.7}};
  window.originalLookupFix = _lookupFix;
  _lookupFix = fix => coords[fix] || null;
  window.testSample = (lon,speed=40) => window.testGpsCallback({coords:{latitude:-20,longitude:-40+lon,speed}});
}"""

with tempfile.TemporaryDirectory(prefix="flightapp-workflow-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    context.add_init_script(geo_mock)
    context.add_init_script("""window.google={accounts:{oauth2:{
      initTokenClient(config){return {requestAccessToken(){config.callback({access_token:'fixture-token',expires_in:3600});}};},
      hasGrantedAllScopes(){return true;}
    }}};""")
    calls = []
    actions = []
    def deny(route):
        calls.append(route.request.url)
        route.abort()
    def api(route):
        body = route.request.post_data_json
        assert body["function"] == "pwaOfflineSyncAPI" and body["devMode"] is False
        action, args = body["parameters"]
        actions.append(action)
        if action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1, "actorKey": fixture["actorKey"], "writesEnabled": False}
        else:
            assert action == "exportOfflineMissionPackage" and args == [7]
            result = transfer
        route.fulfill(json={"done": True, "response": {"result": result}})
    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", deny)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function' && typeof _inspectOfflinePackage_==='function'")
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    page.locator("#btn-refresh-offline-cache").click()
    page.locator("#offline-package-download-status").get_by_text("Package downloaded and saved", exact=False).wait_for()
    assert page.evaluate("_offlinePackageSnapshot.state") == "complete", page.evaluate("_offlinePackageSnapshot")
    page.evaluate("""() => localStorage.setItem('mba_flight_sync_baseline_v1:ADS26-011-1',
      JSON.stringify({flightLegId:'ADS26-011-1',revision:'older-unrelated-revision',actorKey:'older-actor'}))""")
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-011").wait_for()
    page.locator("#row-ADS26-011").click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled")
    assert "Ready to enter Briefing" in page.locator("#readiness-overall-label").text_content()
    assert "Synchronization is awaiting an authenticated" in page.locator("#offline-package-report").text_content()
    page.evaluate("_tab1AircraftCheck.allowed = false; _updateMissionReadyLockUI_()")
    assert page.locator("#btnNext").is_disabled()
    assert "Briefing blocked:" in page.locator("#readiness-overall-label").text_content()
    page.evaluate("_tab1AircraftCheck.allowed = true; _updateMissionReadyLockUI_()")
    assert page.locator("#btnNext").is_enabled()
    assert "APPROVED" in page.locator("#row-ADS26-011").text_content()
    page.locator("#btnNext").click()
    page.locator("#brief_startTach").wait_for()
    assert page.evaluate("currentTab") == 2
    assert page.evaluate("window.activeLegFlightId") == "ADS26-011-1"
    page.set_viewport_size({"width": 768, "height": 1024})
    layout = page.evaluate("""() => {
      const wrapper = document.querySelector('#briefing-content .fuel-airframe-wrap').getBoundingClientRect();
      const grid = document.querySelector('#briefing-content .brief-entry-grid').getBoundingClientRect();
      return {wrapper:wrapper.width, grid:grid.width,
        totals:document.querySelectorAll('#brief-fuel-tally').length,
        warnings:document.querySelectorAll('#brief-fuel-warning').length,
        tanks:[...document.querySelectorAll('.brief-tank-btn')].map(el=>el.getBoundingClientRect().width)};
    }""")
    assert layout["wrapper"] >= layout["grid"] * .60 and min(layout["tanks"]) >= 60, layout
    assert layout["totals"] == layout["warnings"] == 1, layout
    page.evaluate("""() => {
      const inputs = document.querySelectorAll('.brief-tank-input');
      inputs[0].value = '20'; inputs[1].value = '30'; calculateBriefFuelTally();
      _tabPersistFieldState_(2);
      inputs[0].value = '1'; inputs[1].value = '1'; calculateBriefFuelTally();
      _tabRestoreFieldState_(2);
    }""")
    assert page.locator("#brief-fuel-tally").inner_text() == "50L"
    assert page.evaluate("window.briefFuelSnapshot.total") == 50
    # Explicit form inputs, using the existing LOAD AIRCRAFT action and fuel gate.
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el=>{el.value='40';el.dispatchEvent(new Event('input',{bubbles:true}));});
      briefSetStartupTank_('LM');
      document.querySelector('#brief_startTach').value='100.5';
      document.querySelector('#brief_startTach').dispatchEvent(new Event('input',{bubbles:true}));
      window.flightAppConfirm=async()=>true;
      window.tab2LoadAircraftThenAdvance();
    }""")
    page.wait_for_function("currentTab===3 && window.wbData?.flightId==='ADS26-011-1'")
    print("PASS: approved zero-log package opened Briefing and activated leg 1 offline")
    wb_result = page.evaluate("""value=>{
      const current=structuredClone(window.wbData);
      applyWBPayload_(value);const online=window.calculateWB();
      applyWBPayload_(current);const offline=window.calculateWB();
      return {online,offline};
    }""", fixture["wb"])
    assert wb_result["online"] == wb_result["offline"], wb_result
    # Every numeric performance output and factor must match the backend engine.
    results = page.evaluate("""payloads=>payloads.map(payload=>calculatePerformanceLocally_(payload,
      _packagePerformanceSetup_('SBGR','C172').calcReference))""", fixture["payloads"])
    arrival_results = page.evaluate("""payloads=>payloads.map(payload=>_arr7CalcLocally(payload,
      _packagePerformanceSetup_('SBRJ','C172').calcReference))""", fixture["payloads"])
    for offline, online in zip(results, fixture["onlineResults"]):
        assert offline["success"] and online["success"], (offline, online)
        for key in ["takeoffRollM", "landingRollM", "factors"]:
            if key in online:
                assert offline[key] == online[key], (key, offline, online)
    for offline, online in zip(arrival_results, fixture["onlineResults"]):
        assert offline["success"] and online["success"], (offline, online)
        assert offline["landingRollM"] == online["landingRollM"], (offline, online)
    # Continue through actual W&B gate, then prepare the existing takeoff calculator UI.
    page.evaluate("""() => {for(const [id,seat] of Object.entries(window.wbData.seats)){
      if(seat.passenger){
        const input=document.getElementById('weight-input-'+id);
        input.value=String(seat.passenger.weight);window.verifyPassengerWeight(id);
      }
    }}""")
    if os.environ.get("FLIGHT_CREW_SCENARIO", "solo") != "solo":
        assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Test Student"
        assert page.evaluate("window.wbData.seats['Copilot Seat'].passenger.name") == "Test Pilot"
        assert page.evaluate("flightCrewPOB(window.currentBriefingMission,window.currentBriefingMission.legs[0])") == 5
        page.evaluate("window.swapCrewSeats()")
        assert page.evaluate("window.wbData.seats['Pilot Seat'].passenger.name") == "Test Pilot"
        assert page.evaluate("wbBuildPaxForSync_().filter(p=>p.name==='Test Student').length") == 0
        page.get_by_label("Move occupant to LH Mid Seat", exact=True).select_option("Test Student")
        assert page.evaluate("window.wbData.seats['LH Mid Seat'].passenger.name") == "Test Student"
        assert page.evaluate("window.wbData.crew.copilot") == "Test Student"
        assert page.evaluate("wbCrewWeightsValid_()")
    page.evaluate("switchTab(4)")
    page.wait_for_function("currentTab===4 && window.performanceTab4?.calcReference?.perfRows?.length>0")
    print("PASS: identical W&B and backend/offline performance inputs and outputs, including humidity categories")
    page.evaluate("""() => {
      document.querySelector('#perf-runway').value='0';window.onPerfRunwayChange();
      const inputs={'perf-flaps':'0','perf-qnh':'1013','perf-temp':'25','perf-surface-condition':'DRY',
        'perf-wind-direction':'90','perf-wind-speed':'5'};
      for(const [id,value] of Object.entries(inputs))document.getElementById(id).value=value;
      window._selectHumidity('high');window.calculatePerformanceTab4(false);
    }""")
    page.wait_for_function("window.performanceTab4.lastPerformanceResult?.success === true")
    page.locator("#perf-trace-toggle").click()
    assert "Humidity" in page.locator("#perf-trace-body").text_content()
    assert "1.1" in page.locator("#perf-trace-body").text_content()
    assert page.evaluate("document.querySelector('#perf-surface').value") == "Asphalt"
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===5")
    queue_before_risk = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    page.evaluate("nextTab()")
    assert page.evaluate("currentTab") == 5
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == queue_before_risk
    page.evaluate("""() => {document.querySelectorAll('#tab5 .risk-btn[data-level="1"]').forEach(button=>button.click());nextTab();}""")
    page.wait_for_function("currentTab===6 && window.enroute6?.flightLegId==='ADS26-011-1'")
    assert page.evaluate("window.enroute6.waypoints.length") >= 2
    real_waypoints = page.evaluate("window.enroute6.waypoints")
    page.evaluate(fix_mock)
    page.wait_for_function("typeof window.testGpsCallback==='function'")
    page.evaluate("""() => {
      window.enroute6.waypoints=['AAA','ONE','TWO','ZZZ'].map(fix=>({fix}));
      window.enroute6.passedIndex=0;
      _enrouteFindMissionAircraft_().Vr0=55;
      window.testSample(0,0);
      window.startTakeoffRollMeasurement();
    }""")
    assert page.evaluate("window.enroute6.takeoffRoll.active")
    page.evaluate("window.testSample(.001,40)")
    assert page.evaluate("window.enroute6.takeoffRoll.vrHit"), page.evaluate("window.enroute6.takeoffRoll")
    roll = page.evaluate("window.enroute6.takeoffRoll")
    assert roll["flapSetting"] == 0 and roll["vrKts"] == 55 and roll["startTs"] and roll["vrHitAtTs"]
    page.evaluate("""() => {window.testSample(.09);window.testSample(.10);
      window.enroute6.autoPassTrack.armedAtTs=Date.now()-5000;window.testSample(.11);}""")
    assert page.evaluate("window.enroute6.passedIndex") == 1
    auto_log = page.evaluate("window.enroute6.autoLog")
    queue_at_refresh = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("currentTab===6 && window.enroute6?._recoveredDraft && typeof window.testGpsCallback==='function'")
    assert page.evaluate("window.enroute6.takeoffRoll.vrKts") == roll["vrKts"]
    assert page.evaluate("window.enroute6.takeoffRoll.distanceAtVrNm") == roll["distanceAtVrNm"]
    assert page.evaluate("window.enroute6.autoLog.enabled")
    assert page.evaluate("window.enroute6.autoLog") == auto_log
    assert page.evaluate("window.enroute6.passedIndex") == 1
    assert page.evaluate("window.testGpsWatches") == 1
    if os.environ.get("FLIGHT_CREW_SCENARIO", "solo") != "solo":
        assert page.evaluate("readCachedWBPayload_('ADS26-011-1').seats['Pilot Seat'].passenger.name") == "Test Pilot"
        assert page.evaluate("readCachedWBPayload_('ADS26-011-1').seats['LH Mid Seat'].passenger.name") == "Test Student"
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == queue_at_refresh
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    context.add_init_script(geo_mock)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("currentTab===6 && window.enroute6?._recoveredDraft && typeof window.testGpsCallback==='function'")
    page.evaluate(fix_mock)
    assert page.evaluate("window.enroute6.takeoffRoll.vrHitAtTs") == roll["vrHitAtTs"]
    assert page.evaluate("window.enroute6.autoLog") == auto_log
    assert page.evaluate("window.enroute6.passedIndex") == 1
    page.evaluate("""() => {window.testSample(.19);window.testSample(.20);
      window.enroute6.autoPassTrack.armedAtTs=Date.now()-5000;window.testSample(.21);startGpsTracking();}""")
    assert page.evaluate("window.enroute6.passedIndex") == 2
    assert page.evaluate("window.testGpsWatches") == 1
    if os.environ.get("FLIGHT_CREW_SCENARIO", "solo") != "solo":
        assert page.evaluate("readCachedWBPayload_('ADS26-011-1').seats['Pilot Seat'].passenger.name") == "Test Pilot"
        assert page.evaluate("readCachedWBPayload_('ADS26-011-1').seats['LH Mid Seat'].passenger.name") == "Test Student"
    queue_after_navigation = json.loads(page.evaluate("localStorage.getItem('mba_outbox_v1')"))["value"]
    original_queue = json.loads(queue_at_refresh)["value"]
    assert queue_after_navigation[:len(original_queue)] == original_queue
    assert [item["method"] for item in queue_after_navigation].count("saveTakeoffRollToLog") == 1
    assert [item["method"] for item in queue_after_navigation].count("releaseBrakes") == 1
    assert sum("Station Passage TWO" in str(item.get("args")) for item in queue_after_navigation) == 1
    print("PASS: real PWA restores roll, flap/Vr, auto-log and GPS across refresh and browser restart; passes two waypoints")
    page.locator("#flightapp-dialog-ok").click()
    page.evaluate("waypoints => {_lookupFix=window.originalLookupFix;window.enroute6.waypoints=waypoints;window.enroute6.passedIndex=0;_tabPersistFieldState_(6);}", real_waypoints)
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===7 && window.arrival7?.calcReference?.perfRows?.length>0")
    page.evaluate("""() => {
      document.querySelector('#arr7-runway').value='0';_arr7ApplySelectedRunwayData_();
      const inputs={'arr7-qnh':'1013','arr7-temp':'25','arr7-wind-dir-input':'90','arr7-wind-spd-input':'5','arr7-cond':'DRY'};
      for(const [id,value] of Object.entries(inputs))document.getElementById(id).value=value;
      window.calculateArrivalPerformance(true);
    }""")
    page.wait_for_function("window.arrival7.lastResult?.success===true")
    page.locator("#arr7-trace-toggle").click()
    assert "Humidity" in page.locator("#arr7-trace-body").text_content()
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===8")
    assert page.evaluate("window.debrief8.flightLegId") == "ADS26-011-1"
    page.evaluate("""() => {
      const inputs={'debr8_endTach':'101.5','debr8_fuelEnd':'50','debr8_brakesReleaseInput':'09:00',
        'debr8_airborne':'09:10','debr8_landed':'10:00','debr8_onBlocks':'10:05',
        'debr8_nightLdgs':'0','debr8_nightHrs':'0','debr8_ifrHrs':'0','debr8_dualRecvd':'0','debr8_dualGiven':'0'};
      for(const [id,value] of Object.entries(inputs)){const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));}
      for(const key of _debr8TimelineKeys_()){window.debr8SyncTimelineField_(key);window.debr8SetTimelineVerified_(key,true);}
      window.debrief8.landingLog=[{timeZ:'10:00',icao:'SBRJ',type:'FULL'}];window.debr8VerifyLandingLog_();
      window.submitDebriefLog();
    }""")
    page.wait_for_function("currentTab===1 && window.activeLegFlightId==='ADS26-011-2'")
    before_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    assert len(json.loads(before_queue)["value"]) >= 3
    assert all(item.get("flightLegId") == "ADS26-011-1" for item in json.loads(before_queue)["value"])
    assert any(item["method"] == "recordDebriefLog" for item in json.loads(before_queue)["value"])
    assert all(item["actorKey"] == fixture["actorKey"] and item["revision"]
               for item in json.loads(before_queue)["value"] if item["method"] in [
                   "saveMissionToLog", "saveWBToLog", "releaseBrakes", "recordArrivalOnBlocks", "recordDebriefLog"])
    assert next(item["revision"] for item in json.loads(before_queue)["value"] if item["method"] == "saveMissionToLog") == \
        fixture["pack"]["missions"][0]["legs"]["ADS26-011-1"]["syncRevision"]
    page.evaluate("""async value=>{await saveVerifiedFlightPackage(value,_inspectPackageRefresh_);
      await _loadOfflinePackageReadiness_(true);renderMissionList();}""", transfer)
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before_queue
    assert page.evaluate("_pendingFlightLog_('ADS26-011-1').endTach") == "101.5"
    assert page.evaluate("appData.aircraft.find(a=>a.reg==='PT-ONE').currentTach") == 101.5
    for problem in ("missing", "unassigned", "incomplete", "different-actor"):
        unsafe = json.loads(serialized)
        if problem == "missing":
            unsafe["missions"] = []
        elif problem == "unassigned":
            unsafe["missions"][0]["legs"]["ADS26-011-1"]["authorizedFor"] = "other@example.invalid"
        elif problem == "incomplete":
            unsafe["completeness"]["ready"] = False
        else:
            unsafe["syncActorKey"] = "different-actor"
        unsafe_json = json.dumps(unsafe, separators=(",", ":"), ensure_ascii=False).encode()
        unsafe_transfer = {"json": unsafe_json.decode(), "bytes": len(unsafe_json),
                           "digest": hashlib.sha256(unsafe_json).hexdigest(),
                           "actorKey": unsafe.get("syncActorKey", fixture["actorKey"])}
        page.evaluate("""async value=>{await saveVerifiedFlightPackage(value,_inspectPackageRefresh_);
          await _loadOfflinePackageReadiness_(true);}""", unsafe_transfer)
        archived = page.evaluate("readFlightPackageRecoveries().then(records=>records.map(record=>record.value))")
        assert any(record.get("operations") == json.loads(before_queue)["value"] for record in archived), problem
        assert page.evaluate("getOutboxItems().length") == 0
        page.evaluate("""async value=>{await saveVerifiedFlightPackage(value,_inspectPackageRefresh_);
          await _loadOfflinePackageReadiness_(true);}""", transfer)
        assert page.evaluate("JSON.stringify(getOutboxItems())") == json.dumps(json.loads(before_queue)["value"], separators=(",", ":"), ensure_ascii=False)
        before_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    page.evaluate("localStorage.setItem('mba_outbox_v1', '{corrupt')")
    page.evaluate("async value=>saveVerifiedFlightPackage(value,_inspectPackageRefresh_)", transfer)
    assert page.evaluate("readFlightPackageRecoveries().then(records=>records.some(record=>record.value.rawQueue==='{corrupt'))")
    assert page.evaluate("getOutboxItems().length") == 0
    assert page.evaluate("async () => (await readOfflineMissionPackage_()).digest") == transfer["digest"]
    page.evaluate("value => localStorage.setItem('mba_outbox_v1', value)", before_queue)
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    page.evaluate("document.fonts.load('24px \"Material Icons\"')")
    assert page.evaluate("document.fonts.check('24px \"Material Icons\"')")
    assert calls == [], calls
    assert actions == ["flightSyncReady", "exportOfflineMissionPackage"], actions
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("currentTab===1 && window.activeLegFlightId==='ADS26-011-2'")
    assert page.evaluate("_pendingFlightLog_('ADS26-011-1').endTach") == "101.5"
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before_queue
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    page.evaluate("document.fonts.load('24px \"Material Icons\"')")
    assert page.evaluate("document.fonts.check('24px \"Material Icons\"')")
    page.wait_for_function("!document.querySelector('#btnNext').disabled")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===2 && window.currentBriefingMission?.legs?.length===2")
    assert page.evaluate("window.activeLegFlightId") == "ADS26-011-2"
    assert page.evaluate("window.currentBriefingMission.legs[0].logStatus") == "COMPLETE"
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el=>{el.value='35';el.dispatchEvent(new Event('input',{bubbles:true}));});
      briefSetStartupTank_('LM');
      document.querySelector('#brief_startTach').value='101.5';
      window.flightAppConfirm=async()=>true;
      window.tab2LoadAircraftThenAdvance();
    }""")
    page.wait_for_function("currentTab===3 && window.wbData?.flightId==='ADS26-011-2'")
    queue = json.loads(page.evaluate("localStorage.getItem('mba_outbox_v1')"))["value"]
    assert any(item["method"] == "saveMissionToLog" and item["flightLegId"] == "ADS26-011-2" for item in queue)
    assert page.evaluate("_pendingFlightLog_('ADS26-011-2').startTach") == "101.5"
    assert page.evaluate("_packageLegData_('ADS26-011-2').flightLog") is None
    page.evaluate("""() => {for(const [id,seat] of Object.entries(window.wbData.seats)){
      if(seat.passenger){
        document.getElementById('weight-input-'+id).value=String(seat.passenger.weight);window.verifyPassengerWeight(id);
      }
    } switchTab(4);}""")
    page.wait_for_function("currentTab===4 && window.performanceTab4?.calcReference?.perfRows?.length>0")
    page.evaluate("""() => {
      document.querySelector('#perf-runway').value='0';window.onPerfRunwayChange();
      const inputs={'perf-flaps':'0','perf-qnh':'1013','perf-temp':'25','perf-surface-condition':'DRY',
        'perf-wind-direction':'90','perf-wind-speed':'5'};
      for(const [id,value] of Object.entries(inputs))document.getElementById(id).value=value;
      window._selectHumidity('high');window.calculatePerformanceTab4(false);nextTab();
    }""")
    page.wait_for_function("currentTab===5")
    page.evaluate("""() => {document.querySelectorAll('#tab5 .risk-btn[data-level="1"]').forEach(button=>button.click());nextTab();}""")
    page.wait_for_function("currentTab===6")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===7")
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===8 && window.debrief8.flightLegId==='ADS26-011-2'")
    page.evaluate("""() => {
      const inputs={'debr8_endTach':'102.5','debr8_fuelEnd':'40','debr8_brakesReleaseInput':'11:00',
        'debr8_airborne':'11:10','debr8_landed':'12:00','debr8_onBlocks':'12:05',
        'debr8_nightLdgs':'0','debr8_nightHrs':'0','debr8_ifrHrs':'0','debr8_dualRecvd':'0','debr8_dualGiven':'0'};
      for(const [id,value] of Object.entries(inputs)){const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));}
      for(const key of _debr8TimelineKeys_()){window.debr8SyncTimelineField_(key);window.debr8SetTimelineVerified_(key,true);}
      window.debrief8.landingLog=[{timeZ:'12:00',icao:'SBRJ',type:'FULL'}];window.debr8VerifyLandingLog_();
      window.submitDebriefLog();
    }""")
    page.wait_for_function("currentTab===1 && !window.activeLegFlightId")
    both_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    assert {item["flightLegId"] for item in json.loads(both_queue)["value"] if item["method"] == "recordDebriefLog"} == {
        "ADS26-011-1", "ADS26-011-2"}
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("_offlinePackageSnapshot?.state==='complete'")
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == both_queue
    assert page.evaluate("_pendingFlightLog_('ADS26-011-1').endTach") == "101.5"
    assert page.evaluate("_pendingFlightLog_('ADS26-011-2').endTach") == "102.5"
    context.close()
    print("PASS: completed both legs with offline restarts and stale package refresh; both logs and queue preserved")

mixed_script = script.replace("const h=harness(tables);", r"""
tables.DB_Dispatch.slice(1).forEach(row=>row[11]='IN-FLIGHT');
const third=[...tables.DB_Dispatch[2]];third[0]='ADS26-011-3';tables.DB_Dispatch.push(third);
for(const log of [
 {FLIGHT_ID:'ADS26-011-1',DATE:'2026-11-06',PILOT:'Test Pilot',AIRCRAFT:'PT-ONE',FROM:'SBGR',TO:'SBRJ',
  START_TACH:100,ACTUAL_LOAD_JSON:'{}',AIRBORNE:'09:10',LANDED:'10:00'},
 {FLIGHT_ID:'ADS26-011-2',DATE:'2026-11-06',PILOT:'Test Pilot',AIRCRAFT:'PT-ONE',FROM:'SBGR',TO:'SBRJ',
  START_TACH:101,ACTUAL_LOAD_JSON:'{}',BRAKES_RELEASE:'11:00'}
]) tables.LOG_Flights.push(headers.map(header=>log[header.toUpperCase()]??''));
const h=harness(tables);
""")
mixed = json.loads(subprocess.check_output(["node", "-e", mixed_script], cwd=backend, text=True, encoding="utf8"))
assert mixed["pack"]["completeness"]["ready"], mixed["pack"]["completeness"]
mixed_bytes = json.dumps(mixed["pack"], separators=(",", ":"), ensure_ascii=False).encode()
mixed_transfer = {"json": mixed_bytes.decode(), "bytes": len(mixed_bytes),
                  "digest": hashlib.sha256(mixed_bytes).hexdigest(), "actorKey": mixed["actorKey"]}
with tempfile.TemporaryDirectory(prefix="flightapp-mixed-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    context.route("https://script.googleapis.com/**", lambda route: route.abort())
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function'")
    page.evaluate("async value=>{await saveVerifiedFlightPackage(value,_inspectOfflinePackage_);await _loadOfflinePackageReadiness_(true);renderMissionList();}", mixed_transfer)
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null")
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-011").click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled")
    assert "IN-FLIGHT" in page.locator("#row-ADS26-011").text_content()
    page.evaluate("nextTab()")
    page.wait_for_function("currentTab===2 && window.activeLegFlightId==='ADS26-011-2'")
    assert page.evaluate("window.currentBriefingMission.legs.map(l=>l.logStatus)") == ["COMPLETE", "DEPARTED", "PENDING"]
    assert page.evaluate("_packageLegData_('ADS26-011-2').flightLog !== null")
    assert page.evaluate("_packageLegData_('ADS26-011-3').flightLog") is None
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el=>{el.value='30';el.dispatchEvent(new Event('input',{bubbles:true}));});
      briefSetStartupTank_('LM');document.querySelector('#brief_startTach').value='101';
      window.flightAppConfirm=async()=>true;window.tab2LoadAircraftThenAdvance();
    }""")
    page.wait_for_function("currentTab===3 && window.wbData?.flightId==='ADS26-011-2'")
    page.evaluate("switchTab(2);window.briefSetActiveLeg_(2)")
    assert page.evaluate("window.activeLegFlightId") == "ADS26-011-3"
    page.evaluate("""() => {
      document.querySelectorAll('.brief-tank-input').forEach(el=>{el.value='25';el.dispatchEvent(new Event('input',{bubbles:true}));});
      briefSetStartupTank_('LM');document.querySelector('#brief_startTach').value='102';
      window.tab2LoadAircraftThenAdvance();
    }""")
    page.wait_for_function("currentTab===3 && window.wbData?.flightId==='ADS26-011-3'")
    mixed_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    assert {item["flightLegId"] for item in json.loads(mixed_queue)["value"] if item["method"] == "saveMissionToLog"} == {
        "ADS26-011-2", "ADS26-011-3"}
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("currentTab===3 && window.activeLegFlightId==='ADS26-011-3'")
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == mixed_queue
    assert page.evaluate("_pendingFlightLog_('ADS26-011-2').startTach") == "101"
    assert page.evaluate("_pendingFlightLog_('ADS26-011-3').startTach") == "102"
    context.close()
    print("PASS: IN-FLIGHT mission resumes completed, activated and unstarted legs without another download")
