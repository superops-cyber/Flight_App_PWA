const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
test('shell installation does not force activation or remove flight data', async () => {
  assert.match(fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8'), /flightdeck-shell-v37/);
  const handlers = {};
  const added = [];
  let skipped = 0;
  const context = {
    self: { registration: { scope: 'https://example.test/app/' },
      addEventListener: (type, handler) => { handlers[type] = handler; },
      skipWaiting: () => { skipped++; }, clients: { claim: async () => {} } },
    caches: { open: async () => ({ addAll: async assets => added.push(...assets) }),
      keys: async () => ['flightdeck-shell-v13', 'flightapp-maps'],
      delete: async key => { assert.notEqual(key, 'flightapp-maps'); } },
    Request, URL
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'service-worker.js'), 'utf8'), context);
  let install;
  handlers.install({ waitUntil: promise => { install = promise; } });
  await install;
  assert.ok(added.length);
  assert.ok(added.some(request => request.url === 'https://example.test/app/survey-photo-storage.js'));
  assert.equal(skipped, 0);
  let activate;
  handlers.activate({ waitUntil: promise => { activate = promise; } });
  await activate;
});

test('frontend explicitly identifies its build and offers non-reloading update check', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /Application: flightdeck-2027\.01\.02\.4/);
  assert.match(html, /CHECK APP UPDATE/);
  const fn = html.slice(html.indexOf('async function checkOfflineShellUpdate_()'), html.indexOf('function _flightRecoveryMessage_'));
  assert.match(fn, /registration\.update\(\)/);
  assert.doesNotMatch(fn, /location\.reload\s*\(|skipWaiting\s*\(|localStorage\.clear\s*\(|indexedDB\.deleteDatabase\s*\(/);
});
