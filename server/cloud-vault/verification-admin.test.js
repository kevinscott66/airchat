const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const core = require('./verification-admin-core');
const { lookupVerification, verifyEnvelope, decodePublicKeyUrl } = require('./verification-directory');
const { SERVER_OFFICIAL_VERIFIER_KEY, MAX_GRANT_LIFETIME_MS, validGrantPolicy, grantedUsername, didKeyFromPublicKeyB64 } = require('./official-badge');
const root = fs.mkdtempSync(path.join(process.env.AIRCHAT_TEST_DIR || os.tmpdir(), 'airchat-verification-'));
fs.chmodSync(root, 0o700);
after(() => {
  const trash = path.join(os.homedir(), '.Trash');
  if (process.platform === 'darwin' && fs.existsSync(trash)) fs.renameSync(root, path.join(trash, 'airchat-verification-tests-' + crypto.randomUUID()));
});
const issuer = crypto.generateKeyPairSync('ed25519');
const issuerPub = Buffer.from(issuer.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
const subject = crypto.randomBytes(32).toString('base64');
const encoded = Buffer.from(subject, 'base64').toString('base64url');
const target = { publicKeyB64: subject, accountId: '0123456789abcdef0123456789abcdef', profileId: 1, subjectKind: null, subjectId: null };
const now = Date.now();
test('actual grantedUsername enforces the new-root version and expiry policy', () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, 'official-badge.js'), 'utf8').replace(SERVER_OFFICIAL_VERIFIER_KEY, issuerPub);
  const sandbox = { module: { exports: {} }, require, Buffer };
  vm.runInNewContext(source, sandbox);
  const check = sandbox.module.exports.grantedUsername;
  const did = didKeyFromPublicKeyB64(subject);
  const base = { v: 2, kind: 'official', did, username: 'founder', issuedAt: now, expiresAt: now + 86400000 };
  assert.equal(check(core.signed(base, issuer.privateKey), did), 'founder');
  for (const bad of [{ v: 1 }, { expiresAt: now - 1 }, { expiresAt: now + MAX_GRANT_LIFETIME_MS + 1 }, { issuedAt: now + 121000 }]) {
    assert.equal(check(core.signed({ ...base, ...bad }, issuer.privateKey), did), null);
  }
});
function approved() { const p = core.emptyPolicy(); core.approve(p, { publicKeyB64: subject, username: 'owner', role: 'owner' }, () => target, now); return p; }
function save(index) { const f = path.join(root, crypto.randomUUID() + '.json'); core.atomicJson(f, index, 0o644); return f; }
function lookup(file, resolver = () => ({ profilePublicKeyB64: subject, subjectKind: null, subjectId: null })) { return lookupVerification(file, encoded, resolver, now, issuerPub); }
test('new issuer can never authorize nonexpiring v1; v2 time limits are strict', () => {
  assert.equal(validGrantPolicy({ v: 1 }, SERVER_OFFICIAL_VERIFIER_KEY, now), false);
  assert.equal(validGrantPolicy({ v: 1 }, issuerPub, now), true);
  const valid = { v: 2, issuedAt: now, expiresAt: now + MAX_GRANT_LIFETIME_MS };
  assert.equal(validGrantPolicy(valid, SERVER_OFFICIAL_VERIFIER_KEY, now), true);
  for (const bad of [{ issuedAt: NaN }, { issuedAt: now + 120001 }, { expiresAt: now }, { expiresAt: now + MAX_GRANT_LIFETIME_MS + 1 }, { expiresAt: Infinity }]) assert.equal(validGrantPolicy({ ...valid, ...bad }, SERVER_OFFICIAL_VERIFIER_KEY, now), false);
});
test('root CLI denies non-administrator execution before opening files', () => {
  if (process.getuid?.() === 0) return;
  const child = spawnSync(process.execPath, [path.join(__dirname, 'verification-admin.js'), 'list'], { encoding: 'utf8' });
  assert.notEqual(child.status, 0); assert.match(child.stderr, /administrator_required/);
});
test('issuance refuses a missing account, wrong profile key and group subjects', () => {
  const p = core.emptyPolicy();
  for (const wrong of [null, { ...target, publicKeyB64: crypto.randomBytes(32).toString('base64') }, { ...target, subjectKind: 'group', subjectId: 'group-1' }]) assert.throws(() => core.approve(p, { publicKeyB64: subject, username: 'owner' }, () => wrong, now));
  assert.deepEqual(p.entries, {});
});
test('projection publishes only signed authority, without private approval/audit fields', () => {
  const p = approved(); const index = core.makeIndex(p, () => target, issuer.privateKey, now); const file = save(index);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  const result = lookup(file); assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body).sort(), ['grant','revocation','links','linkRevocations'].sort());
  const claim = verifyEnvelope(result.body.grant, subject, 'official', now, issuerPub);
  assert.equal(claim.username, 'owner'); assert.equal(claim.did, didKeyFromPublicKeyB64(subject));
  assert.equal('accountId' in result.body, false); assert.equal('approvedAt' in result.body, false);
});
test('revoke stops renewal and publishes an independently signed revocation', () => {
  const p = approved(); core.revoke(p, subject, now); const index = core.makeIndex(p, () => target, issuer.privateKey, now);
  const result = lookup(save(index)); assert.equal(result.body.grant, null);
  assert.equal(verifyEnvelope(result.body.revocation, subject, 'official_revocation', now, issuerPub).revokedAt, now);
  assert.equal(grantedUsername(result.body.revocation, didKeyFromPublicKeyB64(subject), [issuerPub]), null);
});
test('identity drift revokes the original approval and never blesses the new holder', () => {
  const p = approved(); const wrong = { ...target, publicKeyB64: crypto.randomBytes(32).toString('base64') };
  const index = core.makeIndex(p, () => wrong, issuer.privateKey, now); assert.equal(p.entries[subject].active, false);
  assert.equal(index.entries[encoded].grant, null);
  assert.equal(lookup(save(index)).body.grant, null);
});
test('a race detected on the final identity recheck aborts publishing', () => {
  const p = approved(); let n = 0;
  assert.throws(() => core.makeIndex(p, () => ++n === 1 ? target : { ...target, profileId: 2 }, issuer.privateKey, now), /identity_drift/);
});
test('public lookup checks current binding, signature, canonical key and expiry', () => {
  const index = core.makeIndex(approved(), () => target, issuer.privateKey, now); const file = save(index);
  assert.equal(lookup(file, () => ({ profilePublicKeyB64: 'different', subjectKind: null, subjectId: null })).body.grant, null);
  assert.equal(lookupVerification(file, encoded, () => ({ profilePublicKeyB64: subject }), now + MAX_GRANT_LIFETIME_MS + 1, issuerPub).body.grant, null);
  assert.equal(decodePublicKeyUrl(encoded + '='), null); assert.equal(decodePublicKeyUrl('../secret'), null);
  const broken = JSON.parse(index.entries[encoded].grant); broken.signature = Buffer.alloc(64).toString('base64'); index.entries[encoded].grant = JSON.stringify(broken);
  assert.equal(lookup(save(index)).body.grant, null);
});
test('administrative social attestation is distinct from official and platform proof', () => {
  const p = core.emptyPolicy(); core.attestLink(p, { publicKeyB64: subject, username: 'owner', platform: 'x', handle: 'dobropalm' }, () => target, now);
  const index = core.makeIndex(p, () => target, issuer.privateKey, now); const result = lookup(save(index));
  assert.equal(result.body.grant, null);
  const link = verifyEnvelope(result.body.links.x, subject, 'social_link', now, issuerPub);
  assert.equal(link.platform, 'x'); assert.equal(link.handle, 'dobropalm');
  assert.equal(grantedUsername(result.body.links.x, didKeyFromPublicKeyB64(subject), [issuerPub]), null);
  assert.equal(verifyEnvelope(result.body.links.x, crypto.randomBytes(32).toString('base64'), 'social_link', now, issuerPub), null);
  core.revokeLink(p, subject, 'x', now); const revoked = lookup(save(core.makeIndex(p, () => target, issuer.privateKey, now)));
  assert.equal(revoked.body.links.x, undefined); assert.equal(verifyEnvelope(revoked.body.linkRevocations.x, subject, 'social_link_revocation', now, issuerPub).handle, 'dobropalm');
});
test('malformed public files fail closed and never masquerade as unsigned revocation', () => {
  const f = path.join(root, 'bad.json'); fs.writeFileSync(f, '{');
  assert.equal(lookup(f).status, 503);
  assert.equal(lookupVerification(undefined, encoded, () => null).status, 503);
});
