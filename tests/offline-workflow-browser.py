"""Use the real exporter fixture and existing UI/calculators, with no live Google requests."""
import hashlib
import json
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
tables.DB_Dispatch.slice(1).forEach((row,i)=>{row[0]='ADS26-011-'+(i+1);row[1]='ADS26-011';row[11]='IN-FLIGHT';});
tables.SCHED_Config.push(['DUTY_TOUCH_AND_GO_CONFIRM_KTS','40','Y']);
const multipliers=tables.Performance_Multipliers;
const hi=multipliers[0].indexOf('HUMIDITY'),hf=multipliers[0].indexOf('HUMIDITY_FACTOR');
multipliers[1][hi]='Less than 80%';multipliers[1][hf]=1;
multipliers[2][hi]='More than 80%';multipliers[2][hf]=1.1;
const si=multipliers[0].indexOf('SURFACE');
multipliers.slice(1).forEach(row=>{row[si]='Asphalt';row[0]='';});
tables.DB_Airports.slice(1).forEach(row=>{row[7]='Asfalto';});
const log={FLIGHT_ID:'ADS26-011-1',DATE:'2026-11-06',PILOT:'Test Pilot',ACFT:'PT-ONE',FROM:'SBGR',TO:'SBRJ',
 START_TACH:100,FUEL_START:80,ACTUAL_LOAD_JSON:JSON.stringify({tanks:{LM:40,RM:40},tankKeys:['LM','RM'],activeMain:'LM'})};
tables.LOG_Flights.push(tables.LOG_Flights[0].map(header=>log[header.toUpperCase()]??''));
const h=harness(tables),pack=h.export(7);
const payloads=[60,80,90].flatMap(humidityPct=>['DRY','WET'].map(surfaceCondition=>({
 aircraftType:'C172',weightKg:1250,runwayLengthM:2000,slopePercent:0,elevationFt:100,surface:'Asphalt',
 surfaceCondition,qnhHpa:1013.25,tempC:25,humidityPct,windSpeedKts:5,windType:'HEAD',
 windDirectionDeg:90,runwayHeadingDeg:90,flapSetting:0})));
console.log(JSON.stringify({pack,wb:h.context._initializeWBFromSpreadsheet_(h.ss,'ADS26-011-1'),
 payloads,onlineResults:payloads.map(payload=>h.context.calculatePerformanceRolls(payload))}));
"""
fixture = json.loads(subprocess.check_output(["node", "-e", script], cwd=backend, text=True, encoding="utf8"))
assert fixture["pack"]["completeness"]["ready"], fixture["pack"]["completeness"]
serialized = json.dumps(fixture["pack"], separators=(",", ":"), ensure_ascii=False).encode()
transfer = {"json": serialized.decode(), "bytes": len(serialized), "digest": hashlib.sha256(serialized).hexdigest()}
url = "http://localhost:8000/index.html"

with tempfile.TemporaryDirectory(prefix="flightapp-workflow-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    calls = []
    def deny(route):
        calls.append(route.request.url)
        route.abort()
    context.route("https://script.googleapis.com/**", deny)
    context.route("https://script.google.com/**", deny)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function' && typeof _inspectOfflinePackage_==='function'")
    page.evaluate("async value=>{await saveVerifiedFlightPackage(value,_inspectOfflinePackage_);await _loadOfflinePackageReadiness_(true);renderMissionList();}", transfer)
    assert page.evaluate("_offlinePackageSnapshot.state") == "complete", page.evaluate("_offlinePackageSnapshot")
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-011").wait_for()
    page.locator("#row-ADS26-011").click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled")
    assert "IN-FLIGHT" in page.locator("#row-ADS26-011").text_content()
    page.locator("#btnNext").click()
    page.locator("#brief_startTach").wait_for()
    assert page.evaluate("currentTab") == 2
    assert page.evaluate("window.activeLegFlightId") == "ADS26-011-1"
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
    print("PASS: verified, authorized IN-FLIGHT package opened Briefing and saved aircraft load offline")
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
      if(seat.passenger && seat.passenger.name!==window.wbData.pilot){
        const input=document.getElementById('weight-input-'+id);
        input.value='70';window.verifyPassengerWeight(id);
      }
    }}""")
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
    page.evaluate("""() => {const el=document.querySelector('#debr8_endTach');el.value='101.5';el.dispatchEvent(new Event('input',{bubbles:true}));}""")
    before_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    assert len(json.loads(before_queue)["value"]) >= 3
    assert all(item.get("flightLegId") == "ADS26-011-1" for item in json.loads(before_queue)["value"])
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    page.evaluate("document.fonts.load('24px \"Material Icons\"')")
    assert page.evaluate("document.fonts.check('24px \"Material Icons\"')")
    assert calls == [], calls
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("currentTab===8 && window.activeLegFlightId==='ADS26-011-1'")
    assert page.locator("#debr8_endTach").input_value() == "101.5"
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before_queue
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    page.evaluate("document.fonts.load('24px \"Material Icons\"')")
    assert page.evaluate("document.fonts.check('24px \"Material Icons\"')")
    page.evaluate("switchTab(2)")
    page.wait_for_function("currentTab===2 && window.currentBriefingMission?.legs?.length===2")
    page.evaluate("window.briefSetActiveLeg_(1)")
    assert page.evaluate("window.activeLegFlightId") == "ADS26-011-2"
    future_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    page.evaluate("window.tab2LoadAircraftThenAdvance();switchTab(4)")
    assert page.evaluate("currentTab") == 2
    assert "online activation" in page.locator(".toast").last.text_content().lower()
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == future_queue
    assert page.evaluate("_packageLegData_('ADS26-011-2').flightLog") is None
    context.close()
    print("PASS: all eight tabs, original calculation trace, offline icon font, durable form/leg recovery and byte-identical pending queue")
