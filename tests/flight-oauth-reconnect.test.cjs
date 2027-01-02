const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

test('authenticated reconnect rechecks readiness and emits one replay trigger per connection', async () => {
  const elements = Object.fromEntries(['flight-oauth-panel', 'flight-oauth-status',
    'flight-oauth-authorize', 'flight-oauth-check', 'flight-backend-version']
    .map(id => [id, { addEventListener(type, fn) { this[type] = fn; } }]));
  const listeners = {};
  const events = [];
  const navigator = { onLine: true };
  let state;
  const readiness = { authenticated: true, protocol: 1, actorKey: 'fixture', writesEnabled: true };
  const window = {
    google: { accounts: { oauth2: {} } },
    fetch() {},
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(event) { events.push(event.type); for (const fn of listeners[event.type] || []) fn(event); },
    createFlightOAuthTransport(options) {
      state = options.onState;
      return {
        authorize() { state({ authenticated: true, readiness, message: 'ready' }); },
        disconnect() { state({ authenticated: true, readiness: null, message: 'offline' }); },
        async checkReady() { state({ authenticated: true, readiness, message: 'ready' }); },
        getReadiness: () => readiness
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'flight-oauth-development.js'), 'utf8'), {
    window, navigator, document: { getElementById: id => elements[id] },
    location: { hostname: 'localhost', search: '' }, URLSearchParams, Event: class { constructor(type) { this.type = type; } }
  });
  await elements['flight-oauth-authorize'].click();
  await elements['flight-oauth-authorize'].click();
  assert.equal(window.__PWA_FLIGHT_SYNC_READY__, true);
  assert.equal(events.filter(type => type === 'pwa-flight-sync-ready').length, 1);
  navigator.onLine = false;
  window.dispatchEvent(new Event('offline'));
  assert.equal(window.__PWA_FLIGHT_SYNC_READY__, false);
  navigator.onLine = true;
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(window.__PWA_FLIGHT_SYNC_READY__, true);
  assert.equal(events.filter(type => type === 'pwa-flight-sync-ready').length, 2);
  state({ authenticated: true, readiness, message: 'still ready' });
  assert.equal(events.filter(type => type === 'pwa-flight-sync-ready').length, 2);
  state({ authenticated: true, readiness: { ...readiness, writesEnabled: false }, message: 'read only' });
  assert.equal(window.__PWA_FLIGHT_SYNC_READY__, false);
  state({ authenticated: true, readiness: { ...readiness,
    capabilities: { toolSync: 1, toolRunwaySurvey: 1 }, toolSyncWritesEnabled: true }, message: 'tool ready' });
  assert.equal(window.__PWA_TOOL_SYNC_READY__, true);
  assert.equal(window.__PWA_TOOL_SURVEY_CAPABILITY__, true);
  state({ authenticated: true, readiness: { ...readiness,
    capabilities: { toolSync: 1 }, toolSyncWritesEnabled: false }, message: 'tool disabled' });
  assert.equal(window.__PWA_TOOL_SYNC_READY__, false);
  assert.equal(window.__PWA_TOOL_SURVEY_CAPABILITY__, false);
});
