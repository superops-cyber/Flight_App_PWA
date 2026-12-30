"""Verify authoritative post-sync aircraft refresh through the real package reader and browser storage."""
import ast
import hashlib
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright


root = Path(__file__).resolve().parent.parent
tree = ast.parse((root / "tests" / "offline-workflow-browser.py").read_text(encoding="utf8"))
export_script = next(ast.literal_eval(node.value) for node in tree.body
                     if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "script"
                                                             for target in node.targets))
fixture = json.loads(subprocess.check_output(["node", "-e", export_script],
                    cwd=root.parent / "Flight_App_Offline_Integration", text=True, encoding="utf8"))
original = fixture["pack"]
fresh = json.loads(json.dumps(original))
for aircraft in fresh["references"]["startup"]["aircraft"]:
    aircraft["currentTach"] = 111
    aircraft["hoursToInsp"] = 89
    aircraft["openSquawks"] = json.dumps([{"status": "OPEN", "description": "Fixture inspection required"}])
for aircraft in fresh["references"]["aircraftRecords"].values():
    aircraft["CURRENT_TACH"] = 111
    aircraft["HOURS_TO_INSPECTION"] = 89
    aircraft["OPEN_SQUAWKS"] = json.dumps([{"status": "OPEN", "description": "Fixture inspection required"}])


def signed(package):
    text = json.dumps(package, ensure_ascii=False, separators=(",", ":"))
    return {"json": text, "bytes": len(text.encode()), "digest": hashlib.sha256(text.encode()).hexdigest(),
            "actorKey": fixture["actorKey"]}


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    context = browser.new_context()
    context.route("https://**", lambda route: route.abort())
    page = context.new_page()
    page.goto("http://localhost:8000/index.html", wait_until="domcontentloaded")
    page.wait_for_function("typeof _refreshAircraftAfterSync_==='function' && typeof saveVerifiedFlightPackage==='function'")
    page.evaluate("""async transfer => {
      window.__PWA_OAUTH_ACTOR_KEY__=()=>transfer.actorKey;
      await saveVerifiedFlightPackage(transfer,_inspectPackageRefresh_);
      await _loadOfflinePackageReadiness_(true);
      window.__PWA_FLIGHT_SYNC_READY__=true;
      window.__PWA_FLIGHT_SYNC_READ_READY__=true;
      localStorage.setItem('mba_cache_wb_ADS26-011-1',JSON.stringify({payload:{flightId:'ADS26-011-1',
        aircraft:'PT-ONE',seats:{'Pilot Seat':{passenger:{name:'Test Pilot',actualWeight:85}}}}}));
      localStorage.setItem('map-tile-sentinel','preserve-map');
      enqueueOutboxAction({method:'recordDebriefLog',args:[{flightLegId:'ADS26-011-1',endTach:111}]});
      const unrelated={...getOutboxItems()[0],id:'outbox_unrelated_fixture',flightLegId:'ADS26-011-2',
        args:[{flightLegId:'ADS26-011-2',endTach:105}],status:'conflict',lastError:'Preserve pending next-leg conflict'};
      setOutboxItems([...getOutboxItems(),unrelated]);
    }""", signed(original))
    before_draft = page.evaluate("localStorage.getItem('mba_cache_wb_ADS26-011-1')")
    before_conflict = page.evaluate("JSON.stringify(getOutboxItems().find(item=>item.id==='outbox_unrelated_fixture'))")
    page.evaluate("""transfer => {
      window.fixtureRefreshCalls=[];
      window.__PWA_HTTP_TRANSPORT__=async(action,args)=>{
        window.fixtureRefreshCalls.push(action);
        if(action==='getFlightSyncReview')return [];
        if(action==='exportOfflineMissionPackage')return transfer;
        if(action==='applyFlightSyncOperation'){
          const op=args[0];return {status:'persisted',operationId:op.id,flightLegId:op.flightLegId,
            revision:'fixture-committed-revision',effects:{version:1,items:[{key:'aircraft_tach',status:'completed'}]}};
        }
        throw Error('Unexpected request: '+action);
      };
    }""", signed(fresh))
    page.evaluate("processOutboxQueue()")
    assert page.evaluate("getOutboxItems().length") == 1, page.evaluate("({queue:getOutboxItems(),calls:window.fixtureRefreshCalls,busy:outboxSyncInProgress})")
    assert page.evaluate("window.fixtureRefreshCalls.includes('exportOfflineMissionPackage')")
    assert page.evaluate("appData.aircraft.find(a=>a.reg==='PT-ONE').currentTach") == 111
    assert "Fixture inspection required" in page.evaluate("appData.aircraft.find(a=>a.reg==='PT-ONE').openSquawks")
    assert page.evaluate("localStorage.getItem('mba_cache_wb_ADS26-011-1')") == before_draft
    assert page.evaluate("JSON.stringify(getOutboxItems()[0])") == before_conflict
    assert page.evaluate("localStorage.getItem('map-tile-sentinel')") == "preserve-map"
    assert page.evaluate("cacheGet('mba_aircraft_refresh_required_v1').length") == 0
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("_offlinePackageSnapshot?.state==='complete'")
    assert page.evaluate("appData.aircraft.find(a=>a.reg==='PT-ONE').currentTach") == 111
    assert page.evaluate("localStorage.getItem('mba_cache_wb_ADS26-011-1')") == before_draft
    assert page.evaluate("getOutboxItems()[0].id") == "outbox_unrelated_fixture"
    context.close()
    browser.close()

print("PASS: acknowledged debrief triggers integrity-verified authoritative aircraft refresh")
print("PASS: maintenance/tach survive refresh offline; active W&B draft, conflicting queue and map data remain untouched")
