const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'pwa-api-connection-test.html'), 'utf8');
const code = html.match(/<script>([\s\S]+?)<\/script>/)[1];

function harness({ status = 200, payload = { done: true, response: { result: { ok: true } } }, failure,
  search = '?connectivity=1' } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      disabled: true, events: {}, textContent: '', value: '',
      addEventListener(event, callback) { this.events[event] = callback; }
    });
    return elements.get(id);
  }
  const requests = [];
  const authorizationRequests = [];
  let oauth;
  const events = {};
  const context = {
    document: { getElementById: element, querySelector: element },
    location: { search, origin: 'http://localhost:8000' },
    URL, URLSearchParams, performance, crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (failure) {
        if (failure === 'csp') events.securitypolicyviolation({
          disposition: 'enforce', blockedURI: url, effectiveDirective: 'connect-src'
        });
        throw new TypeError('Failed to fetch');
      }
      return { status, ok: status < 400, text: async () => JSON.stringify(payload) };
    },
    window: {
      addEventListener(event, callback) { events[event] = callback; },
      google: { accounts: { oauth2: {
        initTokenClient(config) { oauth = config; return { requestAccessToken(options) { authorizationRequests.push(options); } }; },
        hasGrantedAllScopes: () => true
      } } }
    }
  };
  vm.runInNewContext(code, context);
  element('gis').events.load();
  return {
    element, requests, oauth, authorizationRequests,
    authorize() { element('start').events.click(); },
    grant() { oauth.callback({ access_token: 'fixture-token', expires_in: 3600 }); },
    submit() { return element('test').events.click(); },
    result() { return JSON.parse(element('result').textContent); }
  };
}

test('authorization waits for the user and does not send scripts.run until the second click', async () => {
  const page = harness();
  assert.equal(page.element('test').disabled, true);
  page.authorize();
  assert.match(page.element('result').textContent, /no page-imposed timeout/);
  assert.equal(page.element('test').disabled, true);
  page.grant();
  assert.equal(page.requests.length, 0);
  assert.equal(page.element('test').disabled, false);
  assert.equal(page.element('package-tools').hidden, true);
  assert.equal(page.element('transfer').events.click, undefined);
  assert.equal(page.element('offline').events.click, undefined);
  await page.submit();
  const [{ url, options }] = page.requests;
  assert.match(url, /^https:\/\/script\.googleapis\.com\/v1\/scripts\/[^/]+:run$/);
  assert.deepEqual(JSON.parse(options.body), { function: 'pwaApiConnectionTest', parameters: [], devMode: false });
  assert.equal(options.headers.Authorization, 'Bearer fixture-token');
  assert.equal(page.result().httpStatus, 200);
  assert.equal(page.result().response.response.result.ok, true);
  assert.doesNotMatch(page.element('result').textContent, /fixture-token/);
});

test('OAuth denial and popup failure never send an API request and allow retry', () => {
  const page = harness();
  page.authorize();
  page.oauth.callback({ error: 'access_denied' });
  assert.equal(page.result().stage, 'oauth');
  assert.equal(page.element('test').disabled, true);
  assert.equal(page.element('start').disabled, false);
  page.authorize();
  page.oauth.error_callback({ type: 'popup_failed_to_open' });
  assert.equal(page.result().stage, 'oauth-popup');
  assert.equal(page.requests.length, 0);
});

test('diagnostics distinguish API permissions, execution, CSP and unreadable transport failures', async () => {
  for (const [options, stage] of [
    [{ status: 403, payload: { error: { status: 'PERMISSION_DENIED' } } }, 'api-authorization'],
    [{ payload: { done: true, error: { message: 'Script failed' } } }, 'apps-script-execution'],
    [{ failure: 'csp' }, 'csp'],
    [{ failure: 'network' }, 'transport']
  ]) {
    const page = harness(options);
    page.authorize();
    page.grant();
    await page.submit();
    assert.equal(page.result().stage, stage);
    assert.equal(page.result().httpStatus, options.failure ? undefined : options.status || 200);
  }
});

test('spreadsheet mode uses existing project scopes and selected API executable without changing the original test', async () => {
  const result = { probe: 'offline-sync-spreadsheet-v1', nonce: '00000000-0000-4000-8000-000000000001',
    flightLegId: 'TEST27-001-01', success: true, writesEnabled: false,
    checks: { authenticatedIdentity: true, developmentSpreadsheet: true, activeStaff: true, authorizedLeg: true, flightLog: true } };
  const page = harness({ search: '?spreadsheet=1', payload: { done: true, response: { result } } });
  assert.equal(page.oauth.scope, 'openid email profile');
  page.element('probe-deployment').value = 'AKfy_fixture_read_only';
  page.element('probe-leg').value = result.flightLegId;
  page.element('probe-scopes').value = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive';
  page.authorize(); page.grant();
  assert.equal(page.requests.length, 0);
  assert.match(page.authorizationRequests[0].scope, /auth\/spreadsheets /);
  assert.match(page.authorizationRequests[0].scope, /auth\/drive/);
  await page.submit();
  assert.equal(page.result().validated, true);
  assert.match(page.requests[0].url, /AKfy_fixture_read_only:run$/);
  assert.deepEqual(JSON.parse(page.requests[0].options.body), {
    function: 'pwaOfflineSyncSpreadsheetTest', parameters: [result.nonce, result.flightLegId], devMode: false
  });
  assert.equal(page.element('transfer').events.click, undefined);
  assert.doesNotMatch(harness().oauth.scope, /spreadsheets/);
});

test('spreadsheet probe does not validate a denial, mismatched response, or enabled writes', async () => {
  for (const result of [
    { success: false, stage: 'leg-or-flight-log' },
    { success: true, nonce: 'wrong' },
    { success: true, writesEnabled: true }
  ]) {
    const page = harness({ search: '?spreadsheet=1', payload: { done: true, response: { result } } });
    page.element('probe-deployment').value = 'AKfy_fixture_read_only';
    page.element('probe-leg').value = 'TEST27-001-01';
    page.element('probe-scopes').value = 'https://www.googleapis.com/auth/spreadsheets';
    page.authorize(); page.grant(); await page.submit();
    assert.equal(page.result().validated, false);
  }
});

test('existing project scope configuration is required before Google authorization', () => {
  const page = harness({ search: '?spreadsheet=1' });
  page.authorize();
  assert.equal(page.result().stage, 'configuration');
  assert.equal(page.authorizationRequests.length, 0);
  page.element('probe-scopes').value = 'not-a-google-scope';
  page.authorize();
  assert.equal(page.result().stage, 'configuration');
  assert.equal(page.authorizationRequests.length, 0);
});
