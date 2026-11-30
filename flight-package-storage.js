(function () {
  'use strict';
  // Same record contract and database as the original OAuth transfer page.
  window.saveVerifiedFlightPackage = async function (transfer, inspect, progress = () => {}) {
    if (!transfer?.package || !Number.isSafeInteger(transfer.bytes) || transfer.bytes <= 0 ||
        typeof transfer.digest !== 'string' || !/^[0-9a-f]{64}$/.test(transfer.digest)) {
      throw new Error('Download has no valid package integrity metadata. Update the existing API deployment.');
    }
    progress('Verifying downloaded package...');
    const json = JSON.stringify(transfer.package);
    const bytes = new TextEncoder().encode(json);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      value => value.toString(16).padStart(2, '0')).join('');
    if (bytes.length !== transfer.bytes || digest !== transfer.digest) {
      throw new Error('Downloaded package integrity check failed. The previous package was preserved.');
    }
    if (transfer.package.kind !== 'flightapp.offline-package' || transfer.package.schemaVersion !== 1) {
      throw new Error('Unsupported offline package format.');
    }
    const result = inspect(transfer.package);
    if (!result?.pack) throw new Error('Downloaded package could not be inspected.');
    const record = { package: transfer.package, bytes: transfer.bytes, digest,
      savedAt: new Date().toISOString() };
    progress('Saving verified package on this device...');
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('flightapp-transfer-test', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('packages')) request.result.createObjectStore('packages');
      };
      let blocked = false;
      request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
      request.onerror = () => reject(request.error || new Error('Could not open offline package storage.'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Offline package storage is blocked. Close other Flight App tabs and retry.'));
      };
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(tx.error || new Error('Offline package save failed. The previous package was preserved.'));
        tx.objectStore('packages').put(record, 'latest');
      });
    } finally { db.close(); }
    return result;
  };
})();
