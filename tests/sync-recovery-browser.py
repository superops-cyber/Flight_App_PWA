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
      setOutboxItems([item,{...item,id:'outbox_successor_12345678',status:'pending'}]);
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
    context.close()
    browser.close()

print("PASS: real PWA exports matching canonical fingerprint and verifies a committed receipt without a write")
print("PASS: targeted recovery requires explicit confirmation and advances the successor without replay")
