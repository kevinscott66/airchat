import React from 'react';
import { render, unmount, getByRole, press } from './support/renderA11y';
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
// Use the real AppPressable wrapper. This checks callback routing, not Android
// pixel hit testing: the observed physical Mic→Join transition still needs a
// controlled device reproduction with the next candidate.
it('incoming microphone preview does not accept a call before the Join action', async () => {
  const join = jest.fn(async () => true);
  const cancel = jest.fn();
  const tree = await render(<CallPrejoin name="Peer" isVideo={false} incoming onJoin={join} onCancel={cancel} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(mockAcquire).toHaveBeenCalledWith({ audio: true, video: false });
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props.accessibilityState).toMatchObject({ checked: true });
    expect(getByRole(tree.root, 'button', { name: 'Присоединиться' })).toBeDefined();
    expect(join).not.toHaveBeenCalled(); expect(cancel).not.toHaveBeenCalled();
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(join).toHaveBeenCalledTimes(1);
    expect(join).toHaveBeenCalledWith(expect.objectContaining({ audio: true, video: false }));
  } finally { await unmount(tree); }
});
it('incoming camera preview and device toggles retain a separate explicit Join action', async () => {
  const join = jest.fn(async () => true);
  const tree = await render(<CallPrejoin name="Peer" isVideo incoming onJoin={join} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(getByRole(tree.root, 'switch', { name: 'Камера' }).props.accessibilityState).toMatchObject({ checked: true });
    expect(getByRole(tree.root, 'switch', { name: 'Микрофон' }).props.accessibilityState).toMatchObject({ checked: true });
    expect(join).not.toHaveBeenCalled();
    await press(getByRole(tree.root, 'switch', { name: 'Микрофон' }));
    expect(join).not.toHaveBeenCalled();
    await press(getByRole(tree.root, 'button', { name: 'Присоединиться' }));
    expect(join).toHaveBeenCalledWith(expect.objectContaining({ audio: false, video: true }));
  } finally { await unmount(tree); }
});
