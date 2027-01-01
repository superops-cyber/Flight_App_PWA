"""Exercise the independent tool forms and durable replay with isolated browser fixtures."""
import json
import tempfile

from playwright.sync_api import sync_playwright


URL = "http://127.0.0.1:18745/index.html"
with tempfile.TemporaryDirectory(prefix="flightapp-tools-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
    context.route("https://script.google.com/**", lambda route: route.abort())
    context.route("https://script.googleapis.com/**", lambda route: route.abort())
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof saveNewWaypoint === 'function' && typeof enqueueToolAction === 'function'")
    page.evaluate("navigator.serviceWorker.ready")
    page.evaluate("""() => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'fixture-actor';
      window.__PWA_OAUTH_ACTOR_KEY__ = () => 'fixture-actor';
      window.appData = {waypoints:[{wp_id:'EXIST',lat:-3,lon:-60,type:'FIX'}],airports:[]};
      appData = window.appData;
      window.__PWA_TOOL_SYNC_READY__ = false;
    }""")
    context.set_offline(True)
    page.evaluate("""() => {
      _setWaypointMode_('FIX');
      document.getElementById('wp_id').value='NEWFIX';
      document.getElementById('wp-coordinates').value="-3.5, -60.25";
      _wpUpdatePreview();
    }""")
    assert "-3.500000, -60.250000" in page.locator("#wp-preview-coords").inner_text()
    page.evaluate("saveNewWaypoint()")
    page.evaluate("""() => {
      _setWaypointMode_('WATER');
      document.getElementById('wp-water-name').value='São José';
      document.getElementById('wp-water-pair').value='09,18L,36';
      document.getElementById('wp-water-elev').value='0';
      document.getElementById('wp-coordinates').value='-3,5; -60,25';
      saveNewWaypoint();
    }""")
    queued = page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1'))")
    assert len(queued["operations"]) == 2
    assert queued["operations"][1]["args"][0]["icao"] == ""
    assert queued["operations"][1]["args"][0]["runwayDesignators"] == "09,18L,36"
    assert page.evaluate("window.appData.waypoints.some(w => w.wp_id === 'NEWFIX')")
    assert page.evaluate("window.appData.waypoints.some(w => w.wp_id === 'EXIST')")
    context.close()

    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof enqueueToolAction === 'function'")
    assert page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1')).operations.length") == 2
    context.set_offline(False)
    page.evaluate("""() => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'fixture-actor';
      window.__PWA_OAUTH_ACTOR_KEY__ = () => 'fixture-actor';
      window.__PWA_TOOL_SYNC_READY__ = true;
      window.calls = [];
      window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
        window.calls.push({action, operation:structuredClone(operation)});
        return {status:'persisted',operationId:operation.id,revision:'tool:'+operation.id};
      };
      window.dispatchEvent(new Event('pwa-tool-sync-ready'));
    }""")
    page.wait_for_function("JSON.parse(localStorage.getItem('mba_tool_sync_v1')).operations.length === 0")
    calls = page.evaluate("window.calls")
    assert [call["action"] for call in calls] == [
        "applyToolSyncOperation", "reconcileToolSyncOperation",
        "applyToolSyncOperation", "reconcileToolSyncOperation"]
    assert calls[0]["operation"] == calls[1]["operation"]
    assert calls[2]["operation"] == calls[3]["operation"]
    assert len(page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1')).receipts")) == 2
    context.close()
print("PASS: waypoint and no-ICAO water-runway forms persist offline, restart and verify synchronized receipts")
