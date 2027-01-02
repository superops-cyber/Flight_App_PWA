"""Register and measure a water runway offline with simulated GPS."""
import functools
import http.server
import tempfile
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parent.parent


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(root)))
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/index.html"


def setup(page):
    page.wait_for_function("typeof enqueueToolAction === 'function'")
    page.evaluate("""() => {
      window.__PWA_TOOL_PACKAGE_ACTOR__=()=> 'actor';
      window.__PWA_OAUTH_ACTOR_KEY__=()=> 'actor';
      window.__PWA_TOOL_SYNC_READY__=false;
      window.appData={airports:[],missions:[]}; appData=window.appData;
      Object.defineProperty(navigator,'geolocation',{configurable:true,value:{
        getCurrentPosition(ok){ok({coords:{latitude:-3,longitude:-60,accuracy:4}});},
        watchPosition(ok){window.gpsFixture=ok;return 7;}, clearWatch(){}
      }});
    }""")


try:
    with tempfile.TemporaryDirectory(prefix="water-registration-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        page.evaluate("""() => {
          openWaterRunwaySurveyTool();
          document.getElementById('water-rwy-name').value='São José';
          document.getElementById('water-rwy-pair').value='09,18L,36';
          document.getElementById('water-rwy-elevation').value='0';
          waterRwyMarkMidpointHere();
          waterRwySaveInitialRunway();
        }""")
        saved = page.evaluate("""() => ({
          queue:JSON.parse(localStorage.getItem('mba_tool_sync_v1')),
          draft:JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor')),
          options:[...document.querySelector('#water-rwy-direction').options].map(o=>o.value),
          status:document.getElementById('water-rwy-create-status').textContent
        })""")
        assert saved["options"] == ["09", "18L", "36"]
        operation = saved["queue"]["operations"][0]
        assert saved["draft"]["state"]["registrationOperationId"] == operation["id"]
        assert operation["args"][0]["icao"] == ""
        assert saved["draft"]["state"]["icao"] == "W-SAO-JOSE"
        assert "pendente" in saved["status"]
        page.evaluate("""() => {
          waterRwyStartGps();
          gpsFixture({coords:{latitude:-3,longitude:-60,accuracy:4}});
          gpsFixture({coords:{latitude:-3,longitude:-59.997,accuracy:4}});
          waterRwyStopAndStoreLength();
          waterRwySaveInitialRunway();
          closeWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1')).operations.length") == 1
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.registrationOperationId") == operation["id"]
        assert page.evaluate("waterRunwaySurveyState.measuredLengthM") > 200
        assert page.locator("#water-rwy-existing").input_value() == "09/18L/36"
        assert "pendente" in page.locator("#water-rwy-create-status").inner_text()
        page.evaluate("""() => {
          window.appData.airports=[];
          waterRwyRefreshRunwayOptions();
          document.getElementById('water-rwy-existing').value='09/18L/36';
          waterRwyApplyExistingSelection();
        }""")
        assert page.evaluate("waterRunwaySurveyState.registrationOperationId") == operation["id"]
        assert page.evaluate("[...document.querySelector('#water-rwy-direction').options].map(o=>o.value)") == ["09", "18L", "36"]
        context.set_offline(False)
        page.evaluate("""() => {
          window.calls=[];
          window.__PWA_TOOL_SYNC_READY__=true;
          window.__PWA_HTTP_TRANSPORT__=async (action,[operation])=>{
            window.calls.push({action,operation:structuredClone(operation)});
            return {status:'persisted',operationId:operation.id,revision:'tool:fixture'};
          };
          window.dispatchEvent(new Event('pwa-tool-sync-ready'));
        }""")
        page.wait_for_function("document.getElementById('water-rwy-create-status').textContent.includes('confirmado')")
        assert "operacional" in page.locator("#water-rwy-create-status").inner_text()
        calls = page.evaluate("window.calls")
        assert [item["action"] for item in calls] == ["applyToolSyncOperation", "reconcileToolSyncOperation"]
        assert calls[0]["operation"] == calls[1]["operation"]
        assert calls[0]["operation"]["id"] == operation["id"]
        context.close()
finally:
    server.shutdown()
    server.server_close()

print("PASS: water survey registration and simulated measurement survive offline restart")
