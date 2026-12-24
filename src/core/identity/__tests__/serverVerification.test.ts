import { ed25519 } from '@noble/curves/ed25519.js';
import { signJson } from '../../crypto/signature';
import { publicKeyToDidKey } from '../did';
import { encodeGrant, readGrant, readServerSocialAttestation } from '../verification';
import { refreshOwnServerVerification } from '../serverVerification';
import { readLinkProofRecord } from '../linkProof';

let mockServerKey = '';
let mockLegacyKey = '';
jest.mock('../officialKeys', () => ({
  get SERVER_OFFICIAL_VERIFIER_KEY() { return mockServerKey; },
  get OFFICIAL_VERIFIER_KEYS() { return [mockServerKey, mockLegacyKey]; },
}));
let mockIdentity: { pid: number; myPubB64: string };
jest.mock('../profileManager', () => ({ profileManager: { getActiveIdentity: () => mockIdentity } }));
const mockFields = new Map<string, string>();
let mockUsername = 'founder';
const mockWrite = jest.fn(async (_pid: number, key: string, value: string) => { mockFields.set(key, value); return true; });
jest.mock('../ownProfile', () => ({
  getOwnUsernameFor: async () => mockUsername,
  ownFieldTryGetFor: async (_pid: number, key: string) => ({ text: mockFields.get(key) ?? '' }),
  ownFieldSetFor: (...args: [number, string, string]) => mockWrite(...args),
}));
const mockPrivate = new Map<string, string>();
jest.mock('../../storage/local', () => ({
  kvGetSecretCell: async (key: string) => mockPrivate.has(key) ? { state: 'plain', text: mockPrivate.get(key) } : { state: 'missing' },
  kvSetSecret: async (key: string, value: string) => { mockPrivate.set(key, value); return true; },
}));
jest.mock('../../config', () => ({ getConfigSync: () => ({ cloudBackup: { enabled: true, baseUrl: 'https://vault.example/' } }) }));
const mockFetch = jest.fn();
jest.mock('../../net/timedFetch', () => ({ fetchWithDeadline: (...args: unknown[]) => mockFetch(...args) }));
const mockChanged = jest.fn(async () => {});
jest.mock('../../social/profileSync', () => ({ markProfileChanged: () => mockChanged() }));

const issuer = ed25519.keygen();
const legacy = ed25519.keygen();
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
let did: string;
let now: number;
async function paper(kind: string, extra: Record<string, unknown> = {}, signer = issuer): Promise<string> {
  return encodeGrant(await signJson(signer, { v: 2, kind, did, username: mockUsername, issuedAt: now, expiresAt: now + 86400_000, ...extra }));
}
beforeEach(() => {
  mockServerKey = b64(issuer.publicKey); mockLegacyKey = b64(legacy.publicKey);
  mockIdentity = { pid: 1, myPubB64: b64(ed25519.keygen().publicKey) };
  did = publicKeyToDidKey(new Uint8Array(Buffer.from(mockIdentity.myPubB64, 'base64')));
  now = Date.now(); mockUsername = 'founder'; mockFields.clear(); mockPrivate.clear();
  mockWrite.mockClear(); mockFetch.mockReset(); mockChanged.mockClear();
});

it('accepts a bounded new-server badge, rejects v1, expiry, excessive lifetime, future issue and foreign DID', async () => {
  expect(await readGrant(await paper('official'), did)).toMatchObject({ username: 'founder', expiresAt: now + 86400_000 });
  for (const bad of [{ v: 1 }, { expiresAt: now }, { expiresAt: now + 7 * 86400_000 + 1 }, { issuedAt: now + 121000 }, { did: publicKeyToDidKey(ed25519.keygen().publicKey) }]) {
    expect(await readGrant(await paper('official', bad), did)).toBeNull();
  }
  expect(await readGrant(await paper('official', { v: 1 }, legacy), did)).not.toBeNull();
});

it('X administrative attestation binds all subjects and cannot act as an official badge', async () => {
  const raw = await paper('social_link', { platform: 'x', handle: 'dobropalm' });
  expect(await readServerSocialAttestation(raw, did, 'founder', 'x', 'Dobropalm')).not.toBeNull();
  expect(await readGrant(raw, did)).toBeNull();
  for (const [name, platform, handle] of [['other', 'x', 'dobropalm'], ['founder', 'github', 'dobropalm'], ['founder', 'x', 'other']] as const) {
    expect(await readServerSocialAttestation(raw, did, name, platform, handle)).toBeNull();
  }
  const tampered = JSON.parse(raw); tampered.payload = tampered.payload.replace('dobropalm', 'other');
  expect(await readServerSocialAttestation(JSON.stringify(tampered), did, 'founder', 'x', 'other')).toBeNull();
});

it('installs authority without overwriting a genuine GitHub publication', async () => {
  const grant = await paper('official');
  const x = await paper('social_link', { platform: 'x', handle: 'dobropalm' });
  const github = await paper('social_link', { platform: 'github', handle: 'octocat' });
  mockFields.set('user_twitter', 'dobropalm'); mockFields.set('user_github', 'octocat');
  const proof = JSON.stringify({ url: 'https://gist.github.com/0123456789abcdef0123456789abcdef', verifiedAt: now, h: 'octocat' });
  mockFields.set('user_github_proof', proof);
  mockFetch.mockResolvedValue({ grant, links: { x, github } });
  await refreshOwnServerVerification(1);
  expect(mockFields.get('user_verify_grant')).toBe(grant);
  expect(readLinkProofRecord(mockFields.get('user_twitter_proof'))).toMatchObject({ source: 'airchat', attestation: x, h: 'dobropalm' });
  expect(mockFields.get('user_github_proof')).toBe(proof);
  expect(mockChanged).toHaveBeenCalledTimes(1);
});

it('does not replace legacy valid authority, or clear it on unsigned empty/error responses', async () => {
  const old = await paper('official', { v: 1 }, legacy);
  mockFields.set('user_verify_grant', old); mockFetch.mockResolvedValue({ grant: await paper('official') });
  await refreshOwnServerVerification(1);
  expect(mockFields.get('user_verify_grant')).toBe(old);
  expect(mockWrite).not.toHaveBeenCalled();
});

it.each(['account', 'username', 'newer-grant'])('ignores a stale reply after %s changes', async (change) => {
  const raw = await paper('official');
  mockFetch.mockImplementation(async () => {
    if (change === 'account') mockIdentity = { pid: 1, myPubB64: b64(ed25519.keygen().publicKey) };
    if (change === 'username') mockUsername = 'other';
    if (change === 'newer-grant') mockFields.set('user_verify_grant', 'newer');
    return { grant: raw };
  });
  await refreshOwnServerVerification(1);
  expect(mockWrite).not.toHaveBeenCalled();
});

it('signed revocation clears its own grant and blocks replay after a later refresh', async () => {
  const grant = await paper('official'); mockFields.set('user_verify_grant', grant);
  const revoke = await paper('official_revocation', { revokedAt: now });
  mockFetch.mockResolvedValue({ grant: null, revocation: revoke });
  await refreshOwnServerVerification(1);
  expect(mockFields.get('user_verify_grant')).toBe('');
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
  try {
    mockFetch.mockResolvedValue({ grant }); await refreshOwnServerVerification(1);
    expect(mockFields.get('user_verify_grant')).toBe('');
  } finally { clock.mockRestore(); }
});

it('unavailable reads preserve authority and simultaneous refreshes share one request', async () => {
  const grant = await paper('official'); mockFields.set('user_verify_grant', grant);
  mockFetch.mockRejectedValue(new Error('offline'));
  await Promise.all([refreshOwnServerVerification(1), refreshOwnServerVerification(1)]);
  expect(mockFetch).toHaveBeenCalledTimes(1); expect(mockFields.get('user_verify_grant')).toBe(grant);
  expect(mockWrite).not.toHaveBeenCalled();
});
