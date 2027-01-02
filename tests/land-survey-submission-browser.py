"""Exercise land survey queue recovery with simulated data and mocked receipts."""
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


server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0), functools.partial(Handler, directory=str(root)))
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/index.html"


def setup(page):
    page.wait_for_function("typeof submitRunwaySurveyTool === 'function' && typeof enqueueSurveyToolAction === 'function'")
    page.evaluate("""() => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-a';
      window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-a';
      window.__PWA_TOOL_SYNC_READY__ = false;
      window.__PWA_TOOL_SURVEY_CAPABILITY__ = false;
      window.currentBriefingMission = null;
      window.appData = {airports:[{icao:'SBXX',runwayIdent:'09',
        runwaySurfaceActual:'Asphalt',runwayLength:1200,runwayHeading:90,name:'Fixture'}],missions:[]};
      appData = window.appData;
    }""")


def prepare(page):
    page.evaluate("""() => {
      openRunwaySurveyTool();
      document.getElementById('rwysurvey-rwy').value = '09';
      _rwySurveyOnRunwayChange_();
      const surface = document.getElementById('rwysurvey-surface');
      if (![...surface.options].some(o => o.value === 'Asphalt')) surface.add(new Option('Asphalt','Asphalt'));
      surface.value = 'Asphalt';
      runwaySurveyToolState.gps.points = [{lat:-3,lon:-60,ts:1700000000000}];
      runwaySurveyToolState.features = [{type:'rock',capturedAt:'2026-12-30T12:00:00Z'}];
      document.getElementById('rwysurvey-notes').value='Offline fixture';
    }""")


try:
    with tempfile.TemporaryDirectory(prefix="land-survey-submit-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        prepare(page)
        page.evaluate("""() => {
          window.originalSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key === 'mba_tool_sync_v1') throw new Error('simulated queue failure');
            return window.originalSetItem.call(this,key,value);
          };
          submitRunwaySurveyTool();
          Storage.prototype.setItem = window.originalSetItem;
        }""")
        draft = page.evaluate("JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a'))")
        submission = draft["submission"]
        assert submission["payload"]["survey"]["perimeterTrace"][0]["ts"] == 1700000000000
        assert submission["payload"]["features"][0]["capturedAt"] == "2026-12-30T12:00:00Z"
        assert page.evaluate("localStorage.getItem('mba_tool_sync_v1')") is None
        assert "not queued" in page.locator("#rwysurvey-sync-status").inner_text()
        assert page.locator("#rwysurvey-notes").is_disabled()
        page.evaluate("closeRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openRunwaySurveyTool(); submitRunwaySurveyTool(); submitRunwaySurveyTool()")
        queued = page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1'))")
        assert len(queued["operations"]) == 1
        assert queued["operations"][0]["id"] == submission["id"]
        assert queued["operations"][0]["args"][0] == submission["payload"]
        assert "waiting for synchronization" in page.locator("#rwysurvey-sync-status").inner_text()
        page.evaluate("discardRunwaySurveyDraft()")
        assert "must be preserved" in page.locator("#rwysurvey-sync-status").inner_text()
        page.evaluate("closeRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("""() => {
          window.calls = [];
          window.__PWA_TOOL_SYNC_READY__ = true;
          window.__PWA_TOOL_SURVEY_CAPABILITY__ = true;
          window.__PWA_HTTP_TRANSPORT__ = async (action, [operation]) => {
            calls.push({action, operation:structuredClone(operation)});
            if (calls.length === 1) throw new Error('lost response');
            return {status:'persisted',operationId:operation.id,revision:'tool:fixture',
              submissionDisposition:'submitted-for-supervisor-review'};
          };
          openRunwaySurveyTool();
          window.dispatchEvent(new Event('pwa-tool-sync-ready'));
        }""")
        page.wait_for_function("getSurveyToolStatus(JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')).submission.id).status === 'retry'")
        page.evaluate("window.dispatchEvent(new Event('pwa-tool-sync-ready'))")
        page.wait_for_function("document.getElementById('rwysurvey-sync-status').textContent.includes('Submitted for Supervisor Review')")
        calls = page.evaluate("window.calls")
        assert [c["action"] for c in calls] == ["applyToolSyncOperation", "reconcileToolSyncOperation"]
        assert calls[0]["operation"] == calls[1]["operation"]
        page.evaluate("submitRunwaySurveyTool(); submitRunwaySurveyTool()")
        assert len(page.evaluate("window.calls")) == 2
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')).state.gps.points[0].ts") == 1700000000000
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("discardRunwaySurveyDraft()")
        prepare(page)
        assert page.locator("#rwysurvey-notes").is_enabled()
        page.evaluate("""() => {
          runwaySurveyToolState.photos = [{name:'evidence.jpg',status:'queued',fileId:'fixture'}];
          runwaySurveyToolState.ui.obstaclePhoto = {name:'pending.jpg',status:'queued'};
          submitRunwaySurveyTool();
        }""")
        photo_draft = page.evaluate("JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a'))")
        assert photo_draft["state"]["photos"][0]["fileId"] == "fixture"
        assert photo_draft["state"]["ui"]["obstaclePhoto"]["name"] == "pending.jpg"
        assert photo_draft["submission"] is None
        assert "Photo synchronization is not yet available" in page.locator("#rwysurvey-sync-status").inner_text()
        assert len(page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1')).receipts")) == 1
        page.evaluate("closeRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openRunwaySurveyTool(); submitRunwaySurveyTool()")
        assert page.evaluate("runwaySurveyToolState.photos[0].fileId") == "fixture"
        assert page.evaluate("runwaySurveyToolState.ui.obstaclePhoto.name") == "pending.jpg"
        assert "Photo synchronization is not yet available" in page.locator("#rwysurvey-sync-status").inner_text()
        context.close()
finally:
    server.shutdown()
    server.server_close()

print("PASS: land survey submission survives offline restart, interrupted enqueue and lost response")
