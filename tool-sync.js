(function () {
  'use strict';
  const key = 'mba_tool_sync_v1';
  const methods = new Set(['addWaypointToDatabase', 'addWaterRunwayToDatabase', 'savePassengerToDB', 'submitRunwaySurvey']);
  let running = false, retryTimer = null;
  function read() {
    const raw = localStorage.getItem(key);
    if (raw === null) return { operations: [], receipts: [] };
    const state = JSON.parse(raw);
    if (!Array.isArray(state.operations) || !Array.isArray(state.receipts)) throw new Error('Fila de ferramentas inválida; dados preservados.');
    return state;
  }
  function write(state) { localStorage.setItem(key, JSON.stringify(state)); }
  function actor() {
    const current = window.__PWA_OAUTH_ACTOR_KEY__?.() || '';
    const saved = window.__PWA_TOOL_PACKAGE_ACTOR__?.() || '';
    if (current && saved && current !== saved) throw new Error('A conta autenticada não corresponde ao pacote salvo.');
    if (!saved && !current) throw new Error('Baixe um pacote de referência autenticado antes de salvar.');
    return saved || current;
  }
  function notify(message) {
    const element = document.getElementById('tool-sync-status');
    if (element) element.textContent = message;
  }
  function showStatus() {
    try {
      const state = read();
      const review = state.operations.filter(item => item.status !== 'pending');
      const pending = state.operations.length - review.length;
      notify(pending + ' cadastro(s) aguardando sincronização; ' + review.length + ' para revisão.' +
        (review.length ? ' ' + review.map(item => item.id + ': ' + (item.lastError || item.status)).join('; ') : ''));
    } catch (error) {
      console.error('Tool queue cannot be read:', error);
      notify('Não foi possível ler a fila de ferramentas; dados preservados.');
    }
  }
  function wire(item) {
    return { id: item.id, method: item.method, args: item.args, flightLegId: '',
      actorKey: item.actorKey, queuedAt: item.queuedAt };
  }
  function canonical(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  function surveyReceipt(state, id, binding) {
    return state.receipts.find(entry => entry.operation?.id === id && entry.operation.actorKey === binding &&
      entry.operation.method === 'submitRunwaySurvey' && entry.receipt?.status === 'persisted' &&
      entry.receipt.operationId === id && entry.receipt.revision);
  }
  function surveyDependencyReady(state, item) {
    const dependency = item.args[0].registrationOperation;
    if (!dependency) return !Object.prototype.hasOwnProperty.call(item.args[0], 'registrationOperation');
    return state.receipts.some(entry => entry.operation?.id === dependency.id &&
      entry.operation.actorKey === item.actorKey && entry.operation.method === 'addWaterRunwayToDatabase' &&
      canonical(wire(entry.operation)) === canonical(dependency) && entry.receipt?.status === 'persisted' &&
      entry.receipt.operationId === dependency.id && entry.receipt.revision);
  }
  // Callers must persist and reuse the ID and payload until the receipt is verified.
  function enqueueSurvey(id, payload) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(id) ||
        !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Identidade ou dados da pesquisa inválidos.');
    }
    const snapshot = JSON.parse(JSON.stringify(payload));
    const state = read(), binding = actor();
    const matches = state.operations.filter(item => item.id === id)
      .concat(state.receipts.filter(entry => entry.operation?.id === id).map(entry => entry.operation));
    if (matches.length) {
      if (matches.length !== 1 || matches[0].actorKey !== binding || matches[0].method !== 'submitRunwaySurvey' ||
          canonical(matches[0].args[0]) !== canonical(snapshot)) {
        throw new Error('Identidade de pesquisa já utilizada com dados diferentes.');
      }
      return JSON.parse(JSON.stringify(wire(matches[0])));
    }
    const item = { id, method: 'submitRunwaySurvey', args: [snapshot], flightLegId: '',
      actorKey: binding, queuedAt: new Date().toISOString(), status: 'pending', attempts: 0 };
    state.operations.push(item);
    write(state);
    notify('Pesquisa salva neste dispositivo; aguardando sincronização.');
    process();
    return JSON.parse(JSON.stringify(wire(item)));
  }
  function getSurveyStatus(id) {
    const binding = actor(), state = read();
    const receipt = surveyReceipt(state, id, binding);
    if (receipt) return { status: 'persisted', receipt: JSON.parse(JSON.stringify(receipt.receipt)) };
    const item = state.operations.find(entry => entry.id === id && entry.actorKey === binding && entry.method === 'submitRunwaySurvey');
    if (!item) return null;
    return { status: item.status === 'pending' && !surveyDependencyReady(state, item)
      ? 'waiting-for-registration' : (item.syncStatus || item.status), error: item.lastError || '' };
  }
  function waterLocationId(name) {
    const cleaned = String(name || '').trim().replace(/^W-/i, '').normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '-').replace(/[^A-Za-z0-9-]/g, '').toUpperCase();
    if (!cleaned) throw new Error('Nome da comunidade inválido.');
    return 'W-' + cleaned;
  }
  function waterRegistration(data) {
    const name = String(data.waterName || '').trim();
    if (!name) throw new Error('Informe o nome da comunidade ou da pista de água.');
    waterLocationId(name);
    const parts = String(data.runwayDesignators || '').toUpperCase().split(',').map(part => part.trim());
    if (parts.some(part => !/^(?:0?[1-9]|[12]\d|3[0-6])[LCR]?$/.test(part))) {
      throw new Error('Informe cabeceiras válidas de 01 a 36, separadas por vírgula.');
    }
    const normalized = parts.map(part => part.replace(/^(\d{1,2})/, digits => digits.padStart(2, '0')));
    if (new Set(normalized).size !== normalized.length) throw new Error('Há cabeceiras repetidas.');
    if (data.elevationFt === '' || data.elevationFt == null || !Number.isFinite(Number(data.elevationFt)) || Number(data.elevationFt) < 0) {
      throw new Error('Informe a elevação em pés.');
    }
    for (const [value, limit] of [[data.midpointLat, 90], [data.midpointLon, 180]]) {
      if (value === '' || value == null || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > limit) {
        throw new Error('Coordenadas do ponto central inválidas.');
      }
    }
    for (const value of [data.runwayLengthM, data.runwayWidthM]) {
      if (value != null && value !== '' && (!Number.isFinite(Number(value)) || Number(value) <= 0)) {
        throw new Error('Comprimento e largura devem ser positivos.');
      }
    }
    return { icao: String(data.icao || '').trim().toUpperCase(), runwayDesignators: normalized.join(','),
      waterName: name, communityName: String(data.communityName || '').trim(),
      elevationFt: Number(data.elevationFt), midpointLat: Number(data.midpointLat), midpointLon: Number(data.midpointLon),
      runwayLengthM: data.runwayLengthM == null || data.runwayLengthM === '' ? null : Number(data.runwayLengthM),
      runwayWidthM: data.runwayWidthM == null || data.runwayWidthM === '' ? null : Number(data.runwayWidthM) };
  }
  function waterEntries() {
    const binding = actor(), state = read();
    return state.operations.filter(item => item.actorKey === binding && item.method === 'addWaterRunwayToDatabase')
      .map(item => ({ operation: item, status: item.status === 'pending' ? 'pending' : 'review' }))
      .concat(state.receipts.filter(entry => entry.operation?.actorKey === binding &&
        entry.operation.method === 'addWaterRunwayToDatabase' && entry.receipt?.status === 'persisted' &&
        entry.receipt.operationId === entry.operation.id)
        .map(entry => ({ operation: entry.operation, status: 'confirmed' })));
  }
  function restoreWaypoints() {
    if (!window.appData || !Array.isArray(window.appData.waypoints)) return;
    try {
      const state = read();
      const entries = state.operations.filter(item => item.status === 'pending')
        .concat(state.receipts.map(item => item.operation));
      const list = window.appData.waypoints.filter(item => item.toolLocalPending !== true);
      if (!entries.length) { window.appData.waypoints = list; return; }
      const binding = actor();
      entries.forEach(item => {
        if (item.method !== 'addWaypointToDatabase' || item.actorKey !== binding) return;
        const wp = item.args[0];
        if (!list.some(existing => String(existing.wp_id || '').trim().toUpperCase() === wp.wp_id)) {
          list.push({ wp_id: wp.wp_id, lat: wp.latitude, lon: wp.longitude, type: 'FIX', toolLocalPending: true });
        }
      });
      window.appData.waypoints = list;
    } catch (error) {
      console.warn('Local waypoint restoration stopped:', error.message);
      notify('Não foi possível restaurar waypoints locais: ' + error.message);
    }
  }
  function enqueue(method, payload) {
    if (!methods.has(method)) throw new Error('Ferramenta não suportada.');
    if (method === 'submitRunwaySurvey') throw new Error('Use enqueueSurveyToolAction com uma identidade estável.');
    const state = read(), binding = actor();
    const signature = JSON.stringify([method, payload]);
    if (state.operations.some(item => item.actorKey === binding && JSON.stringify([item.method, item.args[0]]) === signature)) {
      throw new Error('Este cadastro já está pendente de sincronização ou revisão.');
    }
    if (method === 'addWaypointToDatabase' && state.operations.some(item =>
      item.actorKey === binding && item.method === method && item.args[0].wp_id === payload.wp_id)) {
      throw new Error('Esta identificação já possui um cadastro pendente ou em revisão.');
    }
    if (method === 'addWaterRunwayToDatabase' && payload.waterName && payload.runwayDesignators) {
      const code = payload.icao || waterLocationId(payload.waterName);
      const directions = payload.runwayDesignators.split(',');
      const entries = state.operations.concat(state.receipts.map(entry => entry.operation));
      if (entries.some(item => item.actorKey === binding && item.method === method && item.args?.[0] &&
          (item.args[0].icao || waterLocationId(item.args[0].waterName)) === code &&
          String(item.args[0].runwayDesignators || item.args[0].runwayPair || '').split(/[,/]/)
            .some(direction => directions.includes(direction.trim().toUpperCase())))) {
        throw new Error('Esta cabeceira já possui cadastro local ou em revisão.');
      }
    }
    const item = { id: 'tool_' + crypto.randomUUID(), method, args: [payload],
      flightLegId: '', actorKey: binding, queuedAt: new Date().toISOString(),
      status: 'pending', attempts: 0 };
    state.operations.push(item);
    write(state);
    restoreWaypoints();
    notify('Cadastro salvo neste dispositivo; aguardando sincronização.');
    process();
    return item.id;
  }
  function passengers() {
    const binding = actor(), state = read();
    return state.operations.filter(item => item.method === 'savePassengerToDB' && item.actorKey === binding)
      .map(item => ({ name: String(item.args[0].name || '').trim(), weight: Number(item.args[0].weight),
        toolRegistrationId: item.id, toolRegistrationStatus: item.status === 'pending' ? 'local' : 'review' }))
      .concat(state.receipts.map(entry => entry.operation).filter(item =>
        item.method === 'savePassengerToDB' && item.actorKey === binding)
        .map(item => ({ name: String(item.args[0].name || '').trim(), weight: Number(item.args[0].weight),
          toolRegistrationId: item.id, toolRegistrationStatus: 'confirmed' })));
  }
  function passengerDependenciesReady(item) {
    const needed = item?.passengerRegistrationIds;
    if (!Array.isArray(needed) || !needed.length) return true;
    const state = read();
    return needed.every(id => state.receipts.some(entry => entry.operation?.id === id &&
      entry.operation.method === 'savePassengerToDB' && entry.operation.actorKey === item.actorKey &&
      entry.receipt?.status === 'persisted' && entry.receipt.operationId === id));
  }
  async function process() {
    if (running || !window.__PWA_TOOL_SYNC_READY__ || !navigator.onLine) return;
    running = true;
    try {
      const deferred = new Set();
      for (;;) {
        const state = read();
        const currentActor = window.__PWA_OAUTH_ACTOR_KEY__?.();
        const item = state.operations.find(entry => entry.status === 'pending' && !deferred.has(entry.id) &&
          entry.actorKey === currentActor &&
          (entry.method !== 'savePassengerToDB' || window.__PWA_TOOL_PASSENGER_CAPABILITY__) &&
          (entry.method !== 'submitRunwaySurvey' || (window.__PWA_TOOL_SURVEY_CAPABILITY__ &&
            surveyDependencyReady(state, entry))));
        if (!item) {
          if (state.operations.some(entry => entry.status === 'pending')) {
            notify('Cadastros pendentes preservados: conta original ou suporte do backend necessário.');
          }
          break;
        }
        const previouslySent = Boolean(item.sentAt);
        if (!previouslySent) {
          item.sentAt = new Date().toISOString();
          write(state);
        }
        let result;
        try {
          let reconciled = false;
          if (item.method === 'submitRunwaySurvey' && previouslySent) {
            result = await window.__PWA_HTTP_TRANSPORT__('reconcileToolSyncOperation', [wire(item)]);
            reconciled = result?.status === 'persisted';
            if (result?.status === 'not-found') result = null;
          }
          if (!result) {
            if (item.method === 'submitRunwaySurvey' &&
                (!window.__PWA_TOOL_SYNC_READY__ || window.__PWA_OAUTH_ACTOR_KEY__?.() !== item.actorKey)) break;
            result = await window.__PWA_HTTP_TRANSPORT__('applyToolSyncOperation', [wire(item)]);
          }
          if (result?.status === 'persisted' && result.operationId === item.id && result.revision) {
            const verified = reconciled ? result : await window.__PWA_HTTP_TRANSPORT__('reconcileToolSyncOperation', [wire(item)]);
            if (verified?.status !== 'persisted' || verified.operationId !== item.id || verified.revision !== result.revision) {
              throw new Error('Não foi possível verificar o recibo.');
            }
            const latest = read(), existing = latest.operations.find(entry => entry.id === item.id);
            if (!existing || JSON.stringify(wire(existing)) !== JSON.stringify(wire(item))) {
              throw new Error('O cadastro local mudou durante a verificação.');
            }
            latest.receipts.push({ operation: wire(item), receipt: verified });
            latest.operations = latest.operations.filter(entry => entry.id !== item.id);
            write(latest);
            notify('Cadastro sincronizado e recibo verificado.');
            window.dispatchEvent?.(new Event('pwa-tool-receipt-verified'));
            continue;
          }
        } catch (error) {
          if (error.authRequired) break;
          result = { status: 'retry', error: error.message };
        }
        const latest = read(), pending = latest.operations.find(entry => entry.id === item.id);
        if (!pending) break;
        pending.attempts = Number(pending.attempts || 0) + 1;
        pending.lastError = result?.error || 'Resposta de sincronização inválida.';
        pending.status = result?.status === 'conflict' ? 'conflict' :
          result?.status === 'rejected' ? 'failed' : 'pending';
        if (item.method === 'submitRunwaySurvey') pending.syncStatus = pending.status === 'pending'
          ? (result?.status === 'waiting-for-registration' ? 'waiting-for-registration' : 'retry') : result.status;
        write(latest);
        window.dispatchEvent?.(new Event('pwa-tool-registration-changed'));
        restoreWaypoints();
        notify('Cadastro preservado: ' + pending.lastError);
        if (pending.status === 'pending' && !retryTimer) {
          retryTimer = setTimeout(() => { retryTimer = null; process(); }, Math.min(30000, 1000 * 2 ** Math.min(pending.attempts, 5)));
        }
        if (pending.status === 'pending') {
          if (item.method !== 'submitRunwaySurvey') break;
          deferred.add(item.id);
        }
      }
    } catch (error) {
      console.error('Tool synchronization stopped:', error);
      notify('Sincronização de ferramentas interrompida; dados preservados: ' + error.message);
    } finally { running = false; }
  }
  window.enqueueToolAction = enqueue;
  window.enqueueSurveyToolAction = enqueueSurvey;
  window.getSurveyToolStatus = getSurveyStatus;
  window.showToolSyncStatus = showStatus;
  window.restoreToolWaypoints = restoreWaypoints;
  window.getLocalToolPassengers = passengers;
  window.prepareWaterRunwayRegistration = waterRegistration;
  window.waterRunwayLocationId = waterLocationId;
  window.getLocalWaterRunwayRegistrations = waterEntries;
  window.passengerDependenciesReady = passengerDependenciesReady;
  window.addEventListener('pwa-tool-sync-ready', process);
  window.addEventListener('online', process);
})();
