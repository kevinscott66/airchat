// Public projection: signed grants/revocations only. No signing-key access.
'use strict';
const fs = require('node:fs');
const { ed25519 } = require('@noble/curves/ed25519.js');
const { SERVER_OFFICIAL_VERIFIER_KEY, didKeyFromPublicKeyB64, validGrantPolicy } = require('./official-badge');
function decodePublicKeyUrl(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value ? bytes.toString('base64') : null;
}
function verifyEnvelope(raw, publicKeyB64, kind, now, issuer = SERVER_OFFICIAL_VERIFIER_KEY) {
  if (typeof raw !== 'string' || raw.length > 1024) return null;
  try {
    const grant = JSON.parse(raw);
    if (typeof grant.payload !== 'string' || typeof grant.signature !== 'string') return null;
    const sig = Buffer.from(grant.signature, 'base64');
    if (sig.length !== 64 || sig.toString('base64') !== grant.signature || !ed25519.verify(sig, Buffer.from(grant.payload), Buffer.from(issuer, 'base64'))) return null;
    const payload = JSON.parse(grant.payload);
    if (payload.v !== 2 || payload.kind !== kind || payload.did !== didKeyFromPublicKeyB64(publicKeyB64) || !/^[a-z0-9_]{3,32}$/.test(payload.username) || !validGrantPolicy(payload, issuer, now)) return null;
    if (kind.endsWith('_revocation') && (!Number.isSafeInteger(payload.revokedAt) || payload.revokedAt <= 0 || payload.revokedAt > payload.issuedAt)) return null;
    if (kind.startsWith('social_link')) {
      const re = payload.platform === 'x' ? /^[A-Za-z0-9_]{1,15}$/ : payload.platform === 'github' ? /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/ : null;
      if (!re || typeof payload.handle !== 'string' || !re.test(payload.handle)) return null;
    }
    return payload;
  } catch { return null; }
}
function lookupVerification(file, encodedKey, lookupUsername, now = Date.now(), issuer = SERVER_OFFICIAL_VERIFIER_KEY) {
  const key = decodePublicKeyUrl(encodedKey);
  if (!key) return { status: 400, body: { error: 'invalid_public_key' } };
  if (!file) return { status: 503, body: { error: 'verification_unavailable' } };
  try {
    const stat = fs.statSync(file);
    if (stat.size > 4 * 1024 * 1024) throw new Error('index_too_large');
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (index?.v !== 1 || !index.entries || typeof index.entries !== 'object' || Array.isArray(index.entries)) throw new Error('invalid_index');
    const item = index.entries[encodedKey];
    if (!item) return { status: 200, body: { grant: null, revocation: null, links: {}, linkRevocations: {} } };
    const grant = verifyEnvelope(item.grant, key, 'official', now, issuer);
    const revoked = verifyEnvelope(item.revocation, key, 'official_revocation', now, issuer);
    let publish = null;
    if (grant) {
      const target = lookupUsername(grant.username);
      if (target?.profilePublicKeyB64 === key && target.subjectKind == null && target.subjectId == null) publish = item.grant;
    }
    const links = {}, linkRevocations = {};
    for (const platform of ['github', 'x']) {
      const link = verifyEnvelope(item.links?.[platform], key, 'social_link', now, issuer);
      const linkRevoke = verifyEnvelope(item.linkRevocations?.[platform], key, 'social_link_revocation', now, issuer);
      if (link) {
        const target = lookupUsername(link.username);
        if (target?.profilePublicKeyB64 === key && target.subjectKind == null && target.subjectId == null) links[platform] = item.links[platform];
      }
      if (linkRevoke) linkRevocations[platform] = item.linkRevocations[platform];
    }
    return { status: 200, body: { grant: publish, revocation: revoked ? item.revocation : null, links, linkRevocations } };
  } catch { return { status: 503, body: { error: 'verification_unavailable' } }; }
}
module.exports = { decodePublicKeyUrl, verifyEnvelope, lookupVerification };
