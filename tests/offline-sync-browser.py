"""Verify the actual browser bridge and outbox UI without any GAS requests."""

import json

from playwright.sync_api import sync_playwright


URL = "http://localhost:8000/index.html?sync-fixture=1"
OPERATION_ID = "fixture_operation_001"
LEG = "TEST27-001-01"

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    context = browser.new_context()
    context.add_init_script(f"""
      const queued = {json.dumps({
          'id': OPERATION_ID, 'flightLegId': LEG, 'revision': 'fixture-before',
          'method': 'recordDebriefLog', 'queuedAt': '2026-11-18T16:00:00Z',
          'args': [{'flightLegId': LEG}], 'status': 'pending', 'attempts': 0
      })};
      localStorage.setItem('mba_outbox_v1', JSON.stringify({{ value: [queued] }}));
    """)
    actions = []

    def endpoint(route):
        body = route.request.post_data_json
        action = body["action"]
        actions.append(action)
        if action == "pwaHealthCheck":
            result = {"ok": True}
        elif action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1}
        elif action == "applyFlightSyncOperation":
            assert actions.index("flightSyncReady") < actions.index(action)
            operation, = body["args"]
            assert operation["id"] == OPERATION_ID
            result = {"status": "persisted", "operationId": OPERATION_ID,
                      "flightLegId": LEG, "revision": "fixture-after"}
        elif action == "getFlightSyncReview":
            result = [{"operationId": OPERATION_ID, "flightLegId": LEG,
                       "effects": ["Duty records", "Post-flight email eligibility"]}]
        else:
            route.fulfill(json={"success": False, "error": "Not implemented by the local sync fixture"})
            return
        route.fulfill(json={"success": True, "data": result})

    context.route("**/macros/s/**", lambda route: route.abort())
    context.route("**/__flight_sync_fixture__", endpoint)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof processOutboxQueue === 'function'")
    page.evaluate("window.__PWA_PROBE_BACKEND__()")
    try:
        page.wait_for_function(
            "document.getElementById('outbox-status')?.textContent.startsWith('Outbox synchronized;')",
            timeout=10000,
        )
    except Exception as error:
        raise AssertionError(f"Requests: {actions[:20]}; status: {page.locator('#outbox-status').text_content()}; errors: {errors}") from error
    page.get_by_text(f"{LEG} | {OPERATION_ID}: Duty records").wait_for()
    assert page.evaluate("JSON.parse(localStorage.getItem('mba_outbox_v1')).value") == []
    assert actions.count("applyFlightSyncOperation") == 1
    print("PASS: authenticated fixture bridge drained the queue and displayed deferred review")
    browser.close()
