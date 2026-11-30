"""Verify the main PWA's OAuth UI with mocked Google authorization/API; never authenticate live."""
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    context = browser.new_context()
    context.add_init_script("""
      window.google = {accounts: {oauth2: {
        initTokenClient(config) { return {requestAccessToken() {
          config.callback({access_token:'mock-token', expires_in:3600});
        }}; },
        hasGrantedAllScopes() { return true; }
      }}};
    """)
    calls = []

    def api(route):
        body = route.request.post_data_json
        assert body["function"] == "pwaOfflineSyncAPI"
        assert body["devMode"] is False
        action, args = body["parameters"]
        calls.append(action)
        assert action in ["flightSyncReady", "getFlightSyncBaseline"]
        result = {"authenticated": True, "protocol": 1, "actorKey": "test-actor", "writesEnabled": False}
        if action == "getFlightSyncBaseline":
            result = {"flightLegId": args[0], "actorKey": "test-actor", "revision": "test-revision"}
        route.fulfill(json={"done": True, "response": {"result": result}})

    context.route("https://script.googleapis.com/**", api)
    context.route("https://script.google.com/**", lambda route: route.abort())
    page = context.new_page()
    page.goto("http://localhost:8000/index.html", wait_until="domcontentloaded")
    page.wait_for_function("typeof window._storeFlightSyncBaseline_ === 'function'")
    page.evaluate("""localStorage.setItem('mba_outbox_v1', JSON.stringify({value:[
      {id:'pending-preserved', method:'saveMissionToLog', flightLegId:'OTHER-LEG',
       revision:'old', args:[{flightLegId:'OTHER-LEG'}], status:'pending',attempts:0}
    ]}))""")
    before = page.evaluate("localStorage.getItem('mba_outbox_v1')")
    assert calls == []
    page.locator("#flight-oauth-authorize").click()
    page.locator("#flight-oauth-authorize").click()
    page.wait_for_function("window.__PWA_FLIGHT_SYNC_READ_READY__ === true")
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    assert page.evaluate("typeof window.google.script?.run") == "undefined"
    page.locator("#flight-oauth-baseline").click()
    page.wait_for_function("localStorage.getItem('mba_flight_sync_baseline_v1:ADS26-011-1') !== null")
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before
    page.locator("#flight-oauth-leg").fill("OTHER-LEG")
    page.locator("#flight-oauth-baseline").click()
    page.wait_for_function("document.querySelector('#flight-oauth-baseline-status').textContent.includes('not stored')")
    assert page.evaluate("localStorage.getItem('mba_flight_sync_baseline_v1:OTHER-LEG')") is None
    page.evaluate("_registerOfflineShell_()")
    page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=20000)
    context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("typeof window._storeFlightSyncBaseline_ === 'function'")
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == before
    assert page.evaluate("window.__PWA_FLIGHT_SYNC_READY__") is False
    print("PASS: OAuth main UI, read-only handshake, per-leg baseline guard, preserved queue and offline shell")
    browser.close()
