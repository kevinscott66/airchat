const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { ed25519 } = require('@noble/curves/ed25519.js');
const core = require('./verification-admin-core');
const official = require('./official-badge');
const issuer = crypto.generateKeyPairSync('ed25519');
const issuerPub = Buffer.from(issuer.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
// Test root substitution only. The actual signature decoder/policy and HTTP
// authentication are exercised without access to any production private key.
const sandbox = { module: { exports: {} }, require, Buffer };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'official-badge.js'), 'utf8').replace(official.SERVER_OFFICIAL_VERIFIER_KEY, issuerPub), sandbox);
require.cache[require.resolve('./official-badge')].exports = sandbox.module.exports;
const dir = fs.mkdtempSync(path.join(process.env.AIRCHAT_TEST_DIR || os.tmpdir(), 'airchat-verification-route-'));
fs.chmodSync(dir, 0o700);
process.env.CLOUD_VAULT_DIR = dir;
process.env.SYNC_DB_FILE = path.join(dir, 'sync.sqlite');
const { app, syncDb } = require('./index');
const rootSecret = crypto.randomBytes(32);
const rootPub = Buffer.from(ed25519.getPublicKey(rootSecret)).toString('base64');
const accountId = crypto.createHash('sha256').update(Buffer.from(rootPub, 'base64')).digest('hex').slice(0, 32);
function request(op, extra = {}) {
  const payload = JSON.stringify(coreCanonical({ v: 1, op, accountId, publicKeyB64: rootPub, accountPublicKeyB64: rootPub, devicePublicKeyB64: rootPub, deviceId: 'test-device', timestamp: Date.now(), nonce: crypto.randomBytes(16).toString('base64url'), ...extra }));
  return { payload, signature: Buffer.from(ed25519.sign(Buffer.from(payload), rootSecret)).toString('base64') };
}
function coreCanonical(value) {
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, coreCanonical(value[key])]));
}
function grant(pub, overrides = {}) {
  return core.signed({ v: 2, kind: 'official', did: official.didKeyFromPublicKeyB64(pub), username: 'founder', issuedAt: Date.now(), expiresAt: Date.now() + 86400000, ...overrides }, issuer.privateKey);
}
test('HTTP reserved-name authorization binds the proved secondary profile and bounded server grant', async (t) => {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve)); syncDb.close();
    if (process.platform === 'darwin') fs.renameSync(dir, path.join(os.homedir(), '.Trash', 'airchat-verification-route-' + crypto.randomUUID()));
  });
  const base = `http://127.0.0.1:${server.address().port}/v1/sync/${accountId}`;
  const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/devices/enroll', request('enroll'))).status, 200);
  const secret = crypto.randomBytes(32), pub = Buffer.from(ed25519.getPublicKey(secret)).toString('base64');
  const binding = Buffer.from(`airchat-username-directory:v1:founder:${accountId}:2`);
  const proof = Buffer.from(ed25519.sign(binding, secret)).toString('base64');
  const claim = { username: 'founder', ownerProfileId: 2, profilePublicKeyB64: pub, profileProof: proof };
  for (const badge of [grant(rootPub), grant(pub, { v: 1 }), grant(pub, { expiresAt: Date.now() - 1 })]) {
    assert.equal((await post('/username/claim', request('claim_username', { ...claim, badge }))).status, 401);
  }
  assert.equal((await post('/username/claim', request('claim_username', { ...claim, badge: grant(pub) }))).status, 200);
  assert.equal(syncDb.lookupUsername('founder').profilePublicKeyB64, pub);
});
