from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


html = (Path(__file__).resolve().parent.parent / "index.html").read_text(encoding="utf-8")
start = html.index("  function _enrouteGetSelectedFlapSetting_()")
end = html.index("  function _enrouteFindMissionAircraft_()", start)
script = html[start:end]
document = """<!doctype html><select id="perf-flaps">
<option value="">Select</option><option value="0">0</option>
<option value="10">10</option><option value="20">20</option></select>"""


def prepare(context):
    context.route("https://flight-test.local/**", lambda route: route.fulfill(
        status=200, content_type="text/html", body=document))


def load(page):
    page.goto("https://flight-test.local/")
    page.evaluate("""() => {
      window.currentTab = 6;
      window.activeLegFlightId = 'M-1-1';
      window.enroute6 = {flightLegId: 'M-1-1'};
      window._tabFieldStateKey_ = () => 'draft:M-1-1:4';
    }""")
    page.add_script_tag(content=script)


with TemporaryDirectory() as profile, sync_playwright() as playwright:
    exe = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
    context = playwright.chromium.launch_persistent_context(profile, executable_path=exe, headless=True)
    prepare(context)
    page = context.pages[0]
    load(page)
    page.evaluate("""() => localStorage.setItem('draft:M-1-1:4',
      JSON.stringify({state:{'perf-flaps':{t:'value',v:'20'}}}))""")
    page.reload()
    load(page)
    assert page.evaluate("_enrouteGetSelectedFlapSetting_()") == 20
    page.evaluate("""() => localStorage.setItem('draft:M-1-1:4',
      JSON.stringify({state:{'perf-flaps':{t:'value',v:'0'}}}))""")
    context.close()

    context = playwright.chromium.launch_persistent_context(profile, executable_path=exe, headless=True)
    prepare(context)
    page = context.pages[0]
    load(page)
    assert page.evaluate("_enrouteGetSelectedFlapSetting_()") == 0
    page.select_option("#perf-flaps", "10")
    page.evaluate("window.currentTab = 4")
    assert page.evaluate("_enrouteGetSelectedFlapSetting_()") == 10
    context.close()

print("Flap draft survives browser refresh and profile restart.")
