(function () {
  'use strict';
  const DB = 'flightdeck-offline-manuals', STORE = 'records';
  let busy = false, selected = '', messages = {}, persistenceNote = '', lastRenderedActor = null;

  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Manual storage is blocked by another tab.'));
    });
  }
  async function read(key) {
    const db = await database();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly'), request = tx.objectStore(STORE).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        tx.onabort = () => reject(tx.error || new Error('Manual storage read failed.'));
      });
    } finally { db.close(); }
  }
  async function write(key, value) {
    const db = await database();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new Error('Manual storage write failed.'));
        tx.onerror = () => {};
      });
    } finally { db.close(); }
  }
  function activeActor() {
    return typeof window.__PWA_OAUTH_ACTOR_KEY__ === 'function' ? window.__PWA_OAUTH_ACTOR_KEY__() : '';
  }
  async function actor() { return activeActor() || await read('lastActor') || ''; }
  function fileId(doc) {
    if (/^[A-Za-z0-9_-]{10,}$/.test(doc.driveFileId || '')) return doc.driveFileId;
    try {
      const url = new URL(doc.driveUrl);
      if (!['drive.google.com', 'docs.google.com'].includes(url.hostname) || url.protocol !== 'https:') return '';
      const match = url.pathname.match(/\/d\/([A-Za-z0-9_-]{10,})(?:\/|$)/);
      const id = match ? match[1] : url.searchParams.get('id');
      return /^[A-Za-z0-9_-]{10,}$/.test(id || '') ? id : '';
    } catch { return ''; }
  }
  const docKey = doc => JSON.stringify([doc.tail, doc.docType, doc.docName].map(value =>
    String(value || '').trim().toUpperCase()));
  const key = (actorKey, suffix) => JSON.stringify([actorKey, suffix]);
  const signature = doc => JSON.stringify([fileId(doc), doc.revision || '', doc.updatedAt || '']);
  function assertActor(actorKey) {
    if (!activeActor() || activeActor() !== actorKey) throw new Error('Authenticated account changed. Refresh stopped.');
  }
  async function digest(bytes) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function validateDocument(bytes, mimeType, expectedHash) {
    const data = new Uint8Array(bytes);
    const head = new TextDecoder('ascii').decode(data.slice(0, 1024));
    const tail = new TextDecoder('ascii').decode(data.slice(Math.max(0, data.length - 2048)));
    if (!data.length || /^\s*(?:<!doctype\s+html|<html\b)/i.test(head)) throw new Error('Downloaded content is an error page or empty.');
    if (mimeType === 'application/pdf' && (!head.startsWith('%PDF-') || !tail.includes('%%EOF'))) {
      throw new Error('Downloaded content is not a complete PDF.');
    }
    const hash = await digest(bytes);
    if (expectedHash && hash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error('PDF checksum mismatch.');
    return hash;
  }
  function expired(doc) {
    if (!doc.expiryDate) return false;
    const date = new Date(doc.expiryDate);
    if (!Number.isFinite(date.getTime())) return false;
    date.setHours(23, 59, 59, 999);
    return date.getTime() < Date.now();
  }
  function element(tag, text, parent) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }
  async function render() {
    const body = document.getElementById('acft-docs-body');
    const subtitle = document.getElementById('acft-docs-subtitle');
    if (!body) return;
    if (!persistenceNote) {
      try {
        const persistent = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
        persistenceNote = persistent ? 'Persistent storage granted.' :
          'The browser may remove offline manuals under storage pressure. Do not rely on this as the only copy.';
      } catch (error) {
        console.warn('Persistent storage check failed:', error);
        persistenceNote = 'Persistent storage could not be confirmed; the browser may remove offline manuals.';
      }
    }
    const actorKey = await actor();
    const catalog = actorKey ? await read(key(actorKey, 'catalog')) : null;
    if (actorKey !== await actor()) return render();
    if (actorKey !== lastRenderedActor) {
      lastRenderedActor = actorKey;
      selected = '';
      messages = {};
    }
    body.replaceChildren();
    const refresh = element('button', busy ? 'Downloading…' : 'Download / Refresh Manuals', body);
    refresh.type = 'button'; refresh.className = 'btn blue darken-3'; refresh.disabled = busy;
    refresh.onclick = () => refreshManuals().catch(showError);
    const info = element('p', messages.status || (actorKey ? 'Manuals are stored on this device for its last authenticated account.' :
      'Authorize with Google, then download manuals.'), body);
    info.setAttribute('role', 'status');
    if (persistenceNote) element('p', persistenceNote, body);
    if (!catalog || !Array.isArray(catalog.docs)) {
      element('p', 'No downloaded manual catalog for this account.', body); return;
    }
    if (subtitle) subtitle.textContent = 'Last metadata refresh: ' + catalog.savedAt;
    const tails = [...new Set(catalog.docs.map(doc => doc.tail).filter(Boolean))].sort();
    if (!tails.includes(selected)) selected = tails[0] || '';
    const filter = element('select', '', body);
    filter.className = 'browser-default';
    tails.forEach(tail => { const option = element('option', tail, filter); option.value = tail; });
    filter.value = selected;
    filter.onchange = () => { selected = filter.value; render().catch(showError); };
    const list = element('div', '', body);
    for (const doc of catalog.docs.filter(item => item.tail === selected)) {
      const stored = await read(key(actorKey, docKey(doc)));
      const observed = await read(key(actorKey, 'version:' + docKey(doc)));
      if (actorKey !== await actor()) return render();
      const row = element('div', '', list);
      row.style.cssText = 'padding:10px 0;border-bottom:1px solid #ddd';
      element('strong', (doc.docType || 'Other') + ' — ' + (doc.docName || 'Document'), row);
      const flags = [];
      if (doc.critical) flags.push('CRITICAL');
      if (doc.required) flags.push('Required');
      if (doc.revision) flags.push('Rev ' + doc.revision);
      if (doc.effectiveDate) flags.push('Effective ' + doc.effectiveDate);
      if (doc.expiryDate) flags.push('Expiry ' + doc.expiryDate);
      if (expired(doc)) flags.push('EXPIRED');
      const outdated = stored && (stored.signature !== signature(doc) ||
        (observed && observed.fileId === fileId(doc) && observed.driveVersion !== stored.driveVersion));
      flags.push(!stored ? 'Missing' : outdated ? 'Outdated' : 'Downloaded');
      element('div', flags.join(' · '), row);
      const message = messages[docKey(doc)];
      if (message) element('div', message, row);
      if (stored) {
        const open = element('button', stored.mimeType === 'application/pdf' ? 'Open downloaded PDF' : 'Save downloaded file', row);
        open.type = 'button';
        open.onclick = () => {
          if (stored.mimeType !== 'application/pdf') {
            saveFile(actorKey, doc).catch(showError);
            return;
          }
          const popup = window.open('', '_blank');
          if (!popup) return showError(new Error('Allow popups to open the PDF.'));
          openPdf(actorKey, doc, popup).catch(error => { popup.close(); showError(error); });
        };
      }
    }
  }
  function showError(error) {
    messages.status = error.message || String(error);
    console.warn('Manuals:', error);
    render().catch(failure => {
      const body = document.getElementById('acft-docs-body');
      if (body) body.textContent = 'Manual storage error: ' + failure.message;
    });
  }
  async function openPdf(actorKey, doc, popup) {
    if (actorKey !== await actor()) throw new Error('Account changed; reopen the manuals list.');
    const stored = await read(key(actorKey, docKey(doc)));
    if (!stored || !(stored.file instanceof Blob)) throw new Error('Downloaded PDF is unavailable.');
    const bytes = await stored.file.arrayBuffer();
    await validateDocument(bytes, stored.mimeType, stored.hash);
    if (actorKey !== await actor()) throw new Error('Account changed; reopen the manuals list.');
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    popup.location.replace(url);
    setTimeout(() => URL.revokeObjectURL(url), 60 * 60 * 1000);
  }
  async function saveFile(actorKey, doc) {
    if (actorKey !== await actor()) throw new Error('Account changed; reopen the manuals list.');
    const stored = await read(key(actorKey, docKey(doc)));
    if (!stored || !(stored.file instanceof Blob)) throw new Error('Downloaded file is unavailable.');
    const bytes = await stored.file.arrayBuffer();
    await validateDocument(bytes, stored.mimeType, stored.hash);
    if (actorKey !== await actor()) throw new Error('Account changed; reopen the manuals list.');
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url; link.download = doc.docName || 'document'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
  }
  async function refreshManuals() {
    if (busy) return;
    const actorKey = activeActor();
    if (!actorKey || !navigator.onLine || typeof window.__PWA_MANUAL_DOWNLOAD__ !== 'function') {
      throw new Error('Connect and authorize with Google to download manuals.');
    }
    busy = true; messages = { status: 'Loading document catalog…' };
    try {
      try {
        const persistent = navigator.storage?.persist ? await navigator.storage.persist() : false;
        persistenceNote = persistent ? 'Persistent storage granted.' :
          'The browser may remove offline manuals under storage pressure. Do not rely on this as the only copy.';
      } catch (error) {
        console.warn('Persistent storage request failed:', error);
        persistenceNote = 'Persistent storage could not be confirmed; the browser may remove offline manuals.';
      }
      await render();
      const result = await window.__PWA_HTTP_TRANSPORT__('getOfflineManualsMetadata', []);
      assertActor(actorKey);
      if (!result || result.actorKey !== actorKey || !result.success || !Array.isArray(result.docs)) {
        throw new Error('Invalid or mismatched manuals catalog.');
      }
      const identities = new Set();
      for (const doc of result.docs) {
        if (!doc.tail || !Number.isInteger(doc.rowNumber) || identities.has(docKey(doc))) {
          throw new Error('Manual catalog contains invalid or duplicate identities.');
        }
        identities.add(docKey(doc));
      }
      await write(key(actorKey, 'catalog'), { docs: result.docs, savedAt: new Date().toISOString() });
      assertActor(actorKey);
      await write('lastActor', actorKey);
      let failed = 0;
      for (let i = 0; i < result.docs.length; i++) {
        const doc = result.docs[i], id = fileId(doc);
        messages.status = 'Downloading ' + (i + 1) + ' / ' + result.docs.length;
        await render();
        try {
          assertActor(actorKey);
          if (!id) throw new Error('No valid Drive file ID.');
          const resultFile = await window.__PWA_MANUAL_DOWNLOAD__(id, async metadata => {
            assertActor(actorKey);
            if (metadata.actorKey !== actorKey || metadata.fileId !== id) throw new Error('Drive metadata account mismatch.');
            await write(key(actorKey, 'version:' + docKey(doc)), metadata);
          });
          assertActor(actorKey);
          if (resultFile.actorKey !== actorKey) throw new Error('Downloaded file account mismatch.');
          const hash = await validateDocument(resultFile.bytes, resultFile.mimeType, resultFile.sha256Checksum);
          assertActor(actorKey);
          await write(key(actorKey, docKey(doc)), { signature: signature(doc), hash, mimeType: resultFile.mimeType,
            driveVersion: resultFile.driveVersion,
            file: new Blob([resultFile.bytes], { type: resultFile.mimeType }), savedAt: new Date().toISOString() });
          messages[docKey(doc)] = 'Verified download complete.';
        } catch (error) {
          failed++;
          messages[docKey(doc)] = 'Download failed: ' + error.message + '. Previous download retained.';
          if (activeActor() !== actorKey) throw error;
        }
      }
      messages.status = 'Finished: ' + (result.docs.length - failed) + ' downloaded, ' + failed + ' failed.';
    } finally { busy = false; await render(); }
  }
  window.offlineManuals = {
    open() { document.getElementById('modal-acft-docs').style.display = 'flex'; document.body.style.overflow = 'hidden'; render().catch(showError); },
    refresh: refreshManuals
  };
  window.addEventListener('pwa-flight-sync-state', () => {
    const current = activeActor();
    const record = current ? write('lastActor', current) : Promise.resolve();
    record.then(() => {
      if (document.getElementById('modal-acft-docs')?.style.display === 'flex') return render();
    }).catch(showError);
  });
})();
