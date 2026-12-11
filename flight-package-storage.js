(function () {
  'use strict';
  window.openFlightPackageDatabase = async function () {
    function open(version) {
      return new Promise((resolve, reject) => {
        const request = version === undefined ? indexedDB.open('flightapp-transfer-test')
          : indexedDB.open('flightapp-transfer-test', version);
        let blocked = false;
        request.onupgradeneeded = () => {
          if (blocked) { request.transaction.abort(); return; }
          if (!request.result.objectStoreNames.contains('packages')) request.result.createObjectStore('packages');
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => db.close();
          if (blocked) db.close();
          else resolve(db);
        };
        request.onerror = () => reject(request.error || new Error('Could not open offline package storage.'));
        request.onblocked = () => {
          blocked = true;
          reject(new Error('Offline package storage upgrade is blocked. Close other Flight App tabs/windows and retry. Existing data is preserved.'));
        };
      });
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const db = await open();
      if (db.objectStoreNames.contains('packages')) return db;
      const version = db.version + 1;
      db.close();
      let upgraded;
      try { upgraded = await open(version); }
      catch (error) {
        // Another tab may have upgraded between inspection and open.
        if (error.name === 'VersionError') continue;
        throw error;
      }
      if (upgraded.objectStoreNames.contains('packages')) return upgraded;
      upgraded.close();
    }
    throw new Error('Offline package storage schema changed during initialization. Close other Flight App tabs/windows and retry. Existing data is preserved.');
  };

  window.verifyFlightPackageIntegrity = async function (record) {
    if (!Number.isSafeInteger(record?.bytes) || record.bytes <= 0 ||
        typeof record.digest !== 'string' || !/^[0-9a-f]{64}$/.test(record.digest)) {
      throw new Error('Offline package integrity metadata is missing or invalid. Update the existing API deployment.');
    }
    if (record.json !== undefined && typeof record.json !== 'string') {
      throw new Error('Offline package serialized JSON must be a string.');
    }
    const json = record.json !== undefined ? record.json : JSON.stringify(record.package);
    if (typeof json !== 'string') throw new Error('Offline package record has no payload.');
    const bytes = new TextEncoder().encode(json);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      value => value.toString(16).padStart(2, '0')).join('');
    const diagnostics = { expectedBytes: record.bytes, receivedBytes: bytes.length,
      expectedSha256: record.digest, receivedSha256: digest,
      serialization: record.json !== undefined ? 'original-json' : 'legacy-object' };
    if (bytes.length !== record.bytes || digest !== record.digest) {
      throw Object.assign(new Error('Offline package integrity check failed. Expected UTF-8 bytes: ' + record.bytes +
        '; received: ' + bytes.length + '. Expected SHA-256: ' + record.digest + '; received: ' + digest +
        '. ' + (record.json === undefined ? 'Legacy object serialization may differ; update the existing API deployment for original JSON transfer. ' : '') +
        'The previous package was preserved.'), { diagnostics });
    }
    let pack;
    try { pack = JSON.parse(json); }
    catch { throw new Error('Verified offline package contains invalid JSON. The previous package was preserved.'); }
    return { pack, json, diagnostics };
  };

  window.readFlightPackageRecoveries = async function () {
    const db = await window.openFlightPackageDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readonly');
        const records = [];
        const request = tx.objectStore('packages').openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          if (String(cursor.key).startsWith('recovery:')) records.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        };
        tx.oncomplete = () => resolve(records);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not read preserved flight recovery data.'));
      });
    } finally { db.close(); }
  };

  // The journal and recovery records commit with the package. LocalStorage cleanup
  // is repeatable after an interrupted refresh and never precedes durable recovery.
  window.completeFlightPackageReconciliation = async function () {
    const db = await window.openFlightPackageDatabase();
    try {
      const plan = await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readonly');
        const request = tx.objectStore('packages').get('pending-reconciliation');
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not read mission refresh journal.'));
      });
      if (!plan) return null;
      for (const change of plan.changes) {
        const current = localStorage.getItem(change.key);
        if (current === change.after) continue;
        if (current !== change.before) {
          throw new Error('Mission refresh recovery found a concurrent local edit in ' + change.key +
            '. Saved recovery data is preserved; close other Flight App windows before retrying.');
        }
        if (change.after === null) localStorage.removeItem(change.key);
        else localStorage.setItem(change.key, change.after);
      }
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        tx.objectStore('packages').delete('pending-reconciliation');
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not finish mission refresh recovery.'));
      });
      return plan.summary;
    } finally { db.close(); }
  };

  // Same record contract and database as the original OAuth transfer page.
  window.saveVerifiedFlightPackage = async function (transfer, inspect, progress = () => {}) {
    progress('Verifying downloaded package...');
    const { pack, json, diagnostics } = await window.verifyFlightPackageIntegrity(transfer);
    progress('Package integrity verified. Expected/received UTF-8 bytes: ' + diagnostics.expectedBytes + '/' +
      diagnostics.receivedBytes + '; expected/received SHA-256: ' + diagnostics.expectedSha256 + '/' + diagnostics.receivedSha256 + '.');
    if (pack?.kind !== 'flightapp.offline-package' || pack.schemaVersion !== 1) {
      throw new Error('Unsupported offline package format.');
    }
    if (pack.syncActorKey && pack.syncActorKey !== transfer.actorKey) {
      throw new Error('Package synchronization identity does not match the authenticated transfer. The previous package was preserved.');
    }
    const result = await inspect(pack);
    if (!result?.pack) throw new Error('Downloaded package could not be inspected.');
    const record = { package: pack, json, bytes: transfer.bytes, digest: transfer.digest,
      savedAt: new Date().toISOString() };
    progress('Saving verified package on this device...');
    const db = await window.openFlightPackageDatabase();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        let failure;
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(failure || tx.error || new Error('Offline package save failed. The previous package was preserved.'));
        const store = tx.objectStore('packages');
        const pending = store.get('pending-reconciliation');
        pending.onsuccess = () => {
          if (pending.result) {
            failure = new Error('An interrupted mission refresh needs recovery. Restart Flight App before downloading again. Existing data is preserved.');
            tx.abort();
            return;
          }
          store.put(record, 'latest');
          if (result.refreshPlan) {
            for (const recovery of result.refreshPlan.recoveries) store.put(recovery.value, recovery.key);
            for (const key of result.refreshPlan.deleteRecoveries) store.delete(key);
            store.put({ changes: result.refreshPlan.changes, summary: result.refreshPlan.summary }, 'pending-reconciliation');
          }
        };
      });
    } finally { db.close(); }
    if (result.refreshPlan) {
      try { await window.completeFlightPackageReconciliation(); }
      catch (error) {
        throw Object.assign(new Error('Verified package and recovery records were saved, but local cleanup is unfinished: ' +
          error.message + ' Restart the app to retry recovery before using the package.'), { packageSaved: true });
      }
    }
    return { ...result, integrityDiagnostics: diagnostics };
  };
})();
