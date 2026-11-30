(function () {
  'use strict';
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const hosted = location.origin === 'https://superops-cyber.github.io' &&
    location.pathname.startsWith('/Flight_App_PWA/');
  if (!(local || hosted) || new URLSearchParams(location.search).get('sync-fixture') === '1' ||
      window.google?.script?.run) return;
  window.__PWA_OAUTH_DEVELOPMENT__ = true;
  window.__PWA_SERVER_READY__ = false;
  window.__PWA_FLIGHT_SYNC_READY__ = false;
  window.__PWA_FLIGHT_SYNC_READ_READY__ = false;
  const panel = document.getElementById('flight-oauth-panel');
  panel.hidden = false;
  const status = document.getElementById('flight-oauth-status');
  const authorize = document.getElementById('flight-oauth-authorize');
  const recheck = document.getElementById('flight-oauth-check');
  let transport, loading = null;
  function onState(value) {
    status.textContent = value.message;
    window.__PWA_FLIGHT_SYNC_READ_READY__ = Boolean(value.readiness);
    // Phase 2F is read-only even if the remote flag is accidentally enabled.
    window.__PWA_FLIGHT_SYNC_READY__ = false;
    recheck.disabled = !value.authenticated || !navigator.onLine;
    window.dispatchEvent(new Event('pwa-flight-sync-state'));
    if (value.readiness) window.dispatchEvent(new Event('pwa-flight-sync-read-ready'));
  }
  function loadGoogle() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.onload = () => window.google?.accounts?.oauth2 ? resolve() : reject(new Error('Google Identity Services did not initialize.'));
      script.onerror = () => { script.remove(); reject(new Error('Google sign-in could not load. Check network/CSP and retry.')); };
      document.head.appendChild(script);
    }).finally(() => { loading = null; });
    return loading;
  }
  authorize.addEventListener('click', async () => {
    if (!navigator.onLine) { status.textContent = 'Offline. Drafts and pending changes remain available; authorize after reconnecting.'; return; }
    if (!transport) {
      authorize.disabled = true;
      try {
        await loadGoogle();
        transport = window.createFlightOAuthTransport({ oauth: window.google.accounts.oauth2, fetch: window.fetch.bind(window), onState });
        status.textContent = 'Google sign-in loaded. Click Authorize again to open the popup.';
      } catch (failure) { status.textContent = failure.message; }
      finally { authorize.disabled = false; }
      return;
    }
    transport.authorize();
  });
  recheck.addEventListener('click', () => transport?.checkReady().catch(failure => { status.textContent = failure.message; }));
  const baselineButton = document.getElementById('flight-oauth-baseline');
  const baselineStatus = document.getElementById('flight-oauth-baseline-status');
  baselineButton.addEventListener('click', async () => {
    const show = message => {
      baselineStatus.textContent = message;
      baselineStatus.scrollIntoView({ block: 'nearest' });
    };
    show('Reading the authorized baseline. Please keep this page open...');
    const id = document.getElementById('flight-oauth-leg').value.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)) { show('Enter an existing activated flightLegId, not a mission ID.'); return; }
    baselineButton.disabled = true;
    try {
      if (!navigator.onLine) throw new Error('Offline. Authorize and retry after reconnecting; local flight data is unchanged.');
      if (!transport?.getReadiness()) throw new Error('Authorize and verify backend readiness first.');
      const result = await transport.call('getFlightSyncBaseline', [id]);
      if (typeof window._storeFlightSyncBaseline_ !== 'function') throw new Error('App initialization is incomplete. Wait for the dashboard to load and retry.');
      if (!window._storeFlightSyncBaseline_(result, id)) throw new Error('Baseline was not stored. Check pending changes, identity, and local storage.');
      show('Authorized baseline saved locally for ' + id + '. Live replay remains disabled.');
    } catch (failure) {
      show('Baseline failed: ' + (failure.kind ? failure.kind + ': ' : '') + failure.message +
        ' If the API method is unavailable, update the existing API deployment. No pending operations were removed.');
    } finally { baselineButton.disabled = false; }
  });
  window.__PWA_HTTP_TRANSPORT__ = (action, args) => {
    if (!transport) return Promise.reject(Object.assign(new Error('Authorize with Google first.'), { authRequired: true }));
    return transport.call(action, args);
  };
  window.__PWA_PROBE_BACKEND__ = () => transport?.checkReady().catch(failure => { status.textContent = failure.message; });
  window.__PWA_OAUTH_ACTOR_KEY__ = () => transport?.getReadiness()?.actorKey || '';
  window.addEventListener('offline', () => {
    if (transport) transport.disconnect();
    else onState({ message: 'Offline. Flight drafts and pending changes remain local.' });
  });
  window.addEventListener('online', () => { if (transport) window.__PWA_PROBE_BACKEND__(); });
  window.addEventListener('securitypolicyviolation', event => {
    if (event.disposition === 'enforce' && ['connect-src', 'script-src', 'script-src-elem'].includes(event.effectiveDirective)) {
      status.textContent = 'CSP blocked a resource. Inspect Console/Network; no queued operations were removed.';
    }
  });
})();
