from playwright.sync_api import sync_playwright


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        headless=True,
    )
    page = browser.new_page()
    page.route("**/*", lambda route: route.continue_()
               if route.request.url.startswith("http://127.0.0.1:18743/") else route.abort())
    page.goto("http://127.0.0.1:18743/index.html", wait_until="domcontentloaded", timeout=30000)
    page.evaluate("""() => {
      window.__PWA_FLIGHT_SYNC_READY__ = true;
      window.flightAppConfirm = async () => true;
      window.deliveryCalls = [];
      window.fixtureEntries = [{ operationId: 'fixture-operation', flightLegId: 'FIX-1',
        method: 'sendDispatchEmail', effects: { items: [
          { key: 'notification_dispatch_email', status: 'pending', eventAt: '2026-12-31T12:00:00Z' },
          { key: 'notification_flight_follow', status: 'uncertain', attemptId: 'attempt-1' },
          { key: 'external_notifications', status: 'review_required' }
        ] } }];
      window.__PWA_HTTP_TRANSPORT__ = async (action, args) => {
        if (action === 'getFlightSyncReview') return window.fixtureEntries;
        const request = args[0];
        const item = window.fixtureEntries[0].effects.items.find(effect => effect.key === request.key);
        if (action === 'deliverFlightNotification') {
          window.deliveryCalls.push(request.key);
          item.status = 'accepted';
          return { status: 'accepted' };
        }
        if (action === 'resolveFlightNotification') {
          if (!request.authorized || request.attemptId !== 'attempt-1') throw Error('Invalid resolution');
          item.status = 'pending';
          return { status: 'pending' };
        }
        throw Error('Unexpected mocked action: ' + action);
      };
    }""")
    page.evaluate("processPendingFlightNotifications()")
    page.evaluate("processPendingFlightNotifications()")
    assert page.evaluate("deliveryCalls") == ["notification_dispatch_email"]
    panel = page.locator("#flight-sync-review")
    assert "accepted by service (delivery not confirmed)" in panel.inner_text()
    assert "Historical or expired notifications" in panel.inner_text()
    panel.locator("button").filter(has_text="Verified not delivered").evaluate("(button) => button.click()")
    page.wait_for_function("deliveryCalls.length === 2")
    assert page.evaluate("deliveryCalls") == ["notification_dispatch_email", "notification_flight_follow"]
    assert page.evaluate("fixtureEntries[0].effects.items[1].status") == "accepted"
    browser.close()

print("Mocked notification browser workflow passed; all external network requests were blocked.")
