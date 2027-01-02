"""Verify land survey draft persistence with simulated measurements."""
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
legacy = '{"icao":"LEGACY","notes":"unbound draft"}'


def setup(page, actor="pilot-a", references=True):
    page.wait_for_function("typeof openRunwaySurveyTool === 'function'")
    page.evaluate("""({actor,references}) => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => actor;
      window.__PWA_OAUTH_ACTOR_KEY__ = () => actor;
      window.appData = {airports: references ? [{
        icao:'SBXX', runwayIdent:'09', runwaySurfaceActual:'Asphalt',
        runwayLength:1200, runwayHeading:90, name:'Fixture'
      }] : [], missions:[]};
      appData = window.appData;
    }""", {"actor": actor, "references": references})


try:
    with tempfile.TemporaryDirectory(prefix="land-survey-draft-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        page.evaluate("""legacy => {
          localStorage.setItem('mba_runway_survey_partial_v1', legacy);
          localStorage.setItem('mba_outbox_v1', JSON.stringify([{id:'photo-fixture',method:'uploadRunwaySurveyPhoto',args:[],status:'pending'}]));
          openRunwaySurveyTool();
          document.getElementById('rwysurvey-rwy').value = '09';
          _rwySurveyOnRunwayChange_();
          const s = runwaySurveyToolState;
          s.gps.points = [{lat:-3,lon:-60,acc:4,ts:1700000000000},
            {lat:-3,lon:-59.999,acc:5,ts:1700000001000}];
          s.gps.current = s.gps.points[1]; s.gps.bestAcc=4; s.gps.avgAcc=4.5; s.gps.samples=2;
          s.thresholdA={lat:-3,lon:-60,ts:1700000000000};
          s.thresholdB={lat:-3,lon:-59.999,ts:1700000001000};
          s.lengthM=1234; s.cutdownAreas={thrA:12,thrB:20};
          s.perimeter.cornerMarks=[{label:'A',lat:-3,lon:-60,ts:1700000000000}];
          s.perimeter.segments=[{lengthM:123,ts:1700000001000}];
          s.features=[{type:'rock',note:'Pedra',capturedAt:'2026-12-30T12:00:00Z'}];
          s.obstacleAngles50m=[{angleDeg:3.7,photo:{name:'obs.jpg',status:'queued'}}];
          s.slopeSegments=[{distanceM:200,slopePercent:2.5}];
          s.photos=[{name:'runway.jpg',status:'queued',takenAt:'2026-12-30T12:00:00Z'}];
          s.ui.obstaclePhoto={name:'pending.jpg',status:'queued'};
          s.widthObservations=[{label:'wide',widthM:30}];
          s.thresholdAlerts.thrA.m50=true;
          document.getElementById('rwysurvey-notes').value='Notas de teste';
          document.getElementById('rwysurvey-cutdown').value='42';
          document.getElementById('rwysurvey-notes').dispatchEvent(new Event('input',{bubbles:true}));
        }""", legacy)
        page.wait_for_function("""() => {
          const raw=localStorage.getItem('mba_runway_survey_draft_v2:pilot-a');
          return raw && JSON.parse(raw).state.photos.length === 1;
        }""")
        before = page.evaluate("""() => {
          closeRunwaySurveyTool();
          return JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a'));
        }""")
        assert before["state"]["lengthM"] == 1234
        assert before["state"]["photos"][0]["status"] == "queued"
        assert before["state"]["ui"]["obstaclePhoto"]["name"] == "pending.jpg"
        page.evaluate("openRunwaySurveyTool()")
        assert page.evaluate("runwaySurveyToolState.gps.points.length") == 2
        page.evaluate("closeRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page, references=False)
        page.evaluate("openRunwaySurveyTool()")
        after = page.evaluate("""() => ({
          state:structuredClone(runwaySurveyToolState),
          notes:document.getElementById('rwysurvey-notes').value,
          runway:document.getElementById('rwysurvey-rwy').value,
          status:document.getElementById('rwysurvey-draft-status').textContent
        })""")
        assert after["state"] == before["state"]
        assert after["notes"] == "Notas de teste"
        assert after["runway"] == "09"
        assert "restored" in after["status"] and "Legacy" in after["status"]
        page.once("dialog", lambda dialog: dialog.dismiss())
        page.evaluate("""() => {
          document.getElementById('rwysurvey-rwy').value='';
          _rwySurveyOnRunwayChange_();
        }""")
        assert page.locator("#rwysurvey-rwy").input_value() == "09"
        assert page.evaluate("runwaySurveyToolState.photos[0].name") == "runway.jpg"
        page.once("dialog", lambda dialog: dialog.dismiss())
        page.evaluate("_rwySurveySelectAirportFromSearch_('SBYY')")
        assert page.locator("#rwysurvey-icao-search").input_value() == "SBXX"
        assert page.evaluate("runwaySurveyToolState.gps.points.length") == 2
        page.evaluate("closeRunwaySurveyTool()")
        page.reload(wait_until="domcontentloaded")
        setup(page, references=False)
        page.evaluate("openRunwaySurveyTool()")
        assert page.evaluate("runwaySurveyToolState.thresholdAlerts.thrA.m50")
        page2 = context.new_page()
        page2.goto(url, wait_until="domcontentloaded")
        setup(page2, references=False)
        page2.evaluate("""() => {
          openRunwaySurveyTool();
          document.getElementById('rwysurvey-notes').value='Second tab';
          _rwySurveySavePartialDraft_();
        }""")
        changed = page2.evaluate("localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')")
        page.evaluate("_rwySurveySavePartialDraft_()")
        assert "another tab" in page.locator("#rwysurvey-draft-status").inner_text()
        assert page.evaluate("localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')") == changed
        page2.close()
        page.evaluate("""() => {
          localStorage.setItem('mba_runway_survey_draft_v2:pilot-a',runwaySurveyDraftRaw);
          window.savedSetItem=Storage.prototype.setItem;
          Storage.prototype.setItem=function(){throw new Error('simulated quota');};
          _rwySurveySavePartialDraft_();
          Storage.prototype.setItem=window.savedSetItem;
        }""")
        assert "simulated quota" in page.locator("#rwysurvey-draft-status").inner_text()
        page.evaluate("""() => {
          window.__PWA_OAUTH_ACTOR_KEY__=()=> 'pilot-b';
          _rwySurveySavePartialDraft_();
        }""")
        assert "not saved" in page.locator("#rwysurvey-draft-status").inner_text()
        page.evaluate("""() => {
          window.__PWA_OAUTH_ACTOR_KEY__=()=> 'pilot-a';
          closeRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__=()=> 'pilot-b';
          window.__PWA_OAUTH_ACTOR_KEY__=()=> 'pilot-b';
          openRunwaySurveyTool();
        }""")
        assert page.evaluate("runwaySurveyToolState.photos.length") == 0
        page.evaluate("""() => {
          closeRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__=()=> 'pilot-a';
          window.__PWA_OAUTH_ACTOR_KEY__=()=> 'pilot-a';
          openRunwaySurveyTool();
        }""")
        assert page.evaluate("runwaySurveyToolState.photos[0].name") == "runway.jpg"
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("discardRunwaySurveyDraft()")
        assert page.evaluate("localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')") is None
        assert page.evaluate("localStorage.getItem('mba_runway_survey_partial_v1')") == legacy
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_outbox_v1'))[0].id") == "photo-fixture"
        assert page.evaluate("localStorage.getItem('mba_runway_survey_draft_v2:pilot-b')") is not None
        page.evaluate("""() => {
          window.__PWA_TOOL_PACKAGE_ACTOR__=()=> 'pilot-c';
          window.__PWA_OAUTH_ACTOR_KEY__=()=> 'pilot-c';
          localStorage.setItem('mba_runway_survey_draft_v2:pilot-c','{broken');
          openRunwaySurveyTool();
        }""")
        assert not page.locator("#rwysurvey-modal").is_visible()
        assert page.evaluate("localStorage.getItem('mba_runway_survey_draft_v2:pilot-c')") == "{broken"
        page.evaluate("""() => {
          window.__PWA_TOOL_PACKAGE_ACTOR__=()=> '';
          window.__PWA_OAUTH_ACTOR_KEY__=()=> '';
          openRunwaySurveyTool();
        }""")
        assert page.locator("#rwysurvey-modal").is_visible()
        assert "authenticated reference package" in page.locator("#rwysurvey-draft-status").inner_text()
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("discardRunwaySurveyDraft()")
        context.close()
finally:
    server.shutdown()
    server.server_close()

print("PASS: simulated land survey survives offline restart, refresh and account isolation")
