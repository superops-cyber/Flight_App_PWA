(function () {
  'use strict';

  window.requestFlightBackend = async function (url, action, args, { redirect = 'follow' } = {}) {
    const callArgs = Array.isArray(args) ? args : [];
    const response = await fetch(url, {
      method: 'POST',
      mode: 'cors',
      credentials: 'include',
      redirect,
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(20000) : undefined,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: String(action || ''), args: callArgs, payload: callArgs.length ? callArgs[0] : null })
    });
    const details = {
      status: response.status,
      redirected: response.redirected,
      finalHost: new URL(response.url || url, location.href).hostname
    };
    const fail = (message, kind) => Object.assign(new Error(message), { kind, details });
    if (!response.ok) throw fail('Apps Script HTTP ' + response.status, 'http');
    let result;
    try {
      result = JSON.parse(await response.text());
    } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      throw fail('Apps Script returned non-JSON (HTTP ' + response.status + '). Check sign-in and the final URL.', 'non-json');
    }
    if (result?.success !== true) {
      const error = fail(result?.error || 'Apps Script request failed.', 'backend-rejection');
      error.backendRejected = true;
      throw error;
    }
    return { data: result.data, details };
  };
})();
