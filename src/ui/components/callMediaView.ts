import type React from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import type { CallMediaStream } from '../../core/social/callService';

export type CallRtcViewProps = {
  style?: StyleProp<ViewStyle>;
  streamURL?: string;
  objectFit?: 'contain' | 'cover';
  mirror?: boolean;
  zOrder?: number;
  accessibilityLabel?: string;
  muted?: boolean;
  onDimensionsChange?: (event: { nativeEvent: { width: number; height: number } }) => void;
  onPlaybackBlocked?: () => void;
};
type RtcModule = {
  RTCView: React.ComponentType<CallRtcViewProps>;
  removeStream?: (url: string) => void;
  resumePlayback?: (url: string) => Promise<boolean>;
};
function moduleForView(): RtcModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('react-native-webrtc') as RtcModule;
  } catch { return null; }
}
export const CallRtcView = moduleForView()?.RTCView ?? null;
export function streamUrl(stream: CallMediaStream | null): string | null {
  try {
    const url = stream?.toURL?.();
    return typeof url === 'string' && url.length > 0 ? url : null;
  } catch { return null; }
}
/** Only preview-owned streams belong here, never a live receiver aggregate. */
export function stopPreviewStream(stream: CallMediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks?.() ?? []) {
    try { track.stop(); } catch { /* release every remaining track */ }
    try { track.release?.(); } catch { /* native cleanup is best effort */ }
  }
  const url = streamUrl(stream);
  if (url) moduleForView()?.removeStream?.(url);
  try { stream.release?.(false); } catch { /* never release unrelated tracks */ }
}
export async function resumeCallPlayback(url: string): Promise<boolean> {
  return await moduleForView()?.resumePlayback?.(url) ?? false;
}

/** Camera orientation comes from the actual track, including a selected rear camera. */
export function isLocalPreviewMirrored(stream: CallMediaStream | null): boolean {
  try {
    const track = stream?.getVideoTracks?.()[0];
    const facing = track?.getSettings?.().facingMode ?? track?.facing;
    return facing === 'user' || facing === 'front';
  } catch { return false; }
}
