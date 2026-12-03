"""Native IndexedDB schema migration fixtures only; no Google calls or user profile."""
import hashlib
import json
from pathlib import Path
import re

from playwright.sync_api import sync_playwright


root = Path(__file__).resolve().parent.parent
html = (root / "index.html").read_text(encoding="utf8")
reader = re.search(r"^async function readOfflineMissionPackage_\([\s\S]*?^\}", html, re.M).group()
verifier = re.search(r"^    async function _verifyOfflineMissionPackage_\([\s\S]*?^    \}", html, re.M).group()
package = {"kind": "flightapp.offline-package", "schemaVersion": 1, "missions": [],
           "references": {}, "completeness": {"ready": False}}
text = json.dumps(package, separators=(",", ":"))
legacy = {"package": package, "bytes": len(text.encode()), "digest": hashlib.sha256(text.encode()).hexdigest(),
          "savedAt": "2026-12-01"}
transfer = {"json": text, "bytes": legacy["bytes"], "digest": legacy["digest"]}

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    for scenario in ["fresh", "missing-v1", "valid-v1", "missing-v3", "blocked"]:
        context = browser.new_context()
        context.route("http://localhost:8000/storage-fixture.html",
                      lambda route: route.fulfill(body='<script src="./flight-package-storage.js"></script>',
                                                  content_type="text/html"))
        page = context.new_page()
        page.goto("http://localhost:8000/storage-fixture.html")
        page.add_script_tag(content=reader + "\n" + verifier)
        page.evaluate("""() => {
          localStorage.setItem('mba_outbox_v1','keep-queue');
          localStorage.setItem('draft-sentinel','keep-draft');
        }""")
        if scenario != "fresh":
            page.evaluate("""async ({version,valid,record,hold}) => {
              const db = await new Promise((resolve,reject)=>{
                const req=indexedDB.open('flightapp-transfer-test',version);
                req.onupgradeneeded=()=>{
                  req.result.createObjectStore('map-sentinel');
                  if(valid)req.result.createObjectStore('packages');
                };
                req.onerror=()=>reject(req.error);req.onsuccess=()=>resolve(req.result);
              });
              await new Promise((resolve,reject)=>{
                const tx=db.transaction(valid?['map-sentinel','packages']:['map-sentinel'],'readwrite');
                tx.objectStore('map-sentinel').put('keep-map','tile');
                if(valid)tx.objectStore('packages').put(record,'latest');
                tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
              });
              if(hold)window.heldDatabase=db;else db.close();
            }""", {"version": 3 if scenario == "missing-v3" else 1, "valid": scenario == "valid-v1",
                   "record": legacy, "hold": scenario == "blocked"})
        if scenario == "blocked":
            # Both reader and writer must report blocked upgrades, not hang or falsely succeed.
            for expression in [
                "readOfflineMissionPackage_()",
                "saveVerifiedFlightPackage(window.transfer, pack=>({pack}))"
            ]:
                page.evaluate("value=>{window.transfer=value}", transfer)
                error = page.evaluate("async () => {try {await " + expression +
                                      "; return 'unexpected success';} catch(e){return e.message;}}")
                assert "upgrade is blocked" in error, error
                assert "Existing data is preserved" in error
                # Release the unmanaged blocker so the rejected upgrade can abort cleanly.
                page.evaluate("() => {window.heldDatabase.close();}")
                page.wait_for_timeout(100)
                # Reopen an unmanaged v1 connection for the next blocked attempt.
                page.evaluate("""async () => {window.heldDatabase=await new Promise((resolve,reject)=>{
                  const req=indexedDB.open('flightapp-transfer-test');
                  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
                });}""")
            page.evaluate("() => {window.heldDatabase.close();}")
            page.wait_for_timeout(100)
        saved = page.evaluate("readOfflineMissionPackage_()")
        if scenario == "valid-v1":
            assert saved == legacy  # No rewrite of the laptop's existing package.
            assert page.evaluate("_verifyOfflineMissionPackage_()") == package
        else:
            assert saved is None
        db_info = page.evaluate("""async () => {const db=await openFlightPackageDatabase();
          const info={version:db.version,stores:[...db.objectStoreNames]};db.close();return info;}""")
        assert "packages" in db_info["stores"]
        assert db_info["version"] == (4 if scenario == "missing-v3" else 2 if scenario in ["missing-v1", "blocked"] else 1)
        page.evaluate("async value=>saveVerifiedFlightPackage(value,pack=>({pack}))", transfer)
        record = page.evaluate("readOfflineMissionPackage_()")
        assert record["json"] == text
        assert record["package"] == package
        assert page.evaluate("_verifyOfflineMissionPackage_()") == package
        # A versionchange notification must close helper-owned connections.
        page.evaluate("""async () => {
          const managed=await openFlightPackageDatabase();
          await new Promise((resolve,reject)=>{
            const req=indexedDB.open('flightapp-transfer-test',managed.version+1);
            req.onsuccess=()=>{req.result.close();resolve();};
            req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Managed connection blocked upgrade'));
          });
        }""")
        if scenario != "fresh":
            assert page.evaluate("""async () => {const db=await openFlightPackageDatabase();try{
              return await new Promise((resolve,reject)=>{const req=db.transaction('map-sentinel').objectStore('map-sentinel').get('tile');
                req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
            }finally{db.close();}}""") == "keep-map"
        assert page.evaluate("localStorage.getItem('mba_outbox_v1')") == "keep-queue"
        assert page.evaluate("localStorage.getItem('draft-sentinel')") == "keep-draft"
        context.close()
        print("PASS: IndexedDB " + scenario + ", reader/writer verification and non-destructive preservation")
    browser.close()
