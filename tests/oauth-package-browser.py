"""Exercise package transfer in the actual PWA with persistent Edge storage; block all live GAS calls."""
import hashlib
import json
import tempfile

from playwright.sync_api import sync_playwright


URL = "http://localhost:8000/index.html"
PACKAGE = {
    "kind": "flightapp.offline-package", "schemaVersion": 1, "packageId": "fixture-package",
    "completeness": {"ready": False, "eligibleCount": 2, "errors": ["Fixture missing performance references"],
                     "missionResults": []},
    "missions": [],
    "references": {
        "startup": {"aircraft": [
            {"reg": "PR-EIB", "aircraftType": "C206", "techStatus": "SERVICEABLE",
             "currentTach": 410, "nextDue": 450, "hoursToInsp": 40, "openSquawks": []},
            {"reg": "PT-KPS", "aircraftType": "C206", "techStatus": "SERVICEABLE",
             "currentTach": 600, "nextDue": 625, "hoursToInsp": 25, "openSquawks": []}
        ]},
        "envelopes": {"C206": [{"CG_Arm_X": 40, "Weight_Y": 1000}, {"CG_Arm_X": 45, "Weight_Y": 1000},
                               {"CG_Arm_X": 43, "Weight_Y": 1400}]}
    }
}
for mission, reg in [("ADS26-002", "PR-EIB"), ("ADS26-011", "PT-KPS")]:
    fid = mission + "-1"
    PACKAGE["missions"].append({
        "id": mission, "summary": {"id": mission, "acft": reg, "status": "APPROVED", "date": "2026-11-30"},
        "detail": {"id": mission, "acft": reg, "aircraftType": "C206", "status": "APPROVED",
                   "legs": [{"flightLegId": fid, "from": "SBGR", "to": "SBRJ"}]},
        "legs": {fid: {"envelopeRef": "C206", "dispatchStatus": "APPROVED"}}
    })
serialized = json.dumps(PACKAGE, separators=(",", ":"), ensure_ascii=False).encode()
TRANSFER = {"json": serialized.decode(), "bytes": len(serialized), "digest": hashlib.sha256(serialized).hexdigest(),
            "actorKey": "test-actor"}

with tempfile.TemporaryDirectory(prefix="flightapp-package-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    context.add_init_script("""
      window.google = {accounts:{oauth2:{
        initTokenClient(config) { return {requestAccessToken() {config.callback({access_token:'mock-token',expires_in:3600});}}; },
        hasGrantedAllScopes() {return true;}
      }}};
    """)
    mode = "success"
    actions = []

    def api(route):
        body = route.request.post_data_json
        assert body["function"] == "pwaOfflineSyncAPI" and body["devMode"] is False
        action, args = body["parameters"]
        actions.append(action)
        assert action in ["flightSyncReady", "getFlightSyncBaseline", "exportOfflineMissionPackage"]
        if action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1, "actorKey": "test-actor", "writesEnabled": False}
        elif action == "getFlightSyncBaseline":
            if args[0] == "BAD-LEG":
                route.fulfill(json={"done": True, "error": {"message": "Fixture unassigned leg"}})
                return
            result = {"flightLegId": args[0], "actorKey": "test-actor", "revision": "fixture-revision"}
        else:
            assert args == [7]
            if mode == "interrupted":
                route.abort()
                return
            if mode == "unauthorized":
                route.fulfill(status=401, json={"error": {"message": "Unauthorized"}})
                return
            result = dict(TRANSFER)
            if mode == "corrupt":
                result["digest"] = "0" * 64
        route.fulfill(json={"done": True, "response": {"result": result}})

    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof window._storeFlightSyncBaseline_ === 'function'")
    status = page.locator("#offline-package-download-status")
    baseline_status = page.locator("#flight-oauth-baseline-status")
    page.locator("#btn-refresh-offline-cache").click()
    status.get_by_text("Authorize with Google", exact=False).wait_for()
    assert actions == []
    page.locator("#flight-oauth-baseline").click()
    baseline_status.get_by_text("Baseline failed", exact=False).wait_for()
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    page.locator("#flight-oauth-leg").fill("BAD-LEG")
    page.locator("#flight-oauth-baseline").click()
    baseline_status.get_by_text("Fixture unassigned leg", exact=False).wait_for()
    assert page.locator("#flight-oauth-baseline").is_enabled()
    page.locator("#flight-oauth-check").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    page.evaluate("""localStorage.setItem('mba_outbox_v1','{"value":[{"id":"keep-operation","method":"saveMissionToLog","args":[{"flightLegId":"OTHER"}]}]}');
      localStorage.setItem('mba_tab_field_state_v2:keep:OTHER:tab2','keep-draft');""")
    preserved = """JSON.stringify(['mba_outbox_v1','mba_tab_field_state_v2:keep:OTHER:tab2'].map(key=>localStorage.getItem(key)))"""
    before = page.evaluate(preserved)
    page.locator("#btn-refresh-offline-cache").click()
    page.wait_for_function("""/Package downloaded and saved|Refresh failed/.test(
      document.querySelector('#offline-package-download-status').textContent)""")
    assert "Package downloaded and saved" in status.text_content(), status.text_content()
    page.locator("#row-ADS26-002").wait_for()
    page.locator("#row-ADS26-011").wait_for()
    assert "2/2 package legs" in page.locator("#rlabel-cg").text_content()
    assert "Fixture missing performance references" in status.text_content()
    page.locator("#row-ADS26-002").click()
    page.locator("#aircraft-status-area").get_by_text("PR-EIB", exact=False).wait_for()
    assert page.locator("#btnNext").is_disabled()
    assert page.evaluate(preserved) == before
    saved = page.evaluate("readOfflineMissionPackage_().then(JSON.stringify)")
    for mode in ["corrupt", "interrupted", "unauthorized"]:
        page.locator("#btn-refresh-offline-cache").click()
        status.get_by_text("Refresh failed", exact=False).wait_for()
        assert page.evaluate("readOfflineMissionPackage_().then(JSON.stringify)") == saved
        assert page.evaluate(preserved) == before
        assert page.locator("#btn-refresh-offline-cache").is_enabled()
        if mode != "corrupt":
            page.locator("#flight-oauth-authorize").click()
            page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    # Force an actual IndexedDB transaction abort to verify replacement is atomic.
    mode = "success"
    page.evaluate("""() => {window.originalPut=IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put=function(...args){const result=window.originalPut.apply(this,args);this.transaction.abort();return result;};}""")
    page.locator("#btn-refresh-offline-cache").click()
    status.get_by_text("Refresh failed", exact=False).wait_for()
    page.evaluate("() => {IDBObjectStore.prototype.put=window.originalPut;}")
    assert page.evaluate("readOfflineMissionPackage_().then(JSON.stringify)") == saved
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=25000)
    context.close()
    # A new browser process recovers the package offline from the same disposable profile.
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", offline=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.locator("#row-ADS26-002").wait_for()
    page.locator("#btn-refresh-offline-cache").click()
    page.locator("#offline-package-download-status").get_by_text("Stored package loaded", exact=False).wait_for()
    assert page.evaluate("readOfflineMissionPackage_().then(JSON.stringify)") == saved
    assert page.evaluate(preserved) == before
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    context.close()
    print("PASS: package success, integrity/auth/transport/save failures, previous-package and draft preservation, visible baseline errors, offline process restart")
