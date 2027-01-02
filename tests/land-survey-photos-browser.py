"""Verify durable land survey images using a persistent offline browser profile."""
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
    page.wait_for_function("typeof openRunwaySurveyTool === 'function' && !!window.surveyPhotoStorage")
    page.evaluate("""actor => {
      window.__PWA_TOOL_PACKAGE_ACTOR__ = () => actor;
      window.__PWA_OAUTH_ACTOR_KEY__ = () => actor;
      window.appData = {airports:[{icao:'SBXX',runwayIdent:'09',
        runwaySurfaceActual:'Asphalt',runwayLength:1200,runwayHeading:90,name:'Fixture'}],missions:[]};
      appData = window.appData;
    }""", actor)


try:
    with tempfile.TemporaryDirectory(prefix="land-survey-photos-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)
        context.route("https://script.google.com/**", lambda route: route.abort())
        context.route("https://script.googleapis.com/**", lambda route: route.abort())
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        page.evaluate("navigator.serviceWorker.ready")
        setup(page)
        context.set_offline(True)
        page.evaluate("""() => {
          window.uploadCalls = [];
          window.runOrQueueServerAction = action => uploadCalls.push(action);
          localStorage.setItem('mba_outbox_v1', JSON.stringify([{id:'legacy',method:'uploadRunwaySurveyPhoto'}]));
          openRunwaySurveyTool();
          document.getElementById('rwysurvey-rwy').value = '09';
          _rwySurveyOnRunwayChange_();
        }""")
        page.locator("#rwysurvey-photo-library-input").set_input_files({
            "name": "sample.png", "mimeType": "image/png", "buffer": PNG})
        page.wait_for_function("runwaySurveyToolState.photos.length === 1 && runwaySurveyToolState.photos[0].id")
        page.wait_for_function("""() => {
          const d = JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a'));
          return d && d.state.photos.length === 1;
        }""")
        photo = page.evaluate("structuredClone(runwaySurveyToolState.photos[0])")
        record = page.evaluate("""async id => {
          const r = await surveyPhotoStorage.read(id);
          return {...r, blob: Array.from(new Uint8Array(await r.blob.arrayBuffer()))};
        }""", photo["id"])
        assert record["actor"] == "pilot-a"
        assert record["draftId"] == page.evaluate("runwaySurveyToolState.surveyDraftId")
        assert record["location"] == "SBXX" and record["direction"] == "09"
        assert record["originalName"] == "sample.png" and record["source"] == "library"
        assert record["mimeType"].startswith("image/") and record["size"] == len(record["blob"])
        assert hashlib.sha256(bytes(record["blob"])).hexdigest() == record["sha256"]
        assert len(record["blob"]) > 0
        assert page.evaluate("uploadCalls.length") == 0
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_outbox_v1'))[0].id") == "legacy"
        assert page.locator("#rwysurvey-photo-list").inner_text().find("View offline") >= 0
        page.evaluate("""encoded => {
          window.originalPhotoSave = surveyPhotoStorage.save;
          window.photoGate = new Promise(resolve => { window.releasePhotoGate = resolve; });
          surveyPhotoStorage.save = async () => {
            window.photoGateStarted = true;
            await photoGate;
            throw new Error('simulated quota');
          };
          const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          window.pendingPhotoCapture = _rwySurveyUploadSelectedPhotos_(
            [new File([bytes], 'pending.png', {type:'image/png'})], 'library');
        }""", base64.b64encode(PNG).decode())
        page.wait_for_function("window.photoGateStarted")
        page.evaluate("submitRunwaySurveyTool()")
        assert "Wait for photo storage" in page.locator("#rwysurvey-sync-status").inner_text()
        page.evaluate("""async () => {
          releasePhotoGate();
          await pendingPhotoCapture;
          surveyPhotoStorage.save = originalPhotoSave;
        }""")
        assert "simulated quota" in page.locator("#rwysurvey-draft-status").inner_text()
        page.evaluate("""async () => {
          const save = surveyPhotoStorage.save;
          surveyPhotoStorage.save = async () => { throw new Error('simulated quota'); };
          try {
            await _rwySurveyUploadSelectedPhotos_(
              [new File(['fixture'], 'failure.png', {type:'image/png'})], 'library');
          } finally { surveyPhotoStorage.save = save; }
        }""")
        assert "simulated quota" in page.locator("#rwysurvey-draft-status").inner_text()
        assert page.evaluate("runwaySurveyToolState.photos.length") == 1

        # Simulate closing after the IndexedDB commit but before the reference is saved.
        page.evaluate("""() => {
          window.originalDraftSave = _rwySurveySavePartialDraft_;
          window.saveCount = 0;
          _rwySurveySavePartialDraft_ = function() {
            if (++saveCount === 2) return false;
            return originalDraftSave();
          };
        }""")
        page.evaluate("""async encoded => {
          const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          const file = new File([bytes], 'interrupted.png', {type:'image/png'});
          await _rwySurveyUploadSelectedPhotos_([file], 'obstacle-angle',
            {association:{fromThreshold:'09', checkpointDistanceM:50}});
          _rwySurveySavePartialDraft_ = originalDraftSave;
        }""", base64.b64encode(PNG).decode())
        assert "reference was not saved" in page.locator("#rwysurvey-draft-status").inner_text()
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')).state.photos.length") == 1
        page.evaluate("""() => {
          window.originalSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key === 'mba_runway_survey_draft_v2:pilot-a') throw new Error('simulated interruption');
            return originalSetItem.call(this, key, value);
          };
        }""")
        context.close()

        context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
        page = context.pages[0]
        page.goto(url, wait_until="domcontentloaded")
        setup(page)
        page.evaluate("openRunwaySurveyTool()")
        page.wait_for_function("runwaySurveyToolState.photos.length === 2")
        assert page.evaluate("runwaySurveyToolState.ui.obstaclePhoto.association.checkpointDistanceM") == 50
        assert page.evaluate("JSON.parse(localStorage.getItem('mba_runway_survey_draft_v2:pilot-a')).state.photos.length") == 2
        assert page.evaluate("async id => (await surveyPhotoStorage.read(id)).size", photo["id"]) == record["size"]
        with page.expect_popup() as popup_info:
            page.locator("#rwysurvey-photo-list button", has_text="View offline").first.click()
        popup = popup_info.value
        popup.wait_for_selector("img")
        assert popup.evaluate("document.querySelector('img').naturalWidth") > 0
        popup.close()
        page.evaluate("""() => {
          closeRunwaySurveyTool();
          window.__PWA_TOOL_PACKAGE_ACTOR__ = () => 'pilot-b';
          window.__PWA_OAUTH_ACTOR_KEY__ = () => 'pilot-b';
          openRunwaySurveyTool();
        }""")
        assert page.evaluate("runwaySurveyToolState.photos.length") == 0
        assert page.evaluate("""async id => {
          try { await surveyPhotoStorage.read(id); return false; } catch (_) { return true; }
        }""", photo["id"])
        context.close()
    print("Land survey photo offline restart, recovery and account isolation passed.")
finally:
    server.shutdown()
