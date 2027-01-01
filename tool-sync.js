(function () {
  'use strict';
  const key = 'mba_tool_sync_v1';
  const methods = new Set(['addWaypointToDatabase', 'addWaterRunwayToDatabase']);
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
    const state = read(), binding = actor();
    const signature = JSON.stringify([method, payload]);
    if (state.operations.some(item => JSON.stringify([item.method, item.args[0]]) === signature)) {
      throw new Error('Este cadastro já está pendente de sincronização ou revisão.');
    }
    if (method === 'addWaypointToDatabase' && state.operations.some(item =>
      item.method === method && item.args[0].wp_id === payload.wp_id)) {
      throw new Error('Esta identificação já possui um cadastro pendente ou em revisão.');
    }
    state.operations.push({ id: 'tool_' + crypto.randomUUID(), method, args: [payload],
      flightLegId: '', actorKey: binding, queuedAt: new Date().toISOString(),
      status: 'pending', attempts: 0 });
    write(state);
    restoreWaypoints();
    notify('Cadastro salvo neste dispositivo; aguardando sincronização.');
    process();
  }
  async function process() {
    if (running || !window.__PWA_TOOL_SYNC_READY__ || !navigator.onLine) return;
    running = true;
    try {
      for (;;) {
        const state = read();
        const item = state.operations.find(entry => entry.status === 'pending');
        if (!item) break;
        if (item.actorKey !== window.__PWA_OAUTH_ACTOR_KEY__?.()) {
          notify('Conta diferente do cadastro pendente; entre com a conta original.');
          break;
        }
        if (!item.sentAt) {
          item.sentAt = new Date().toISOString();
          write(state);
        }
        let result;
        try {
          result = await window.__PWA_HTTP_TRANSPORT__('applyToolSyncOperation', [wire(item)]);
          if (result?.status === 'persisted' && result.operationId === item.id && result.revision) {
            const verified = await window.__PWA_HTTP_TRANSPORT__('reconcileToolSyncOperation', [wire(item)]);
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
        write(latest);
        restoreWaypoints();
        notify('Cadastro preservado: ' + pending.lastError);
        if (pending.status === 'pending' && !retryTimer) {
          retryTimer = setTimeout(() => { retryTimer = null; process(); }, Math.min(30000, 1000 * 2 ** Math.min(pending.attempts, 5)));
        }
        if (pending.status === 'pending') break;
      }
    } catch (error) {
      console.error('Tool synchronization stopped:', error);
      notify('Sincronização de ferramentas interrompida; dados preservados: ' + error.message);
    } finally { running = false; }
  }
  window.enqueueToolAction = enqueue;
  window.showToolSyncStatus = showStatus;
  window.restoreToolWaypoints = restoreWaypoints;
  window.addEventListener('pwa-tool-sync-ready', process);
  window.addEventListener('online', process);
})();
