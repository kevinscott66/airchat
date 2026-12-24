import React from 'react';
import type { CallInfo, CallMediaPreferences, CallMediaStream } from '../../core/social/callService';
import { render, unmount, getByRole, press, textOf, act, flush } from './support/renderA11y';
import { HIDDEN_CALLER_NAME } from '../components/callerDisplay';

let mockCall: CallInfo;
const mockAccept = jest.fn(async (_preferences: CallMediaPreferences, _signal?: AbortSignal) => true);
let mockCallObserver: ((call: CallInfo) => void) | null = null;
const mockHangup = jest.fn(async () => {});
const mockAcquire = jest.fn();
const mockListContacts = jest.fn(async () => []);
const mockStop = jest.fn();
const mockDevices = jest.fn(async () => []);
const mockMedia = { localStream: null, remoteStream: null, localAudioEnabled: false, localVideoEnabled: false, canSwitchCamera: false };

jest.mock('../../core/social/callService', () => ({
  subscribeCall: (listener: (value: CallInfo) => void) => { mockCallObserver = listener; listener(mockCall); return () => { mockCallObserver = null; }; },
  subscribeCallMedia: (listener: (value: typeof mockMedia) => void) => { listener(mockMedia); return () => {}; },
  getCallMediaStreams: () => mockMedia,
  acceptCall: (preferences: CallMediaPreferences, signal?: AbortSignal) => mockAccept(preferences, signal),
  hangupCall: () => mockHangup(), updateIncomingCallerName: jest.fn(),
  acquireCallPreviewMedia: (...args: unknown[]) => mockAcquire(...args),
  listCallVideoInputs: () => mockDevices(),
}));
jest.mock('../callPreparation', () => ({ subscribeCallPreparation: () => () => {}, cancelCallPreparation: jest.fn(), joinPreparedCall: jest.fn() }));
jest.mock('../../core/social/contacts', () => ({ listContactsRead: () => mockListContacts() }));
jest.mock('../../core/logger', () => ({ log: { info: jest.fn(), warn: jest.fn() } }));
jest.mock('../motionPrefs', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true, isReducedMotion: () => true }));
jest.mock('expo-audio', () => ({ setAudioModeAsync: jest.fn(async () => {}) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../components/AppModal', () => ({ AppModal: ({ children }: { children: React.ReactNode }) => require('react').createElement(require('react-native').View, null, children) }));
jest.mock('../components/callMediaView', () => ({
  isLocalPreviewMirrored: () => false,
  CallRtcView: (props: Record<string, unknown>) => require('react').createElement('Preview', props),
  streamUrl: (stream: CallMediaStream | null) => stream?.toURL?.() ?? null,
  stopPreviewStream: (stream: CallMediaStream | null) => { if (stream) { mockStop(stream); stream.getTracks?.().forEach((track) => track.stop()); } },
}));
import { CallOverlay } from '../components/CallOverlay';
function stream(preferences: CallMediaPreferences): CallMediaStream {
  const audio = preferences.audio ? [{ kind: 'audio', enabled: true, readyState: 'live', stop: jest.fn() }] : [];
  const video = preferences.video ? [{ kind: 'video', enabled: true, readyState: 'live', stop: jest.fn(), getSettings: () => ({ deviceId: 'front', facingMode: 'user' }) }] : [];
  return { toURL: () => 'preview', getTracks: () => [...audio, ...video], getAudioTracks: () => audio, getVideoTracks: () => video };
}
beforeEach(() => {
  jest.clearAllMocks();
  mockAccept.mockImplementation(async () => true);
  mockCall = { state: 'incoming', isVideo: true, peerName: 'Private Caller', peerPubB64: 'peer', startedAt: 123, connectedAt: null, direction: 'incoming' };
  mockAcquire.mockImplementation(async (preferences) => stream(preferences));
});
it.each([[false, false], [false, true], [true, false], [true, true]])('incoming locked=%s video=%s waits for explicit OFF/OFF consent', async (locked, video) => {
  mockCall.isVideo = video;
  const tree = await render(<CallOverlay locked={locked} />);
  try {
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props.accessibilityState).toMatchObject({ checked: false });
    if (video) expect(getByRole(tree.root, 'switch', { name: 'Камера' }).props.accessibilityState).toMatchObject({ checked: false });
    expect(mockAcquire).not.toHaveBeenCalled(); expect(mockAccept).not.toHaveBeenCalled();
    if (locked) {
      expect(textOf(tree.root)).toContain(HIDDEN_CALLER_NAME);
      expect(textOf(tree.root)).not.toContain('Private Caller');
      expect(textOf(tree.root)).toContain('?');
      expect(mockListContacts).not.toHaveBeenCalled();
    }
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockAccept).toHaveBeenCalledTimes(1);
    expect(mockAccept.mock.calls[0][0]).toEqual({ audio: false, video: false });
  } finally { await unmount(tree); }
});
it.each([false, true])('incoming locked=%s previews only the chosen microphone and does not answer on toggle', async (locked) => {
  const tree = await render(<CallOverlay locked={locked} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(mockAcquire).toHaveBeenCalledWith({ audio: true, video: false });
    expect(mockAccept).not.toHaveBeenCalled();
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockAccept.mock.calls[0][0]).toMatchObject({ audio: true, video: false });
  } finally { await unmount(tree); }
});
it('declining while camera capture is pending never answers and stops the late local preview', async () => {
  let finish!: (value: CallMediaStream) => void;
  mockAcquire.mockImplementation(() => new Promise<CallMediaStream>((resolve) => { finish = resolve; }));
  const tree = await render(<CallOverlay locked />);
  await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
  await press(getByRole(tree.root, 'button', { name: 'Отклонить' }));
  expect(mockHangup).toHaveBeenCalledTimes(1); expect(mockAccept).not.toHaveBeenCalled();
  await unmount(tree); const late = stream({ audio: false, video: true });
  await act(() => { finish(late); }); await flush();
  expect(mockStop).toHaveBeenCalledWith(late); expect(late.getTracks?.()[0].stop).toHaveBeenCalledTimes(1);
});

it('explicit acceptance while locked survives the incoming-to-connected transition', async () => {
  let finish!: (value: boolean) => void;
  mockAccept.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const tree = await render(<CallOverlay locked />);
  try {
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    const signal = mockAccept.mock.calls[0][1]; expect(signal?.aborted).toBe(false);
    await act(() => { mockCallObserver?.({ ...mockCall, state: 'connected' }); }); await flush();
    expect(signal?.aborted).toBe(false);
    await act(() => { finish(true); });
    expect(mockAcquire).not.toHaveBeenCalled();
  } finally { await unmount(tree); }
});
it('a newly applied lock still aborts an in-progress unlocked acceptance', async () => {
  let finish!: (value: boolean) => void;
  mockAccept.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const tree = await render(<CallOverlay locked={false} />);
  try {
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    const signal = mockAccept.mock.calls[0][1]; expect(signal?.aborted).toBe(false);
    await act(() => { tree.update(<CallOverlay locked />); }); await flush();
    expect(signal?.aborted).toBe(true);
    await act(() => { finish(false); });
  } finally { await unmount(tree); }
});
