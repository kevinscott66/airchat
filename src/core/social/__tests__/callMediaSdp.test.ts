import { associateLocalCallSdp } from '../callMediaSdp';

const anchor = '12345678-fixture-anchor';
const generated = (audio = '-', video = '-'): string => [
  'v=0', 'o=- 123 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'a=group:BUNDLE 0 1', `a=msid-semantic: WMS${[...new Set([audio, video].filter(id => id !== '-'))].map(id => ' ' + id).join('')}`,
  ...(['audio', 'video'] as const).flatMap((kind, index) => [
    `m=${kind} 9 UDP/TLS/RTP/SAVPF ${index ? 96 : 111}`, 'c=IN IP4 0.0.0.0',
    `a=mid:${index}`, 'a=ice-ufrag:fixture', 'a=ice-pwd:fixture-password',
    'a=fingerprint:sha-256 fixture-fingerprint', 'a=setup:active', 'a=sendrecv',
    `a=msid:${index ? video : audio} track-${index}`, 'a=rtcp-mux',
    `a=rtpmap:${index ? '96 VP8/90000' : '111 opus/48000/2'}`,
    'a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid',
    `a=ssrc:${100 + index} msid:${index ? video : audio} track-${index}`,
  ]), '',
].join('\r\n');

it('preserves working bound initial-ON SDP byte for byte without requiring a new anchor', () => {
  const sdp = generated('existing-a', 'existing-v');
  expect(associateLocalCallSdp(sdp, undefined)).toBe(sdp);
});

it.each([['-', '-'], [anchor, '-']])('groups generated streamless sender metadata %s/%s without changing transport or codec bytes', (audio, video) => {
  const raw = generated(audio, video);
  const bound = associateLocalCallSdp(raw, anchor);
  expect(bound).toBe(generated(anchor, anchor));
  const protectedBytes = (sdp: string): string => sdp.split('\r\n').filter(line => !/^a=msid:|^a=msid-semantic:|^a=ssrc:\d+ msid:/.test(line)).join('\r\n');
  expect(protectedBytes(bound)).toBe(protectedBytes(raw));
  expect(associateLocalCallSdp(bound, anchor)).toBe(bound);
});

it('preserves rejected/receive-only sections and their streamless metadata', () => {
  const raw = generated().replace('m=video 9', 'm=video 0');
  const result = associateLocalCallSdp(raw, anchor);
  expect(result).toContain('a=msid:- track-1');
  expect(result).toContain(`a=msid:${anchor} track-0`);
  expect(associateLocalCallSdp(generated().replaceAll('a=sendrecv', 'a=recvonly'), anchor))
    .toBe(generated().replaceAll('a=sendrecv', 'a=recvonly'));
});

it('preserves an existing wildcard WMS declaration while associating streamless senders', () => {
  const raw = generated().replace('a=msid-semantic: WMS\r\n', 'a=msid-semantic: WMS *\r\n');
  expect(associateLocalCallSdp(raw, anchor)).toBe(generated(anchor, anchor).replace(`a=msid-semantic: WMS ${anchor}`, 'a=msid-semantic: WMS *'));
});

it.each([
  generated().replace('a=msid-semantic: WMS\r\n', ''),
  generated().replace('a=msid-semantic: WMS\r\n', 'a=msid-semantic: WMS other-stream\r\n'),
  generated().replace('a=msid-semantic: WMS\r\n', 'a=msid-semantic: WMS\r\na=msid-semantic: WMS\r\n'),
  generated().replace('a=msid:- track-0\r\n', ''),
  generated().replace('a=msid:- track-0', 'a=msid:-'),
  generated().replace('a=msid:- track-0', 'a=msid:other-stream track-0'),
  generated().replace('a=ssrc:100 msid:-', 'a=ssrc:100 msid:other-stream'),
])('fails safely for unproven generated associations without inventing track IDs', raw => {
  expect(() => associateLocalCallSdp(raw, anchor)).toThrow('call_media_sdp_association_unsupported');
});

it('never accepts SDP line injection through an invalid anchor token', () => {
  expect(() => associateLocalCallSdp(generated(), 'fixture\r\na=inactive')).toThrow();
});
