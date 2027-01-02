"""Verify water survey submissions with simulated GPS and mocked receipts."""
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
    page.wait_for_function("typeof submitWaterRunwaySurvey === 'function' && typeof enqueueSurveyToolAction === 'function'")
    page.evaluate("""() => {
      window.__PWA_TOOL_PACKAGE_ACTOR__=()=> 'actor';
      window.__PWA_OAUTH_ACTOR_KEY__=()=> 'actor';
      window.__PWA_TOOL_SYNC_READY__=false;
      window.__PWA_TOOL_SURVEY_CAPABILITY__=false;
      window.currentBriefingMission=null;
      window.appData={airports:[{icao:'SBXX',runwayIdent:'09',runwayInfrastructureType:'WATER',
        runwaySurfaceActual:'WATER',name:'Shared runway'}],missions:[]}; appData=window.appData;
      Object.defineProperty(navigator,'geolocation',{configurable:true,value:{
        getCurrentPosition(ok){ok({coords:{latitude:-3,longitude:-60,accuracy:4}});},
        watchPosition(ok){window.gpsFixture=ok;return 7;},clearWatch(){}
      }});
    }""")


try:
    with tempfile.TemporaryDirectory(prefix="water-survey-submit-") as profile, sync_playwright() as pw:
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
          document.getElementById('water-rwy-pair').value='09,18L';
          document.getElementById('water-rwy-elevation').value='0';
          waterRwyMarkMidpointHere(); waterRwySaveInitialRunway();
          waterRunwaySurveyState.measuredLengthM=321;
          waterRunwaySurveyState.gps.points=[{lat:-3,lon:-60,ts:1700000000000}];
          waterRunwaySurveyState.features=[{type:'rock',capturedAt:'2026-12-30T12:00:00Z'}];
          window.originalSetItem=Storage.prototype.setItem;
          Storage.prototype.setItem=function(key,value) {
            if(key==='mba_tool_sync_v1') throw new Error('simulated queue failure');
            return window.originalSetItem.call(this,key,value);
          };
          submitWaterRunwaySurvey();
          Storage.prototype.setItem=window.originalSetItem;
        }""")
        draft = page.evaluate("JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor'))")
        submission = draft["submission"]
        registration = submission["payload"]["registrationOperation"]
        assert registration["id"] == draft["state"]["registrationOperationId"]
        assert registration["method"] == "addWaterRunwayToDatabase"
        assert submission["payload"]["survey"]["perimeterTrace"][0]["ts"] == 1700000000000
        assert submission["payload"]["features"][0]["capturedAt"] == "2026-12-30T12:00:00Z"
        assert "not queued" in page.locator("#water-rwy-sync-status").inner_text()
        assert page.locator("#water-rwy-notes").is_disabled()
        page.evaluate("closeWaterRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool(); submitWaterRunwaySurvey(); submitWaterRunwaySurvey()")
        queue = page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1'))")
        assert len(queue["operations"]) == 2
        assert queue["operations"][1]["id"] == submission["id"]
        assert queue["operations"][1]["args"][0] == submission["payload"]
        assert "Waiting for verified runway registration" in page.locator("#water-rwy-sync-status").inner_text()
        page.evaluate("waterRwyDiscardDraft()")
        assert "must be preserved" in page.locator("#water-rwy-sync-status").inner_text()
        context.set_offline(False)
        page.evaluate("""() => {
          window.calls=[]; window.__PWA_TOOL_SYNC_READY__=true; window.__PWA_TOOL_SURVEY_CAPABILITY__=true;
          window.__PWA_HTTP_TRANSPORT__=async (action,[op]) => {
            calls.push({action,operation:structuredClone(op)});
            if (op.method==='submitRunwaySurvey' && action==='applyToolSyncOperation') throw new Error('lost response');
            return {status:'persisted',operationId:op.id,revision:'tool:'+op.id,
              submissionDisposition:'submitted-for-supervisor-review'};
          };
          window.dispatchEvent(new Event('pwa-tool-sync-ready'));
        }""")
        page.wait_for_function("getSurveyToolStatus(JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor')).submission.id).status === 'retry'")
        page.evaluate("window.dispatchEvent(new Event('pwa-tool-sync-ready'))")
        page.wait_for_function("document.getElementById('water-rwy-sync-status').textContent.includes('Submitted for Supervisor Review')")
        calls = page.evaluate("window.calls")
        assert [(c["action"], c["operation"]["method"]) for c in calls] == [
            ("applyToolSyncOperation", "addWaterRunwayToDatabase"),
            ("reconcileToolSyncOperation", "addWaterRunwayToDatabase"),
            ("applyToolSyncOperation", "submitRunwaySurvey"),
            ("reconcileToolSyncOperation", "submitRunwaySurvey")]
        assert calls[2]["operation"] == calls[3]["operation"]
        assert calls[2]["operation"]["args"][0]["registrationOperation"] == registration
        page.evaluate("submitWaterRunwaySurvey(); submitWaterRunwaySurvey()")
        assert len(page.evaluate("window.calls")) == 4
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("waterRwyDiscardDraft(); openWaterRunwaySurveyTool()")
        page.evaluate("""() => {
          document.getElementById('water-rwy-icao').value='SBXX'; waterRwyRefreshRunwayOptions();
          document.getElementById('water-rwy-existing').value='09'; waterRwyApplyExistingSelection();
          waterRunwaySurveyState.measuredLengthM=500;
          submitWaterRunwaySurvey();
        }""")
        shared = page.evaluate("JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor')).submission")
        assert "registrationOperation" not in shared["payload"]
        page.wait_for_function("getSurveyToolStatus(JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor')).submission.id).status === 'retry'")
        page.evaluate("window.dispatchEvent(new Event('pwa-tool-sync-ready'))")
        page.wait_for_function("document.getElementById('water-rwy-sync-status').textContent.includes('Submitted for Supervisor Review')")
        shared_calls = page.evaluate("window.calls.slice(4)")
        assert [c["action"] for c in shared_calls] == ["applyToolSyncOperation", "reconcileToolSyncOperation"]
        assert shared_calls[0]["operation"] == shared_calls[1]["operation"]
        assert shared_calls[0]["operation"]["args"][0] == shared["payload"]
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("""() => {
          waterRwyDiscardDraft(); openWaterRunwaySurveyTool();
          waterRunwaySurveyState.pendingAnglePhoto={name:'pending.jpg',fileId:'fixture'};
          waterRunwaySurveyState.captures=[{angle:3,photo:{name:'obstacle.jpg',fileId:'obstacle'}}];
          submitWaterRunwaySurvey();
        }""")
        photo = page.evaluate("JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:actor'))")
        assert photo["state"]["pendingAnglePhoto"]["fileId"] == "fixture"
        assert photo["state"]["captures"][0]["photo"]["fileId"] == "obstacle"
        assert photo["submission"] is None
        assert "Photo synchronization is not yet available" in page.locator("#water-rwy-sync-status").inner_text()
        page.evaluate("closeWaterRunwaySurveyTool()")
        context.close()
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool(); submitWaterRunwaySurvey()")
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.fileId") == "fixture"
        assert page.evaluate("waterRunwaySurveyState.captures[0].photo.fileId") == "obstacle"
        assert "Photo synchronization is not yet available" in page.locator("#water-rwy-sync-status").inner_text()
        context.close()
finally:
    server.shutdown()
    server.server_close()

print("PASS: water survey dependency, offline restart, receipts and photo preservation")
