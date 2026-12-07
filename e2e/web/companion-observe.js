#!/usr/bin/env node
'use strict';

// Read-only observation of the exact owned companion. No UI/SDP/config mutation.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns').promises;
const {connect} = require('./run');

async function main() {
  const directory = path.resolve(process.argv[2] || '');
  const name = process.argv[3];
  if (!process.argv[2] || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(name || '')) throw Error('Invalid observation arguments');
  const owner = JSON.parse(fs.readFileSync(path.join(directory, 'resources.json'), 'utf8'));
  const marker = JSON.parse(fs.readFileSync(path.join(owner.profile, '.airchat-e2e-owner.json'), 'utf8'));
  if (owner.state !== 'ready' || marker.pid !== owner.ownerPid) throw Error('Companion ownership mismatch');
  process.kill(owner.chromePid, 0);
  const [port, endpoint] = fs.readFileSync(path.join(owner.profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  if (!/^\d+$/.test(port) || !/^\/devtools\/browser\/[a-z0-9-]+$/i.test(endpoint)) throw Error('Invalid owned browser handle');
  const cdp = await connect(`ws://127.0.0.1:${port}${endpoint}`);
  try {
    const {targetInfos} = await cdp.send('Target.getTargets');
    const target = targetInfos.find(target => target.type === 'page' && target.url.startsWith(`${owner.origin}/`));
    if (!target) throw Error('Owned companion target absent');
    const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: target.targetId, flatten: true});
    const result = await cdp.send('Runtime.evaluate', {returnByValue: true, awaitPromise: true, expression: `(async()=>{
      const pc=window.__airchatCallEvidence.pcs.at(-1);
      if(!pc)return {absent:true};
      const addresses=description=>(description?.sdp??'').split(/\\r?\\n/).filter(l=>l.startsWith('a=candidate:')).map(l=>l.split(' ')[4]);
      const msid=description=>{const sessionLines=(description?.sdp??'').split(/\\r?\\n/);const wms=sessionLines.filter(line=>line.startsWith('a=msid-semantic:'));const sections=(description?.sdp??'').split(/\\r?\\nm=/).slice(1);return {type:description?.type??null,wmsWildcard:wms.some(line=>/^a=msid-semantic:\\s*WMS \\*(?:\\s|$)/.test(line)),wmsAttributeCount:wms.length,wmsEmpty:wms.some(line=>/^a=msid-semantic:\\s*WMS\\s*$/.test(line)),wmsUnboundTokenCount:wms.flatMap(line=>line.trim().split(/\\s+/).slice(2)).filter(token=>token==='-').length,wmsBoundTokenCount:wms.flatMap(line=>line.trim().split(/\\s+/).slice(2)).filter(token=>token&&token!=='-'&&token!=='*').length,media:sections.map(section=>{const lines=section.split(/\\r?\\n/);const attributes=lines.filter(line=>line.startsWith('a=msid:')).map(line=>line.slice(7).split(' ')[0]);return {kind:lines[0].split(' ')[0],msidCount:attributes.length,boundMsidCount:attributes.filter(id=>id&&id!=='-').length,streamlessMsidCount:attributes.filter(id=>id==='-').length,uniqueBoundStreamCount:new Set(attributes.filter(id=>id&&id!=='-')).size};})};};
      if(${process.argv.includes('--msid-only')})return {msid:{local:msid(pc.localDescription),remote:msid(pc.remoteDescription)}};
      const audio=[];
      try{for(const s of (await pc.getStats()).values())if((s.kind||s.mediaType)==='audio'&&['inbound-rtp','outbound-rtp','media-source'].includes(s.type))audio.push({type:s.type,packets:s.packetsReceived??s.packetsSent??null,bytes:s.bytesReceived??s.bytesSent??null,audioLevel:s.audioLevel??null,totalAudioEnergy:s.totalAudioEnergy??null,totalSamplesDuration:s.totalSamplesDuration??null});}catch{}
      return {local:addresses(pc.localDescription),remote:addresses(pc.remoteDescription),msid:{local:msid(pc.localDescription),remote:msid(pc.remoteDescription)},state:pc.connectionState,ice:pc.iceConnectionState,gathering:pc.iceGatheringState,audio};
    })()`}, sessionId);
    if (result.exceptionDetails) throw Error('Observation unavailable');
    const value = result.result.value;
    if (value.absent) throw Error('No observed call');
    if(process.argv.includes('--msid-only')){fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(value.msid,null,2),{mode:0o600});console.log(JSON.stringify(value.msid));return;}
    const classify = address => address.endsWith('.local') ? 'mdns' : address === '::1' || /^127\./.test(address) ? 'loopback' : /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) || /^(fc|fd|fe[89ab])/i.test(address) ? 'private' : 'public';
    const counts = addresses => addresses.reduce((total, address) => {total[classify(address)]++;return total;}, {mdns:0,loopback:0,private:0,public:0});
    const interfaces = Object.values(os.networkInterfaces()).flat().filter(item => item && item.family === 'IPv4' && classify(item.address) === 'private');
    const ipv4 = value => /^\d+\.\d+\.\d+\.\d+$/.test(value) ? value.split('.').reduce((n, octet) => ((n << 8) | Number(octet)) >>> 0, 0) : null;
    const privateRemote = value.remote.filter(address => classify(address) === 'private' && ipv4(address) !== null);
    const mdns = [...new Set(value.local.filter(address => classify(address) === 'mdns'))];
    let resolved = 0, resolvedToOwnInterface = false;
    // A post-close lookup is not contemporaneous evidence of resolution
    // during the active call, regardless of the responder's name lifetime.
    for (const hostname of value.state === 'closed' ? [] : mdns) {
      let timer;
      try {
        const addresses = await Promise.race([dns.lookup(hostname, {all: true}), new Promise((_, reject) => {timer = setTimeout(() => reject(Error('bounded DNS timeout')), 1500);})]);
        if (addresses.length) resolved++;
        if (addresses.some(address => interfaces.some(item => item.address === address.address))) resolvedToOwnInterface = true;
      } catch { /* publish only the bounded resolution count, never names/errors */ }
      finally {clearTimeout(timer);}
    }
    const summary = {
      observedAt: new Date().toISOString(), state: value.state, ice: value.ice, gathering: value.gathering,
      candidateAddressClasses: {local: counts(value.local), remote: counts(value.remote)},
      browserPrivateInterfaceCount: interfaces.length,
      remotePrivateCandidateSharesBrowserSubnet: privateRemote.some(address => interfaces.some(item => ((ipv4(address) & ipv4(item.netmask)) >>> 0) === ((ipv4(item.address) & ipv4(item.netmask)) >>> 0))),
      mdnsNameCount: mdns.length, mdnsLookupSkippedClosed: value.state === 'closed',
      mdnsResolvedWithin1500ms: value.state === 'closed' ? null : resolved,
      mdnsResolvedToOwnPrivateInterface: value.state === 'closed' ? null : resolvedToOwnInterface,
      audio: value.audio,
      msid: value.msid,
    };
    fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(summary, null, 2), {mode:0o600});
    console.log(JSON.stringify(summary));
  } finally {cdp.close();}
}
main().then(()=>process.exit(0)).catch(()=>{console.error('Read-only companion observation failed');process.exit(1);});
