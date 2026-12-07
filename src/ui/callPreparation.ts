/** Outgoing call preparation. No signaling or hardware access before explicit choices. */
import { getCurrentCall, initiateCall, type CallMediaPreferences, type CallStartResult } from '../core/social/callService';
import { profileManager } from '../core/identity/profileManager';
import { AuthGuard } from '../core/security/authGuard';

export type CallPreparation = { id: number; peerPubB64: string; peerName: string; isVideo: boolean };
type PendingPreparation = CallPreparation & {
  owner: string;
  controller: AbortController;
  joining: boolean;
  resolve: (result: CallStartResult) => void;
};
let pending: PendingPreparation | null = null;
let sequence = 0;
const listeners = new Set<(value: CallPreparation | null) => void>();
function snapshot(): CallPreparation | null {
  return pending ? { id: pending.id, peerPubB64: pending.peerPubB64, peerName: pending.peerName, isVideo: pending.isVideo } : null;
}
function emit(): void {
  for (const listener of listeners) {
    try { listener(snapshot()); } catch { /* an observer cannot strand preparation */ }
  }
}
function finish(id: number, result: CallStartResult): void {
  if (pending?.id !== id) return;
  const previous = pending;
  pending = null;
  emit();
  previous.resolve(result);
}
export function subscribeCallPreparation(listener: (value: CallPreparation | null) => void): () => void {
  listeners.add(listener);
  listener(snapshot());
  return () => { listeners.delete(listener); };
}
export function cancelCallPreparation(id?: number): void {
  if (!pending || (id !== undefined && pending.id !== id)) return;
  const request = pending;
  request.controller.abort();
  finish(request.id, 'cancelled');
}
export async function prepareOutgoingCall(peerPubB64: string, peerName: string, isVideo = false): Promise<CallStartResult> {
  const owner = profileManager.getActiveIdentity()?.myPubB64;
  if (!owner || !AuthGuard.getInstance().isSessionUnlocked()) return 'no-identity';
  const current = getCurrentCall();
  if (pending || (current && current.state !== 'idle' && current.state !== 'ended')) return 'busy';
  if (!listeners.size) return 'failed';
  return new Promise((resolve) => {
    pending = { id: ++sequence, peerPubB64, peerName, isVideo, owner, controller: new AbortController(), joining: false, resolve };
    emit();
  });
}
export async function joinPreparedCall(id: number, media: CallMediaPreferences): Promise<boolean> {
  const request = pending;
  if (!request || request.id !== id || request.joining) return false;
  if (profileManager.getActiveIdentity()?.myPubB64 !== request.owner || !AuthGuard.getInstance().isSessionUnlocked()) {
    cancelCallPreparation(id);
    return false;
  }
  request.joining = true;
  try {
    const result = await initiateCall(request.peerPubB64, request.peerName, request.isVideo, media, request.controller.signal);
    if (request.controller.signal.aborted || pending !== request) return false;
    if (profileManager.getActiveIdentity()?.myPubB64 !== request.owner || !AuthGuard.getInstance().isSessionUnlocked()) {
      cancelCallPreparation(id);
      return false;
    }
    finish(id, result);
    return result === 'started';
  } catch (error) {
    if (request.controller.signal.aborted || pending !== request) return false;
    finish(id, 'failed');
    throw error;
  }
}
