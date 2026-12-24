import React from 'react';
import { RTCView, mediaDevices, resumePlayback, removeStream } from '../react-native-webrtc';
import { act } from '../../../src/ui/__tests__/support/renderA11y';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Renderer = require('react-test-renderer') as {
  create: (node: React.ReactElement, options: { createNodeMock: () => unknown }) => { root: { findByType: (type: string) => { props: Record<string, unknown> } }; unmount: () => void };
};
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
afterAll(() => { if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else Reflect.deleteProperty(globalThis, 'navigator'); });
async function mount(muted: boolean, mirror: boolean, play = jest.fn(async () => {}), blocked = jest.fn()) {
  const stream = { id: 'preview-1' } as MediaStream;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: jest.fn(async () => stream) } } });
  await mediaDevices.getUserMedia({ audio: true, video: true });
  const element = { srcObject: null as MediaStream | null, muted: false, play, videoWidth: 640, videoHeight: 480 };
  const dimensions = jest.fn();
  let tree!: ReturnType<typeof Renderer.create>;
  await act(() => { tree = Renderer.create(<RTCView streamURL="airchat-stream:preview-1" mirror={mirror} muted={muted} onPlaybackBlocked={blocked} onDimensionsChange={dimensions} style={[{ width: 120 }, { height: 80 }]} />, { createNodeMock: () => element }); });
  return { tree, element, stream, blocked, dimensions };
}
it.each([true, false])('keeps the local preview silent independent of mirror=%s and flattens native styles', async (mirror) => {
  const { tree, element, stream } = await mount(true, mirror);
  try {
    expect(element.srcObject).toBe(stream); expect(element.muted).toBe(true);
    expect(tree.root.findByType('video').props.style).toMatchObject({ width: 120, height: 80 });
  } finally { await act(() => tree.unmount()); removeStream('airchat-stream:preview-1'); }
});
it('reports autoplay denial and resumes the remote audio in a user gesture', async () => {
  const denied = new Error('gesture required'); denied.name = 'NotAllowedError';
  const play = jest.fn().mockRejectedValueOnce(denied).mockResolvedValue(undefined);
  const { tree, element, blocked, dimensions } = await mount(false, false, play);
  try {
    expect(element.muted).toBe(false); expect(blocked).toHaveBeenCalledTimes(1);
    await expect(resumePlayback('airchat-stream:preview-1')).resolves.toBe(true);
    expect(play).toHaveBeenCalledTimes(2);
    await act(() => (tree.root.findByType('video').props.onPlaying as () => void)());
    expect(dimensions).toHaveBeenCalledWith({ nativeEvent: { width: 640, height: 480 } });
  } finally { await act(() => tree.unmount()); removeStream('airchat-stream:preview-1'); }
  expect(element.srcObject).toBeNull();
  await expect(resumePlayback('airchat-stream:preview-1')).resolves.toBe(false);
});
