/**
 * Associate only our generated streamless sender metadata with the call's
 * stable empty stream. Native localDescription stays exactly as generated;
 * the associated copy is signed and sent to receivers that require streams[0].
 */
export function associateLocalCallSdp(sdp: string, streamId: string | undefined): string {
  const lines = sdp.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const sections: string[][] = [[]];
  for (const line of lines) {
    if (line.startsWith('m=')) sections.push([]);
    sections[sections.length - 1].push(line);
  }
  const activeSenders = sections.slice(1).filter(section => {
    if (!/^m=(audio|video) (?!0(?:\s|$))/.test(section[0])) return false;
    const direction = section.find(line => /^a=(sendrecv|sendonly|recvonly|inactive)(?:\r?\n)?$/.test(line));
    return !direction || /^a=(sendrecv|sendonly)/.test(direction);
  });
  const streamless = activeSenders.filter(section => section.some(line => /^a=msid:-(?:\s|$)/.test(line)));
  // Bound initial-ON descriptions are the existing working path, byte for byte.
  if (!streamless.length) {
    if (activeSenders.some(section => !section.some(line => line.startsWith('a=msid:')))) {
      throw new Error('call_media_sdp_association_unsupported');
    }
    return sdp;
  }
  if (!streamId || !/^[A-Za-z0-9._~-]+$/.test(streamId)) throw new Error('call_media_sdp_association_unsupported');
  // Observed libwebrtc M124 OFF answers declare an empty WMS; mixed ON/OFF
  // answers already declare our anchor. Accept only those shapes or WMS *.
  const semantics = sections[0].filter(line => line.startsWith('a=msid-semantic:'));
  const semantic = semantics[0]?.match(/^(a=msid-semantic:[ \t]*WMS)([^\r\n]*)(\r?\n)?$/);
  const declared = semantic?.[2].trim();
  if (semantics.length !== 1 || !semantic || !['', '*', streamId].includes(declared ?? '')) {
    throw new Error('call_media_sdp_association_unsupported');
  }
  for (const section of activeSenders) {
    const msids = section.filter(line => line.startsWith('a=msid:'));
    if (msids.length !== 1 || !/^a=msid:(?:-|[A-Za-z0-9._~-]+) [^\s]+(?:\r?\n)?$/.test(msids[0])) {
      throw new Error('call_media_sdp_association_unsupported');
    }
    const association = msids[0].slice(7).split(' ')[0];
    if (association !== '-' && association !== streamId) throw new Error('call_media_sdp_association_unsupported');
    for (const line of section) {
      const sourceAssociation = /^a=ssrc:\d+ msid:([^ ]+) /.exec(line)?.[1];
      if (sourceAssociation && sourceAssociation !== '-' && sourceAssociation !== streamId) {
        throw new Error('call_media_sdp_association_unsupported');
      }
    }
  }
  if (declared === '') {
    sections[0] = sections[0].map(line => line === semantics[0] ? `${semantic[1]} ${streamId}${semantic[3] ?? ''}` : line);
  }
  return sections.flatMap(section => streamless.includes(section) ? section.map(line =>
    line.replace(/^(a=msid:)-(?= )/, (_, prefix: string) => prefix + streamId)
      .replace(/^(a=ssrc:\d+ msid:)-(?= )/, (_, prefix: string) => prefix + streamId)) : section).join('');
}
