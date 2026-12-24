import { isLocalPreviewMirrored, stopPreviewStream } from '../components/callMediaView';
import type { CallMediaStream } from '../../core/social/callService';
const mockRemove = jest.fn();
jest.mock('react-native-webrtc', () => ({ RTCView: () => null, removeStream: (url: string) => mockRemove(url) }));
function stream(facingMode?: string, nativeFacing?: string): CallMediaStream {
  const track = { enabled: true, facing: nativeFacing, stop: jest.fn(), release: jest.fn(), getSettings: () => ({ facingMode }) };
  return { toURL: () => 'local', getTracks: () => [track], getVideoTracks: () => [track], release: jest.fn() };
}
it('mirrors a front camera using its actual settings and leaves a rear camera unmirrored', () => {
  expect(isLocalPreviewMirrored(stream('user'))).toBe(true);
  expect(isLocalPreviewMirrored(stream('environment'))).toBe(false);
});
it('uses native facing metadata when standard settings are unavailable, without guessing unknown cameras', () => {
  expect(isLocalPreviewMirrored(stream(undefined, 'front'))).toBe(true);
  expect(isLocalPreviewMirrored(stream(undefined, 'back'))).toBe(false);
  expect(isLocalPreviewMirrored(stream())).toBe(false);
  expect(isLocalPreviewMirrored(null)).toBe(false);
});
it('releases preview capture and its registry entry without requesting release of shared tracks', () => {
  const local = stream('user'); stopPreviewStream(local);
  const track = local.getTracks!()[0];
  expect(track.stop).toHaveBeenCalledTimes(1); expect(track.release).toHaveBeenCalledTimes(1);
  expect(local.release).toHaveBeenCalledWith(false); expect(mockRemove).toHaveBeenCalledWith('local');
});
it('detaches the native stream before disposing the track used by its bridge', () => {
  // RNWebRTC Java removeTrack resolves the live local-track map. Once that
  // entry is disposed it cannot detach, and native stream.dispose throws.
  const bridge: Array<() => void> = [];
  let disposed = false, attached = true, wrapperReleased = false;
  const track = { enabled: true, stop: jest.fn(), release: () => { bridge.push(() => { disposed = true; }); } };
  const local: CallMediaStream = {
    toURL: () => 'native-preview', getTracks: () => [track],
    release: () => {
      bridge.push(() => { if (!disposed) attached = false; });
      bridge.push(() => { if (attached && disposed) throw new Error('MediaStreamTrack has been disposed.'); wrapperReleased = true; });
    },
  };
  stopPreviewStream(local);
  expect(() => bridge.forEach((operation) => operation())).not.toThrow();
  expect(wrapperReleased).toBe(true); expect(disposed).toBe(true);
});
