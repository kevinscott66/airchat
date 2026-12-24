// Root CLI helpers. The HTTP service never reads the issuer key or approval policy.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { didKeyFromPublicKeyB64, MAX_GRANT_LIFETIME_MS, SERVER_OFFICIAL_VERIFIER_KEY } = require('./official-badge');
const MAX_ENTRIES = 2000;
function publicKey(value) {
  if (typeof value !== 'string') throw new Error('invalid_public_key');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) throw new Error('invalid_public_key');
  return value;
}
function username(value) {
  if (typeof value !== 'string' || !/^[a-z0-9_]{3,32}$/.test(value)) throw new Error('invalid_username');
  return value;
}
function emptyPolicy() { return { v: 1, entries: {} }; }
function readPolicy(file) {
  let raw;
  try { const stat = fs.statSync(file); if (stat.size > 4 * 1024 * 1024) throw new Error('policy_too_large'); raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return emptyPolicy(); throw error; }
  const value = JSON.parse(raw);
  if (value?.v !== 1 || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries) || Object.keys(value.entries).length > MAX_ENTRIES) throw new Error('invalid_policy');
  for (const [key, row] of Object.entries(value.entries)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('invalid_policy_entry');
    publicKey(key); username(row.username);
    if (row.publicKeyB64 !== key || !Number.isSafeInteger(row.profileId) || row.profileId < 0 || row.profileId > 1000000 || typeof row.accountId !== 'string' || !row.accountId || typeof row.active !== 'boolean'
      || !['official','owner','support','service'].includes(row.role) || !Number.isSafeInteger(row.approvedAt) || row.approvedAt <= 0
      || (row.revokedAt !== undefined && (!Number.isSafeInteger(row.revokedAt) || row.revokedAt <= 0))) throw new Error('invalid_policy_entry');
    if (row.links !== undefined) {
      if (!row.links || typeof row.links !== 'object' || Array.isArray(row.links)) throw new Error('invalid_policy_links');
      for (const [platform, link] of Object.entries(row.links)) {
        const pattern = platform === 'x' ? /^[A-Za-z0-9_]{1,15}$/ : platform === 'github' ? /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/ : null;
        if (!pattern || !link || typeof link.handle !== 'string' || !pattern.test(link.handle) || typeof link.active !== 'boolean'
          || !Number.isSafeInteger(link.approvedAt) || link.approvedAt <= 0
          || (link.revokedAt !== undefined && (!Number.isSafeInteger(link.revokedAt) || link.revokedAt <= 0))) throw new Error('invalid_policy_link');
      }
    }
  }
  return value;
}
function atomicJson(file, value, mode) {
  const parent = path.dirname(file);
  const temp = path.join(parent, '.verification-' + crypto.randomUUID());
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', mode); fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temp, file);
    const dir = fs.openSync(parent, 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function canonical(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}
function signed(payload, privateKey) {
  const text = JSON.stringify(canonical(payload));
  return JSON.stringify({ payload: text, signature: crypto.sign(null, Buffer.from(text), privateKey).toString('base64') });
}
function loadIssuer(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0) throw new Error('unsafe_issuer_permissions');
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
  if (jwk.crv !== 'Ed25519' || Buffer.from(jwk.x, 'base64url').toString('base64') !== SERVER_OFFICIAL_VERIFIER_KEY) throw new Error('issuer_root_mismatch');
  return key;
}
function sameTarget(row, target) {
  return !!target && target.publicKeyB64 === row.publicKeyB64 && target.accountId === row.accountId && target.profileId === row.profileId && target.subjectKind == null && target.subjectId == null;
}
function approve(policy, { publicKeyB64, username: handle, role = 'official' }, resolve, now = Date.now()) {
  publicKey(publicKeyB64); username(handle);
  if (!['official', 'owner', 'support', 'service'].includes(role)) throw new Error('invalid_role');
  const target = resolve(handle);
  if (!target || target.publicKeyB64 !== publicKeyB64 || target.subjectKind != null || target.subjectId != null) throw new Error('profile_binding_mismatch');
  if (!policy.entries[publicKeyB64] && Object.keys(policy.entries).length >= MAX_ENTRIES) throw new Error('approval_limit');
  const previous = policy.entries[publicKeyB64];
  const links = previous && previous.username === handle && sameTarget(previous, target) ? previous.links : undefined;
  policy.entries[publicKeyB64] = { publicKeyB64, username: handle, role, accountId: target.accountId, profileId: target.profileId, approvedAt: now, active: true, ...(links ? { links } : {}) };
}
function revoke(policy, key, now = Date.now()) {
  publicKey(key); const row = policy.entries[key]; if (!row) throw new Error('approval_not_found');
  row.active = false; row.revokedAt = now;
}
function attestLink(policy, params, resolve, now = Date.now()) {
  const { publicKeyB64, username: handle, platform, handle: socialHandle } = params;
  publicKey(publicKeyB64); username(handle);
  const pattern = platform === 'x' ? /^[A-Za-z0-9_]{1,15}$/ : platform === 'github' ? /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/ : null;
  if (!pattern || typeof socialHandle !== 'string' || !pattern.test(socialHandle)) throw new Error('invalid_social_handle');
  const target = resolve(handle);
  if (!target || target.publicKeyB64 !== publicKeyB64 || target.subjectKind != null || target.subjectId != null) throw new Error('profile_binding_mismatch');
  let row = policy.entries[publicKeyB64];
  if (!row) {
    if (Object.keys(policy.entries).length >= MAX_ENTRIES) throw new Error('approval_limit');
    row = policy.entries[publicKeyB64] = { publicKeyB64, username: handle, role: 'official', accountId: target.accountId, profileId: target.profileId, approvedAt: now, active: false };
  }
  if (!sameTarget(row, target) || row.username !== handle) throw new Error('profile_binding_mismatch');
  row.links = row.links || {};
  row.links[platform] = { handle: socialHandle, active: true, approvedAt: now };
}
function revokeLink(policy, key, platform, now = Date.now()) {
  publicKey(key); const link = policy.entries[key]?.links?.[platform];
  if (!link) throw new Error('link_approval_not_found');
  link.active = false; link.revokedAt = now;
}
function makeIndex(policy, resolve, issuer, now = Date.now()) {
  const entries = {};
  for (const row of Object.values(policy.entries)) {
    if (!sameTarget(row, resolve(row.username))) {
      if (row.active) revoke(policy, row.publicKeyB64, now);
      for (const [platform, link] of Object.entries(row.links || {})) if (link.active) revokeLink(policy, row.publicKeyB64, platform, now);
    }
    const base = { v: 2, did: didKeyFromPublicKeyB64(row.publicKeyB64), username: row.username, issuedAt: now, expiresAt: now + MAX_GRANT_LIFETIME_MS };
    const key = Buffer.from(row.publicKeyB64, 'base64').toString('base64url');
    const item = { grant: row.active ? signed({ ...base, kind: 'official', role: row.role }, issuer) : null,
      revocation: row.revokedAt && !row.active ? signed({ ...base, kind: 'official_revocation', revokedAt: row.revokedAt }, issuer) : null, links: {}, linkRevocations: {} };
    for (const [platform, link] of Object.entries(row.links || {})) {
      if (link.active) item.links[platform] = signed({ ...base, kind: 'social_link', platform, handle: link.handle }, issuer);
      else if (link.revokedAt) item.linkRevocations[platform] = signed({ ...base, kind: 'social_link_revocation', platform, handle: link.handle, revokedAt: link.revokedAt }, issuer);
    }
    entries[key] = item;
  }
  // Recheck immediately before the caller publishes; never bless a new holder of a name.
  for (const row of Object.values(policy.entries)) if ((row.active || Object.values(row.links || {}).some((link) => link.active)) && !sameTarget(row, resolve(row.username))) throw new Error('identity_drift_during_refresh');
  return { v: 1, generatedAt: now, entries };
}
function audit(file, row) {
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, JSON.stringify(row) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
module.exports = { publicKey, username, readPolicy, emptyPolicy, atomicJson, signed, loadIssuer, sameTarget, approve, revoke, attestLink, revokeLink, makeIndex, audit };
