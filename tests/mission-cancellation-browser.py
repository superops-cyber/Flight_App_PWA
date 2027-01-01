"""Authoritative dispatch refresh: cancelled-mission purge, window distinction, flight-record
preservation and reused-ID cache replacement, using real exporter fixtures and the actual UI."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright


backend = Path(os.environ.get("FLIGHT_APP_BACKEND", Path(__file__).resolve().parents[2] / "Flight_App_Offline_Integration"))
script = r"""
const fs=require('fs'),path=require('path');
const file=path.join(process.cwd(),'scripts','test-offline-package.js');
const prefix=fs.readFileSync(file,'utf8').split(/\ntest\(/)[0];
const {fixture,harness}=new Function('require','__dirname',prefix+'\nreturn {fixture,harness};')(require,path.dirname(file));
const tables=fixture(1); // ADS26-001 with legs ADS26-001-01 and ADS26-001-02
tables.SCHED_Config.push(['DUTY_TOUCH_AND_GO_CONFIRM_KTS','40','Y']);
const headers=tables.LOG_Flights[0];
[[3,'AIRCRAFT'],[6,'DISTANCE_NM'],[13,'OIL_ADDED'],[14,'BATTERY_VOLTS'],[20,'NUMBER_LDGS']].forEach(([i,v])=>headers[i]=v);
headers.push('NUMBER_TOUCH_AND_GOS');
const h=harness(tables);
tables.DB_Dispatch.slice(1).forEach(row=>{row[9]=JSON.stringify({...JSON.parse(row[9]),missionCreationId:'11111111-1111-4111-8111-111111111111'});});
const ss={getSheetByName:n=>h.ss.getSheetByName(n),getSpreadsheetTimeZone:()=>h.ss.getSpreadsheetTimeZone(),getId:()=>'fixture'};
h.context.SpreadsheetApp.openById=()=>ss;
h.context.PropertiesService={getScriptProperties:()=>({getProperty:key=>key==='OFFLINE_SYNC_DEV_SPREADSHEET_ID'?'fixture':'0'})};
h.context.Utilities.newBlob=text=>({getBytes:()=>Buffer.from(text,'utf8')});
for(const name of ['Backend_OfflineSync.js','Backend_OfflineSyncAPI.js'])require('vm').runInContext(fs.readFileSync(name,'utf8'),h.context);
const mission1=tables.DB_Dispatch.slice(1).map(row=>row.slice());
const renumber=(row,mission)=>{const r=row.slice();r[0]=mission+r[0].slice('ADS26-001'.length);r[1]=mission;return r;};
const mission2=mission1.map(row=>renumber(row,'ADS26-002'));
const setDispatch=rows=>{tables.DB_Dispatch.length=1;rows.forEach(r=>tables.DB_Dispatch.push(r));};
const exportPack=()=>h.context.pwaOfflineSyncAPI('exportOfflineMissionPackage',[7]);
const p1=exportPack();                         // ADS26-001 scheduled and downloadable
setDispatch([]);
const p0=exportPack();                         // all scheduled missions cancelled
setDispatch(mission2);
const p2=exportPack();                         // ADS26-001 cancelled: gone from dispatch entirely
const farMission1=mission1.map(row=>{const r=row.slice();r[2]='2026-12-25';return r;});
setDispatch(farMission1.concat(mission2));
const p2b=exportPack();                        // ADS26-001 still scheduled but outside the window
const editedMission1=mission1.map(row=>{const r=row.slice();r[2]='2026-11-07';return r;});
setDispatch(editedMission1.concat(mission2));
const p3=exportPack();                         // ADS26-001 ID present again with changed source data
setDispatch(editedMission1.map(row=>{const r=row.slice();r[9]=JSON.stringify({...JSON.parse(r[9]),missionCreationId:'22222222-2222-4222-8222-222222222222'});return r;}).concat(mission2));
const p4=exportPack();                         // immediate cancellation + replacement, without an intermediate refresh
console.log(JSON.stringify({p0,p1,p2,p2b,p3,p4}));
"""
packs = json.loads(subprocess.check_output(["node", "-e", script], cwd=backend, text=True, encoding="utf8"))
incomplete = json.loads(packs["p1"]["json"])
incomplete["completeness"]["ready"] = False
incomplete_json = json.dumps(incomplete, separators=(",", ":"), ensure_ascii=False).encode()
incomplete_transfer = {"json": incomplete_json.decode(), "bytes": len(incomplete_json),
                       "digest": hashlib.sha256(incomplete_json).hexdigest(), "actorKey": packs["p1"]["actorKey"]}
unconfirmed = json.loads(packs["p2"]["json"])
unconfirmed["dispatchInventoryAuthoritative"] = False
unconfirmed_json = json.dumps(unconfirmed, separators=(",", ":"), ensure_ascii=False).encode()
unconfirmed_transfer = {"json": unconfirmed_json.decode(), "bytes": len(unconfirmed_json),
                        "digest": hashlib.sha256(unconfirmed_json).hexdigest(), "actorKey": packs["p2"]["actorKey"]}
legacy = json.loads(packs["p1"]["json"])
legacy.pop("dispatchMissionIdentities")
legacy.pop("dispatchInventoryAuthoritative")
for entry in legacy["missions"]:
    entry.pop("missionCreationId")
    for leg in entry["legs"].values():
        leg.pop("missionCreationId")
legacy_json = json.dumps(legacy, separators=(",", ":"), ensure_ascii=False).encode()
legacy_transfer = {"json": legacy_json.decode(), "bytes": len(legacy_json),
                   "digest": hashlib.sha256(legacy_json).hexdigest(), "actorKey": packs["p1"]["actorKey"]}
for name in ["p0", "p1", "p2", "p2b", "p3", "p4"]:
    pack = json.loads(packs[name]["json"])
    assert pack["completeness"]["ready"], (name, pack["completeness"])
    assert isinstance(pack.get("dispatchMissionIds"), list), name
assert "ADS26-001" not in json.loads(packs["p2"]["json"])["dispatchMissionIds"]
assert "ADS26-001" in json.loads(packs["p2b"]["json"])["dispatchMissionIds"]
assert not any(m["summary"]["id"] == "ADS26-001" for m in json.loads(packs["p2b"]["json"])["missions"])
url = "http://localhost:8000/index.html"
GIS_MOCK = """window.google={accounts:{oauth2:{
  initTokenClient(config){return {requestAccessToken(){config.callback({access_token:'fixture-token',expires_in:3600});}};},
  hasGrantedAllScopes(){return true;}
}}};"""
PRELIM_KEYS = """JSON.stringify({
  cache: localStorage.getItem('mba_cache_mission_ADS26-001'),
  draft: Object.keys(localStorage).filter(k=>k.startsWith('mba_tab_field_state_v2:ADS26-001:')).length,
  baseline: localStorage.getItem('mba_flight_sync_baseline_v1:ADS26-001-01'),
  active: localStorage.getItem('mba_active_flight_v1'),
  queue: JSON.parse(localStorage.getItem('mba_outbox_v1')||'{"value":[]}').value.length
})"""


def launch(pw, profile, offline=False):
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=offline)
    context.add_init_script(GIS_MOCK)
    state = {"transfer": None}

    def api(route):
        body = route.request.post_data_json
        assert body["function"] == "pwaOfflineSyncAPI" and body["devMode"] is False
        action, args = body["parameters"]
        if action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1, "actorKey": packs["p1"]["actorKey"], "writesEnabled": False}
        elif action == "getFlightSyncBaseline":
            result = {"flightLegId": args[0], "actorKey": packs["p1"]["actorKey"], "revision": "fixture-baseline"}
        else:
            assert action == "exportOfflineMissionPackage", action
            result = state["transfer"]
        route.fulfill(json={"done": True, "response": {"result": result}})

    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    return context, page, state


def authorize_and_refresh(page):
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    page.locator("#btn-refresh-offline-cache").click()
    page.wait_for_function("""/Package downloaded and saved|Refresh failed/.test(
      document.querySelector('#offline-package-download-status').textContent)""")
    return page.locator("#offline-package-download-status").text_content()


def activate_leg_offline(page, start_tach):
    page.locator("#row-ADS26-001").click()
    page.wait_for_function("!document.querySelector('#btnNext').disabled")
    page.locator("#btnNext").click()
    page.locator("#brief_startTach").wait_for()
    page.evaluate("""value => {
      document.querySelectorAll('.brief-tank-input').forEach(el=>{el.value='40';el.dispatchEvent(new Event('input',{bubbles:true}));});
      briefSetStartupTank_('LM');
      const tach=document.querySelector('#brief_startTach');
      tach.value=value;tach.dispatchEvent(new Event('input',{bubbles:true}));
      window.flightAppConfirm=async()=>true;
      window.tab2LoadAircraftThenAdvance();
    }""", start_tach)
    page.wait_for_function("currentTab===3 && window.wbData?.flightId==='ADS26-001-01'")

def recoveries(page):
    return page.evaluate("readFlightPackageRecoveries().then(records=>records.map(record=>record.value))")


with tempfile.TemporaryDirectory(prefix="flightapp-cancel-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function'")
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status, status
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-001").wait_for()
    activate_leg_offline(page, "100.5")
    page.evaluate("""() => localStorage.setItem('mba_flight_sync_baseline_v1:ADS26-001-01',
      JSON.stringify({flightLegId:'ADS26-001-01',revision:'fixture-revision',actorKey:'fixture-actor'}))""")
    page.evaluate("switchTab(1)")
    before = json.loads(page.evaluate(PRELIM_KEYS))
    assert before["queue"] >= 1 and before["draft"] >= 1 and before["active"] and before["cache"], before

    # 1. Outside the window: successful download, with the original pending work archived separately.
    context.set_offline(False)
    state["transfer"] = packs["p2b"]
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status and "retained separately" in status, status
    after = json.loads(page.evaluate(PRELIM_KEYS))
    assert after == {"cache": None, "draft": 0, "baseline": None, "active": None, "queue": 0}, after
    archived = recoveries(page)
    assert len(archived) == 1 and len(archived[0]["operations"]) == before["queue"], archived
    assert archived[0]["localState"]["mba_cache_mission_ADS26-001"] == before["cache"]
    assert archived[0]["entry"]["detail"]["id"] == "ADS26-001" and archived[0]["references"]
    page.locator("#row-ADS26-002").wait_for()
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-002").wait_for()
    assert recoveries(page) == archived
    context.set_offline(False)
    state["transfer"] = unconfirmed_transfer
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    assert recoveries(page) == archived  # a source-changing export cannot confirm cancellation
    state["transfer"] = incomplete_transfer
    for _ in range(2):
        assert "Package downloaded and saved" in authorize_and_refresh(page)
        assert recoveries(page) == archived
    state["transfer"] = packs["p1"]
    status = authorize_and_refresh(page)
    assert "Saved pending work restored" in status, status
    restored = json.loads(page.evaluate(PRELIM_KEYS))
    assert {k: v for k, v in restored.items() if k != "active"} == {k: v for k, v in before.items() if k != "active"}
    assert recoveries(page) == []
    print("PASS: excluded pending work survives restart and repeated incomplete downloads, and restores automatically on return")

    # 2. A normal edit changes sourceRevision, not mission creation; pilot inputs must survive.
    page.evaluate("""() => {
      localStorage.setItem('mba_cache_tab2_fuel_leg_ADS26-001-01','{"LM":31,"RM":42}');
      localStorage.setItem('mba_cache_tab2_leg_inputs_ADS26-001','{"saved":"leg-inputs"}');
      localStorage.setItem('mba_cache_wb_ADS26-001-01','{"saved":"wb"}');
    }""")
    before_edit = page.evaluate("JSON.stringify(Object.fromEntries(Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001').map(k=>[k,localStorage.getItem(k)])))")
    before_queue = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    state["transfer"] = packs["p3"]
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status, status
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before_queue
    assert page.evaluate("JSON.stringify(Object.fromEntries(Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001').map(k=>[k,localStorage.getItem(k)])))") == before_edit
    page.evaluate("setOutboxItems([]);localStorage.removeItem(ACTIVE_FLIGHT_KEY);activeMission=null")
    state["transfer"] = packs["p1"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    assert page.evaluate("getOutboxItems().length") == 0
    assert page.evaluate("JSON.stringify(Object.fromEntries(Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001').map(k=>[k,localStorage.getItem(k)])))") == before_edit
    page.evaluate("raw=>localStorage.setItem('mba_outbox_v1',raw)", before_queue)
    print("PASS: ordinary Dispatch edits preserve draft, fuel, W&B, baseline and original pending operations")

    # 3. Immediate ID reuse without an intermediate cancellation refresh.
    state["transfer"] = packs["p4"]
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status, status
    assert "Cancelled missions removed from this device: ADS26-001" in status, status
    after = json.loads(page.evaluate(PRELIM_KEYS))
    assert after == {"cache": None, "draft": 0, "baseline": None, "active": None, "queue": 0}, after
    assert page.evaluate("activeMission") is None
    assert page.evaluate("currentTab") == 1
    page.locator("#row-ADS26-002").wait_for()
    assert page.evaluate("Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001')") == []
    assert recoveries(page) == []
    page.locator("#row-ADS26-001").wait_for()
    print("PASS: immediate ID reuse deletes preliminary cache, fuel, W&B, drafts and operations without an intermediate refresh")
    context.set_offline(True)
    activate_leg_offline(page, "105.5")
    assert page.evaluate("getOutboxItems().every(item=>item.missionCreationId==='22222222-2222-4222-8222-222222222222')") is True
    page.evaluate("switchTab(1)")
    context.set_offline(False)
    state["transfer"] = packs["p2"]
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status
    assert json.loads(page.evaluate(PRELIM_KEYS)) == {"cache": None, "draft": 0, "baseline": None, "active": None, "queue": 0}
    assert recoveries(page) == []
    print("PASS: confirmed cancellation purges all preliminary data for the replacement")
    context.close()

    # 4. The purge persists across an offline restart.
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.locator("#row-ADS26-002").wait_for()
    assert json.loads(page.evaluate(PRELIM_KEYS))["queue"] == 0
    assert page.evaluate("localStorage.getItem('mba_active_flight_v1')") is None
    context.close()
    print("PASS: cancellation purge survives an offline restart")

with tempfile.TemporaryDirectory(prefix="flightapp-cancel-flown-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function'")
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status, status
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-001").wait_for()
    activate_leg_offline(page, "100.5")
    # Actual flight evidence: brakes release queued offline for the activated leg.
    page.evaluate("""() => runOrQueueServerAction({method:'releaseBrakes', label:'Brakes release',
      args:[{flightLegId:'ADS26-001-01', missionId:'ADS26-001', riskTotal:5}]})""")
    page.evaluate("switchTab(1)")
    before = json.loads(page.evaluate(PRELIM_KEYS))
    assert before["queue"] >= 2, before
    context.set_offline(False)
    state["transfer"] = packs["p2"]
    status = authorize_and_refresh(page)
    assert "Package downloaded and saved" in status, status
    assert "local flight records were preserved for review: ADS26-001" in status, status
    after = json.loads(page.evaluate(PRELIM_KEYS))
    assert after["queue"] == 0 and after["draft"] == 0 and after["cache"] is None, after
    archived = recoveries(page)
    assert len(archived) == 1 and archived[0]["actualFlight"] is True
    assert len(archived[0]["operations"]) == before["queue"]
    assert archived[0]["localState"]["mba_cache_mission_ADS26-001"] == before["cache"]
    page.locator("#row-ADS26-002").wait_for()
    # A replacement using the same readable ID must not inherit flown records either.
    state["transfer"] = packs["p4"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    assert recoveries(page) == archived
    assert page.evaluate("getOutboxItems().length") == 0
    assert page.evaluate("localStorage.getItem('mba_cache_mission_ADS26-001')") is None
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-001").wait_for()
    assert recoveries(page) == archived
    context.close()
    print("PASS: actual flight data is durably preserved separately and cannot attach to a replacement mission")

with tempfile.TemporaryDirectory(prefix="flightapp-refresh-journal-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function'")
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-001").wait_for()
    activate_leg_offline(page, "100.5")
    page.evaluate("switchTab(1)")
    before = json.loads(page.evaluate(PRELIM_KEYS))
    # A failed durable save must not clean up local state or replace the previous package.
    failure = page.evaluate("""async transfer => {
      const original = window.openFlightPackageDatabase;
      window.openFlightPackageDatabase = async () => {
        const db = await original();
        return {transaction(store,mode) {
          if (mode === 'readwrite') throw Error('fixture storage failure');
          return db.transaction(store,mode);
        }, close:()=>db.close()};
      };
      try { await saveVerifiedFlightPackage(transfer,_inspectPackageRefresh_); return ''; }
      catch(error) { return error.message; }
      finally { window.openFlightPackageDatabase = original; }
    }""", packs["p2b"])
    assert "fixture storage failure" in failure, failure
    assert json.loads(page.evaluate(PRELIM_KEYS)) == before
    assert recoveries(page) == []
    assert page.evaluate("readOfflineMissionPackage_().then(record=>record.digest)") == packs["p1"]["digest"]
    # Crash after the package/recovery/journal transaction commits, before LocalStorage cleanup.
    failure = page.evaluate("""async transfer => {
      window.completeFlightPackageReconciliation = async () => { throw Error('fixture interruption'); };
      try { await saveVerifiedFlightPackage(transfer,_inspectPackageRefresh_); return ''; }
      catch(error) { return error.message; }
    }""", packs["p2b"])
    assert "were saved" in failure and "fixture interruption" in failure
    assert json.loads(page.evaluate(PRELIM_KEYS)) == before
    assert len(recoveries(page)[0]["operations"]) == before["queue"]
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.locator("#row-ADS26-002").wait_for()
    assert json.loads(page.evaluate(PRELIM_KEYS)) == {"cache": None, "draft": 0, "baseline": None, "active": None, "queue": 0}
    assert len(recoveries(page)[0]["operations"]) == before["queue"]
    context.close()
    print("PASS: failed storage preserves the previous package; interrupted cleanup completes safely on offline restart")

with tempfile.TemporaryDirectory(prefix="flightapp-operational-records-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    page.wait_for_function("typeof window.saveVerifiedFlightPackage==='function'")
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    page.evaluate("""() => {
      const entry = _offlinePackageSnapshot.pack.missions[0];
      cacheSet(missionCacheKey('ADS26-001'), {...entry.detail,
        actualFuelLogs:[{flightLegId:'ADS26-001-01',changeQty:20,verified:'YES'}]});
      localStorage.setItem('mba_tab_field_state_v2:ADS26-001:ADS26-001-01:tab2','{"extra":{"tanks":{"LM":"35"}}}');
      localStorage.setItem('mba_lesson_eval_ADS26-001_TEST','{"result":"operational-training-record"}');
      runOrQueueServerAction({method:'saveMissionToLog',args:[{flightLegId:'ADS26-001-01',startTach:100.5}]});
    }""")
    state["transfer"] = packs["p2b"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    archived = recoveries(page)
    assert archived[0]["actualFlight"] is False
    assert archived[0]["localState"]["mba_cache_mission_ADS26-001"] and archived[0]["operations"]
    state["transfer"] = packs["p2"]
    status = authorize_and_refresh(page)
    assert "preliminary flight data deleted" in status, status
    archived = recoveries(page)
    assert len(archived) == 1 and archived[0]["independent"] is True
    assert archived[0]["operations"] == [] and not archived[0].get("entry")
    assert list(archived[0]["localState"]) == ["mba_lesson_eval_ADS26-001_TEST"]
    assert archived[0]["operationalRecords"]["actualFuelLogs"][0]["changeQty"] == 20
    state["transfer"] = packs["p4"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    assert recoveries(page) == archived
    assert page.evaluate("Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001')") == []
    state["transfer"] = legacy_transfer
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    page.evaluate("""() => {
      cacheSet(missionCacheKey('ADS26-001'),_offlinePackageSnapshot.pack.missions[0].detail);
      runOrQueueServerAction({method:'saveMissionToLog',args:[{flightLegId:'ADS26-001-01',startTach:100.5}]});
    }""")
    assert page.evaluate("getOutboxItems().length") == 1
    assert page.evaluate("getOutboxItems()[0].missionCreationId") == ""
    state["transfer"] = packs["p4"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    assert page.evaluate("getOutboxItems().length") == 0
    assert page.evaluate("Object.keys(localStorage).filter(k=>_missionLocalKey_(k)==='ADS26-001')") == []
    context.close()
    print("PASS: independent fuel/training records survive cancellation while preliminary drafts and operations are deleted")
    print("PASS: legacy package data cannot attach to a newly UUID-marked replacement")

with tempfile.TemporaryDirectory(prefix="flightapp-prelim-zero-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    page.evaluate("""() => {
      const entry = _offlinePackageSnapshot.pack.missions[0];
      cacheSet(missionCacheKey('ADS26-001'), {...entry.detail,
        actualFuelLogs:[{flightLegId:'ADS26-001-01',changeQty:20,verified:'YES'}]});
      localStorage.setItem('mba_lesson_eval_ADS26-001_TEST','{"result":"training-record"}');
      runOrQueueServerAction({method:'saveMissionToLog',args:[{flightLegId:'ADS26-001-01',startTach:100.5}]});
      runOrQueueServerAction({method:'saveMissionToLog',args:[{flightLegId:'OFL261231-12345-01',startTach:101}]});
    }""")
    state["transfer"] = packs["p0"]
    status = authorize_and_refresh(page)
    assert "preliminary flight data deleted" in status, status
    archived = recoveries(page)
    assert len(archived) == 1 and archived[0]["independent"] is True
    assert archived[0]["operationalRecords"]["actualFuelLogs"][0]["changeQty"] == 20
    assert archived[0]["localState"]["mba_lesson_eval_ADS26-001_TEST"]
    assert page.evaluate("getOutboxItems().map(item => item.args[0].flightLegId)") == ["OFL261231-12345-01"]
    context.close()
    print("PASS: zero missions reconcile preliminary cancellation without deleting unrelated work")

with tempfile.TemporaryDirectory(prefix="flightapp-cancel-zero-") as profile, sync_playwright() as pw:
    context, page, state = launch(pw, profile)
    state["transfer"] = packs["p1"]
    assert "Package downloaded and saved" in authorize_and_refresh(page)
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.locator("#row-ADS26-001").wait_for()
    activate_leg_offline(page, "100.5")
    page.evaluate("""() => runOrQueueServerAction({method:'releaseBrakes', label:'Brakes release',
      args:[{flightLegId:'ADS26-001-01', missionId:'ADS26-001', riskTotal:5}]})""")
    page.evaluate("switchTab(1)")
    before = json.loads(page.evaluate(PRELIM_KEYS))
    context.set_offline(False)
    state["transfer"] = packs["p0"]
    status = authorize_and_refresh(page)
    assert "local flight records were preserved for review: ADS26-001" in status, status
    archived = recoveries(page)
    assert len(archived) == 1 and archived[0]["actualFlight"] is True
    assert len(archived[0]["operations"]) == before["queue"]
    assert archived[0]["localState"]["mba_cache_mission_ADS26-001"] == before["cache"]
    context.set_offline(True)
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("_offlinePackageSnapshot && _offlinePackageSnapshot.referenceReady")
    assert recoveries(page) == archived
    context.close()
    print("PASS: cancellation with zero missions preserves actual flight records through offline restart")
