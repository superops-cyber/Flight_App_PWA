"""Verify the standalone probe in Edge. All Google requests are intercepted."""

from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


ORIGIN = "http://localhost:8000"
URL = f"{ORIGIN}/flight-sync-connectivity.html"
LEG = "TEST27-001-01"

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    context = browser.new_context(service_workers="block")
    page = context.new_page()
    requests = []

    def endpoint(route):
        request = route.request
        url = urlparse(request.url)
        requests.append(url.netloc)
        assert url.path.endswith("/dev")
        assert request.method == "POST"
        assert request.headers["origin"] == ORIGIN
        assert request.headers["content-type"] == "text/plain;charset=utf-8"
        body = request.post_data_json
        nonce, leg = body["args"]
        assert body == {"action": "flightSyncConnectivityProbe", "args": [nonce, LEG], "payload": nonce}
        assert leg == LEG
        headers = {"Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Credentials": "true"}
        if scenario == "non-json":
            route.fulfill(headers=headers, content_type="text/html", body="<title>Sign in</title>")
        elif scenario == "cors":
            route.fulfill(json={"success": True}, headers={"Access-Control-Allow-Origin": "*"})
        else:
            route.fulfill(headers=headers, json={"success": True, "data": {
                "probe": "flight-sync-connectivity-v1",
                "nonce": "not-the-request-nonce" if scenario == "wrong-nonce" else nonce,
                "writesEnabled": scenario == "writes-enabled",
                "outcome": scenario,
            }})

    context.route("https://**/*", endpoint)
    page.goto(URL)
    page.evaluate("localStorage.setItem('mba_outbox_v1', 'preserve-this-queue')")
    page.locator("#leg").fill(LEG)
    for scenario, expected in {
        "authorized": "PASS:",
        "staff-denied": "DENIED:",
        "leg-denied": "DENIED:",
        "writes-enabled": "STOP:",
        "wrong-nonce": "Unexpected response:",
        "non-json": "non-json:",
        "cors": "No readable response",
    }.items():
        page.get_by_role("button", name="Check connectivity").click()
        page.wait_for_function(
            "(message) => document.querySelector('#result').textContent.includes(message)", arg=expected
        )
    assert requests == ["script.google.com"] * 7
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == "preserve-this-queue"
    assert page.evaluate("typeof window.google?.script?.run") == "undefined"
    print("PASS: probe authorization, denial, disabled-write guard, response correlation and browser CORS handling")
    browser.close()
