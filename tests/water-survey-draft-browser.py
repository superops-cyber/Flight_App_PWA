"""Exercise water survey persistence with simulated GPS and isolated accounts."""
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


def setup(page, actor="pilot-a"):
    page.wait_for_function("typeof openWaterRunwaySurveyTool === 'function'")
    page.evaluate("""actor => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => actor;
      window.__PWA_OAUTH_ACTOR_KEY__ = () => actor;
      window.appData = {airports:[{icao:'W-TEST', runwayIdent:'09/27',
        surface:'WATER', nome:'Comunidade'}], missions:[]};
      appData = window.appData;
    }""", actor)


try:
    with tempfile.TemporaryDirectory(prefix="water-survey-draft-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        page.evaluate("""() => {
          Object.defineProperty(navigator, 'geolocation', {configurable:true, value:{
            watchPosition(ok) { window.fixtureGps = ok; return 7; },
            clearWatch() {}
          }});
          openWaterRunwaySurveyTool();
          document.getElementById('water-rwy-existing').value='09/27';
          waterRwyApplyExistingSelection();
          waterRwyStartGps();
          fixtureGps({coords:{latitude:-3,longitude:-60,accuracy:4}});
          fixtureGps({coords:{latitude:-3,longitude:-59.997,accuracy:5}});
          waterRunwaySurveyState.pendingAnglePhoto = {
            name:'obstacle.jpg',status:'queued',fileId:'',url:'',
            source:'water_angle',takenAt:'2026-12-30T12:34:56.000Z'};
          document.getElementById('water-rwy-angle-input').value='3.7';
          document.getElementById('water-rwy-angle-note').value='Arvore';
          waterRwyTapMeasureAngle();
          document.getElementById('water-rwy-feature-type').value='rock';
          document.getElementById('water-rwy-feature-note').value='Pedra';
          waterRwyAddFeatureAtCurrent();
          waterRunwaySurveyState.midpoint = {lat:-3,lon:-60,acc:4,markedAt:'2026-12-30T12:30:00.000Z'};
          waterRwyStopAndStoreLength();
          const notes = document.getElementById('water-rwy-notes');
          notes.value='Survey notes';
          notes.dispatchEvent(new Event('input',{bubbles:true}));
        }""")
        page.wait_for_function("""() => {
          const raw=localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-a');
          return raw && JSON.parse(raw).state.captures.length === 1;
        }""")
        before = page.evaluate("""() => {
          closeWaterRunwaySurveyTool();
          return JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-a'));
        }""")
        assert len(before["state"]["gps"]["points"]) == 2
        assert before["state"]["captures"][0]["photo"]["name"] == "obstacle.jpg"
        assert before["state"]["captures"][0]["angleDeg"] == 3.7
        assert before["state"]["features"][0]["note"] == "Pedra"
        assert before["state"]["measuredLengthM"] > 200
        page.evaluate("openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.captures[0].ts") == before["state"]["captures"][0]["ts"]
        page.evaluate("closeWaterRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        after = page.evaluate("""() => ({
          state:structuredClone(waterRunwaySurveyState),
          notes:document.getElementById('water-rwy-notes').value,
          direction:document.getElementById('water-rwy-direction').value,
          status:document.getElementById('water-rwy-draft-status').textContent
        })""")
        assert after["state"] == before["state"]
        assert after["notes"] == "Survey notes"
        assert after["direction"] == "09"
        assert "restored" in after["status"]
        page.evaluate("closeWaterRunwaySurveyTool()")
        page.reload(wait_until="domcontentloaded")
        setup(page)
        page.evaluate("""() => {
          window.appData.airports = [];
          openWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("waterRunwaySurveyState.captures[0].ts") == before["state"]["captures"][0]["ts"]
        assert page.locator("#water-rwy-existing").input_value() == "09/27"
        assert page.locator("#water-rwy-direction").input_value() == "09"
        page.evaluate("""() => {
          const key = 'mba_water_runway_survey_draft_v1:pilot-a';
          window.conflictingRaw = localStorage.getItem(key).replace('"savedAt":', '"external":true,"savedAt":');
          localStorage.setItem(key, window.conflictingRaw);
          _waterSurveySaveDraft_();
        }""")
        assert "another tab" in page.locator("#water-rwy-draft-status").inner_text()
        assert page.evaluate("localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-a') === window.conflictingRaw")
        page.evaluate("""() => {
          localStorage.setItem('mba_water_runway_survey_draft_v1:pilot-a', waterSurveyDraftRaw);
          window.originalSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function() { throw new Error('simulated quota'); };
          _waterSurveySaveDraft_();
          Storage.prototype.setItem = window.originalSetItem;
        }""")
        assert "simulated quota" in page.locator("#water-rwy-draft-status").inner_text()
        page.evaluate("""() => {
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-b';
          _waterSurveySaveDraft_();
        }""")
        assert "not saved" in page.locator("#water-rwy-draft-status").inner_text()
        assert page.evaluate("""() =>
          JSON.parse(localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-a')).state.captures[0].ts
        """) == before["state"]["captures"][0]["ts"]
        page.evaluate("""() => {
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-a';
          closeWaterRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-b';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-b';
          openWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 0
        page.evaluate("closeWaterRunwaySurveyTool()")
        page.evaluate("""() => {
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-a';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-a';
          openWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 1
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("waterRwyDiscardDraft()")
        assert page.evaluate("localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-a')") is None
        assert page.evaluate("localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-b')") is not None
        page.evaluate("""() => {
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => '';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => '';
          openWaterRunwaySurveyTool();
        }""")
        assert page.locator("#water-rwysurvey-modal").is_visible()
        assert "not saved" in page.locator("#water-rwy-draft-status").inner_text()
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("waterRwyDiscardDraft()")
        page.evaluate("""() => {
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-c';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-c';
          localStorage.setItem('mba_water_runway_survey_draft_v1:pilot-c', '{broken');
          openWaterRunwaySurveyTool();
        }""")
        assert not page.locator("#water-rwysurvey-modal").is_visible()
        assert page.evaluate("localStorage.getItem('mba_water_runway_survey_draft_v1:pilot-c')") == "{broken"
        context.close()
finally:
    server.shutdown()
    server.server_close()

print("PASS: simulated water survey survives offline browser restart and remains account-bound")
