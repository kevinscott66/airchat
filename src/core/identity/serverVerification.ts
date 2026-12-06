/** Administrator-issued authority arrives as signed public data, never as a boolean. */
import { getConfigSync } from '../config';
import { fetchWithDeadline } from '../net/timedFetch';
import { bytesToBase64Url } from '../utils/base64url';
import { publicKeyFromB64 } from '../crypto/pubKeyFormat';
import { profileManager } from './profileManager';
import { getOwnUsernameFor, ownFieldTryGetFor, ownFieldSetFor } from './ownProfile';
import { didFromPubB64 } from './did';
import { readGrant, readServerIssuedGrant, readServerRevocation, readServerSocialAttestation, readServerSocialRevocation } from './verification';
import { readLinkProofRecord, encodeLinkProofRecord } from './linkProof';
import { normalizeHandle, sameHandle, type LinkPlatform } from './linkPlatform';

import { kvGetSecretCell, kvSetSecret } from '../storage/local';
import { profileScopedKey } from '../storage/kvKeys';

const attempts = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
const BADGE_KEY = 'user_verify_grant' as const;

export async function refreshOwnServerVerification(pid: number): Promise<void> {
  const identity = profileManager.getActiveIdentity();
  if (!identity || identity.pid !== pid) return;
  const cacheKey = `${pid}:${identity.myPubB64}`;
  const pending = inFlight.get(cacheKey);
  if (pending) return await pending;
  if (Date.now() - (attempts.get(cacheKey) ?? 0) < 60_000) return;
  attempts.set(cacheKey, Date.now());
  if (attempts.size > 64) attempts.delete(attempts.keys().next().value as string);
  const job = refresh(pid, identity.myPubB64).catch(() => { /* preserve current authority on any unavailable read */ });
  inFlight.set(cacheKey, job);
  try { await job; } finally { if (inFlight.get(cacheKey) === job) inFlight.delete(cacheKey); }
}

async function refresh(pid: number, publicKeyB64: string): Promise<void> {
  const config = getConfigSync().cloudBackup;
  const did = didFromPubB64(publicKeyB64);
  if (!config?.enabled || !config.baseUrl || !did) return;
  const username = await getOwnUsernameFor(pid);
  if (!username) return;
  const current = (): boolean => {
    const active = profileManager.getActiveIdentity();
    return active?.pid === pid && active.myPubB64 === publicKeyB64;
  };
  const revocationKey = profileScopedKey(pid, 'server_verification_revocations_v1');
  const revocationCell = await kvGetSecretCell(revocationKey);
  if (revocationCell.state === 'unreadable') return;
  const originalRevocations = revocationCell.state === 'plain' ? revocationCell.text : null;
  const cutoffs: Record<string, number> = {};
  if (originalRevocations) {
    if (originalRevocations.length > 8192) return;
    const parsed: unknown = JSON.parse(originalRevocations);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [subject, at] of Object.entries(parsed)) {
      if (/^(official:[a-z0-9_]{3,32}|link:(x|github):[a-z0-9_-]{1,39})$/.test(subject)
        && typeof at === 'number' && Number.isSafeInteger(at) && at > Date.now() - 7 * 86400_000 - 120_000 && at <= Date.now() + 120_000) cutoffs[subject] = at;
    }
  }
  const before = await ownFieldTryGetFor(pid, BADGE_KEY);
  if (before === null || !current()) return;
  const publicKey = publicKeyFromB64(publicKeyB64);
  if (!publicKey) return;
  const key = bytesToBase64Url(publicKey);
  let base = config.baseUrl;
  while (base.endsWith('/')) base = base.slice(0, -1);
  const data = await fetchWithDeadline(`${base}/v1/verification/${key}`, { method: 'GET' }, { timeoutMs: 4_000 }, async (response) => {
    if (!response.ok || Number(response.headers.get('content-length') ?? 0) > 8192) return null;
    const text = await response.text();
    if (text.length > 8192) return null;
    return JSON.parse(text) as { grant?: unknown; revocation?: unknown; links?: Partial<Record<LinkPlatform, unknown>>; linkRevocations?: Partial<Record<LinkPlatform, unknown>> };
  });
  if (!data) return;
  const fresh = await readServerIssuedGrant(data.grant, did);
  const revoke = await readServerRevocation(data.revocation, did);
  const previous = await readServerIssuedGrant(before.text, did);
  const legacy = previous ? null : await readGrant(before.text, did);
  const previousCutoffs = JSON.stringify(cutoffs);
  if (revoke?.username === username) cutoffs[`official:${username}`] = Math.max(cutoffs[`official:${username}`] ?? 0, revoke.revokedAt);
  for (const platform of ['github', 'x'] as const) {
    const revoked = await readServerSocialRevocation(data.linkRevocations?.[platform], did, username, platform);
    if (revoked) {
      const subject = `link:${platform}:${revoked.handle.toLowerCase()}`;
      cutoffs[subject] = Math.max(cutoffs[subject] ?? 0, revoked.revokedAt);
    }
  }
  if (Object.keys(cutoffs).length > 64) return;
  if (JSON.stringify(cutoffs) !== previousCutoffs) {
    const latestCutoffs = await kvGetSecretCell(revocationKey);
    const latestText = latestCutoffs.state === 'plain' ? latestCutoffs.text : null;
    if (!current() || latestCutoffs.state === 'unreadable' || latestText !== originalRevocations || await getOwnUsernameFor(pid) !== username || !current()) return;
    if (!(await kvSetSecret(revocationKey, JSON.stringify(cutoffs)))) return;
  }
  if (!current() || await getOwnUsernameFor(pid) !== username || !current()) return;
  const latest = await ownFieldTryGetFor(pid, BADGE_KEY);
  if (latest === null || latest.text !== before.text || !current()) return;
  let changed = false;
  if (fresh && fresh.username === username && fresh.issuedAt > (cutoffs[`official:${username}`] ?? 0) && (!legacy || legacy.username !== username) && (!previous || fresh.issuedAt >= previous.issuedAt) && typeof data.grant === 'string') {
    if (data.grant !== before.text) changed = await ownFieldSetFor(pid, BADGE_KEY, data.grant);
  } else if (previous?.username === username && previous.issuedAt <= (cutoffs[`official:${username}`] ?? 0)) {
    changed = await ownFieldSetFor(pid, BADGE_KEY, '');
  }
  for (const platform of ['github', 'x'] as const) {
    if (!current() || await getOwnUsernameFor(pid) !== username || !current()) return;
    const field = platform === 'github' ? 'user_github' as const : 'user_twitter' as const;
    const proofField = platform === 'github' ? 'user_github_proof' as const : 'user_twitter_proof' as const;
    const handleCell = await ownFieldTryGetFor(pid, field);
    const proofCell = await ownFieldTryGetFor(pid, proofField);
    if (handleCell === null || proofCell === null) continue;
    const handle = normalizeHandle(platform, handleCell.text);
    const cached = readLinkProofRecord(proofCell.text);
    // A real platform publication keeps its own provenance.
    if (!handle || (cached && cached.source !== 'airchat' && cached.h && sameHandle(cached.h, handle))) continue;
    const raw = data.links?.[platform];
    const claim = await readServerSocialAttestation(raw, did, username, platform, handle);
    const cutoff = cutoffs[`link:${platform}:${handle.toLowerCase()}`] ?? 0;
    if (!claim || claim.issuedAt <= cutoff || typeof raw !== 'string' || !current()) {
      if (cached?.source === 'airchat' && cached.verifiedAt <= cutoff && current()) {
        const latestProof = await ownFieldTryGetFor(pid, proofField);
        if (latestProof?.text === proofCell.text && current()) changed = await ownFieldSetFor(pid, proofField, '') || changed;
      }
      continue;
    }
    const handleNow = await ownFieldTryGetFor(pid, field);
    const proofNow = await ownFieldTryGetFor(pid, proofField);
    if (handleNow?.text !== handleCell.text || proofNow?.text !== proofCell.text || !current()) continue;
    const record = encodeLinkProofRecord({ url: `${base}/v1/verification/${key}`, verifiedAt: claim.issuedAt, h: handle, source: 'airchat', attestation: raw, expiresAt: claim.expiresAt });
    if (record !== proofCell.text) changed = await ownFieldSetFor(pid, proofField, record) || changed;
  }
  if (changed && current()) {
    const { markProfileChanged } = await import('../social/profileSync');
    await markProfileChanged();
  }
}
