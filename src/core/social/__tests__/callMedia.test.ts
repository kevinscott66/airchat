import {
  disposeCallService,
  getCallMedia,
  getCurrentCall,
  hangupCall,
  initCallService,
  initiateCall,
  subscribeCallMedia,
  switchCamera,
  toggleCamera,
  acceptCall,
  acquireCallPreviewMedia,
  listCallVideoInputs,
  setCallAudioEnabled,
  setCallVideoEnabled,
  refreshCallCameraAvailability,
  type CallMediaTrack,
  type CallMediaStream,
} from '../callService';
import { makePeer, sealOffer, envelopeBody } from './callTestPeers';
import { Platform, PermissionsAndroid } from 'react-native';

const mockOfferHandler: { current: ((msg: { fromPeerId: string; sdp: string }) => void) | null } = { current: null };
const mockHangupHandler: { current: ((msg: { fromPeerId?: string }) => void) | null } = { current: null };
const mockAnswerHandler: { current: ((msg: { fromPeerId: string; sdp: string }) => void) | null } = { current: null };
const mockPeerConnections: MockPeerConnection[] = [];
const mockSendHangup = jest.fn();
const mockSendIceCandidate = jest.fn();
const mockSendAnswer = jest.fn();
const mockSendOffer = jest.fn();
const mockRegister = jest.fn();

const mockAudioTrack = { kind: 'audio', enabled: true, stop: jest.fn() };
const mockFrontVideoTrack = { kind: 'video', enabled: true, facing: 'front', _switchCamera: jest.fn(), stop: jest.fn(),
  getSettings: jest.fn(() => ({deviceId: 'front'})), applyConstraints: jest.fn(async (_constraints: unknown) => undefined) };
const mockRearVideoTrack = { enabled: true, facing: 'environment', _switchCamera: jest.fn(), stop: jest.fn() };
const mockLocalStream = {
  getTracks: () => [mockAudioTrack, mockFrontVideoTrack, mockRearVideoTrack],
  getAudioTracks: () => [mockAudioTrack],
  getVideoTracks: () => [mockFrontVideoTrack, mockRearVideoTrack],
};
const mockGetUserMedia = jest.fn<Promise<CallMediaStream>, [MediaStreamConstraints]>(async () => mockLocalStream);
const mockEnumerateDevices = jest.fn<Promise<Array<{kind: string; deviceId: string; label: string; facing?: string}>>, []>(async () => [
  {kind: 'videoinput', deviceId: 'front', label: 'Front'}, {kind: 'videoinput', deviceId: 'rear', label: 'Rear'},
]);
const mockWebStreamRegistry = new Map<string, CallMediaStream>();
const mockRemoveStream = jest.fn((url: string) => {mockWebStreamRegistry.delete(url);});
let mockStreamSequence = 0;
let mockNativeBridge: NativeMediaBridge | null = null;
let mockGenerateMediaSdp = false;

/** Models the queued Android bridge: track lookup vanishes on disposal while
 * an attached Java MediaStream can still retain the disposed Java wrapper. */
class NativeMediaBridge {
  queue: Array<() => void> = [];
  registered = new Set<CallMediaTrack>();
  disposed = new Set<CallMediaTrack>();
  remote = new Set<CallMediaTrack>();
  wrappersReleased = 0;
  track(kind: 'audio' | 'video', remote = false): CallMediaTrack {
    const track: CallMediaTrack = {kind, enabled: true, readyState: 'live',
      stop: jest.fn(() => {track.enabled = false; track.readyState = 'ended';}),
      release: jest.fn(() => {if (!remote) this.queue.push(() => {this.registered.delete(track); this.disposed.add(track);});}),
    };
    this.registered.add(track);
    if (remote) this.remote.add(track);
    return track;
  }
  stream(tracks: CallMediaTrack[] = []): CallMediaStream {
    const jsTracks: CallMediaTrack[] = [];
    const attached = new Set<CallMediaTrack>();
    const stream: CallMediaStream = {
      id: `native-stream-${++mockStreamSequence}`,
      getTracks: () => [...jsTracks],
      getAudioTracks: () => jsTracks.filter(track => track.kind === 'audio'),
      getVideoTracks: () => jsTracks.filter(track => track.kind === 'video'),
      addTrack: track => {
        jsTracks.push(track);
        this.queue.push(() => {if (this.registered.has(track)) attached.add(track);});
      },
      removeTrack: track => {
        const index = jsTracks.indexOf(track);
        if (index >= 0) jsTracks.splice(index, 1);
        // Android's mediaStreamRemoveTrack looks up the track first. Once
        // release removed that mapping, this is a no-op, leaving attached stale.
        this.queue.push(() => {if (this.registered.has(track)) attached.delete(track);});
      },
      release: () => {
        for (const track of [...jsTracks]) stream.removeTrack?.(track);
        this.queue.push(() => {
          if ([...attached].some(track => this.disposed.has(track))) throw Error('MediaStreamTrack has been disposed while attached to MediaStream.dispose');
          attached.clear(); this.wrappersReleased++;
        });
      },
    };
    tracks.forEach(track => stream.addTrack?.(track));
    return stream;
  }
  closeReceivers(): void {
    this.queue.push(() => {for (const track of this.remote) {this.registered.delete(track); this.disposed.add(track);}});
  }
  flush(): void {
    const failures: Error[] = [];
    while (this.queue.length) {
      try {this.queue.shift()!();} catch (error) {failures.push(error as Error);}
    }
    if (failures.length) throw failures[0];
  }
}

class MockMediaStream {
  tracks: CallMediaTrack[];
  id = `test-${++mockStreamSequence}`;
  url = `airchat-stream:${this.id}`;
  constructor(tracks: CallMediaTrack[] = []) { this.tracks = [...tracks]; }
  getTracks = (): CallMediaTrack[] => [...this.tracks];
  getAudioTracks = (): CallMediaTrack[] => this.tracks.filter((track) => track.kind === 'audio');
  getVideoTracks = (): CallMediaTrack[] => this.tracks.filter((track) => track.kind === 'video');
  addTrack = (track: CallMediaTrack): void => { this.tracks.push(track); };
  removeTrack = (track: CallMediaTrack): void => { this.tracks = this.tracks.filter((old) => old !== track); };
  release = jest.fn();
  toURL = (): string => {mockWebStreamRegistry.set(this.url, this); return this.url;};
}
type MockSender = {track: CallMediaTrack | null; replaceTrack: jest.Mock<Promise<void>, [CallMediaTrack | null]>};
type MockTransceiver = {direction: string; receiver: {track: {kind: string}}; sender: MockSender; streams: CallMediaStream[]};

function generatedMediaSdp(transceivers: MockTransceiver[]): string {
  const streamIds = [...new Set(transceivers.flatMap(item => item.streams.map(stream => stream.id)))];
  return ['v=0', 'a=group:BUNDLE 0 1', `a=msid-semantic: WMS${streamIds.length ? ' ' + streamIds.join(' ') : ''}`, ...transceivers.flatMap((item, index) => [
    `m=${item.receiver.track.kind} 9 UDP/TLS/RTP/SAVPF ${index ? 96 : 111}`, `a=mid:${index}`,
    'a=ice-ufrag:fixture', 'a=ice-pwd:fixture-only-password', 'a=fingerprint:sha-256 fixture-fingerprint',
    'a=sendrecv', `a=msid:${item.streams[0]?.id ?? '-'} track-${index}`,
    `a=ssrc:${100 + index} msid:${item.streams[0]?.id ?? '-'} track-${index}`,
  ]), ''].join('\r\n');
}

class MockPeerConnection {
  ontrack: ((event: { streams?: unknown[]; track?: CallMediaTrack }) => void) | null = null;
  onicecandidate: ((event: { candidate: null }) => void) | null = null;
  remoteDescription: unknown = null;
  addTrack = jest.fn((track: CallMediaTrack, stream: CallMediaStream) => {
    let transceiver = this.transceivers.find(item => !item.sender.track && item.receiver.track.kind === track.kind);
    if (!transceiver) transceiver = this.addTransceiver(track.kind ?? 'audio', {direction: 'sendrecv'});
    transceiver.sender.track = track;
    transceiver.streams = [stream];
    transceiver.direction = 'sendrecv';
    return transceiver.sender;
  });
  close = jest.fn();
  transceivers: MockTransceiver[] = [];
  getTransceivers = (): MockTransceiver[] => this.transceivers;
  addTransceiver = jest.fn((source: string | CallMediaTrack, init: {direction: string; streams?: CallMediaStream[]}) => {
    const sender: MockSender = {track: typeof source === 'string' ? null : source, replaceTrack: jest.fn(async (track) => { sender.track = track; })};
    const transceiver = {sender, receiver: {track: {kind: typeof source === 'string' ? source : source.kind ?? 'audio'}}, direction: init.direction, streams: init.streams ?? []};
    this.transceivers.push(transceiver);
    return transceiver;
  });

  constructor(_config: unknown) {
    mockPeerConnections.push(this);
  }

  async createOffer(): Promise<{ type: 'offer'; sdp: string }> {
    return { type: 'offer', sdp: mockGenerateMediaSdp ? generatedMediaSdp(this.transceivers) : 'offer-sdp' };
  }

  async createAnswer(): Promise<{ type: 'answer'; sdp: string }> {
    return { type: 'answer', sdp: mockGenerateMediaSdp ? generatedMediaSdp(this.transceivers) : 'answer-sdp' };
  }

  async setLocalDescription(description: unknown): Promise<void> {
    void description;
  }

  async setRemoteDescription(description: unknown): Promise<void> {
    this.remoteDescription = description;
    if (mockGenerateMediaSdp && (description as {type?: string}).type === 'offer') {
      for (const section of (description as {sdp: string}).sdp.split('\r\nm=').slice(1)) {
        this.addTransceiver(section.split(' ')[0], {direction: 'recvonly'});
      }
    }
  }

  async addIceCandidate(_candidate: unknown): Promise<void> {
    return undefined;
  }
}

jest.mock('react-native-webrtc', () => ({
  MediaStream: function (tracks: CallMediaTrack[] = []) {return mockNativeBridge?.stream(tracks) ?? new MockMediaStream(tracks);},
  removeStream: mockRemoveStream,
  RTCPeerConnection: MockPeerConnection,
  RTCSessionDescription: class {
    constructor(value: object) { Object.assign(this, value); }
  },
  RTCIceCandidate: class {
    constructor(value: unknown) { void value; }
  },
  mediaDevices: {
    getUserMedia: mockGetUserMedia,
    enumerateDevices: mockEnumerateDevices,
  },
}));

jest.mock('../../transport/webrtc/signaling', () => ({
  getIceServers: jest.fn(async () => []),
  WebRTCSignaling: class {
    connect = jest.fn(async () => undefined);
    register = mockRegister;
    disconnect = jest.fn();
    sendHangup = (peer: string): void => { mockSendHangup(peer); };
    sendIceCandidate = (peer: string, candidate: unknown): void => { mockSendIceCandidate(peer, candidate); };
    sendAnswer = (peer: string, sdp: string): void => { mockSendAnswer(peer, sdp); };
    sendOffer = (room: string, peer: string, sdp: string): void => { mockSendOffer(room, peer, sdp); };
    onOffer = (handler: typeof mockOfferHandler.current): void => { mockOfferHandler.current = handler; };
    onAnswer = (handler: typeof mockAnswerHandler.current): void => { mockAnswerHandler.current = handler; };
    onIceCandidate = jest.fn();
    onHangup = (handler: typeof mockHangupHandler.current): void => { mockHangupHandler.current = handler; };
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

jest.mock('../../logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

const TEST_PAIR = makePeer().pair;
// v4.32.586: своё имя служба выводит из пары сама — здесь оно должно совпасть.
const ME = Buffer.from(TEST_PAIR.publicKey).toString('base64');
const PEER = 'A'.repeat(43);

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function cameraTrack(deviceId: string): CallMediaTrack {
  return {kind: 'video', enabled: true, stop: jest.fn(), getSettings: () => ({deviceId})};
}

beforeEach(async () => {
  await disposeCallService();
  mockNativeBridge = null;
  mockGenerateMediaSdp = false;
  mockOfferHandler.current = null;
  mockHangupHandler.current = null;
  mockAnswerHandler.current = null;
  mockPeerConnections.length = 0;
  mockSendHangup.mockClear();
  mockSendIceCandidate.mockClear();
  mockSendAnswer.mockClear();
  mockSendOffer.mockClear();
  mockRegister.mockClear();
  mockAudioTrack.enabled = true;
  mockFrontVideoTrack.enabled = true;
  mockRearVideoTrack.enabled = true;
  mockFrontVideoTrack._switchCamera.mockClear();
  mockRearVideoTrack._switchCamera.mockClear();
  mockGetUserMedia.mockClear();
  mockGetUserMedia.mockImplementation(async () => mockLocalStream);
  mockEnumerateDevices.mockImplementation(async () => [
    {kind: 'videoinput', deviceId: 'front', label: 'Front'}, {kind: 'videoinput', deviceId: 'rear', label: 'Rear'},
  ]);
  mockFrontVideoTrack.applyConstraints.mockClear();
  mockRemoveStream.mockClear();
  mockWebStreamRegistry.clear();
  mockAudioTrack.stop.mockClear();
  mockFrontVideoTrack.stop.mockClear();
  mockRearVideoTrack.stop.mockClear();
  await initCallService(TEST_PAIR);
});

afterEach(async () => {
  await disposeCallService();
  mockNativeBridge?.flush();
  mockNativeBridge = null;
  jest.restoreAllMocks();
});

describe('call identity form', () => {
  // v4.32.586. App.tsx передавал сюда `did:key:z…`, и сигнальный сервер отвергал
  // регистрацию: он проверяет подпись ключом, взятым из самого `peerId`, и до
  // того требует канонический base64 на 32 байта. Регистрация не проходила
  // никогда — и `initiateCall` всегда возвращал false на `call_no_signaling`,
  // то есть звонки по интернету были мертвы целиком, а не изредка.
  it('registers under the base64 public key of its own pair, never a DID', async () => {
    await expect(initiateCall(PEER, 'peer', false)).resolves.toBe('started');
    const [roomId, peerId, pair] = mockRegister.mock.calls[0] as [string, string, unknown];
    expect(peerId).toBe(Buffer.from(TEST_PAIR.publicKey).toString('base64'));
    expect(roomId).toBe(peerId);
    expect(pair).toBe(TEST_PAIR);
    expect(peerId.startsWith('did:')).toBe(false);
    // Ровно 32 байта: сервер отвергает всё остальное ещё до проверки подписи.
    expect(Buffer.from(peerId, 'base64')).toHaveLength(32);
  });

  it('refuses to register at all when the key is not an Ed25519 public key', async () => {
    disposeCallService();
    mockRegister.mockClear();
    await initCallService({ publicKey: new Uint8Array(8), secretKey: new Uint8Array(32) });
    expect(mockRegister).not.toHaveBeenCalled();
    // Негодный ключ — это отсутствие личности, а не отсутствие сервера:
    // `myPubB64Global` при таком запуске вообще не выставляется.
    await expect(initiateCall(PEER, 'peer', false)).resolves.toBe('no-identity');
  });
});

describe('call media layer', () => {
  it('switches native front to primary rear and back without cycling additional rear lenses or resetting capture format', async () => {
    mockEnumerateDevices.mockResolvedValue([
      {kind:'videoinput', deviceId:'ultra', label:'localized first rear', facing:'environment'},
      {kind:'videoinput', deviceId:'front-primary', label:'localized front', facing:'front'},
      {kind:'videoinput', deviceId:'tele', label:'localized second rear', facing:'environment'},
      {kind:'videoinput', deviceId:'rear-primary', label:'localized third rear', facing:'environment'},
      {kind:'videoinput', deviceId:'triple', label:'localized virtual', facing:'environment'},
    ]);
    let settings = {deviceId:'front-primary', facingMode:'user', width:1280, height:720, frameRate:30};
    const applyConstraints = jest.fn(async (constraints: MediaTrackConstraints) => {
      settings = {...settings, facingMode: constraints.facingMode as string,
        deviceId: constraints.facingMode === 'user' ? 'front-primary' : 'rear-primary'};
    });
    const track = {...cameraTrack('front-primary'), getSettings: () => settings, applyConstraints};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([track]));
    await initiateCall(PEER, 'peer', true, {audio:false, video:true});
    await expect(switchCamera()).resolves.toBe(true);
    expect(settings).toMatchObject({deviceId:'rear-primary', facingMode:'environment'});
    await expect(switchCamera()).resolves.toBe(true);
    expect(settings).toMatchObject({deviceId:'front-primary', facingMode:'user'});
    expect(applyConstraints.mock.calls.map(([constraints]) => constraints)).toEqual([
      {facingMode:'environment', width:1280, height:720, frameRate:30},
      {facingMode:'user', width:1280, height:720, frameRate:30},
    ]);
    await switchCamera(); await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([{...cameraTrack('rear-primary'),getSettings:()=>settings}]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio:false,video:{deviceId:{exact:'rear-primary'},facingMode:'environment'}});
    expect(mockPeerConnections[0].transceivers).toHaveLength(2);
    expect(mockSendOffer).toHaveBeenCalledTimes(1);
  });

  it('does not offer native flip for several rear lens variants without a front camera', async () => {
    mockEnumerateDevices.mockResolvedValue(['ultra','wide','tele','virtual'].map(deviceId =>
      ({kind:'videoinput', deviceId, label:deviceId, facing:'environment'})));
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('wide')]));
    await initiateCall(PEER,'peer',true,{audio:false,video:true});
    expect(await listCallVideoInputs()).toHaveLength(1);
    await expect(refreshCallCameraAvailability()).resolves.toBe(false);
    await expect(switchCamera()).resolves.toBe(false);
  });

  it.each(['outgoing','incoming'])('carries selected native rear facing through an initially OFF %s join and later OFF/ON', async direction => {
    const preferences = {audio:false,video:false,videoDeviceId:'rear-primary',videoFacingMode:'environment' as const};
    if (direction === 'outgoing') await initiateCall(PEER,'peer',true,preferences);
    else {
      const caller=makePeer();
      mockOfferHandler.current?.({fromPeerId:caller.pub,sdp:await sealOffer(caller,ME,{isVideo:true})});
      await settle(); await expect(acceptCall(preferences)).resolves.toBe(true);
    }
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    for (let i=0;i<2;i++) {
      mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([{...cameraTrack('rear-primary'),
        getSettings:()=>({deviceId:'rear-primary',facingMode:'environment'})}]));
      await expect(setCallVideoEnabled(true)).resolves.toBe(true);
      expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio:false,video:{deviceId:{exact:'rear-primary'},facingMode:'environment'}});
      await setCallVideoEnabled(false);
    }
  });

  it('does not let late native facing acknowledgement poison a new call camera selection', async () => {
    mockEnumerateDevices.mockResolvedValue([
      {kind:'videoinput',deviceId:'front',label:'front',facing:'front'},
      {kind:'videoinput',deviceId:'rear',label:'rear',facing:'environment'},
    ]);
    let acknowledge!: () => void;
    let facingMode = 'user';
    const track = {...cameraTrack('front'),getSettings:()=>({deviceId:facingMode==='user'?'front':'rear',facingMode}),
      applyConstraints: jest.fn(() => new Promise<void>(resolve => {acknowledge=()=>{facingMode='environment';resolve();};}))};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([track]));
    await initiateCall(PEER,'peer',true,{audio:false,video:true});
    const switching = switchCamera(); await settle();
    await hangupCall(); await initiateCall(PEER,'new call',true);
    acknowledge(); await expect(switching).resolves.toBe(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('fresh')]));
    await setCallVideoEnabled(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio:false,video:true});
    expect(getCurrentCall()?.peerName).toBe('new call');
  });

  it('associates default-OFF outgoing audio/video with one empty stable stream without capturing devices', async () => {
    mockGenerateMediaSdp = true;
    await expect(initiateCall(PEER, 'peer', true)).resolves.toBe('started');
    const connection = mockPeerConnections[0];
    const anchor = connection.transceivers[0].streams[0];
    expect(anchor.getTracks?.()).toEqual([]);
    expect(connection.transceivers[1].streams[0]).toBe(anchor);
    expect(getCallMedia().localStream).toBeNull();
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    const offer = envelopeBody(mockSendOffer.mock.calls[0][2]).sdp as string;
    expect(offer.match(new RegExp(`a=msid:${anchor.id} `, 'g'))).toHaveLength(2);
    const camera = cameraTrack('rear');
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([camera]));
    await setCallVideoEnabled(true);
    await setCallVideoEnabled(false);
    expect(anchor.getTracks?.()).toEqual([]);
    expect(connection.transceivers).toHaveLength(2);
    expect(mockSendOffer).toHaveBeenCalledTimes(1);
  });

  it.each([
    {audio: false, video: false}, {audio: true, video: false}, {audio: true, video: true},
  ])('keeps initial-ON addTrack and wire-only OFF associations on signed incoming media %j', async media => {
    mockGenerateMediaSdp = true;
    const caller = makePeer();
    const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\n';
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {sdp: offer, isVideo: true})});
    await settle();
    const localDescription = jest.spyOn(MockPeerConnection.prototype, 'setLocalDescription');
    const audio = {kind: 'audio', enabled: true, stop: jest.fn()};
    const video = cameraTrack('rear');
    if (media.audio || media.video) mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([...(media.audio ? [audio] : []), ...(media.video ? [video] : [])]));
    await expect(acceptCall(media)).resolves.toBe(true);
    const connection = mockPeerConnections[0];
    expect(connection.transceivers).toHaveLength(2);
    expect(connection.addTrack).toHaveBeenCalledTimes(Number(media.audio) + Number(media.video));
    expect(connection.transceivers.every(item => !item.sender.replaceTrack.mock.calls.length)).toBe(true);
    const transmitted = envelopeBody(mockSendAnswer.mock.calls[0][1]).sdp as string;
    const raw = (localDescription.mock.calls[0][0] as {sdp: string}).sdp;
    const ids = [...transmitted.matchAll(/^a=msid:([^ ]+) /gm)].map(match => match[1]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe('-');
    expect(ids[1]).toBe(ids[0]);
    const protectedBytes = (sdp: string): string => sdp.split('\r\n').filter(line => !/^a=msid:|^a=msid-semantic:|^a=ssrc:\d+ msid:/.test(line)).join('\r\n');
    expect(protectedBytes(transmitted)).toBe(protectedBytes(raw));
    if (media.audio && media.video) expect(transmitted).toBe(raw);
    else expect(raw).toContain('a=msid:- ');
    if (!media.video) {
      mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
      await expect(setCallVideoEnabled(true)).resolves.toBe(true);
      expect(connection.transceivers).toHaveLength(2);
      expect(mockSendAnswer).toHaveBeenCalledTimes(1);
    }
  });

  it('releases the empty association wrapper before closing the PC, then creates a fresh anchor for the next call', async () => {
    await initiateCall(PEER, 'peer', true);
    const connection = mockPeerConnections[0];
    const anchor = connection.transceivers[0].streams[0] as MockMediaStream;
    await hangupCall();
    expect(anchor.release).toHaveBeenCalledWith(false);
    expect(anchor.release.mock.invocationCallOrder[0]).toBeLessThan(connection.close.mock.invocationCallOrder[0]);
    await initiateCall(PEER, 'peer', true);
    expect(mockPeerConnections[1].transceivers[0].streams[0]).not.toBe(anchor);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });

  it('does not send an unproven streamless generated SDP shape and cleans up its anchor safely', async () => {
    mockGenerateMediaSdp = true;
    const caller = makePeer();
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {
      sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n',
    })});
    await settle();
    jest.spyOn(MockPeerConnection.prototype, 'createAnswer').mockImplementationOnce(async function (this: MockPeerConnection) {
      return {type: 'answer', sdp: generatedMediaSdp(this.transceivers).replace('a=msid-semantic: WMS\r\n', '')};
    });
    await expect(acceptCall()).resolves.toBe(false);
    await settle();
    expect(mockSendAnswer.mock.calls.map(([, body]) => envelopeBody(body))).toEqual([
      expect.objectContaining({kind: 'answer', control: 'declined'}),
    ]);
    const connection = mockPeerConnections[0];
    expect(connection.close).toHaveBeenCalled();
    const association = connection.transceivers[0].streams[0];
    // The incoming reserved sender has no stream; its empty association wrapper
    // is still released through the owned browser registry during failure.
    expect(association).toBeUndefined();
    expect(mockWebStreamRegistry.size).toBe(0);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
  });

  it('detaches native local/receiver wrappers before disposing their tracks or peer connection', async () => {
    const bridge = mockNativeBridge = new NativeMediaBridge();
    const audio = bridge.track('audio');
    const video = bridge.track('video');
    mockGetUserMedia.mockResolvedValueOnce(bridge.stream([audio, video]));
    await initiateCall(PEER, 'peer', true, {audio: true, video: true});
    const receiver = bridge.track('audio', true);
    mockPeerConnections[0].ontrack?.({track: receiver, streams: []});
    const remoteVideo = bridge.track('video', true);
    mockPeerConnections[0].ontrack?.({track: remoteVideo, streams: []});
    mockPeerConnections[0].close.mockImplementation(() => bridge.closeReceivers());
    bridge.flush();
    expect(bridge.disposed.has(receiver)).toBe(false);
    expect(bridge.disposed.has(remoteVideo)).toBe(false);
    await hangupCall();
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(audio)).toBe(true);
    expect(bridge.disposed.has(video)).toBe(true);
    expect(bridge.wrappersReleased).toBe(4);
  });

  it('disposes late cancelled native capture only after releasing its wrapper', async () => {
    const bridge = mockNativeBridge = new NativeMediaBridge();
    let resolve!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise(yes => {resolve = yes;}));
    const start = initiateCall(PEER, 'peer', true, {audio: true, video: true});
    await settle();
    await hangupCall();
    const track = bridge.track('audio');
    resolve(bridge.stream([track]));
    await expect(start).resolves.toBe('cancelled');
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(track)).toBe(true);
  });

  it('replaces native camera wrappers without disposing retained live audio, then safely turns camera OFF', async () => {
    const bridge = mockNativeBridge = new NativeMediaBridge();
    const audio = bridge.track('audio');
    mockGetUserMedia.mockResolvedValueOnce(bridge.stream([audio]));
    await initiateCall(PEER, 'peer', true, {audio: true, video: false});
    const video = bridge.track('video');
    mockGetUserMedia.mockResolvedValueOnce(bridge.stream([video]));
    await setCallVideoEnabled(true);
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(audio)).toBe(false);
    await setCallVideoEnabled(false);
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(video)).toBe(true);
    expect(bridge.disposed.has(audio)).toBe(false);
    await hangupCall();
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(audio)).toBe(true);
  });

  it('releases failed native late-enable capture without leaving a disposed track attached to its wrapper', async () => {
    const bridge = mockNativeBridge = new NativeMediaBridge();
    await initiateCall(PEER, 'peer', true);
    const track = bridge.track('video');
    mockGetUserMedia.mockResolvedValueOnce(bridge.stream([track]));
    mockPeerConnections[0].transceivers[1].sender.replaceTrack.mockImplementationOnce(async () => {throw Error('native replace failed');});
    await expect(setCallVideoEnabled(true)).resolves.toBe(false);
    expect(() => bridge.flush()).not.toThrow();
    expect(bridge.disposed.has(track)).toBe(true);
  });

  it.each([true, false])('keeps outgoing prejoin rear selection across camera OFF/ON (initial video=%s)', async (video) => {
    if (video) mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(initiateCall(PEER, 'peer', true, {audio: false, video, videoDeviceId: 'rear'})).resolves.toBe('started');
    if (!video) expect(mockGetUserMedia).not.toHaveBeenCalled();
    await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
  });

  it.each([true, false])('keeps incoming prejoin rear selection across camera OFF/ON (initial video=%s)', async (video) => {
    const caller = makePeer();
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {isVideo: true})});
    await settle();
    if (video) mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(acceptCall({audio: false, video, videoDeviceId: 'rear'})).resolves.toBe(true);
    if (!video) expect(mockGetUserMedia).not.toHaveBeenCalled();
    await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
  });

  it('keeps the successfully switched native camera across OFF/ON', async () => {
    let activeDeviceId = 'front';
    const front = {...cameraTrack('front'), getSettings: () => ({deviceId: activeDeviceId}),
      applyConstraints: jest.fn(async (constraints: MediaTrackConstraints) => {activeDeviceId = constraints.deviceId as string;})};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([front]));
    await initiateCall(PEER, 'peer', true, {audio: false, video: true, videoDeviceId: 'front'});
    await expect(switchCamera()).resolves.toBe(true);
    expect(activeDeviceId).toBe('rear');
    await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
  });

  it('remembers the actual acquired camera ID and resets selection for a new call', async () => {
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('actual-camera')]));
    await initiateCall(PEER, 'peer', true, {audio: false, video: true, videoDeviceId: 'requested-camera'});
    await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('actual-camera')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'actual-camera'}}});
    await hangupCall();
    await initiateCall(PEER, 'new call', true);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('default-camera')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: true});
  });

  it('joins a video call with both devices off, reserves sendrecv media, then enables without a new offer', async () => {
    expect(getCallMedia()).toMatchObject({localAudioEnabled: false, localVideoEnabled: false, canSwitchCamera: false});
    await expect(initiateCall(PEER, 'peer', true)).resolves.toBe('started');
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    const connection = mockPeerConnections[0];
    expect(connection.transceivers.map((item) => [item.receiver.track.kind, item.direction, item.sender.track]))
      .toEqual([['audio', 'sendrecv', null], ['video', 'sendrecv', null]]);
    const camera = {id: 'camera', kind: 'video', enabled: true, stop: jest.fn()};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([camera]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: true});
    expect(connection.transceivers[1].sender.track).toBe(camera);
    expect(getCallMedia()).toMatchObject({localAudioEnabled: false, localVideoEnabled: true});
    const microphone = {id: 'microphone', kind: 'audio', enabled: true, stop: jest.fn()};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([microphone]));
    await expect(setCallAudioEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: true, video: false});
    expect(getCallMedia().localStream?.getTracks?.()).toEqual([camera, microphone]);
    await expect(setCallVideoEnabled(false)).resolves.toBe(false);
    expect(camera.stop).toHaveBeenCalled();
    expect(connection.transceivers[1].sender.track).toBeNull();
    expect(getCallMedia()).toMatchObject({localAudioEnabled: true, localVideoEnabled: false, canSwitchCamera: false});
    expect(mockSendOffer).toHaveBeenCalledTimes(1);
    expect(connection.addTransceiver).toHaveBeenCalledTimes(2);
    mockGetUserMedia.mockRejectedValueOnce(new Error('permission denied'));
    await expect(setCallVideoEnabled(true)).resolves.toBe(false);
    expect(getCallMedia().localVideoEnabled).toBe(false);
  });

  it('accepts a signed incoming video call with no capture and can enable its reserved camera', async () => {
    const caller = makePeer();
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {isVideo: true})});
    await settle();
    expect(getCurrentCall()?.state).toBe('incoming');
    await expect(acceptCall()).resolves.toBe(true);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(mockPeerConnections[0].transceivers).toHaveLength(2);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([mockFrontVideoTrack]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockPeerConnections[0].transceivers[1].sender.track).toBe(mockFrontVideoTrack);
    expect(mockSendAnswer).toHaveBeenCalledTimes(1);
    expect(mockSendOffer).not.toHaveBeenCalled();
  });

  it('aggregates streamless and split audio/video events, rebinding the native stream without stopping receivers', async () => {
    await initiateCall(PEER, 'peer', true);
    const audio = {id: 'remote-audio', kind: 'audio', enabled: true, stop: jest.fn()};
    const video = {id: 'remote-video', kind: 'video', enabled: true, stop: jest.fn()};
    mockPeerConnections[0].ontrack?.({track: audio, streams: []});
    const first = getCallMedia().remoteStream as MockMediaStream;
    expect(first.getAudioTracks()).toEqual([audio]);
    const sameRemoteStream = new MockMediaStream([video]);
    mockPeerConnections[0].ontrack?.({track: video, streams: [sameRemoteStream]});
    const second = getCallMedia().remoteStream as MockMediaStream;
    expect(second).not.toBe(first);
    expect(second.getTracks()).toEqual([audio, video]);
    expect(first.release).toHaveBeenCalledWith(false);
    expect(audio.stop).not.toHaveBeenCalled();
    expect(video.stop).not.toHaveBeenCalled();
    mockPeerConnections[0].ontrack?.({track: video, streams: [sameRemoteStream]});
    expect(getCallMedia().remoteStream?.getTracks?.()).toHaveLength(2);
    await hangupCall();
    expect(audio.stop).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalledTimes(1);
  });

  it('publishes the video that is added later to the same remote stream', async () => {
    await initiateCall(PEER, 'peer', true);
    const audio = {id: 'remote-audio', kind: 'audio', enabled: true, stop: jest.fn()};
    const video = {id: 'remote-video', kind: 'video', enabled: true, stop: jest.fn()};
    const stream = new MockMediaStream([audio]);
    mockPeerConnections[0].ontrack?.({track: audio, streams: [stream]});
    const first = getCallMedia().remoteStream;
    stream.addTrack(video);
    mockPeerConnections[0].ontrack?.({track: video, streams: [stream]});
    expect(getCallMedia().remoteStream).not.toBe(first);
    expect(getCallMedia().remoteStream?.getVideoTracks?.()).toEqual([video]);
  });

  it('stops a late camera acquisition when the user turns it off before permission resolves', async () => {
    await initiateCall(PEER, 'peer', true);
    let release!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise((resolve) => {release = resolve;}));
    const enabling = setCallVideoEnabled(true);
    await settle();
    const disabling = setCallVideoEnabled(false);
    const track = {kind: 'video', enabled: true, stop: jest.fn()};
    const acquired = new MockMediaStream([track]);
    release(acquired);
    await expect(enabling).resolves.toBe(false);
    await expect(disabling).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(getCallMedia()).toMatchObject({localStream: null, localVideoEnabled: false});
    expect(mockPeerConnections[0].transceivers[1].sender.track).toBeNull();
  });

  it('does not attach late media or end a newer call after hangup', async () => {
    await initiateCall(PEER, 'peer', true);
    let release!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise((resolve) => {release = resolve;}));
    const enabling = setCallVideoEnabled(true);
    await settle();
    await hangupCall();
    await initiateCall(PEER, 'new call', true);
    const newerConnection = mockPeerConnections[1];
    const track = {kind: 'video', enabled: true, stop: jest.fn(), release: jest.fn()};
    release(new MockMediaStream([track]));
    await expect(enabling).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(track.release).toHaveBeenCalled();
    expect(newerConnection.transceivers[1].sender.replaceTrack).not.toHaveBeenCalled();
    expect(getCallMedia().localStream).toBeNull();
    expect(getCurrentCall()).toMatchObject({state: 'outgoing', peerName: 'new call'});
  });

  it('does not overwrite a newer call stream with a late cancelled incoming capture', async () => {
    const caller = makePeer();
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {isVideo: true})});
    await settle();
    let release!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise((resolve) => {release = resolve;}));
    const controller = new AbortController();
    const accepting = acceptCall({audio: false, video: true}, controller.signal);
    await settle();
    controller.abort();
    await initiateCall(PEER, 'new call', true, {audio: true, video: true});
    const newerStream = getCallMedia().localStream;
    const track = {kind: 'video', enabled: true, stop: jest.fn()};
    release(new MockMediaStream([track]));
    await expect(accepting).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(getCallMedia().localStream).toBe(newerStream);
    expect(getCurrentCall()).toMatchObject({state: 'outgoing', peerName: 'new call'});
    expect(mockSendAnswer.mock.calls.map(([, body]) => envelopeBody(body))).toEqual([
      expect.objectContaining({kind: 'answer', control: 'declined'}),
    ]);
  });

  it('coalesces repeated acceptance while capture is pending', async () => {
    const caller = makePeer();
    mockOfferHandler.current?.({fromPeerId: caller.pub, sdp: await sealOffer(caller, ME, {isVideo: true})});
    await settle();
    let release!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise((resolve) => {release = resolve;}));
    const accepting = acceptCall({audio: false, video: true});
    await settle();
    await expect(acceptCall({audio: false, video: true})).resolves.toBe(false);
    release(new MockMediaStream([mockFrontVideoTrack]));
    await expect(accepting).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);
    expect(mockPeerConnections).toHaveLength(1);
    expect(mockSendAnswer).toHaveBeenCalledTimes(1);
  });

  it('does not publish a camera when native replaceTrack silently fails', async () => {
    await initiateCall(PEER, 'peer', true);
    const sender = mockPeerConnections[0].transceivers[1].sender;
    sender.replaceTrack.mockImplementationOnce(async () => undefined);
    const track = {kind: 'video', enabled: true, stop: jest.fn()};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([track]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(getCallMedia().localVideoEnabled).toBe(false);
  });

  it('keeps acquired camera disabled while replaceTrack is pending and honors OFF before acknowledgement', async () => {
    await initiateCall(PEER, 'peer', true);
    const sender = mockPeerConnections[0].transceivers[1].sender;
    let acknowledge!: () => void;
    sender.replaceTrack.mockImplementationOnce((track) => new Promise<void>((resolve) => {
      sender.track = track;
      acknowledge = resolve;
    }));
    const track = {kind: 'video', enabled: true, stop: jest.fn(), release: jest.fn()};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([track]));
    const enabling = setCallVideoEnabled(true);
    await settle();
    expect(sender.track).toBe(track);
    expect(track.enabled).toBe(false);
    const disabling = setCallVideoEnabled(false);
    expect(track.enabled).toBe(false);
    acknowledge();
    await expect(enabling).resolves.toBe(false);
    await expect(disabling).resolves.toBe(false);
    expect(track.enabled).toBe(false);
    expect(track.stop).toHaveBeenCalled();
    expect(track.release).toHaveBeenCalled();
    expect(sender.track).toBeNull();
    expect(getCallMedia().localVideoEnabled).toBe(false);
  });

  it('removes owned browser registry entries on aggregation, device detach and teardown', async () => {
    await initiateCall(PEER, 'peer', true);
    const audio = {kind: 'audio', enabled: true, stop: jest.fn()};
    const video = {kind: 'video', enabled: true, stop: jest.fn()};
    mockPeerConnections[0].ontrack?.({track: audio, streams: []});
    const firstUrl = getCallMedia().remoteStream?.toURL?.();
    expect(mockWebStreamRegistry.has(firstUrl!)).toBe(true);
    mockPeerConnections[0].ontrack?.({track: video, streams: []});
    expect(mockRemoveStream).toHaveBeenCalledWith(firstUrl);
    expect(mockWebStreamRegistry.has(firstUrl!)).toBe(false);
    const remoteUrl = getCallMedia().remoteStream?.toURL?.();

    const acquired = new MockMediaStream([{kind: 'audio', enabled: true, stop: jest.fn()}]);
    const captureUrl = acquired.toURL();
    mockGetUserMedia.mockResolvedValueOnce(acquired);
    await setCallAudioEnabled(true);
    expect(mockWebStreamRegistry.has(captureUrl)).toBe(false);
    const localUrl = getCallMedia().localStream?.toURL?.();
    expect(mockWebStreamRegistry.has(localUrl!)).toBe(true);
    await setCallAudioEnabled(false);
    expect(mockRemoveStream).toHaveBeenCalledWith(localUrl);
    expect(mockWebStreamRegistry.has(localUrl!)).toBe(false);
    await hangupCall();
    expect(mockRemoveStream).toHaveBeenCalledWith(remoteUrl);
    expect(mockWebStreamRegistry.size).toBe(0);
  });

  it('cancels a pending outgoing acquisition and stops late tracks without sending an offer', async () => {
    let release!: (stream: CallMediaStream) => void;
    mockGetUserMedia.mockImplementationOnce(() => new Promise((resolve) => {release = resolve;}));
    const controller = new AbortController();
    const start = initiateCall(PEER, 'peer', true, {audio: false, video: true}, controller.signal);
    await settle();
    controller.abort();
    const track = {kind: 'video', enabled: true, stop: jest.fn()};
    release(new MockMediaStream([track]));
    await expect(start).resolves.toBe('cancelled');
    expect(track.stop).toHaveBeenCalled();
    expect(mockSendOffer).not.toHaveBeenCalled();
    expect(getCallMedia().localStream).toBeNull();
    expect(getCurrentCall()?.state).toBe('ended');
  });

  it('keeps preview ownership separate, requests selected devices only, and carries the camera ID into a call', async () => {
    await expect(acquireCallPreviewMedia({audio: false, video: false})).resolves.toBeNull();
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    const prefs = {audio: false, video: true, videoDeviceId: 'rear'};
    const preview = await acquireCallPreviewMedia(prefs);
    expect(preview).toBe(mockLocalStream);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
    expect(getCurrentCall()).toBeNull();
    expect(getCallMedia().localStream).toBeNull();
    expect(mockPeerConnections).toHaveLength(0);
    await initiateCall(PEER, 'peer', true, prefs);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
  });

  it('hides flip when only one physical camera is enumerated and filters duplicate IDs', async () => {
    await initiateCall(PEER, 'peer', true, {audio: false, video: true});
    mockEnumerateDevices.mockResolvedValueOnce([
      {kind: 'videoinput', deviceId: 'front', label: 'Camera'},
      {kind: 'videoinput', deviceId: 'front', label: 'Duplicate'},
      {kind: 'audioinput', deviceId: 'mic', label: 'Microphone'},
    ]);
    await expect(listCallVideoInputs()).resolves.toEqual([{deviceId: 'front', label: 'Camera'}]);
    mockEnumerateDevices.mockResolvedValue([{kind: 'videoinput', deviceId: 'front', label: 'Camera'}]);
    await expect(refreshCallCameraAvailability()).resolves.toBe(false);
    await expect(switchCamera()).resolves.toBe(false);
    expect(mockFrontVideoTrack.applyConstraints).not.toHaveBeenCalled();
  });

  it('switches browser cameras through the negotiated sender and stops the previous track', async () => {
    jest.replaceProperty(Platform, 'OS', 'web');
    const first = {id: 'front-track', kind: 'video', enabled: true, stop: jest.fn(), getSettings: () => ({deviceId: 'front'})};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([first]));
    await initiateCall(PEER, 'peer', true, {audio: false, video: true});
    const rear = {id: 'rear-track', kind: 'video', enabled: true, stop: jest.fn(), getSettings: () => ({deviceId: 'rear'})};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([rear]));
    await expect(switchCamera()).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
    expect(mockPeerConnections[0].transceivers[1].sender.track).toBe(rear);
    expect(first.stop).toHaveBeenCalled();
    expect(getCallMedia().localStream?.getVideoTracks?.()).toEqual([rear]);
    expect(mockSendOffer).toHaveBeenCalledTimes(1);
    await setCallVideoEnabled(false);
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([cameraTrack('rear')]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(mockGetUserMedia).toHaveBeenLastCalledWith({audio: false, video: {deviceId: {exact: 'rear'}}});
    expect(mockSendOffer).toHaveBeenCalledTimes(1);
  });

  it('keeps a browser camera replacement disabled until acknowledged and cancels it on OFF', async () => {
    jest.replaceProperty(Platform, 'OS', 'web');
    const front = {kind: 'video', enabled: true, stop: jest.fn(), getSettings: () => ({deviceId: 'front'})};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([front]));
    await initiateCall(PEER, 'peer', true, {audio: false, video: true});
    const sender = mockPeerConnections[0].transceivers[1].sender;
    let acknowledge!: () => void;
    sender.replaceTrack.mockImplementationOnce((track) => new Promise<void>((resolve) => {
      sender.track = track;
      acknowledge = resolve;
    }));
    const rear = {kind: 'video', enabled: true, stop: jest.fn(), getSettings: () => ({deviceId: 'rear'})};
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([rear]));
    const switching = switchCamera();
    await settle();
    expect(sender.track).toBe(rear);
    expect(rear.enabled).toBe(false);
    const disabling = setCallVideoEnabled(false);
    expect(front.enabled).toBe(false);
    expect(rear.enabled).toBe(false);
    acknowledge();
    await expect(switching).resolves.toBe(false);
    await expect(disabling).resolves.toBe(false);
    expect(rear.enabled).toBe(false);
    expect(rear.stop).toHaveBeenCalled();
    expect(front.stop).toHaveBeenCalled();
    expect(getCallMedia().localVideoEnabled).toBe(false);
  });

  it('requests only selected Android permissions and keeps denied media off', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const permissions = jest.spyOn(PermissionsAndroid, 'requestMultiple');
    permissions.mockResolvedValue({[PermissionsAndroid.PERMISSIONS.CAMERA]: PermissionsAndroid.RESULTS.GRANTED} as Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>);
    await initiateCall(PEER, 'peer', true);
    expect(permissions).not.toHaveBeenCalled();
    mockGetUserMedia.mockResolvedValueOnce(new MockMediaStream([mockFrontVideoTrack]));
    await expect(setCallVideoEnabled(true)).resolves.toBe(true);
    expect(permissions).toHaveBeenCalledWith([PermissionsAndroid.PERMISSIONS.CAMERA]);
    permissions.mockResolvedValue({[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]: PermissionsAndroid.RESULTS.DENIED} as Awaited<ReturnType<typeof PermissionsAndroid.requestMultiple>>);
    mockGetUserMedia.mockClear();
    await expect(setCallAudioEnabled(true)).resolves.toBe(false);
    expect(permissions).toHaveBeenLastCalledWith([PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]);
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(getCallMedia().localAudioEnabled).toBe(false);
  });

  it('publishes local and remote streams and toggles only the front camera track', async () => {
    const snapshots: ReturnType<typeof getCallMedia>[] = [];
    const unsubscribe = subscribeCallMedia((media) => snapshots.push(media));

    await expect(initiateCall(PEER, 'peer', true, {audio: true, video: true})).resolves.toBe('started');
    expect(mockGetUserMedia).toHaveBeenCalledWith({ audio: true, video: true });
    expect(mockRegister).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledWith(ME, ME, TEST_PAIR);
    expect(mockSendOffer).toHaveBeenCalledWith(ME, PEER, expect.any(String));
    expect(getCallMedia().localStream).toBe(mockLocalStream);

    const remoteTrack = { kind: 'video', enabled: true, stop: jest.fn() };
    const remoteStream = { getTracks: () => [remoteTrack] };
    mockPeerConnections[0]?.ontrack?.({ streams: [remoteStream] });

    expect(getCallMedia().remoteStream?.getTracks?.()).toEqual([remoteTrack]);
    expect(snapshots.some((media) => media.remoteStream?.getTracks?.().includes(remoteTrack))).toBe(true);
    expect(toggleCamera()).toBe(false);
    expect(mockFrontVideoTrack.enabled).toBe(false);
    expect(mockRearVideoTrack.enabled).toBe(true);
    expect(await switchCamera()).toBe(true);
    expect(mockFrontVideoTrack.applyConstraints).toHaveBeenCalledWith({deviceId: 'rear'});
    expect(mockRearVideoTrack._switchCamera).not.toHaveBeenCalled();
    expect(toggleCamera()).toBe(true);
    expect(mockFrontVideoTrack.enabled).toBe(true);

    unsubscribe();
  });

  it('rejects a parsed offer with an invalid inner SDP instead of handing JSON to WebRTC', async () => {
    mockOfferHandler.current?.({
      fromPeerId: PEER,
      sdp: JSON.stringify({ sdp: null, isVideo: true }),
    });
    await settle();

    expect(getCurrentCall()).toBeNull();
  });

  it('sends first-class and legacy hangup signals, then stops both streams', async () => {
    await expect(initiateCall(PEER, 'peer', true, {audio: true, video: true})).resolves.toBe('started');
    const remoteTrack = { stop: jest.fn() };
    const remoteStream = { getTracks: () => [remoteTrack] };
    mockPeerConnections[0]?.ontrack?.({ streams: [remoteStream] });

    await hangupCall();

    expect(mockSendHangup).toHaveBeenCalledWith(PEER);
    // v4.32.615: сентинел несёт подписанный конверт; ключ `type` остался на
    // месте — по нему кладут трубку клиенты прошлых версий.
    expect(mockSendIceCandidate).toHaveBeenCalledWith(
      PEER,
      expect.objectContaining({ type: 'hangup' })
    );
    expect(mockAudioTrack.stop).toHaveBeenCalled();
    expect(mockFrontVideoTrack.stop).toHaveBeenCalled();
    expect(remoteTrack.stop).toHaveBeenCalled();
    expect(mockPeerConnections[0]?.close).toHaveBeenCalled();
    expect(getCallMedia()).toMatchObject({ localStream: null, remoteStream: null });
  });

  it('accepts a first-class remote hangup and dispose cleans streams synchronously', async () => {
    mockOfferHandler.current?.({ fromPeerId: PEER, sdp: JSON.stringify({ sdp: 'offer-sdp', isVideo: true }) });
    await settle();
    expect(mockHangupHandler.current).not.toBeNull();
    mockHangupHandler.current?.({ fromPeerId: PEER });
    await settle();
    expect(getCallMedia()).toMatchObject({ localStream: null, remoteStream: null });

    await expect(initiateCall(PEER, 'peer', true, {audio: true, video: true})).resolves.toBe('started');
    const remoteTrack = { stop: jest.fn() };
    mockPeerConnections[mockPeerConnections.length - 1]?.ontrack?.({ streams: [{ getTracks: () => [remoteTrack] }] });
    disposeCallService();

    expect(mockAudioTrack.stop).toHaveBeenCalled();
    expect(remoteTrack.stop).toHaveBeenCalled();
    expect(getCallMedia()).toMatchObject({ localStream: null, remoteStream: null });
  });
});
