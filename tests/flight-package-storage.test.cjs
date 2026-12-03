const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = readFileSync(path.join(__dirname, '..', 'flight-package-storage.js'), 'utf8');
function fixture() {
  const context = { window: {}, TextEncoder, crypto: webcrypto,
    indexedDB: { open() { assert.fail('Invalid transfer must not open storage'); } } };
  vm.runInNewContext(source, context);
  return context.window;
}
function signed(json) {
  return { json, bytes: Buffer.byteLength(json, 'utf8'), digest: createHash('sha256').update(json).digest('hex') };
}
const pack = { kind: 'flightapp.offline-package', schemaVersion: 1, missions: [],
  references: {}, completeness: { ready: false } };

test('original JSON verifies independently of reordered Execution API object properties', async () => {
  const f = fixture();
  const json = JSON.stringify(pack);
  const reordered = Object.fromEntries(Object.entries(pack).reverse());
  const transfer = signed(json);
  await assert.rejects(f.verifyFlightPackageIntegrity({ package: reordered, bytes: transfer.bytes, digest: transfer.digest }),
    error => {
      assert.equal(error.diagnostics.expectedBytes, transfer.bytes);
      assert.equal(error.diagnostics.receivedBytes, transfer.bytes);
      assert.notEqual(error.diagnostics.expectedSha256, error.diagnostics.receivedSha256);
      console.log('Reordered fixture diagnostics: ' + JSON.stringify(error.diagnostics));
      assert.equal(error.message.includes(json), false);
      return /Legacy object serialization/.test(error.message);
    });
  const verified = await f.verifyFlightPackageIntegrity({ ...transfer, package: reordered });
  assert.equal(verified.json, json);
  assert.deepEqual(JSON.parse(JSON.stringify(verified.pack)), pack);
  assert.equal(verified.diagnostics.expectedSha256, verified.diagnostics.receivedSha256);
});

test('UTF-8 characters, escapes and whitespace are verified as the exact received string', async () => {
  const f = fixture();
  const json = JSON.stringify({ ...pack, note: 'São Paulo — café ✈️', escaped: 'line\n"quoted"\\path' }, null, 2);
  const transfer = signed(json);
  assert.ok(transfer.bytes > json.length);
  const verified = await f.verifyFlightPackageIntegrity(transfer);
  assert.equal(verified.json, json);
  assert.equal(verified.pack.note, 'São Paulo — café ✈️');
  assert.equal(verified.diagnostics.receivedBytes, transfer.bytes);
});

test('legacy object-only stored packages still validate without rewriting their metadata', async () => {
  const f = fixture();
  const { bytes, digest } = signed(JSON.stringify(pack));
  const saved = { package: pack, bytes, digest, savedAt: '2026-12-01' };
  const before = JSON.stringify(saved);
  assert.deepEqual(JSON.parse(JSON.stringify((await f.verifyFlightPackageIntegrity(saved)).pack)), pack);
  assert.equal(JSON.stringify(saved), before);
});

test('changed bytes, same-length corruption and corrupt metadata fail before parsing or opening storage', async () => {
  const f = fixture();
  const transfer = signed(JSON.stringify(pack));
  for (const damaged of [
    { ...transfer, json: transfer.json + ' ' },
    { ...transfer, json: transfer.json.replace('false', 'true ') },
    { ...transfer, digest: '0'.repeat(64) },
    { ...transfer, bytes: transfer.bytes + 1 },
    { ...transfer, json: '{'.repeat(transfer.bytes) }
  ]) {
    await assert.rejects(f.saveVerifiedFlightPackage(damaged, () => assert.fail('Must not inspect corrupt transfer')),
      error => /integrity check failed/.test(error.message) && !!error.diagnostics);
  }
  for (const damaged of [{ ...transfer, bytes: 0 }, { ...transfer, json: {} }, { ...transfer, digest: 'invalid' }]) {
    await assert.rejects(f.verifyFlightPackageIntegrity(damaged));
  }
});

test('valid hash does not bypass JSON syntax or package schema checks', async () => {
  const f = fixture();
  await assert.rejects(f.saveVerifiedFlightPackage(signed('{broken'), () => assert.fail()), /invalid JSON/);
  await assert.rejects(f.saveVerifiedFlightPackage(signed('null'), () => assert.fail()), /Unsupported offline package format/);
  await assert.rejects(f.saveVerifiedFlightPackage(signed(JSON.stringify({ ...pack, schemaVersion: 2 })), () => assert.fail()),
    /Unsupported offline package format/);
});
