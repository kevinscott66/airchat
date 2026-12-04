import type { AppConfig } from '../../config';
import { reserveProfiles, selectedOpenFluxProfile, withOpenFluxProfile } from '../openFluxProfiles';

const legacy = '{"transports":[{"type":"boards","url":"https://example.test/owned"}]}';
const gateway = '{"transports":[{"type":"direct","dial":"192.168.2.1:19092"}]}';
const original: NonNullable<AppConfig['openflux']> = {
  enabled: false, autoStart: false, transport: 'yandex', profileJSON: legacy,
  docUrl: 'https://disk.yandex.ru/i/owned-fixture', localSocksPort: 0, dns: '1.1.1.1:53',
};

test('old records retain the original profile and channel settings', () => {
  expect(selectedOpenFluxProfile(original)).toBe(legacy);
  const next = withOpenFluxProfile(original, 'max', gateway);
  expect(original.additionalProfiles).toBeUndefined();
  expect(next).toMatchObject({ ...original, selectedProfile: 'max', additionalProfiles: { max: gateway } });
  expect(selectedOpenFluxProfile(next)).toBe(gateway);
  expect(reserveProfiles(next).legacy).toBe(legacy);
  const boards = withOpenFluxProfile(next, 'boards', legacy);
  expect(boards.additionalProfiles?.max).toBe(gateway);
});

test('a missing or unknown selected slot never uses the previous profile', () => {
  expect(selectedOpenFluxProfile({ ...original, selectedProfile: 'max' })).toBe('');
  expect(selectedOpenFluxProfile({ ...original, selectedProfile: 'unknown' } as never)).toBe('');
  expect(selectedOpenFluxProfile({ ...original, selectedProfile: 'max', additionalProfiles: { max: {} } } as never)).toBe('');
  expect(selectedOpenFluxProfile(undefined)).toBe('');
});

test('invalid input and UTF8 overflow preserve the old record', () => {
  expect(() => withOpenFluxProfile(original, 'max', '{' + 'я'.repeat(140000))).toThrow();
  expect(() => withOpenFluxProfile(original, 'max', '')).toThrow();
  expect(() => withOpenFluxProfile(original, '__proto__' as never, gateway)).toThrow();
  expect(original).toMatchObject({ profileJSON: legacy, transport: 'yandex', enabled: false });
});
