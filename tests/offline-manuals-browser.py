"""Exercise real OAuth transport and IndexedDB using isolated HTTP/Drive fixtures."""
import hashlib
import base64
import http.server
import json
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright


def pdf(text):
    stream = b"BT /F1 14 Tf 30 100 Td (" + text.encode() + b") Tj ET\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"endstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(out))
        out.extend(str(i).encode() + b" 0 obj\n" + obj + b"\nendobj\n")
    start = len(out)
    out.extend(b"xref\n0 6\n0000000000 65535 f \n")
    for offset in offsets[1:]:
        out.extend(f"{offset:010d} 00000 n \n".encode())
    out.extend(b"trailer << /Size 6 /Root 1 0 R >>\nstartxref\n" + str(start).encode() + b"\n%%EOF\n")
    return bytes(out)


url = "http://127.0.0.1:18746/index.html"
files = {"fixtureFileId123": pdf("First manual"), "fixtureFileId456": pdf("Second manual"),
         "fixtureImageId789": base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/oAAAAABJRU5ErkJggg=="),
         "fixtureNativeId000": pdf("Exported Google document")}
catalog = [
    {"rowNumber": 2, "tail": "N123", "docType": "POH", "docName": "Handbook",
     "driveFileId": "fixtureFileId123", "revision": "A", "critical": True, "expiryDate": "2035-01-01"},
    {"rowNumber": 3, "tail": "N456", "docType": "CHECKLIST", "docName": "Checklist",
     "driveFileId": "fixtureFileId456", "revision": "B", "required": True, "expiryDate": "2020-01-01"},
    {"rowNumber": 4, "tail": "N456", "docType": "PHOTO", "docName": "diagram.png",
     "driveFileId": "fixtureImageId789"},
    {"rowNumber": 5, "tail": "N123", "docType": "PROCEDURES", "docName": "Google document",
     "driveFileId": "fixtureNativeId000"},
]
mode = {"fail": "", "update": False, "version": "1"}
root = Path(__file__).resolve().parent.parent


class FixtureServer(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(root), **kwargs)

    def log_message(self, *args):
        pass

    def copyfile(self, source, outputfile):
        try:
            super().copyfile(source, outputfile)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path.split("?")[0] == "/service-worker.js":
            content = (root / "service-worker.js").read_text(encoding="utf-8")
            if mode["update"]:
                content = content.replace("flightdeck-shell-v31", "flightdeck-shell-v32")
            data = content.encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            super().do_GET()


server = http.server.ThreadingHTTPServer(("127.0.0.1", 18746), FixtureServer)
threading.Thread(target=server.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory(prefix="flightapp-manuals-") as profile, sync_playwright() as pw:
    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True)

    def script_api(route):
        action = route.request.post_data_json["parameters"][0]
        if action == "flightSyncReady":
            result = {"authenticated": True, "protocol": 1, "actorKey": "actor-a",
                      "writesEnabled": False, "capabilities": {"offlineManuals": 1}}
        elif action == "getOfflineManualsMetadata":
            result = {"success": True, "actorKey": "actor-a", "docs": catalog}
        else:
            route.abort()
            return
        route.fulfill(json={"done": True, "response": {"result": result}})

    def drive(route):
        assert route.request.headers.get("authorization") == "Bearer fixture-token"
        file_id = route.request.url.split("/files/")[1].split("?")[0].split("/")[0]
        data = files[file_id]
        native = file_id == "fixtureNativeId000"
        mime_type = "image/png" if file_id == "fixtureImageId789" else \
            "application/vnd.google-apps.document" if native else "application/pdf"
        if "alt=media" in route.request.url or "/export?" in route.request.url:
            if mode["fail"] == "interrupted" and file_id == "fixtureFileId123":
                route.abort("connectionreset")
            elif mode["fail"] == "html" and file_id == "fixtureFileId123":
                route.fulfill(status=200, content_type="text/html", body="<html>Sign in</html>")
            else:
                route.fulfill(status=200, content_type="application/pdf" if native else mime_type, body=data)
        else:
            if mode["fail"] == "forbidden" and file_id == "fixtureFileId123":
                route.fulfill(status=403, content_type="application/json", body='{"error":{"message":"denied"}}')
                return
            checksum = hashlib.sha256(data).hexdigest()
            if mode["fail"] == "checksum" and file_id == "fixtureFileId123":
                checksum = "0" * 64
            metadata = {"id": file_id, "mimeType": mime_type,
                        "version": mode["version"] if file_id == "fixtureFileId123" else "1"}
            if not native:
                metadata.update({"size": str(len(data)), "sha256Checksum": checksum})
            route.fulfill(json=metadata)

    context.route("https://script.googleapis.com/**", script_api)
    context.route("https://www.googleapis.com/drive/v3/files/**", drive)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("typeof openAircraftDocsModal === 'function' && typeof window.offlineManuals?.open === 'function'")
    page.evaluate("navigator.serviceWorker.ready")
    page.wait_for_function("navigator.serviceWorker.controller")
    page.evaluate("""() => {
      localStorage.setItem('mba_cache_mission_OFL270101-12345', '{"fixture":"draft"}');
      localStorage.setItem('mba_outbox_v1', '[]');
      localStorage.setItem('mba_tool_sync_v1', JSON.stringify({operations:[{
        id:'tool_update_fixture',method:'savePassengerToDB',args:[{name:'Fixture Passenger',weight:67}],
        actorKey:'actor-a',status:'pending'
      }],receipts:[]}));
      let cb;
      const oauth = {initTokenClient(config) {cb = config.callback; return {requestAccessToken() {}};},
        hasGrantedAllScopes() {return true;}};
      const transport = createFlightOAuthTransport({oauth, fetch:window.fetch.bind(window)});
      window.__PWA_HTTP_TRANSPORT__ = (name, args) => transport.call(name, args);
      window.__PWA_OAUTH_ACTOR_KEY__ = () => transport.getReadiness()?.actorKey || '';
      window.__PWA_MANUAL_DOWNLOAD__ = (id, onMetadata) => transport.downloadManual(id, onMetadata);
      cb({access_token:'fixture-token',expires_in:3600});
    }""")
    page.wait_for_function("window.__PWA_OAUTH_ACTOR_KEY__() === 'actor-a'")
    page.evaluate("openAircraftDocsModal()")
    page.get_by_role("button", name="Download / Refresh Manuals").click()
    page.get_by_text("Finished: 4 downloaded, 0 failed.").wait_for()
    assert "Downloaded" in page.locator("#acft-docs-body").inner_text()
    page.locator("#acft-docs-body select").select_option("N456")
    page.get_by_text("EXPIRED", exact=False).wait_for()

    mode["version"] = "2"
    mode["fail"] = "html"
    page.get_by_role("button", name="Download / Refresh Manuals").click()
    page.get_by_text("Finished: 3 downloaded, 1 failed.").wait_for()
    page.locator("#acft-docs-body select").select_option("N123")
    page.get_by_text("Outdated", exact=False).wait_for()
    assert "Previous download retained" in page.locator("#acft-docs-body").inner_text()
    mode["fail"] = "interrupted"
    page.evaluate("offlineManuals.refresh()")
    assert "Previous download retained" in page.locator("#acft-docs-body").inner_text()
    mode["fail"] = "checksum"
    page.evaluate("offlineManuals.refresh()")
    assert "checksum mismatch" in page.locator("#acft-docs-body").inner_text()
    mode["fail"] = "forbidden"
    page.evaluate("offlineManuals.refresh()")
    assert "Drive request failed (403)" in page.locator("#acft-docs-body").inner_text()
    assert "Previous download retained" in page.locator("#acft-docs-body").inner_text()
    page.evaluate("""() => {
      window.__PWA_OAUTH_ACTOR_KEY__ = () => 'actor-b';
      window.dispatchEvent(new Event('pwa-flight-sync-state'));
    }""")
    page.get_by_text("No downloaded manual catalog for this account.").wait_for()
    page.evaluate("""() => {
      window.__PWA_OAUTH_ACTOR_KEY__ = () => 'actor-a';
      window.dispatchEvent(new Event('pwa-flight-sync-state'));
    }""")
    page.get_by_text("Outdated", exact=False).wait_for()
    mode["update"] = True
    page.evaluate("navigator.serviceWorker.getRegistration().then(registration => registration.update())")
    page.wait_for_function("navigator.serviceWorker.getRegistration().then(r => !!r.waiting)")
    context.close()

    context = pw.chromium.launch_persistent_context(profile, channel="msedge", headless=True, offline=True)
    page = context.pages[0]
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_function("typeof openAircraftDocsModal === 'function'")
    page.wait_for_function("caches.keys().then(keys => keys.includes('flightdeck-shell-v31'))")
    page.evaluate("openAircraftDocsModal()")
    page.get_by_text("Outdated", exact=False).wait_for()
    with page.expect_popup() as popup_info:
        page.get_by_role("button", name="Open downloaded PDF").first.click()
    popup = popup_info.value
    popup.wait_for_url("blob:**")
    restored = page.evaluate("async url => Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()))", popup.url)
    assert bytes(restored) == files["fixtureFileId123"]
    page.locator("#acft-docs-body select").select_option("N456")
    with page.expect_download() as download_info:
        page.get_by_role("button", name="Save downloaded file").click()
    download = download_info.value
    assert Path(download.path()).read_bytes() == files["fixtureImageId789"]
    assert page.evaluate("localStorage.getItem('mba_cache_mission_OFL270101-12345')") == '{"fixture":"draft"}'
    assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == "[]"
    saved_tools = page.evaluate("JSON.parse(localStorage.getItem('mba_tool_sync_v1'))")
    assert saved_tools["operations"][0]["id"] == "tool_update_fixture"
    assert saved_tools["operations"][0]["args"][0]["name"] == "Fixture Passenger"
    assert saved_tools["operations"][0]["status"] == "pending"
    context.close()
server.shutdown()
print("PASS: authenticated PDFs persist by account and reopen offline after failed refresh and restart")
