/** Bounds post-answer ICE setup without imposing a maximum established call duration. */
type OfferMsg = { fromPeerId: string; sdp: string };
type AnswerMsg = { fromPeerId: string; sdp: string };

const mockOfferHandler: { current: ((msg: OfferMsg) => void) | null } = { current: null };
const mockAnswerHandler: { current: ((msg: AnswerMsg) => void) | null } = { current: null };
const mockSendHangup = jest.fn();
const mockSendIceCandidate = jest.fn();
const mockSendAnswer = jest.fn();
const mockSendOffer = jest.fn();
const mockSendCallPush = jest.fn(async () => undefined);
const mockCancelNotification = jest.fn(async () => undefined);
const mockNotifyMissedCall = jest.fn(async () => undefined);

const mockKvGetSecret = jest.fn(async (_key: string): Promise<string | null> => null);
const mockKvSetSecret = jest.fn(async (_key: string, _value: string): Promise<boolean> => true);
const mockKvDelete = jest.fn(async (_key: string): Promise<void> => undefined);

const mockAudioTrack = { enabled: true, stop: jest.fn() };
const mockLocalStream = {
  getTracks: () => [mockAudioTrack],
  getAudioTracks: () => [mockAudioTrack],
  getVideoTracks: () => [],
};
const mockGetUserMedia = jest.fn(async () => mockLocalStream);

/**
 * Врезка в середину `acceptCall`: соединение к этому мигу уже создано, а строки
 * с «разговор идёт» ещё не было. Ровно в это окно у принимающего и успевает
 * соединиться ICE — порядок двух событий не задан.
 */
const pcHooks: { beforeAnswer: (() => void) | null } = { beforeAnswer: null };

/**
 * Последнее созданное соединение — через него тест и двигает ICE.
 *
 * Держим в поле, а не в переменной: присваивание `this` голой переменной
 * линтер не пропускает, а через поле читается ровно то же самое.
 */
const pcRef: { last: MockPeerConnection | null } = { last: null };

class MockPeerConnection {
  ontrack: ((event: { streams?: unknown[] }) => void) | null = null;
  onicecandidate: ((event: { candidate: null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  iceConnectionState = 'new';
  remoteDescription: unknown = null;
  addTrack = jest.fn();
  close = jest.fn();

  constructor(_config: unknown) { void _config; pcRef.last = this; }

  async createOffer(): Promise<{ type: 'offer'; sdp: string }> {
    return { type: 'offer', sdp: 'offer-sdp' };
  }

  async createAnswer(): Promise<{ type: 'answer'; sdp: string }> {
    pcHooks.beforeAnswer?.();
    return { type: 'answer', sdp: 'answer-sdp' };
  }

  async setLocalDescription(description: unknown): Promise<void> { void description; }

  async setRemoteDescription(description: unknown): Promise<void> {
    this.remoteDescription = description;
  }

  async addIceCandidate(_candidate: unknown): Promise<void> { void _candidate; }
}

jest.mock('react-native-webrtc', () => ({
  RTCPeerConnection: MockPeerConnection,
  RTCSessionDescription: class { constructor(value: unknown) { void value; } },
  RTCIceCandidate: class { constructor(value: unknown) { void value; } },
  mediaDevices: { getUserMedia: mockGetUserMedia },
}));

jest.mock('../../storage/local', () => ({
  kvGetSecret: (key: string) => mockKvGetSecret(key),
  // v4.32.979: свой столбец журнал читает тремя состояниями. Обе формы
  // стоят поверх одного мока — как в `local.ts`, где строчная написана
  // поверх ячейки; строчная оставлена, чтобы прогон на дореформенном
  // дереве шёл по живому коду.
  kvGetSecretCell: async (key: string) => {
    const text = await mockKvGetSecret(key);
    return text == null ? { state: 'absent' } : { state: 'plain', text };
  },
  kvSetSecret: (key: string, value: string) => mockKvSetSecret(key, value),
  kvDelete: (key: string) => mockKvDelete(key),
}));

jest.mock('../../transport/webrtc/signaling', () => ({
  getIceServers: jest.fn(async () => []),
  WebRTCSignaling: class {
    connect = jest.fn(async () => undefined);
    register = jest.fn();
    disconnect = jest.fn();
    sendHangup = (peer: string): void => { mockSendHangup(peer); };
    sendIceCandidate = (peer: string, c: unknown): void => { mockSendIceCandidate(peer, c); };
    sendAnswer = (peer: string, sdp: string): void => { mockSendAnswer(peer, sdp); };
    sendOffer = (room: string, peer: string, sdp: string): void => { mockSendOffer(room, peer, sdp); };
    sendMissedReceipt = jest.fn();
    onOffer = (handler: typeof mockOfferHandler.current): void => { mockOfferHandler.current = handler; };
    onAnswer = (handler: typeof mockAnswerHandler.current): void => { mockAnswerHandler.current = handler; };
    onIceCandidate = jest.fn();
    onHangup = jest.fn();
    onPeerUnavailable = jest.fn();
    onMissedCalls = jest.fn();
  },
}));

jest.mock('../../config', () => ({
  loadConfig: jest.fn(async () => ({
    webrtc: { signalingUrl: 'http://signal.test', stunServers: [], turnServers: [] },
  })),
}));

jest.mock('../../security/rateLimiter', () => ({
  rateLimiter: {
    whenReady: async (): Promise<void> => undefined,
    isBlocked: (): boolean => false,
  },
}));

jest.mock('../../../notifications/pushNotifications', () => ({
  pushNotificationService: { sendCallPush: mockSendCallPush },
  notifyMissedCall: mockNotifyMissedCall,
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: { cancelNotification: mockCancelNotification },
}));

jest.mock('../../logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

import {
  acceptCall,
  disposeCallService,
  getCallLog,
  getCurrentCall,
  hangupCall,
  initCallService,
  initiateCall,
} from '../callService';
import { envelopeBody, makePeer, sealAnswer, sealOffer } from './callTestPeers';

const me = makePeer();
const peer = makePeer();
const ME = me.pub;
const PEER = peer.pub;

/** Точка отсчёта: часы стоят, время двигает только сам тест. */
const T0 = 1_800_000_000_000;

/** Прокрутить очередь микрозадач, не двигая часы. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await jest.advanceTimersByTimeAsync(0);
}


/** Номер звонка из последнего ушедшего предложения. */
function lastOfferCallId(): string {
  const call = mockSendOffer.mock.calls.at(-1);
  return String((envelopeBody(call?.[2]) as { callId?: string }).callId);
}

/** Сказать соединению то, что о нём говорит ICE. */
function fireIce(state: string): void {
  const conn = pcRef.last;
  if (!conn) throw new Error('соединение ещё не создано');
  conn.iceConnectionState = state;
  conn.oniceconnectionstatechange?.();
}

/** Исходящий звонок до обмена SDP включительно — звука ещё нет. */
async function handshakeOutgoing(delayMs = 0): Promise<void> {
  await expect(initiateCall(PEER, 'сосед', false)).resolves.toBe('started');
  await settle();
  if (delayMs) await jest.advanceTimersByTimeAsync(delayMs);
  const answer = await sealAnswer(peer, ME, { callId: lastOfferCallId() });
  mockAnswerHandler.current?.({ fromPeerId: PEER, sdp: answer });
  await settle();
}

/** Входящий звонок до снятой трубки включительно. */
async function handshakeIncoming(audio = false, delayMs = 0): Promise<void> {
  const offer = await sealOffer(peer, ME, { isVideo: false });
  mockOfferHandler.current?.({ fromPeerId: PEER, sdp: offer });
  await settle();
  expect(getCurrentCall()?.state).toBe('incoming');
  if (delayMs) await jest.advanceTimersByTimeAsync(delayMs);
  await expect(acceptCall({audio, video: false})).resolves.toBe(true);
  await settle();
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  await disposeCallService();
  pcRef.last = null;
  pcHooks.beforeAnswer = null;
  mockOfferHandler.current = null;
  mockAnswerHandler.current = null;
  mockSendHangup.mockClear();
  mockSendIceCandidate.mockClear();
  mockSendAnswer.mockClear();
  mockSendOffer.mockClear();
  mockSendCallPush.mockClear();
  mockCancelNotification.mockClear();
  mockNotifyMissedCall.mockClear();
  mockKvGetSecret.mockClear();
  mockKvSetSecret.mockClear();
  mockKvSetSecret.mockImplementation(async () => true);
  mockKvDelete.mockClear();
  mockGetUserMedia.mockClear();
  mockGetUserMedia.mockImplementation(async () => mockLocalStream);
  mockAudioTrack.enabled = true;
  mockAudioTrack.stop.mockClear();
  await initCallService(me.pair);
});

afterEach(async () => {
  await disposeCallService();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const handshakes = { outgoing: handshakeOutgoing, incoming: handshakeIncoming };

describe('post-answer media setup deadline', () => {
  it.each(['outgoing', 'incoming'] as const)('%s times out only 60s after SDP acceptance and sends a signed hangup', async (direction) => {
    if (direction === 'outgoing') await handshakeOutgoing(20_000);
    else await handshakeIncoming(false, 20_000);
    const callId = direction === 'outgoing' ? lastOfferCallId() : envelopeBody(mockSendAnswer.mock.calls.at(-1)?.[1]).callId;
    await jest.advanceTimersByTimeAsync(59_999);
    expect(getCurrentCall()).toMatchObject({state: 'connected', connectedAt: null});
    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(getCurrentCall()).toMatchObject({state: 'ended', connectedAt: null, endReason: 'media_setup_timeout'});
    expect(getCallLog()[0]).toMatchObject({direction, outcome: 'failed', durationMs: null});
    expect(mockSendHangup).toHaveBeenCalledTimes(1);
    const sent = mockSendIceCandidate.mock.calls.find(([, candidate]) => candidate.type === 'hangup');
    expect(sent?.[0]).toBe(PEER);
    expect(envelopeBody(sent?.[1].e)).toMatchObject({kind: 'hangup', callId, to: PEER});
    expect(pcRef.last?.close).toHaveBeenCalledTimes(1);
  });

  it.each(['outgoing', 'incoming'] as const)('%s established OFF/OFF call survives beyond the setup deadline', async (direction) => {
    await handshakes[direction]();
    await jest.advanceTimersByTimeAsync(59_000);
    fireIce(direction === 'outgoing' ? 'connected' : 'completed');
    const connectedAt = Date.now();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(getCurrentCall()).toMatchObject({state: 'connected', connectedAt});
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(mockSendHangup).not.toHaveBeenCalled();
    expect(pcRef.last?.close).not.toHaveBeenCalled();
  });

  it('does not arm when incoming ICE connected before the answer was sent', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    pcHooks.beforeAnswer = () => fireIce('completed');
    const offer = await sealOffer(peer, ME, {isVideo: false});
    mockOfferHandler.current?.({fromPeerId: PEER, sdp: offer});
    await settle();
    const ringingTimers = timers.mock.calls.filter(([, delay]) => delay === 60_000).length;
    await expect(acceptCall()).resolves.toBe(true);
    expect(timers.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(ringingTimers);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(getCurrentCall()).toMatchObject({state: 'connected', connectedAt: T0});
    expect(mockSendHangup).not.toHaveBeenCalled();
  });

  it('does not arm for an unverified answer', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    await initiateCall(PEER, 'peer', false);
    mockAnswerHandler.current?.({fromPeerId: PEER, sdp: 'unverified-answer'});
    await settle();
    expect(getCurrentCall()?.state).toBe('outgoing');
    expect(timers.mock.calls.some(([, delay]) => delay === 60_000)).toBe(false);
  });

  it('a stale callback cannot hang up a newer call or cancel its deadline', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    await handshakeOutgoing();
    const stale = timers.mock.calls.filter(([, delay]) => delay === 60_000).at(-1)?.[0] as (() => void) | undefined;
    expect(stale).toBeDefined();
    const oldPc = pcRef.last;
    await hangupCall();
    await handshakeOutgoing();
    expect(pcRef.last).not.toBe(oldPc);
    stale?.();
    expect(getCurrentCall()?.state).toBe('connected');
    expect(pcRef.last?.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(59_999);
    expect(getCurrentCall()?.state).toBe('connected');
    await jest.advanceTimersByTimeAsync(1);
    expect(getCurrentCall()).toMatchObject({state: 'ended', endReason: 'media_setup_timeout'});
    expect(getCallLog()).toHaveLength(2);
  });

  it('dispose clears an armed deadline and invalidates a queued callback', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    await handshakeIncoming();
    const stale = timers.mock.calls.filter(([, delay]) => delay === 60_000).at(-1)?.[0] as (() => void) | undefined;
    await disposeCallService();
    const hangups = mockSendHangup.mock.calls.length;
    stale?.();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(getCurrentCall()).toBeNull();
    expect(mockSendHangup).toHaveBeenCalledTimes(hangups);
    expect(pcRef.last?.close).toHaveBeenCalledTimes(1);
  });

  it('timeout detaches the native stream wrapper before disposing its active track', async () => {
    const queue: Array<() => void> = [];
    let registered = true;
    let attached = true;
    let disposed = false;
    const track = {kind: 'audio', enabled: true, readyState: 'live', stop: jest.fn(() => {track.readyState = 'ended';}),
      release: jest.fn(() => {queue.push(() => {registered = false; disposed = true;});})};
    const stream = {getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [],
      release: jest.fn(() => {
        queue.push(() => {if (registered) attached = false;});
        queue.push(() => {if (attached && disposed) throw new Error('disposed native track remains attached');});
      })};
    mockGetUserMedia.mockImplementationOnce(async () => stream);
    await handshakeIncoming(true);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(stream.release).toHaveBeenCalledTimes(1);
    expect(track.release).toHaveBeenCalledTimes(1);
    expect(() => {while (queue.length) queue.shift()?.();}).not.toThrow();
    expect({attached, disposed}).toEqual({attached: false, disposed: true});
    expect(getCurrentCall()).toMatchObject({state: 'ended', endReason: 'media_setup_timeout'});
  });
});
