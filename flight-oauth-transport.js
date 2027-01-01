(function () {
  'use strict';
  const config = Object.freeze({
    clientId: '4443926095-89c9cuj6lne2ic79m4bgtoak0ud70ui6.apps.googleusercontent.com',
    deploymentId: 'AKfycbwtCZ-J53L9e2254n_KknyocSVwejSU86kfAMOm03lDkPzriojq1k2U6xhIp0Yjjo-Gag',
    scopes: 'openid email profile https://www.googleapis.com/auth/script.external_request https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/script.send_mail https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.email https://mail.google.com/ https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/script.container.ui https://www.googleapis.com/auth/script.scriptapp https://www.googleapis.com/auth/calendar',
    allowReplay: true
  });

  window.createFlightOAuthTransport = function ({ oauth, fetch: request, online = () => navigator.onLine,
    now = () => Date.now(), onState = () => {}, schedule = setTimeout, cancel = clearTimeout }) {
    let token = '', expiresAt = 0, expiryTimer, generation = 0, authorizing = false, readiness = null;
    const error = (message, kind, extra = {}) => Object.assign(new Error(message), { kind, ...extra });
    function state(message) { onState({ message, authenticated: Boolean(token), readiness }); }
    function pause(message, discardToken = false) {
      generation++;
      readiness = null;
      if (discardToken) {
        token = ''; expiresAt = 0;
        cancel(expiryTimer);
      }
      state(message);
    }
    function usable() {
      if (!online()) throw error('Offline. Saved flight data and pending operations remain local.', 'offline');
      if (!token || now() >= expiresAt) {
        pause('Google authorization required. Pending operations are preserved.', true);
        throw error('Google authorization required.', 'authentication', { authRequired: true });
      }
    }
    async function call(action, args) {
      const methods = ['flightSyncReady', 'getFlightSyncBaseline', 'getFlightSyncReview', 'applyFlightSyncOperation', 'createOfflineFlight', 'submitCompletedOfflineFlight', 'exportOfflineMissionPackage', 'reconcileFlightSyncOperation', 'recoverLegacyBriefingReceipt', 'reconcileFlightSyncEffects', 'deliverFlightNotification', 'resolveFlightNotification', 'applyToolSyncOperation', 'reconcileToolSyncOperation'];
      if (!methods.includes(action) || !Array.isArray(args)) throw error('Unsupported synchronization request.', 'request');
      if (['applyFlightSyncOperation', 'createOfflineFlight', 'submitCompletedOfflineFlight', 'reconcileFlightSyncEffects', 'deliverFlightNotification', 'resolveFlightNotification'].includes(action) &&
          (!config.allowReplay || !readiness?.writesEnabled)) {
        throw error('Flight synchronization writes are disabled by the backend.', 'writes-disabled');
      }
      if (action === 'submitCompletedOfflineFlight' && readiness?.capabilities?.completedOfflineFlight !== 1) {
        throw error('Backend does not support completed Offline Flight submission. The flight remains on this device.', 'unsupported-capability');
      }
      if (['applyToolSyncOperation', 'reconcileToolSyncOperation'].includes(action) &&
          (readiness?.capabilities?.toolSync !== 1 || (action === 'applyToolSyncOperation' && readiness?.toolSyncWritesEnabled !== true))) {
        throw error('Sincronização de ferramentas indisponível; os cadastros permanecem neste dispositivo.', 'tools-disabled');
      }
      usable();
      const attempt = generation;
      let response, payload;
      try {
        response = await request('https://script.googleapis.com/v1/scripts/' + config.deploymentId + ':run', {
          method: 'POST', mode: 'cors', credentials: 'omit',
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(360000) : undefined,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ function: 'pwaOfflineSyncAPI', parameters: [action, args], devMode: false })
        });
        if (response.status === 401) {
          pause('Google authorization expired. Authorize again; pending operations are preserved.', true);
          throw error('Google authorization expired.', 'authentication', { authRequired: true, httpStatus: 401 });
        }
        const raw = await response.text();
        try { payload = JSON.parse(raw); }
        catch { throw error('Execution API returned non-JSON.', 'api-response', { httpStatus: response.status }); }
        if (!response.ok || payload?.error) {
          const execution = payload?.error?.details?.some?.(detail =>
            detail?.['@type'] === 'type.googleapis.com/google.apps.script.v1.ExecutionError');
          throw error(payload?.error?.message || 'Execution API request failed.',
            execution || response.ok ? 'apps-script-execution' : response.status === 403 ? 'api-authorization' : 'api-http',
            { httpStatus: response.status, backendRejected: Boolean(execution || response.ok) });
        }
        if (payload?.done !== true || !Object.prototype.hasOwnProperty.call(payload.response || {}, 'result')) {
          throw error('Execution API did not return a completed result.', 'api-response', { httpStatus: response.status });
        }
      } catch (failure) {
        if (attempt === generation && !failure.backendRejected) pause('Connection failed: ' + failure.message);
        throw failure;
      }
      if (attempt !== generation || !online() || !token || now() >= expiresAt) {
        throw error('Connection changed while awaiting the result. Pending operations are preserved.', 'authentication', { authRequired: true });
      }
      return payload.response.result;
    }
    async function checkReady() {
      readiness = null;
      try {
        const result = await call('flightSyncReady', []);
        if (result?.authenticated !== true || result.protocol !== 1 ||
            typeof result.actorKey !== 'string' || !result.actorKey || typeof result.writesEnabled !== 'boolean') {
          throw error('Backend returned an invalid readiness response.', 'api-response');
        }
        readiness = result;
        state(result.writesEnabled ? (result.notificationsEnabled
          ? 'Authenticated. Synchronization and eligible notification delivery are enabled. Check delivery status.'
          : 'Authenticated. Synchronization is enabled; offline notifications remain review-only until configured.')
          : 'Authenticated read-only connection. Synchronization writes are disabled.');
        return result;
      } catch (failure) {
        pause('Backend readiness not verified: ' + failure.message);
        throw failure;
      }
    }
    const client = oauth.initTokenClient({
      client_id: config.clientId, scope: config.scopes,
      callback(response) {
        authorizing = false;
        const lifetime = Number(response.expires_in);
        if (response.error || !response.access_token || !Number.isFinite(lifetime) || lifetime <= 0 ||
            !oauth.hasGrantedAllScopes(response, ...config.scopes.split(' '))) {
          pause('Google authorization failed: ' + (response.error || 'required scopes were not granted'), true);
          return;
        }
        generation++;
        token = response.access_token;
        expiresAt = now() + lifetime * 1000;
        cancel(expiryTimer);
        expiryTimer = schedule(() => pause('Google authorization expired. Authorize again when online.', true), lifetime * 1000);
        readiness = null;
        state('Google authorized. Checking backend readiness...');
        checkReady().catch(failure => console.warn('OAuth backend readiness failed:', failure.message));
      },
      error_callback(failure) {
        authorizing = false;
        pause('Google authorization popup failed: ' + failure.type, true);
      }
    });
    return {
      call, checkReady,
      authorize() {
        if (authorizing) return;
        if (!online()) { state('Offline. Continue using saved data; authorize after reconnecting.'); return; }
        pause('Complete Google sign-in in the popup. There is no sign-in timeout.', true);
        authorizing = true;
        try { client.requestAccessToken({ prompt: 'select_account' }); }
        catch (failure) { authorizing = false; pause('Google authorization failed: ' + failure.message, true); }
      },
      disconnect() { pause('Offline. Flight drafts and pending operations remain local.'); },
      getReadiness: () => readiness
    };
  };
})();
