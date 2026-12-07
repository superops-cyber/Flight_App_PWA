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
    const result = inspect(pack);
    if (!result?.pack) throw new Error('Downloaded package could not be inspected.');
    const record = { package: pack, json, bytes: transfer.bytes, digest: transfer.digest,
      savedAt: new Date().toISOString() };
    progress('Saving verified package on this device...');
    const db = await window.openFlightPackageDatabase();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Offline package save failed. The previous package was preserved.'));
        tx.objectStore('packages').put(record, 'latest');
      });
    } finally { db.close(); }
    return { ...result, integrityDiagnostics: diagnostics };
  };
})();
