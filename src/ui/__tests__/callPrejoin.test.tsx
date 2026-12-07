import React from 'react';
import { Platform, Dimensions, StyleSheet, type ViewStyle } from 'react-native';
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
  mockAcquire.mockImplementation(async (preferences) => stream(preferences.audio, preferences.video,
    preferences.videoDeviceId ?? (preferences.videoFacingMode === 'environment' ? 'rear-primary' : 'front')));
  mockList.mockResolvedValue([{ deviceId: 'front', label: 'Front' }]);
});
it('flips native direction directly between front and primary rear even when representative rear ID is another lens', async () => {
  mockList.mockResolvedValue([{deviceId:'front',label:'front',facing:'front'},
    {deviceId:'ultra-first',label:'arbitrary rear label',facing:'environment'}]);
  const join = jest.fn(async () => true);
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root,'switch',{name:'Камера'}));
    await press(getByRole(tree.root,'button',{name:'Сменить камеру'}));
    expect(mockAcquire).toHaveBeenLastCalledWith({audio:false,video:true,videoDeviceId:undefined,videoFacingMode:'environment'});
    await press(getByRole(tree.root,'button',{name:'Сменить камеру'}));
    expect(mockAcquire).toHaveBeenLastCalledWith({audio:false,video:true,videoDeviceId:undefined,videoFacingMode:'user'});
    await press(getByRole(tree.root,'button',{name:'Позвонить'}));
    expect(join).toHaveBeenCalledWith({audio:false,video:true,videoDeviceId:'front',videoFacingMode:'user'});
  } finally {await unmount(tree);}
});
it('uses the redacted avatar name independently from the caller label', async () => {
  const tree = await render(<CallPrejoin name="Входящий звонок" avatarName="" isVideo onJoin={jest.fn()} onCancel={jest.fn()} />);
  try {expect(tree.root.findAll(node=>node.props.children==='?').length).toBeGreaterThan(0);}
  finally {await unmount(tree);}
});
it('keeps the same preview frame while switching cameras and releases the previous capture', async () => {
  mockList.mockResolvedValue([{deviceId:'front',label:'Front'}, {deviceId:'rear',label:'Rear'}]);
  const join = jest.fn();
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={join} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', {name:'Камера'}));
    const frameStyle = () => StyleSheet.flatten(tree.root.findAll(node => node.props.testID === 'call-camera-preview-frame')[0].props.style as ViewStyle);
    const before = frameStyle();
    let resolve!: (value: CallMediaStream) => void;
    mockAcquire.mockImplementationOnce(() => new Promise<CallMediaStream>(done => {resolve = done;}));
    await press(getByRole(tree.root, 'button', {name:'Сменить камеру'}));
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(tree.root.findAll(node => node.type === 'Preview')).toHaveLength(0);
    expect(frameStyle()).toMatchObject({width:before.width, aspectRatio:before.aspectRatio});
    expect(getByRole(tree.root, 'button', {name:'Позвонить'}).props.disabled).toBe(true);
    expect(getByRole(tree.root, 'button', {name:'Сменить камеру'}).props.disabled).toBe(true);
    expect(join).not.toHaveBeenCalled();
    await act(() => {resolve(stream(false, true, 'rear'));}); await flush();
    expect(frameStyle()).toMatchObject({width:before.width, aspectRatio:before.aspectRatio});
    expect(tree.root.findAll(node => node.type === 'Preview')[0].props.streamURL).toBe('rear');
    expect(getByRole(tree.root, 'button', {name:'Сменить камеру'}).props.disabled).toBe(false);
    expect(join).not.toHaveBeenCalled();
  } finally {await unmount(tree);}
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

it.each([[390, 844, 9 / 16], [390, 640, 9 / 16], [1280, 900, 16 / 9], [700, 400, 16 / 9]])('shows the entire local preview in the expected shape at %sx%s', async (width, height, ratio) => {
  const original = Dimensions.get('window');
  Dimensions.set({ window: { width, height, scale: 1, fontScale: 1 }, screen: { width, height, scale: 1, fontScale: 1 } });
  const tree = await render(<CallPrejoin name="Peer" isVideo onJoin={jest.fn()} onCancel={jest.fn()} />);
  try {
    await press(getByRole(tree.root, 'switch', { name: 'Камера' }));
    const preview = tree.root.findAll((node) => node.type === 'Preview')[0];
    expect(preview.props.objectFit).toBe('contain');
    let frame = preview.parent;
    while (frame && !StyleSheet.flatten(frame.props.style as ViewStyle)?.aspectRatio) frame = frame.parent;
    const style = StyleSheet.flatten(frame?.props.style as ViewStyle);
    expect(style.aspectRatio).toBeCloseTo(ratio);
    expect(style.width).toBeGreaterThan(0); expect(style.width).toBeLessThan(width);
    expect(Number(style.width) / Number(style.aspectRatio)).toBeLessThan(height * 0.6);
    expect(getByRole(tree.root, 'button', { name: 'Позвонить' })).toBeTruthy();
  } finally { await unmount(tree); Dimensions.set({ window: original, screen: original }); }
});
