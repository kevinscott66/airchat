import {
  cancelCallPreparation,
  joinPreparedCall,
  prepareOutgoingCall,
  subscribeCallPreparation,
  type CallPreparation,
} from '../callPreparation';
import type { CallInfo, CallMediaPreferences, CallStartResult } from '../../core/social/callService';

const mockInitiateCall = jest.fn<Promise<CallStartResult>, [string, string, boolean, CallMediaPreferences, AbortSignal]>();
const mockCurrentCall = jest.fn<CallInfo | null, []>();
const mockIdentity = jest.fn<{myPubB64: string} | null, []>();
const mockUnlocked = jest.fn<boolean, []>();

jest.mock('../../core/social/callService', () => ({
  getCurrentCall: (): CallInfo | null => mockCurrentCall(),
  initiateCall: (...args: [string, string, boolean, CallMediaPreferences, AbortSignal]): Promise<CallStartResult> => mockInitiateCall(...args),
}));
jest.mock('../../core/identity/profileManager', () => ({
  profileManager: {getActiveIdentity: (): {myPubB64: string} | null => mockIdentity()},
}));
jest.mock('../../core/security/authGuard', () => ({
  AuthGuard: {getInstance: () => ({isSessionUnlocked: (): boolean => mockUnlocked()})},
}));

const unsubscribers: Array<() => void> = [];
const observer = jest.fn<void, [CallPreparation | null]>();
const MEDIA_OFF = {audio: false, video: false};

function observe(): void {
  unsubscribers.push(subscribeCallPreparation(observer));
}
function lastPreparation(): CallPreparation {
  const value = observer.mock.calls.at(-1)?.[0];
  if (!value) throw new Error('expected a visible preparation');
  return value;
}
function openPreparation(isVideo = true): {id: number; result: Promise<CallStartResult>} {
  const result = prepareOutgoingCall('peer-key', 'Peer name', isVideo);
  return {id: lastPreparation().id, result};
}
function deferStart(): {resolve: (result: CallStartResult) => void; reject: (error: Error) => void} {
  let resolve!: (result: CallStartResult) => void;
  let reject!: (error: Error) => void;
  mockInitiateCall.mockImplementationOnce(() => new Promise<CallStartResult>((yes, no) => {resolve = yes; reject = no;}));
  return {resolve: (value) => resolve(value), reject: (error) => reject(error)};
}

beforeEach(() => {
  cancelCallPreparation();
  observer.mockClear();
  mockInitiateCall.mockReset();
  mockInitiateCall.mockResolvedValue('started');
  mockCurrentCall.mockReset().mockReturnValue(null);
  mockIdentity.mockReset().mockReturnValue({myPubB64: 'profile-owner'});
  mockUnlocked.mockReset().mockReturnValue(true);
});
afterEach(() => {
  cancelCallPreparation();
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

it('publishes preparation without initiating a call or settling until an explicit join/cancel', async () => {
  observe();
  expect(observer).toHaveBeenLastCalledWith(null);
  const request = openPreparation();
  expect(lastPreparation()).toEqual({id: request.id, peerPubB64: 'peer-key', peerName: 'Peer name', isVideo: true});
  let settled = false;
  void request.result.then(() => {settled = true;});
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(mockInitiateCall).not.toHaveBeenCalled();
  // The preparation snapshot carries no consent; media remains OFF until a
  // later UI choice is passed to joinPreparedCall.
  await expect(joinPreparedCall(request.id, MEDIA_OFF)).resolves.toBe(true);
  expect(mockInitiateCall).toHaveBeenCalledWith('peer-key', 'Peer name', true, MEDIA_OFF, expect.any(AbortSignal));
  await expect(request.result).resolves.toBe('started');
  expect(observer).toHaveBeenLastCalledWith(null);
});

it('forwards explicit selected devices and a fresh live cancellation signal', async () => {
  observe();
  const request = openPreparation(false);
  const media = {audio: true, video: false, videoDeviceId: 'rear-camera'};
  await expect(joinPreparedCall(request.id, media)).resolves.toBe(true);
  const [peer, name, isVideo, receivedMedia, signal] = mockInitiateCall.mock.calls[0];
  expect([peer, name, isVideo, receivedMedia]).toEqual(['peer-key', 'Peer name', false, media]);
  expect(signal.aborted).toBe(false);
  await expect(request.result).resolves.toBe('started');
});

it('cancels before join without initiating and ignores stale join/cancel IDs', async () => {
  observe();
  const first = openPreparation();
  cancelCallPreparation(first.id);
  await expect(first.result).resolves.toBe('cancelled');
  await expect(joinPreparedCall(first.id, MEDIA_OFF)).resolves.toBe(false);
  expect(mockInitiateCall).not.toHaveBeenCalled();

  const second = openPreparation();
  expect(second.id).not.toBe(first.id);
  cancelCallPreparation(first.id);
  await expect(joinPreparedCall(first.id, MEDIA_OFF)).resolves.toBe(false);
  expect(lastPreparation().id).toBe(second.id);
  await expect(joinPreparedCall(second.id, MEDIA_OFF)).resolves.toBe(true);
  await expect(second.result).resolves.toBe('started');
});

it('aborts in-flight join and keeps cancellation authoritative over its late success', async () => {
  observe();
  const request = openPreparation();
  const deferred = deferStart();
  const joining = joinPreparedCall(request.id, {audio: true, video: true});
  const signal = mockInitiateCall.mock.calls[0][4];
  cancelCallPreparation(request.id);
  expect(signal.aborted).toBe(true);
  await expect(request.result).resolves.toBe('cancelled');
  expect(observer).toHaveBeenLastCalledWith(null);
  deferred.resolve('started');
  await expect(joining).resolves.toBe(false);
});

it('does not close a newer preparation when a cancelled older join completes', async () => {
  observe();
  const older = openPreparation();
  const deferred = deferStart();
  const joining = joinPreparedCall(older.id, MEDIA_OFF);
  cancelCallPreparation(older.id);
  await expect(older.result).resolves.toBe('cancelled');
  const newer = openPreparation();
  deferred.resolve('started');
  await expect(joining).resolves.toBe(false);
  expect(lastPreparation().id).toBe(newer.id);
  await expect(joinPreparedCall(newer.id, MEDIA_OFF)).resolves.toBe(true);
  await expect(newer.result).resolves.toBe('started');
});

it('ignores a stale initiation failure after cancellation and preserves a newer preparation', async () => {
  observe();
  const older = openPreparation();
  const deferred = deferStart();
  const joining = joinPreparedCall(older.id, MEDIA_OFF);
  cancelCallPreparation(older.id);
  await expect(older.result).resolves.toBe('cancelled');
  const newer = openPreparation();
  deferred.reject(new Error('old network failure'));
  await expect(joining).resolves.toBe(false);
  expect(lastPreparation().id).toBe(newer.id);
  cancelCallPreparation(newer.id);
  await expect(newer.result).resolves.toBe('cancelled');
});

it.each(['locked', 'owner-changed', 'owner-missing'] as const)('rejects late initiation success if %s while joining', async (change) => {
  observe();
  const request = openPreparation();
  const deferred = deferStart();
  const joining = joinPreparedCall(request.id, MEDIA_OFF);
  const signal = mockInitiateCall.mock.calls[0][4];
  if (change === 'locked') mockUnlocked.mockReturnValue(false);
  else mockIdentity.mockReturnValue(change === 'owner-missing' ? null : {myPubB64: 'different-owner'});
  deferred.resolve('started');
  await expect(joining).resolves.toBe(false);
  await expect(request.result).resolves.toBe('cancelled');
  expect(signal.aborted).toBe(true);
  expect(observer).toHaveBeenLastCalledWith(null);
});

it('starts exactly once when join is pressed twice while initiation is pending', async () => {
  observe();
  const request = openPreparation();
  const deferred = deferStart();
  const firstJoin = joinPreparedCall(request.id, MEDIA_OFF);
  await expect(joinPreparedCall(request.id, {audio: true, video: true})).resolves.toBe(false);
  expect(mockInitiateCall).toHaveBeenCalledTimes(1);
  expect(mockInitiateCall.mock.calls[0][3]).toBe(MEDIA_OFF);
  deferred.resolve('started');
  await expect(firstJoin).resolves.toBe(true);
  await expect(request.result).resolves.toBe('started');
});

it.each(['locked', 'owner-changed', 'owner-missing'] as const)('cancels preparation when %s before join', async (change) => {
  observe();
  const request = openPreparation();
  if (change === 'locked') mockUnlocked.mockReturnValue(false);
  else mockIdentity.mockReturnValue(change === 'owner-missing' ? null : {myPubB64: 'different-owner'});
  await expect(joinPreparedCall(request.id, MEDIA_OFF)).resolves.toBe(false);
  await expect(request.result).resolves.toBe('cancelled');
  expect(mockInitiateCall).not.toHaveBeenCalled();
  expect(observer).toHaveBeenLastCalledWith(null);
});

it.each(['locked', 'no-identity'] as const)('does not open preparation while %s', async (state) => {
  observe();
  if (state === 'locked') mockUnlocked.mockReturnValue(false);
  else mockIdentity.mockReturnValue(null);
  await expect(prepareOutgoingCall('peer', 'Peer')).resolves.toBe('no-identity');
  expect(observer).toHaveBeenCalledTimes(1);
  expect(mockInitiateCall).not.toHaveBeenCalled();
});

it('fails without a mounted UI observer and does not leave a pending request', async () => {
  await expect(prepareOutgoingCall('peer', 'Peer')).resolves.toBe('failed');
  expect(mockInitiateCall).not.toHaveBeenCalled();
  observe();
  expect(observer).toHaveBeenLastCalledWith(null);
  const request = openPreparation();
  cancelCallPreparation();
  await expect(request.result).resolves.toBe('cancelled');
});

it('reports busy when another preparation is open and preserves its owner/request', async () => {
  observe();
  const first = openPreparation();
  await expect(prepareOutgoingCall('other-peer', 'Other')).resolves.toBe('busy');
  expect(lastPreparation()).toMatchObject({id: first.id, peerPubB64: 'peer-key'});
  expect(mockInitiateCall).not.toHaveBeenCalled();
  cancelCallPreparation();
  await expect(first.result).resolves.toBe('cancelled');
});

it.each(['incoming', 'outgoing', 'connected'] as const)('reports busy during an existing %s call', async (state) => {
  observe();
  mockCurrentCall.mockReturnValue({state} as CallInfo);
  await expect(prepareOutgoingCall('peer', 'Peer')).resolves.toBe('busy');
  expect(observer).toHaveBeenLastCalledWith(null);
  expect(mockInitiateCall).not.toHaveBeenCalled();
});

it.each(['idle', 'ended'] as const)('allows preparation after an existing %s call', async (state) => {
  observe();
  mockCurrentCall.mockReturnValue({state} as CallInfo);
  const request = openPreparation();
  expect(mockInitiateCall).not.toHaveBeenCalled();
  cancelCallPreparation();
  await expect(request.result).resolves.toBe('cancelled');
});

it.each(['blocked', 'no-permission', 'busy', 'cancelled', 'failed'] as CallStartResult[])('settles caller and closes preparation when initiation returns %s', async (result) => {
  observe();
  const request = openPreparation();
  mockInitiateCall.mockResolvedValueOnce(result);
  await expect(joinPreparedCall(request.id, MEDIA_OFF)).resolves.toBe(false);
  await expect(request.result).resolves.toBe(result);
  expect(observer).toHaveBeenLastCalledWith(null);
});

it('settles preparation on an initiation exception and propagates the failure to its join handler', async () => {
  observe();
  const request = openPreparation();
  const error = new Error('initiation failed');
  mockInitiateCall.mockRejectedValueOnce(error);
  await expect(joinPreparedCall(request.id, MEDIA_OFF)).rejects.toBe(error);
  await expect(request.result).resolves.toBe('failed');
  expect(observer).toHaveBeenLastCalledWith(null);
});

it('isolates observer exceptions and unsubscribes observers cleanly', async () => {
  const throwingObserver = jest.fn<void, [CallPreparation | null]>();
  unsubscribers.push(subscribeCallPreparation(throwingObserver));
  throwingObserver.mockImplementation(() => {throw new Error('view failed');});
  observe();
  const request = openPreparation();
  await expect(joinPreparedCall(request.id, MEDIA_OFF)).resolves.toBe(true);
  await expect(request.result).resolves.toBe('started');
  expect(observer).toHaveBeenLastCalledWith(null);
  const unsubscribe = unsubscribers.pop();
  unsubscribe?.();
  observer.mockClear();
  const pendingResult = prepareOutgoingCall('peer', 'Peer');
  expect(observer).not.toHaveBeenCalled();
  cancelCallPreparation();
  await expect(pendingResult).resolves.toBe('cancelled');
});
