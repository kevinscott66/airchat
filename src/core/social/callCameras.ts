export type CallVideoInput = { deviceId: string; label: string; facing?: 'front' | 'environment' };
type EnumeratedInput = { kind: string; deviceId: string; label?: string; facing?: string };
export const nativeCameraDirections = (platform: string): boolean => platform === 'ios' || platform === 'android';

/** Native lens/virtual-camera variants are one user-facing direction. Browser
 * devices remain individually selectable, including multiple desktop webcams. */
export function callVideoInputs(devices: EnumeratedInput[], native: boolean): CallVideoInput[] {
  const inputs = devices.filter((device, index) => device.kind === 'videoinput' && !!device.deviceId &&
    devices.findIndex(other => other.kind === 'videoinput' && other.deviceId === device.deviceId) === index)
    .map(({deviceId, label, facing}) => ({deviceId, label: label ?? '',
      ...(facing === 'front' || facing === 'environment' ? {facing} : {})})) as CallVideoInput[];
  if (!native || !inputs.some(input => input.facing)) return inputs;
  return (['front', 'environment'] as const).flatMap(facing => inputs.find(input => input.facing === facing) ?? []);
}

export function nextCallCamera(inputs: CallVideoInput[], deviceId?: string, facingMode?: string): CallVideoInput | undefined {
  const facing = facingMode === 'user' ? 'front' : facingMode === 'environment' ? 'environment' : undefined;
  const index = facing && inputs.some(input => input.facing)
    ? inputs.findIndex(input => input.facing === facing) : inputs.findIndex(input => input.deviceId === deviceId);
  return inputs.length > 1 ? inputs[(index + 1) % inputs.length] : undefined;
}

export function cameraFacing(input: CallVideoInput): 'user' | 'environment' | undefined {
  return input.facing === 'front' ? 'user' : input.facing;
}

/** RN124 facing-only chooses its default physical camera. On iOS its M124
 * capturer's default discovery list contains only BuiltInWideAngleCamera. */
export function cameraSwitchConstraints(input: CallVideoInput, native: boolean, settings?: MediaTrackSettings): MediaTrackConstraints {
  const facingMode = native ? cameraFacing(input) : undefined;
  if (!facingMode) return {deviceId: input.deviceId};
  return {facingMode, ...Object.fromEntries((['width', 'height', 'frameRate'] as const)
    .filter(key => Number.isFinite(settings?.[key]) && Number(settings?.[key]) > 0)
    .map(key => [key, settings![key]]))};
}
