(function () {
  'use strict';
  const DB = 'flightdeck-survey-photos', STORE = 'photos';

  function actor() {
    const saved = window.__PWA_TOOL_PACKAGE_ACTOR__?.() || '';
    const current = window.__PWA_OAUTH_ACTOR_KEY__?.() || '';
    if (!saved || (current && current !== saved)) throw new Error('Authenticated reference account is unavailable or changed.');
    return saved;
  }
  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('draft', ['actor', 'draftId']);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Photo database could not be opened.'));
      request.onblocked = () => reject(new Error('Photo storage is blocked by another tab.'));
    });
  }
  async function digest(blob) {
    const bytes = await blob.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
  }
  async function read(id) {
    const binding = actor(), db = await database();
    try {
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly'), request = tx.objectStore(STORE).get(id);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Photo read failed.'));
        tx.onabort = () => reject(tx.error || new Error('Photo read failed.'));
      });
      if (actor() !== binding) throw new Error('Account changed while reading a photo.');
      if (!record || record.actor !== binding) throw new Error('Photo not found for this account.');
      if (!(record.blob instanceof Blob) || record.blob.size !== record.size ||
          record.blob.type !== record.mimeType || await digest(record.blob) !== record.sha256) {
        throw new Error('Photo contents failed verification.');
      }
      if (actor() !== binding) throw new Error('Account changed while verifying a photo.');
      return record;
    } finally { db.close(); }
  }
  async function save(metadata, blob) {
    const binding = actor();
    if (!metadata || !metadata.draftId || !metadata.location || !metadata.direction ||
        !metadata.source || !metadata.name || !metadata.capturedAt ||
        !(blob instanceof Blob) || !blob.size || !blob.type.startsWith('image/')) {
      throw new Error('Photo or survey association is invalid.');
    }
    const record = { ...metadata, id: 'photo_' + crypto.randomUUID(), actor: binding,
      mimeType: blob.type, size: blob.size, sha256: await digest(blob), blob };
    if (actor() !== binding) throw new Error('Account changed before saving a photo.');
    const db = await database();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).add(record);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error || new Error('Photo storage write failed.'));
        tx.onerror = () => {};
      });
    } finally { db.close(); }
    const verified = await read(record.id);
    if (verified.actor !== binding || verified.sha256 !== record.sha256) throw new Error('Stored photo verification failed.');
    const { blob: ignored, ...reference } = verified;
    return reference;
  }
  async function list(draftId) {
    const binding = actor(), db = await database();
    try {
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const request = tx.objectStore(STORE).index('draft').getAll(IDBKeyRange.only([binding, draftId]));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Photo recovery failed.'));
        tx.onabort = () => reject(tx.error || new Error('Photo recovery failed.'));
      });
      if (actor() !== binding) throw new Error('Account changed while recovering photos.');
      return records.filter(record => !record.removed).map(({ blob, ...reference }) => reference);
    } finally { db.close(); }
  }
  async function remove(id) {
    const binding = actor(), db = await database();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite'), store = tx.objectStore(STORE), request = store.get(id);
        request.onsuccess = () => {
          if (!request.result || request.result.actor !== binding || actor() !== binding) { tx.abort(); return; }
          store.put({ ...request.result, removed: true });
        };
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error || new Error('Photo could not be removed from this draft.'));
        tx.onerror = () => {};
      });
    } finally { db.close(); }
  }
  window.surveyPhotoStorage = { save, read, list, remove };
})();
