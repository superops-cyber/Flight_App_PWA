"""Verify water survey photos in a persistent offline browser profile."""
import base64
import functools
import hashlib
import http.server
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parent.parent
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/index.html"


def setup(page, actor="pilot-a"):
    page.wait_for_function("typeof openWaterRunwaySurveyTool === 'function' && !!window.surveyPhotoStorage")
    page.evaluate("""actor => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => actor;
      window.__PWA_OAUTH_ACTOR_KEY__ = () => actor;
      window.appData = {airports:[{icao:'W-TEST', runwayIdent:'09/27',
        surface:'WATER', nome:'Comunidade'}], missions:[]};
      appData = window.appData;
      window.uploadCalls = [];
      window.runOrQueueServerAction = action => uploadCalls.push(action);
    }""", actor)


def capture(page, name):
    page.locator("#water-rwy-angle-photo-input").set_input_files({
        "name": name, "mimeType": "image/png", "buffer": PNG})
    page.wait_for_function("waterRunwaySurveyState.pendingAnglePhoto && waterRunwaySurveyState.pendingAnglePhoto.id")


def measure(page, distance, angle):
    page.evaluate("""([distance, angle]) => {
      const st = waterRunwaySurveyState;
      st.gps.tracking = true;
      st.gps.startFix = {lat:-3,lon:-60};
      st.gps.current = {lat:-3,lon:-59.99,acc:4};
      st.gps.lastProjectedDistanceM = distance;
      document.getElementById('water-rwy-angle-input').value = angle;
      waterRwyTapMeasureAngle();
      st.gps.tracking = false;
    }""", [distance, angle])


try:
    with tempfile.TemporaryDirectory(prefix="water-survey-photos-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        page.evaluate("""() => {
          localStorage.setItem('mba_outbox_v1', JSON.stringify([{id:'legacy',method:'uploadRunwaySurveyPhoto'}]));
          openWaterRunwaySurveyTool();
          document.getElementById('water-rwy-existing').value='09/27';
          waterRwyApplyExistingSelection();
        }""")
        capture(page, "first.png")
        first = page.evaluate("structuredClone(waterRunwaySurveyState.pendingAnglePhoto)")
        record = page.evaluate("""async id => {
          const r = await surveyPhotoStorage.read(id);
          return {...r, blob:Array.from(new Uint8Array(await r.blob.arrayBuffer()))};
        }""", first["id"])
        assert record["actor"] == "pilot-a" and record["location"] == "W-TEST"
        assert record["direction"] == "09" and record["association"]["runwayPair"] == "09/27"
        assert record["association"]["measurementId"] == first["measurementId"]
        assert hashlib.sha256(bytes(record["blob"])).hexdigest() == record["sha256"]
        with page.expect_popup() as popup_info:
            page.locator("#water-rwy-view-pending-photo").click()
        popup = popup_info.value
        popup.wait_for_selector("img")
        assert popup.evaluate("document.querySelector('img').naturalWidth") > 0
        popup.close()
        page.evaluate("closeWaterRunwaySurveyTool(); openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.id") == first["id"]
        page.reload(wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.id") == first["id"]
        page.evaluate("closeWaterRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.id") == first["id"]
        page.evaluate("document.getElementById('water-rwy-direction').value='27'")
        measure(page, 220, 3.2)
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 0
        assert "different runway" in page.locator("#water-rwy-draft-status").inner_text()
        page.evaluate("document.getElementById('water-rwy-direction').value='09'")
        page.evaluate("""() => {
          window.originalDraftSave = _waterSurveySaveDraft_;
          _waterSurveySaveDraft_ = () => false;
        }""")
        measure(page, 220, 3.2)
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 0
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.id") == first["id"]
        page.evaluate("_waterSurveySaveDraft_ = originalDraftSave")
        measure(page, 220, 3.2)
        capture(page, "second.png")
        second = page.evaluate("structuredClone(waterRunwaySurveyState.pendingAnglePhoto)")
        measure(page, 320, 4.5)
        assert first["id"] != second["id"]
        assert page.evaluate("waterRunwaySurveyState.captures.map(c => c.photo.id)") == [first["id"], second["id"]]
        assert page.evaluate("waterRunwaySurveyState.captures.every(c => c.measurementId === c.photo.measurementId)")
        page.evaluate("submitWaterRunwaySurvey()")
        assert "Photo synchronization is not yet available" in page.locator("#water-rwy-sync-status").inner_text()
        page.evaluate("closeWaterRunwaySurveyTool()")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        assert page.evaluate("waterRunwaySurveyState.captures.map(c => c.photo.id)") == [first["id"], second["id"]]
        with page.expect_popup() as popup_info:
            page.locator("#water-rwy-angle-list button").nth(1).click()
        popup = popup_info.value
        popup.wait_for_selector("img")
        assert popup.evaluate("document.querySelector('img').naturalWidth") > 0
        popup.close()
        context.set_offline(False)
        page.evaluate("""() => {
          window.originalDraftSave = _waterSurveySaveDraft_;
          window.saveCount = 0;
          _waterSurveySaveDraft_ = function() {
            if (++saveCount === 2) return false;
            return originalDraftSave();
          };
        }""")
        page.evaluate("""async encoded => {
          const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          await waterRwyUploadAnglePhoto_(new File([bytes], 'interrupted.png', {type:'image/png'}));
          _waterSurveySaveDraft_ = originalDraftSave;
        }""", base64.b64encode(PNG).decode())
        assert page.evaluate("uploadCalls.length") == 0
        context.set_offline(True)
        assert "reference was not saved" in page.locator("#water-rwy-draft-status").inner_text()
        page.evaluate("""() => {
          window.originalSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key === 'mba_water_runway_survey_draft_v1:pilot-a') throw new Error('simulated interruption');
            return originalSetItem.call(this, key, value);
          };
        }""")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openWaterRunwaySurveyTool()")
        page.wait_for_function("waterRunwaySurveyState.pendingAnglePhoto && waterRunwaySurveyState.pendingAnglePhoto.id")
        recovered = page.evaluate("structuredClone(waterRunwaySurveyState.pendingAnglePhoto)")
        assert recovered["id"] not in [first["id"], second["id"]]
        assert page.evaluate("waterRunwaySurveyState.captures.map(c => c.photo.id)") == [first["id"], second["id"]]
        measure(page, 420, 5.2)
        assert page.evaluate("waterRunwaySurveyState.captures[2].photo.id") == recovered["id"]
        page.evaluate("""async () => {
          const original = surveyPhotoStorage.save;
          surveyPhotoStorage.save = async () => { throw new Error('simulated quota'); };
          try { await waterRwyUploadAnglePhoto_(new File(['x'], 'error.png', {type:'image/png'})); }
          finally { surveyPhotoStorage.save = original; }
        }""")
        assert "simulated quota" in page.locator("#water-rwy-draft-status").inner_text()
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto") is None
        assert page.evaluate("uploadCalls.length") == 0
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_outbox_v1'))[0].id") == "legacy"
        page.once("dialog", lambda dialog: dialog.accept())
        page.evaluate("waterRwyCancelPhotoIntent_()")
        page.evaluate("""async () => {
          waterRunwaySurveyState.pendingAnglePhoto = {name:'legacy.jpg',status:'queued',url:'legacy'};
          await waterRwyUploadAnglePhoto_(new File(['x'], 'new.png', {type:'image/png'}));
        }""")
        assert page.evaluate("waterRunwaySurveyState.pendingAnglePhoto.name") == "legacy.jpg"
        assert "existing pending photo" in page.locator("#water-rwy-draft-status").inner_text()
        page.evaluate("""() => {
          closeWaterRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-b';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-b';
          openWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 0
        assert page.evaluate("""async id => {
          try { await surveyPhotoStorage.read(id); return false; } catch (_) { return true; }
        }""", first["id"])
        page.evaluate("""() => {
          closeWaterRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-a-other-spreadsheet';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-a-other-spreadsheet';
          openWaterRunwaySurveyTool();
        }""")
        assert page.evaluate("waterRunwaySurveyState.captures.length") == 0
        assert page.evaluate("""async id => {
          try { await surveyPhotoStorage.read(id); return false; } catch (_) { return true; }
        }""", first["id"])
        context.close()
    print("PASS: water survey offline photos, recovery, measurement binding and account isolation")
finally:
    server.shutdown()
