"""Exercise diagnostic export and receipt recovery with a local PWA and mocked API."""
import base64
import hashlib
import json
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright


operation = {
    "id": "outbox_fixture_12345678", "flightLegId": "ADS26-001-1",
    "method": "saveMissionToLog", "args": [{"flightLegId": "ADS26-001-1",
        "nested": {"z": [2, 1], "a": {"b": 2, "a": 1}}}],
    "queuedAt": "2026-01-01T10:00:00.000Z", "status": "conflict",
    "attempts": 2, "lastError": "Fixture conflict", "revision": "old-revision",
    "actorKey": "fixture-actor", "missionCreationId": "fixture-mission"
}
with tempfile.TemporaryDirectory(prefix="flightapp-sync-browser-") as directory, sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    context = browser.new_context(accept_downloads=True)
    context.route("https://**", lambda route: route.abort())
    page = context.new_page()
    page.goto("http://localhost:8000/index.html", wait_until="domcontentloaded")
    page.wait_for_function("typeof exportSyncDiagnostics === 'function'")
    page.evaluate("""item => {
      localStorage.setItem('mba_outbox_v1', JSON.stringify({value:[item]}));
      window.__PWA_FLIGHT_SYNC_READY__=false;
      window.__PWA_FLIGHT_SYNC_READ_READY__=true;
      window.__PWA_HTTP_TRANSPORT__=async (action,[op]) => {
        if(action!=='reconcileFlightSyncOperation') throw Error('Unexpected request');
        return {status:'persisted',operationId:op.id,flightLegId:op.flightLegId,revision:'committed-revision'};
      };
    }""", operation)
    with page.expect_download() as downloaded:
        page.locator("button[onclick='exportSyncDiagnostics()']").click()
    file = Path(directory) / "report.json"
    downloaded.value.save_as(file)
    report = json.loads(file.read_text(encoding="utf-8"))
    item = report["operations"][0]
    parts = [operation["flightLegId"], operation["method"], operation["args"],
             operation["queuedAt"], operation["missionCreationId"]]
    canonical = json.dumps(parts, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    expected = base64.urlsafe_b64encode(hashlib.sha256(canonical.encode()).digest()).decode().rstrip("=")
    assert item["fingerprint"] == "c1:" + expected
    assert item["status"] == "conflict" and item["attempts"] == 2 and item["error"] == "Fixture conflict"
    assert "args" not in item
    page.locator("button[onclick='reconcileOutboxReceipts()']").click()
    page.wait_for_function("getOutboxItems().length === 0")
    assert page.evaluate("getCacheEnvelope(_flightSyncBaselineKey_('ADS26-001-1')).revision") == "committed-revision"
    targeted = {**operation, "id": "outbox_e3dffe7a-a525-48bd-9c9c-f84a687cc6b5",
                "flightLegId": "ADS26-003-2", "args": [{"flightLegId": "ADS26-003-2"}]}
    page.evaluate("""item => {
      setOutboxItems([item,{...item,id:'outbox_successor_12345678',status:'pending',attempts:0}]);
      window.__PWA_FLIGHT_SYNC_READY__=true;
      window.recoveryCalls=[];
      window.__PWA_HTTP_TRANSPORT__=async (action,[request]) => {
        if(action!=='recoverLegacyBriefingReceipt') throw Error('Must not replay');
        window.recoveryCalls.push(request.authorized===true);
        return request.authorized ? {status:'persisted',operationId:request.operation.id,
          flightLegId:request.operation.flightLegId,revision:'verified-current',
          recovery:'verified-development-briefing'} : {status:'verified',
          operationId:request.operation.id,flightLegId:request.operation.flightLegId,
          revision:'verified-current',evidence:'fixture-evidence'};
      };
      window.flightAppConfirm=async()=>false;
    }""", targeted)
    page.evaluate("recoverLegacyBriefingReceipt()")
    assert page.evaluate("getOutboxItems().length") == 2
    assert page.evaluate("window.recoveryCalls") == [False]
    page.evaluate("window.flightAppConfirm=async()=>true;recoverLegacyBriefingReceipt()")
    assert page.evaluate("getOutboxItems().length") == 1
    assert page.evaluate("getOutboxItems()[0].revision") == "verified-current"
    assert page.evaluate("window.recoveryCalls") == [False, False, True]
    assert page.evaluate("_syncReadinessMessage_()").startswith("Authenticated live synchronization is enabled")
    page.evaluate("""() => {
      window.effectCalls=[];
      window.__PWA_HTTP_TRANSPORT__=async (action,args) => {
        window.effectCalls.push([action,args]);
        if(action==='getFlightSyncReview') return [{operationId:'fixture-debrief-effect',
          flightLegId:'ADS26-003-2',method:'recordDebriefLog',effects:{version:1,
          items:[{key:'maintenance_discrepancies',status:'failed',detail:'Fixture audit missing'},
            {key:'external_notifications',status:'review_required'}]}}];
        if(action!=='reconcileFlightSyncEffects') throw Error('Must not replay a flight or notification');
        return args[0].authorized ? {status:'completed',operationId:args[0].operationId}
          : {status:'verified',operationId:args[0].operationId,evidence:'fixture-effect-evidence'};
      };
      window.flightAppConfirm=async()=>false;
    }""")
    queue_before = page.evaluate("JSON.stringify(getOutboxItems())")
    page.locator("button[onclick='reconcileDeferredEffects()']").click()
    assert page.evaluate("window.effectCalls") == []
    page.evaluate("window.flightAppConfirm=async()=>true;reconcileDeferredEffects()")
    assert page.evaluate("[...new Set(window.effectCalls.map(call=>call[0]))]") == [
        "getFlightSyncReview", "reconcileFlightSyncEffects"]
    authorized = page.evaluate("window.effectCalls.filter(call=>call[0]==='reconcileFlightSyncEffects')")
    assert len(authorized) == 2 and authorized[1][1][0]["authorized"] is True
    assert authorized[1][1][0]["evidence"] == "fixture-effect-evidence"
    assert page.evaluate("JSON.stringify(getOutboxItems())") == queue_before
    assert "maintenance_discrepancies: failed" in page.locator("#flight-sync-review").inner_text()
    page.evaluate("""async () => {
      setOutboxItems([]);
      window.__PWA_OAUTH_ACTOR_KEY__=()=> 'fixture-actor';
      window.fuelReplay=[];
      window.__PWA_HTTP_TRANSPORT__=async(action,[op])=>{
        if(action==='getFlightSyncReview') return [];
        if(action!=='applyFlightSyncOperation'||op.method!=='logFuelChange') throw Error('Unexpected operation');
        window.fuelReplay.push(op);
        return {status:'persisted',operationId:op.id,flightLegId:'',revision:'fuel:'+op.id};
      };
      enqueueOutboxAction({method:'logFuelChange',args:['SBTEST',-25,'PT-TEST','Test Pilot']});
      await processOutboxQueue();
    }""")
    assert page.evaluate("getOutboxItems().length") == 0
    assert page.evaluate("window.fuelReplay.length") == 1
    assert page.evaluate("window.fuelReplay[0].flightLegId") == ""
    assert page.evaluate("window.fuelReplay[0].actorKey") == "fixture-actor"
    context.close()
    browser.close()

print("PASS: real PWA exports matching canonical fingerprint and verifies a committed receipt without a write")
print("PASS: targeted recovery requires explicit confirmation and advances the successor without replay")
print("PASS: database effect reconciliation requires authorization and leaves the flight queue untouched")
print("PASS: standalone fuel synchronizes through the real PWA queue without a flight baseline")
