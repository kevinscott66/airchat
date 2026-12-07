import React from 'react';
import { Platform, Dimensions, StyleSheet, type ViewStyle } from 'react-native';
import { render, unmount, getByRole, press, act, flush, queryAllByRole } from './support/renderA11y';
import type { CallInfo, CallMediaState } from '../../core/social/callService';
let mockCall: CallInfo | null;
let mockMedia: CallMediaState;
let _mockCallObserver: ((value: CallInfo | null) => void) | null;
let mockMediaObserver: ((value: CallMediaState) => void) | null;
const mockAudio = jest.fn(), mockVideo = jest.fn(), mockFlip = jest.fn(), mockResume = jest.fn(), mockError = jest.fn();
jest.mock('../../core/social/callService', () => ({
  subscribeCall: (listener: (value: CallInfo | null) => void) => { _mockCallObserver = listener; listener(mockCall); return () => { _mockCallObserver = null; }; },
  subscribeCallMedia: (listener: (value: CallMediaState) => void) => { mockMediaObserver = listener; listener(mockMedia); return () => { mockMediaObserver = null; }; },
  getCallMediaStreams: () => ({ localStream: mockMedia.localStream, remoteStream: mockMedia.remoteStream }),
  setCallAudioEnabled: (enabled: boolean) => mockAudio(enabled), setCallVideoEnabled: (enabled: boolean) => mockVideo(enabled),
  switchCamera: () => mockFlip(), acceptCall: jest.fn(), hangupCall: jest.fn(), updateIncomingCallerName: jest.fn(),
}));
jest.mock('../callPreparation', () => ({ subscribeCallPreparation: () => () => {}, cancelCallPreparation: jest.fn(), joinPreparedCall: jest.fn() }));
jest.mock('../../core/social/contacts', () => ({ listContactsRead: jest.fn(async () => []) }));
jest.mock('../../core/logger', () => ({ log: { warn: jest.fn() } }));
jest.mock('../motionPrefs', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
jest.mock('expo-audio', () => ({ setAudioModeAsync: jest.fn(async () => {}) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('../components/AppModal', () => ({ AppModal: ({ children }: { children: React.ReactNode }) => require('react').createElement(require('react-native').View, null, children) }));
jest.mock('../components/AppPressable', () => ({ AppPressable: (props: Record<string, unknown>) => require('react').createElement(require('react-native').View, props) }));
jest.mock('../components/CallPrejoin', () => ({ CallPrejoin: () => null }));
jest.mock('../components/userFeedback', () => ({ showError: (message: string) => mockError(message) }));
jest.mock('../components/callMediaView', () => ({
  isLocalPreviewMirrored: () => false,
  CallRtcView: (props: Record<string, unknown>) => require('react').createElement('RTCVideo', props),
  streamUrl: (stream: { toURL?: () => string } | null) => stream?.toURL?.() ?? null,
  resumeCallPlayback: (url: string) => mockResume(url),
}));
import { CallOverlay } from '../components/CallOverlay';
const originalOS = Platform.OS;
beforeEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  jest.clearAllMocks();
  mockAudio.mockImplementation(async (enabled) => enabled); mockVideo.mockImplementation(async (enabled) => enabled); mockFlip.mockResolvedValue(true); mockResume.mockResolvedValue(true);
  mockCall = { state: 'connected', isVideo: false, peerName: 'Peer', peerPubB64: 'peer', startedAt: 1, connectedAt: null, direction: 'outgoing' };
  mockMedia = { localStream: null, remoteStream: { toURL: () => 'remote', getVideoTracks: () => [], getAudioTracks: () => [{ enabled: true, stop: jest.fn() }] }, localAudioEnabled: false, localVideoEnabled: false, canSwitchCamera: false };
});
afterAll(() => { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); });
it('mounts an unmuted remote playback sink in a voice call, including with local devices off', async () => {
  const tree = await render(<CallOverlay locked={false} />);
  try {
    const videos = tree.root.findAll((node) => node.type === 'RTCVideo');
    expect(videos).toHaveLength(1); expect(videos[0].props).toMatchObject({ streamURL: 'remote', muted: false });
    expect(getByRole(tree.root, 'button', { name: 'Включить микрофон' })).toBeTruthy();
    expect(queryAllByRole(tree.root, 'button', { name: 'Трубка' })).toHaveLength(0);
    await act(() => (videos[0].props.onPlaybackBlocked as () => void)());
    await press(getByRole(tree.root, 'button', { name: 'Включить звук собеседника' }));
    expect(mockResume).toHaveBeenCalledWith('remote');
    expect(queryAllByRole(tree.root, 'button', { name: 'Включить звук собеседника' })).toHaveLength(0);
  } finally { await unmount(tree); }
});
it('does not report successful mute as a failure and does not lose it while camera acquisition waits', async () => {
  mockCall!.isVideo = true; mockMedia.localAudioEnabled = true;
  const videoCompletions: Array<(enabled: boolean) => void> = [];
  mockVideo.mockImplementation(() => new Promise<boolean>((resolve) => { videoCompletions.push(resolve); }));
  const tree = await render(<CallOverlay locked={false} />);
  try {
    await press(getByRole(tree.root, 'button', { name: 'Включить камеру' }));
    await press(getByRole(tree.root, 'button', { name: 'Выключить микрофон' }));
    expect(mockAudio).toHaveBeenCalledWith(false); expect(mockError).not.toHaveBeenCalled();
    await press(getByRole(tree.root, 'button', { name: 'Отменить включение камеры' }));
    expect(mockVideo.mock.calls).toEqual([[true], [false]]);
    await act(() => { videoCompletions.forEach((resolve) => resolve(false)); }); await flush();
    expect(mockError).not.toHaveBeenCalled();
  } finally { await unmount(tree); }
});
it('shows video only after frames arrive and offers flip only with a real alternate camera', async () => {
  mockCall!.isVideo = true;
  mockMedia.remoteStream!.getVideoTracks = () => [{ enabled: true, stop: jest.fn() }];
  const tree = await render(<CallOverlay locked={false} />);
  try {
    expect(queryAllByRole(tree.root, 'button', { name: 'Сменить камеру' })).toHaveLength(0);
    const video = tree.root.findAll((node) => node.type === 'RTCVideo' && node.props.streamURL === 'remote')[0];
    expect(video).toBeTruthy();
    await act(() => (video.props.onDimensionsChange as (event: unknown) => void)({ nativeEvent: { width: 640, height: 480 } }));
    await act(() => { mockMediaObserver?.({ ...mockMedia, localVideoEnabled: true, canSwitchCamera: true }); });
    await press(getByRole(tree.root, 'button', { name: 'Сменить камеру' }));
    expect(mockFlip).toHaveBeenCalledTimes(1);
  } finally { await unmount(tree); }
});

it('does not report a canceled media request as failure after explicit hangup', async () => {
  mockCall!.isVideo = true;
  let finish!: (enabled: boolean) => void;
  mockVideo.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const tree = await render(<CallOverlay locked={false} />);
  try {
    await press(getByRole(tree.root, 'button', { name: 'Включить камеру' }));
    await press(getByRole(tree.root, 'button', { name: 'Отклонить' }));
    await act(() => { finish(false); }); await flush();
    expect(mockError).not.toHaveBeenCalled();
  } finally { await unmount(tree); }
});

it.each([[390, 844, 9 / 16], [1280, 900, 16 / 9]])('keeps the whole own-camera frame visible during a call at %sx%s', async (width, height, ratio) => {
  const original = Dimensions.get('window');
  Dimensions.set({ window: { width, height, scale: 1, fontScale: 1 }, screen: { width, height, scale: 1, fontScale: 1 } });
  mockCall!.isVideo = true;
  mockMedia.localStream = { toURL: () => 'local', getVideoTracks: () => [{ enabled: true, stop: jest.fn() }] };
  mockMedia.localVideoEnabled = true;
  const tree = await render(<CallOverlay locked={false} />);
  try {
    const preview = tree.root.findAll((node) => node.type === 'RTCVideo' && node.props.streamURL === 'local')[0];
    expect(preview.props.objectFit).toBe('contain');
    let frame = preview.parent;
    while (frame && !StyleSheet.flatten(frame.props.style as ViewStyle)?.aspectRatio) frame = frame.parent;
    expect(StyleSheet.flatten(frame?.props.style as ViewStyle).aspectRatio).toBeCloseTo(ratio);
  } finally { await unmount(tree); Dimensions.set({ window: original, screen: original }); }
});
