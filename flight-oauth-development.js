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
    const backendVersion = document.getElementById('flight-backend-version');
    if (backendVersion) backendVersion.textContent = value.readiness
      ? 'Backend: ' + (value.readiness.backendVersion || 'not reported by deployed backend')
      : 'Backend: not connected';
    window.__PWA_FLIGHT_SYNC_READ_READY__ = Boolean(value.readiness);
    const wasReady = window.__PWA_FLIGHT_SYNC_READY__;
    const wasCompletedCapable = window.__PWA_COMPLETED_FLIGHT_CAPABILITY__ === 1;
    window.__PWA_COMPLETED_FLIGHT_CAPABILITY__ = value.readiness?.capabilities?.completedOfflineFlight || 0;
    window.__PWA_FLIGHT_SYNC_READY__ = Boolean(value.authenticated && value.readiness?.writesEnabled);
    window.__PWA_TOOL_SYNC_READY__ = Boolean(value.authenticated && value.readiness?.capabilities?.toolSync === 1 &&
      value.readiness?.toolSyncWritesEnabled === true);
    window.__PWA_TOOL_PASSENGER_CAPABILITY__ = value.readiness?.capabilities?.toolPassenger === 1;
    window.__PWA_TOOL_SURVEY_CAPABILITY__ = value.readiness?.capabilities?.toolRunwaySurvey === 1;
    recheck.disabled = !value.authenticated || !navigator.onLine;
    window.dispatchEvent(new Event('pwa-flight-sync-state'));
    if (window.__PWA_TOOL_SYNC_READY__) window.dispatchEvent(new Event('pwa-tool-sync-ready'));
    if (value.readiness) window.dispatchEvent(new Event('pwa-flight-sync-read-ready'));
    if ((!wasReady || (!wasCompletedCapable && window.__PWA_COMPLETED_FLIGHT_CAPABILITY__ === 1)) &&
        window.__PWA_FLIGHT_SYNC_READY__) window.dispatchEvent(new Event('pwa-flight-sync-ready'));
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
  window.__PWA_HTTP_TRANSPORT__ = (action, args) => {
    if (!transport) return Promise.reject(Object.assign(new Error('Authorize with Google first.'), { authRequired: true }));
    return transport.call(action, args);
  };
  window.__PWA_PROBE_BACKEND__ = () => transport?.checkReady().catch(failure => { status.textContent = failure.message; });
  window.__PWA_OAUTH_ACTOR_KEY__ = () => transport?.getReadiness()?.actorKey || '';
  window.__PWA_MANUAL_DOWNLOAD__ = (fileId, onMetadata) => {
    if (!transport) return Promise.reject(new Error('Authorize with Google first.'));
    return transport.downloadManual(fileId, onMetadata);
  };
  window.__PWA_COMPLETED_FLIGHT_CAPABLE__ = () => transport?.getReadiness()?.capabilities?.completedOfflineFlight === 1;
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
