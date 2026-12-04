import { Buffer } from 'buffer';
import type { AppConfig } from '../config';

export const OPENFLUX_PROFILE_SLOTS = [
  { id: 'legacy', label: 'Ранее импортированный' },
  { id: 'boards', label: 'Доски' },
  { id: 'max', label: 'MAX — шлюз' },
] as const;
export type OpenFluxProfileSlot = typeof OPENFLUX_PROFILE_SLOTS[number]['id'];
type Settings = AppConfig['openflux'];

export function reserveProfiles(settings: Settings): Partial<Record<OpenFluxProfileSlot, string>> {
  const text = (value: unknown) => typeof value === 'string' ? value : undefined;
  return { legacy: text(settings?.profileJSON), boards: text(settings?.additionalProfiles?.boards), max: text(settings?.additionalProfiles?.max) };
}

export function selectedOpenFluxProfile(settings: Settings): string {
  const slot = settings?.selectedProfile ?? 'legacy';
  if (!OPENFLUX_PROFILE_SLOTS.some((item) => item.id === slot)) return '';
  const value = reserveProfiles(settings)[slot];
  return typeof value === 'string' ? value.trim() : '';
}

export function withOpenFluxProfile(settings: NonNullable<Settings>, slot: OpenFluxProfileSlot, value: string): NonNullable<Settings> {
  const profile = value.trim();
  if (!OPENFLUX_PROFILE_SLOTS.some((item) => item.id === slot) || !profile ||
      Buffer.byteLength(profile, 'utf8') > 256 * 1024 || !(profile.startsWith('openflux://') || profile.startsWith('{'))) {
    throw new Error('Вставьте корректную ссылку openflux:// или JSON-профиль выходной ноды');
  }
  return slot === 'legacy'
    ? { ...settings, selectedProfile: slot, profileJSON: profile }
    : { ...settings, selectedProfile: slot, additionalProfiles: { ...settings.additionalProfiles, [slot]: profile } };
}
