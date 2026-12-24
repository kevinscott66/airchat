import EventEmitter from 'events';

const mockSockets: MockSocket[] = [];
let mockRegisterReply: Record<string, unknown> | null;
let mockLeaseReply: Record<string, unknown> | null;
class MockSocket extends EventEmitter {
  connected = true;
  outgoing: string[] = [];
  registrationAck: ((reply: unknown) => void) | null = null;
  leaseAck: ((reply: unknown) => void) | null = null;
  disconnect(): void { this.connected = false; this.emit('disconnect'); }
  off(event: string, handler?: (...args: unknown[]) => void): this {
    return handler ? this.removeListener(event, handler) : this.removeAllListeners(event);
  }
  emit(event: string, ...args: unknown[]): boolean {
    if (event === 'register') {
      this.outgoing.push(event);
      super.emit('registered', { roomId: 'room', peerId: 'peer' });
      this.registrationAck = args[1] as typeof this.registrationAck;
      if (mockRegisterReply) this.registrationAck?.(mockRegisterReply);
      return true;
    }
    if (event === 'ice-servers') {
      this.outgoing.push(event);
      expect(args[0]).toEqual({});
      this.leaseAck = args[1] as typeof this.leaseAck;
      if (mockLeaseReply) this.leaseAck?.(mockLeaseReply);
      return true;
    }
    return super.emit(event, ...args);
  }
}
jest.mock('socket.io-client', () => ({ io: jest.fn(() => {
  const socket = new MockSocket(); mockSockets.push(socket);
  queueMicrotask(() => { socket.emit('registration_challenge', { challenge: 'challenge' }); socket.emit('connect'); });
  return socket;
}) }));
jest.mock('../../../crypto/signature', () => ({ signBytes: jest.fn(async () => new Uint8Array(64)) }));
jest.mock('../../../config', () => ({ loadConfig: jest.fn(async () => ({ webrtc: {
  stunServers: [{ urls: 'stun:configured.test:19302' }],
  turnServers: [{ urls: 'turn:static.test:3478', username: 'static', credential: 'static' }],
} })) }));
jest.mock('../../../logger', () => ({ log: { warn: jest.fn(), info: jest.fn() } }));
import { getIceServers, WebRTCSignaling as Signaling } from '../signaling';
import { log } from '../../../logger';
type TurnModule = typeof import('../turnLease');
const mockLoadTurnModule = jest.fn<Promise<TurnModule>, []>();
class WebRTCSignaling extends Signaling {
  protected loadTurnLeaseModule(): Promise<TurnModule> { return mockLoadTurnModule(); }
}
const pair = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) };
const now = 1_800_000_000_000;
function lease(ttl = 3600): Record<string, unknown> {
  const expiry = Math.floor(Date.now() / 1000) + ttl;
  return {
    servers: [{ urls: 'turn:signal.airchat.dev:3478?transport=udp', username: `${expiry}:${'a'.repeat(32)}`, credential: `${'A'.repeat(27)}=` }],
    expiresAt: expiry * 1000, refreshAfter: (expiry - 300) * 1000,
  };
}
function reply(value = lease()): Record<string, unknown> { return { ok: true, capabilities: { iceServers: 1 }, iceServers: value }; }
async function registered(): Promise<WebRTCSignaling> {
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  await signaling.register('room', 'peer', pair);
  return signaling;
}
async function settle(): Promise<void> { for (let i = 0; i < 10; i += 1) await Promise.resolve(); }
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }); jest.setSystemTime(now);
  mockSockets.length = 0; mockRegisterReply = { ok: true }; mockLeaseReply = null;
  jest.clearAllMocks();
  mockLoadTurnModule.mockImplementation(async () => jest.requireActual<TurnModule>('../turnLease'));
});
afterEach(() => { jest.useRealTimers(); });

test('legacy server has no additional request or ICE setup wait', async () => {
  const signaling = await registered();
  expect(await signaling.getTurnServers()).toEqual([]);
  expect(await getIceServers(signaling)).toEqual([
    { urls: 'stun:configured.test:19302' },
    { urls: 'turn:static.test:3478', username: 'static', credential: 'static' },
  ]);
  expect(mockSockets[0].outgoing).toEqual(['register']);
  expect(mockLoadTurnModule).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});
test('registration is not ready at registered event; ACK lease is available before readiness', async () => {
  mockRegisterReply = null;
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  const registration = signaling.register('room', 'peer', pair);
  await settle();
  expect(signaling.isRegistered()).toBe(false);
  mockSockets[0].registrationAck?.(reply()); await registration;
  expect(signaling.isRegistered()).toBe(true);
  expect(await signaling.getTurnServers()).toEqual(lease().servers);
  expect(mockSockets[0].outgoing).toEqual(['register']);
});
test('optional leased servers are appended without removing configured ICE routes', async () => {
  mockRegisterReply = reply(); const signaling = await registered();
  const servers = await getIceServers(signaling);
  expect(servers.map((server) => server.urls)).toEqual(['stun:configured.test:19302', 'turn:static.test:3478', 'turn:signal.airchat.dev:3478?transport=udp']);
  servers[2].credential = 'mutated';
  expect((await signaling.getTurnServers())[0].credential).toBe(`${'A'.repeat(27)}=`);
});
test.each(['expired', 'tooLong', 'crossHost', 'credentials', 'refreshAfter', 'huge'])('rejects malformed/untrusted %s lease, preserves registration', async (kind) => {
  const value = lease();
  if (kind === 'expired') value.expiresAt = now - 1;
  if (kind === 'tooLong') value.expiresAt = now + 86_401_000;
  if (kind === 'crossHost') (value.servers as Array<Record<string, unknown>>)[0].urls = 'turn:127.0.0.1:3478';
  if (kind === 'credentials') (value.servers as Array<Record<string, unknown>>)[0].credential = '\nsecret';
  if (kind === 'refreshAfter') value.refreshAfter = now + 3_600_000;
  if (kind === 'huge') value.servers = Array(5).fill((value.servers as unknown[])[0]);
  mockRegisterReply = reply(value); mockLeaseReply = { ok: false, error: 'unavailable' };
  const signaling = await registered();
  expect(signaling.isRegistered()).toBe(true); expect(await signaling.getTurnServers()).toEqual([]);
  expect(log.warn).not.toHaveBeenCalled();
});
test('credentials without advertised capability are ignored and never trigger a probe', async () => {
  mockRegisterReply = { ok: true, iceServers: lease() };
  const signaling = await registered(); expect(await signaling.getTurnServers()).toEqual([]);
  expect(mockSockets[0].outgoing).toEqual(['register']);
  expect(mockLoadTurnModule).not.toHaveBeenCalled();
});
test('lease refresh is coalesced, bounded and retains unexpired credentials on failure', async () => {
  mockRegisterReply = reply(); const signaling = await registered();
  jest.setSystemTime(now + 3_300_000);
  const original = lease(300).servers;
  const one = signaling.getTurnServers(); const two = signaling.getTurnServers();
  expect(mockSockets[0].outgoing.filter((event) => event === 'ice-servers')).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(2500);
  expect(await one).toEqual(original);
  expect(await two).toEqual(await one);
  expect((await signaling.getTurnServers())[0].username).toBe(`${(now / 1000) + 3600}:${'a'.repeat(32)}`);
});
test('expired credentials are omitted; late response after request timeout is ignored', async () => {
  mockRegisterReply = { ok: true, capabilities: { iceServers: 1 } };
  const signaling = await registered(); const pending = signaling.getTurnServers();
  await jest.advanceTimersByTimeAsync(2500); expect(await pending).toEqual([]);
  mockSockets[0].leaseAck?.({ ok: true, iceServers: lease() });
  expect(await signaling.getTurnServers()).toEqual([]);
});
test('disconnect invalidates leases and pending refresh; old socket cannot fill new state', async () => {
  mockRegisterReply = { ok: true, capabilities: { iceServers: 1 } };
  const signaling = await registered(); const pending = signaling.getTurnServers();
  const old = mockSockets[0]; signaling.disconnect();
  old.leaseAck?.({ ok: true, iceServers: lease() }); expect(await pending).toEqual([]);
  mockRegisterReply = { ok: true }; await signaling.register('room', 'peer', pair);
  expect(await signaling.getTurnServers()).toEqual([]); expect(mockSockets[1].outgoing).toEqual(['register']);
});
test('registration timeout ignores late valid ACK and does not expose a lease', async () => {
  mockRegisterReply = null; const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  const pending = signaling.register('room', 'peer', pair);
  const rejected = expect(pending).rejects.toThrow('registration_timeout');
  await settle(); await jest.advanceTimersByTimeAsync(5000); await rejected;
  mockSockets[0].registrationAck?.(reply());
  expect(signaling.isRegistered()).toBe(false); expect(await signaling.getTurnServers()).toEqual([]);
});

test('optional relay errors preserve every explicitly configured route', async () => {
  const signaling = await registered();
  jest.spyOn(signaling, 'getTurnServers').mockRejectedValue(new Error('optional failure'));
  expect((await getIceServers(signaling)).map((server) => server.urls)).toEqual(['stun:configured.test:19302', 'turn:static.test:3478']);
});
test('disconnect promptly cancels optional refresh without waiting for the server', async () => {
  mockRegisterReply = { ok: true, capabilities: { iceServers: 1 } };
  const signaling = await registered(); const pending = signaling.getTurnServers();
  signaling.disconnect(); expect(await pending).toEqual([]);
  expect(jest.getTimerCount()).toBe(0);
});

test('all simultaneous callers wait for a successful initial lease refresh', async () => {
  mockRegisterReply = { ok: true, capabilities: { iceServers: 1 } };
  const signaling = await registered();
  const one = signaling.getTurnServers(); const two = signaling.getTurnServers();
  let secondSettled = false; void two.then(() => { secondSettled = true; });
  await settle(); expect(secondSettled).toBe(false);
  mockSockets[0].leaseAck?.({ ok: true, iceServers: lease() });
  expect(await one).toEqual(lease().servers); expect(await two).toEqual(await one);
});
test('simultaneous renewal callers receive the new credentials instead of the old lease', async () => {
  mockRegisterReply = reply(); const signaling = await registered();
  jest.setSystemTime(now + 3_300_000);
  const one = signaling.getTurnServers(); const two = signaling.getTurnServers();
  const renewed = lease(); mockSockets[0].leaseAck?.({ ok: true, iceServers: renewed });
  expect(await one).toEqual(renewed.servers); expect(await two).toEqual(await one);
});

test.each(['127.0.0.1', 'localhost', 'relay.local', '[::1]'])('rejects dynamic relay from an internal configured signaling host %s', async (host) => {
  const value = lease();
  (value.servers as Array<Record<string, unknown>>)[0].urls = `turn:${host}:3478?transport=udp`;
  mockRegisterReply = reply(value); mockLeaseReply = { ok: false };
  const signaling = new WebRTCSignaling(`https://${host}`);
  await signaling.register('room', 'peer', pair);
  expect(await signaling.getTurnServers()).toEqual([]);
});

test('only a successful capability ACK can import the optional module, never the earlier registered event', async () => {
  mockRegisterReply = null;
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  const registration = signaling.register('room', 'peer', pair);
  await settle();
  expect(mockLoadTurnModule).not.toHaveBeenCalled();
  mockSockets[0].registrationAck?.(reply());
  await registration;
  expect(mockLoadTurnModule).toHaveBeenCalledTimes(1);
  expect(signaling.isRegistered()).toBe(true);
  expect(await signaling.getTurnServers()).toEqual(lease().servers);
});

test('a rejected ACK never imports lease code or exposes its credentials', async () => {
  mockRegisterReply = {...reply(), ok: false, error: 'registration_rejected'};
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  await expect(signaling.register('room', 'peer', pair)).rejects.toThrow('registration_rejected');
  expect(mockLoadTurnModule).not.toHaveBeenCalled();
  expect(await signaling.getTurnServers()).toEqual([]);
});

test.each(['reject', 'throw'])('optional module %s fails open to authenticated registration and configured routes', async failure => {
  mockRegisterReply = reply();
  mockLoadTurnModule.mockImplementationOnce(() => {
    if (failure === 'throw') throw Error('private chunk error');
    return Promise.reject(Error('private chunk error'));
  });
  const signaling = await registered();
  expect(signaling.isRegistered()).toBe(true);
  expect((await getIceServers(signaling)).map(server => server.urls)).toEqual([
    'stun:configured.test:19302', 'turn:static.test:3478',
  ]);
  expect(mockSockets[0].outgoing).toEqual(['register']);
  expect(log.warn).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test('a stalled optional import has a 2.5s bound and late completion cannot install its lease', async () => {
  mockRegisterReply = reply();
  let release!: (module: TurnModule) => void;
  mockLoadTurnModule.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  const pending = signaling.register('room', 'peer', pair);
  await settle();
  expect(signaling.isRegistered()).toBe(false);
  await jest.advanceTimersByTimeAsync(2499);
  expect(signaling.isRegistered()).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  await pending;
  expect(signaling.isRegistered()).toBe(true);
  expect(await signaling.getTurnServers()).toEqual([]);
  release(jest.requireActual<TurnModule>('../turnLease')); await settle();
  expect(await signaling.getTurnServers()).toEqual([]);
  expect(mockSockets[0].outgoing).toEqual(['register']);
  expect(jest.getTimerCount()).toBe(0);
});

test('disconnect cancels a pending import promptly and stale completion cannot poison the next registration', async () => {
  mockRegisterReply = reply();
  let release!: (module: TurnModule) => void;
  mockLoadTurnModule.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const signaling = new WebRTCSignaling('https://signal.airchat.dev');
  const pending = signaling.register('room', 'peer', pair);
  const rejected = expect(pending).rejects.toThrow('registration_aborted');
  await settle(); signaling.disconnect(); await rejected;
  expect(jest.getTimerCount()).toBe(0);
  mockRegisterReply = {ok: true};
  await signaling.register('room', 'peer', pair);
  expect(signaling.isRegistered()).toBe(true);
  release(jest.requireActual<TurnModule>('../turnLease')); await settle();
  expect(await signaling.getTurnServers()).toEqual([]);
  expect(mockLoadTurnModule).toHaveBeenCalledTimes(1);
  expect(mockSockets[1].outgoing).toEqual(['register']);
});
