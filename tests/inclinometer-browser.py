"""Verify the bundled inclinometer with simulated orientation, not physical sensors."""
import tempfile

from playwright.sync_api import sync_playwright


URL = "http://127.0.0.1:18745/index.html"
with tempfile.TemporaryDirectory(prefix="flightapp-inclinometer-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof rwyInclinometerOpenStandaloneTab_ === 'function'")
    page.evaluate("navigator.serviceWorker.ready")
    page.wait_for_function("navigator.serviceWorker.controller")

    def measure(target, unit):
        with page.expect_popup() as popup_info:
            page.evaluate("target => rwyInclinometerOpenStandaloneTab_(target, 'Save')", target)
        popup = popup_info.value
        popup.wait_for_load_state("domcontentloaded")
        assert popup.evaluate("state.resultUnit") == unit
        popup.evaluate("useAngle()")
        assert "No orientation measurements received" in popup.locator("#meta").inner_text()
        popup.evaluate("""() => {
          window.DeviceOrientationEvent = {requestPermission: async () => {
            window.motionRequested = true; return 'granted';
          }};
          Object.defineProperty(navigator, 'mediaDevices', {value: {getUserMedia: async () => {
            window.cameraRequested = true; return new MediaStream();
          }}, configurable: true});
          HTMLMediaElement.prototype.play = async () => {};
        }""")
        popup.locator("#startBtn").click()
        popup.wait_for_function("window.motionRequested && window.cameraRequested")
        popup.evaluate("""() => {
          const event = new Event('deviceorientation');
          Object.defineProperty(event, 'beta', {value: 10});
          window.dispatchEvent(event);
        }""")
        assert popup.evaluate("state.rawBeta") == 10
        popup.evaluate("""() => {
          state.currentAngle = 10;
          useAngle();
        }""")
        page.wait_for_function("""target => {
          const input = document.getElementById(target);
          return input && input.value !== '';
        }""", arg=target)
        value = page.locator("#" + target).input_value()
        assert value == ("17.6" if unit == "percent" else "10.0"), value

    measure("water-rwy-angle-input", "degrees")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("typeof rwyInclinometerOpenStandaloneTab_ === 'function'")
    context.close()

    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    page = context.pages[0]
    page.goto(URL, wait_until="domcontentloaded")
    page.wait_for_function("typeof rwyInclinometerOpenStandaloneTab_ === 'function'")
    measure("rwysurvey-slope-popup-pct", "percent")
    context.close()
print("PASS: online and offline inclinometers return simulated angle and slope values after restart")
