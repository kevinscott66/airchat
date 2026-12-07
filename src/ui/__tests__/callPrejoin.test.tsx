import React from 'react';
import { Platform } from 'react-native';
import { render, unmount, getByRole, press, act, flush, queryAllByRole } from './support/renderA11y';
import type { CallMediaStream } from '../../core/social/callService';
const mockAcquire = jest.fn();
const mockList = jest.fn();
const mockStop = jest.fn();
const mockError = jest.fn();
jest.mock('../../core/social/callService', () => ({ acquireCallPreviewMedia: (...args: unknown[]) => mockAcquire(...args), listCallVideoInputs: () => mockList() }));
jest.mock('../components/callMediaView', () => ({
  isLocalPreviewMirrored: () => false,
  CallRtcView: (props: Record<string, unknown>) => require('react').createElement('Preview', props),
  stopPreviewStream: (stream: unknown) => { if (stream) mockStop(stream); },
  streamUrl: (stream: { toURL?: () => string } | null) => stream?.toURL?.() ?? null,
}));
jest.mock('../components/userFeedback', () => ({ showError: (message: string) => mockError(message) }));
jest.mock('../components/AppModal', () => ({ AppModal: ({ children }: { children: React.ReactNode }) => require('react').createElement(require('react-native').View, null, children) }));
jest.mock('../components/AppPressable', () => ({ AppPressable: (props: Record<string, unknown>) => require('react').createElement(require('react-native').View, props) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
import { CallPrejoin } from '../components/CallPrejoin';
function stream(audio: boolean, video: boolean, deviceId = 'front'): CallMediaStream {
  const track = (kind: string) => ({ kind, enabled: true, readyState: 'live', stop: jest.fn(), getSettings: () => ({ deviceId, facingMode: deviceId === 'front' ? 'user' : 'environment' }) });
  const audios = audio ? [track('audio')] : [], videos = video ? [track('video')] : [];
  return { toURL: () => deviceId, getTracks: () => [...audios, ...videos], getAudioTracks: () => audios, getVideoTracks: () => videos };
}
beforeEach(() => {
  jest.clearAllMocks();
  mockAcquire.mockImplementation(async (preferences) => stream(preferences.audio, preferences.video, preferences.videoDeviceId));
  mockList.mockResolvedValue([{ deviceId: 'front', label: 'Front' }]);
});
it('exposes actual switch state to the web accessibility tree', async () => {
  const originalOS = Platform.OS;
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={jest.fn()} onCancel={jest.fn()} />);
  try {
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props['aria-checked']).toBe(false);
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props['aria-checked']).toBe(true);
    expect(getByRole(tree.root, 'switch', { name: 'Камера' }).props['aria-checked']).toBe(false);
  } finally { await unmount(tree); Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
});
it('opens with devices off, no permission/capture, and joins explicitly with off/off', async () => {
  const join = jest.fn(async () => true);
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  try {
    expect(mockAcquire).not.toHaveBeenCalled(); expect(mockList).not.toHaveBeenCalled();
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props.accessibilityState).toMatchObject({ checked: false });
    expect(getByRole(tree.root, 'switch', { name: 'Камера' }).props.accessibilityState).toMatchObject({ checked: false });
    await press(getByRole(tree.root, 'button', { name: 'Позвонить' }));
    expect(join).toHaveBeenCalledWith({ audio: false, video: false });
  } finally { await unmount(tree); }
});
it('releases preview before joining and forwards the selected physical camera', async () => {
  mockList.mockResolvedValue([{ deviceId: 'front', label: 'Front' }, { deviceId: 'rear', label: 'Rear' }]);
  const join = jest.fn(async () => { expect(mockStop).toHaveBeenCalledTimes(2); return true; });
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
    await press(getByRole(tree.root, 'button', { name: 'Сменить камеру' }));
    expect(mockAcquire).toHaveBeenLastCalledWith({ audio: false, video: true, videoDeviceId: 'rear' });
    await press(getByRole(tree.root, 'button', { name: 'Позвонить' }));
    expect(join).toHaveBeenCalledWith({ audio: false, video: true, videoDeviceId: 'rear' });
  } finally { await unmount(tree); }
});
it('does not offer camera switching for a one-camera computer', async () => {
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={jest.fn()} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
    expect(queryAllByRole(tree.root, 'button', { name: 'Сменить камеру' })).toHaveLength(0);
  } finally { await unmount(tree); }
});
it('stops late capture after the screen closes and never joins', async () => {
  let resolve!: (value: CallMediaStream) => void;
  mockAcquire.mockImplementation(() => new Promise<CallMediaStream>((done) => { resolve = done; }));
  const join = jest.fn();
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
  await unmount(tree);
  const late = stream(false, true);
  await act(() => { resolve(late); }); await flush();
  expect(mockStop).toHaveBeenCalledWith(late); expect(join).not.toHaveBeenCalled();
});
it('keeps denied devices off and allows a receive-only join', async () => {
  mockAcquire.mockRejectedValue(new Error('denied'));
  const join = jest.fn(async () => true);
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props.accessibilityState).toMatchObject({ checked: false });
    await press(getByRole(tree.root, 'button', { name: 'Позвонить' }));
    expect(join).toHaveBeenCalledWith(expect.objectContaining({ audio: false, video: false }));
  } finally { await unmount(tree); }
});
