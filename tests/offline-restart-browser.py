r"""Local-only browser smoke test: python tests\offline-restart-browser.py."""

from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


URL = "http://localhost:8000/index.html"

with TemporaryDirectory(prefix="flightapp-restart-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    context.route("**/macros/s/**", lambda route: route.abort())
    page = context.new_page()
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("navigator.serviceWorker.controller && window.M")
    page.evaluate("""() => {
      const put = (key, value) => localStorage.setItem(key, JSON.stringify({savedAt: Date.now(), value}));
      const id = 'TEST27-001';
      const legs = [
        {flightLegId: 'TEST-01', from: 'SBGR', to: 'SBRJ'},
        {flightLegId: 'TEST-02', from: 'SBRJ', to: 'SBGR'}
      ];
      const mission = {id, acft: 'FIXTURE', status: 'APPROVED', legs};
      put('mba_cache_mission_' + id, mission);
      put('mba_cache_scheduled_missions_v1', [mission]);
      put('mba_cache_dropdown_data_v1', {
        aircraft: [{reg: 'FIXTURE', techStatus: 'SERVICEABLE'}],
        airports: [{icao: 'SBGR'}], pilots: [{name: 'Fixture Pilot'}],
        waypoints: [{fix: 'FIXTURE'}], routes: [{from: 'SBGR', to: 'SBRJ'}]
      });
      // Geometry for exercising the cache reader only; not aircraft data.
      put('mba_cache_envelope_FIXTURE', {envelopeData: [{x: 1, y: 1}, {x: 1, y: 2}, {x: 2, y: 2}]});
      localStorage.setItem('mba_active_flight_v1', JSON.stringify({missionId: id, flightLegId: 'TEST-02', tab: 2}));
    }""")
    context.set_offline(True)
    page.close()
    page = context.new_page()
    response = page.goto(URL, wait_until="domcontentloaded")
    assert response.from_service_worker
    page.wait_for_function("!navigator.onLine && navigator.serviceWorker.controller && window.M")
    page.locator("#brief_startTach").evaluate("""el => {
      el.value = '411.4';
      el.dispatchEvent(new Event('input', {bubbles: true}));
    }""")
    context.close()
    context = pw.chromium.launch_persistent_context(profile, channel="msedge")
    context.route("**/macros/s/**", lambda route: route.abort())
    context.set_offline(True)
    page = context.new_page()
    assert page.goto(URL, wait_until="domcontentloaded").from_service_worker
    assert page.locator("#tab2.active #brief_startTach").input_value() == "411.4"
    assert page.evaluate("window.activeLegFlightId") == "TEST-02"
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") is None
    print("PASS: offline shell and exact leg/tab/form recovered; no save queued by restoration")
    context.close()
