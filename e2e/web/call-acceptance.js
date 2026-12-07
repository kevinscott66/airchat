'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {sleep} = require('./run');

// Test-only observation of browser APIs, installed before an isolated loopback
// page loads. No production module exports, storage, SDP, keys or grants change.
function instrumentCalls(hostOnly = true) {
  if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return;
  if (window.__airchatCallEvidence) return;
  const evidence = {pcs: [], captures: [], held: null, holdNextCapture: false};
  Object.defineProperty(window, '__airchatCallEvidence', {value: evidence});
  const PeerConnection = window.RTCPeerConnection;
  Object.defineProperty(evidence, 'createProbe', {value: () => new PeerConnection({iceServers: []})});
  window.RTCPeerConnection = new Proxy(PeerConnection, {
    construct(Target, args) {
      // These peers share this machine. Host candidates suffice; forbid test
      // STUN/TURN from bypassing the harness's external HTTP request denial.
      const pc = new Target(hostOnly ? {...args[0], iceServers: []} : args[0]);
      evidence.pcs.push(pc);
      return pc;
    },
  });
  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const record = {audio: !!constraints.audio, video: !!constraints.video, stream: null};
    evidence.captures.push(record);
    const stream = await capture(constraints);
    record.stream = stream;
    if (evidence.holdNextCapture) {
      evidence.holdNextCapture = false;
      await new Promise(resolve => {evidence.held = {stream, release: resolve};});
      evidence.held = null;
    }
    return stream;
  };
}

const instrumentationSource = `(${instrumentCalls.toString()})()`;
function candidateClasses(sdp) {
  const addressClasses = {mdns: 0, loopback: 0, private: 0, public: 0};
  const protocols = {udp: 0, tcp: 0, other: 0};
  for (const line of sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:'))) {
    const parts = line.split(' ');
    const address = parts[4]?.toLowerCase() ?? '';
    const protocol = parts[2]?.toLowerCase();
    protocols[protocol === 'udp' || protocol === 'tcp' ? protocol : 'other']++;
    if (address.endsWith('.local')) addressClasses.mdns++;
    else if (address === '::1' || /^127\./.test(address)) addressClasses.loopback++;
    else if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) || /^(fc|fd|fe[89ab])/i.test(address)) addressClasses.private++;
    else addressClasses.public++;
  }
  return {addressClasses, protocols};
}
const candidatePreflightExpression = `(async()=>{
  const pc=window.__airchatCallEvidence.createProbe();
  try{
    pc.addTransceiver('audio',{direction:'recvonly'});
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve=>{if(pc.iceGatheringState==='complete')return resolve();const timer=setTimeout(resolve,3000);pc.addEventListener('icegatheringstatechange',()=>{if(pc.iceGatheringState==='complete'){clearTimeout(timer);resolve();}})});
    return {gathering:pc.iceGatheringState,...(${candidateClasses.toString()})(pc.localDescription?.sdp??'')};
  }finally{pc.close();}
})()`;
const labelExpression = label => `Array.from(document.querySelectorAll('[aria-label]')).filter(e=>e.getAttribute('aria-label')===${JSON.stringify(label)}&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})).at(-1)`;
const hasLabel = label => `!!(${labelExpression(label)})`;
let clickSequence = 0;
const offDevices = `window.__airchatCallEvidence.captures.every(r=>!r.stream||r.stream.getTracks().every(t=>t.readyState==='ended'))`;
const snapshotExpression = `(async()=>{
  const e=window.__airchatCallEvidence;
  const candidateClasses=${candidateClasses.toString()};
  const stats=[];
  const transports=[];
  const describeSdp=description=>{
    if(!description)return null;
    const lines=description.sdp.split(/\\r?\\n/),media=[];
    for(const line of lines){if(line.startsWith('m=')){const [kind,port]=line.slice(2).split(' ');media.push({kind,rejected:port==='0',direction:null});}else if(/^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line)&&media.length)media.at(-1).direction=line.slice(2);}
    const candidates={host:0,srflx:0,relay:0,prflx:0,other:0};
    for(const line of lines.filter(l=>l.startsWith('a=candidate:'))){const kind=line.match(/ typ (host|srflx|relay|prflx)(?: |$)/)?.[1]||'other';candidates[kind]++;}
    return {type:description.type,media,candidates,...candidateClasses(description.sdp),iceCredentials:lines.some(l=>l.startsWith('a=ice-ufrag:')),fingerprint:lines.some(l=>l.startsWith('a=fingerprint:'))};
  };
  for(const pc of e.pcs){
    if(pc.signalingState==='closed')continue;
    for(const s of (await pc.getStats()).values()){
      if(s.type==='inbound-rtp'||s.type==='outbound-rtp')stats.push({type:s.type,kind:s.kind||s.mediaType,packets:s.packetsReceived??s.packetsSent??0,bytes:s.bytesReceived??s.bytesSent??0,frames:s.framesDecoded??s.framesEncoded??0});
      if(s.type==='transport')transports.push({type:s.type,dtlsState:s.dtlsState,iceState:s.iceState});
      if(s.type==='candidate-pair')transports.push({type:s.type,state:s.state,nominated:s.nominated??false});
    }
  }
  return {captures:e.captures.map(r=>({audio:r.audio,video:r.video,tracks:r.stream?.getTracks().map(t=>({kind:t.kind,enabled:t.enabled,state:t.readyState}))??[]})),connections:e.pcs.map(pc=>({state:pc.connectionState,signaling:pc.signalingState,ice:pc.iceConnectionState,gathering:pc.iceGatheringState,local:describeSdp(pc.localDescription),remote:describeSdp(pc.remoteDescription),senders:pc.signalingState==='closed'?[]:pc.getSenders().map(s=>({kind:s.track?.kind??null,enabled:s.track?.enabled??false}))})),stats,transports,media:Array.from(document.querySelectorAll('video,audio')).filter(v=>v.srcObject).map(v=>({label:v.getAttribute('aria-label'),muted:v.muted,paused:v.paused,ready:v.readyState,width:v.videoWidth??0,height:v.videoHeight??0,time:v.currentTime,tracks:v.srcObject.getTracks().map(t=>({kind:t.kind,state:t.readyState,enabled:t.enabled}))}))};
})()`;

async function clickLabel(client, label) {
  const hit = `(()=>{const e=(${labelExpression(label)});if(!e||e.disabled||e.getAttribute('aria-disabled')==='true')return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,top=document.elementFromPoint(x,y);return top&&(top===e||e.contains(top))?{x,y}:null})()`;
  await client.wait(hit);
  await client.wait(`(async()=>{const e=(${labelExpression(label)});if(!e)return false;const before=e.getBoundingClientRect();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const after=e.getBoundingClientRect();return ['x','y','width','height'].every(k=>Math.abs(before[k]-after[k])<0.25)})()`);
  const point = await client.evaluate(hit);
  const trace = `(()=>{
    const e=(${labelExpression(label)}),events=[];
    const types=['pointerdown','pointerup','pointercancel','mousedown','mouseup','click'];
    const listener=event=>events.push({type:event.type,trusted:event.isTrusted,prevented:event.defaultPrevented,targetInside:e?.contains(event.target)??false});
    types.forEach(type=>document.addEventListener(type,listener,true));
    const describe=()=>{if(!e)return null;const r=e.getBoundingClientRect(),s=getComputedStyle(e);return {tag:e.tagName,role:e.getAttribute('role'),checked:e.getAttribute('aria-checked'),disabled:e.getAttribute('aria-disabled'),rect:{x:r.x,y:r.y,width:r.width,height:r.height},transform:s.transform,hitStack:document.elementsFromPoint(${point.x},${point.y}).slice(0,6).map(n=>({tag:n.tagName,role:n.getAttribute('role'),target:n===e,inside:e.contains(n)}))}};
    const before=describe(),capturesBefore=window.__airchatCallEvidence.captures.length;
    window.__airchatCallClickTrace=()=>{types.forEach(type=>document.removeEventListener(type,listener,true));return {before,after:describe(),events,capturesBefore,capturesAfter:window.__airchatCallEvidence.captures.length}};
  })()`;
  await client.evaluate(trace);
  await client.send('Input.dispatchMouseEvent', {type: 'mouseMoved', buttons: 0, ...point});
  await client.send('Input.dispatchMouseEvent', {type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point});
  await sleep(50);
  await client.send('Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...point});
  const state = await client.evaluate(`window.__airchatCallClickTrace()`);
  const directory = process.env.AIRCHAT_E2E_CALL_EVIDENCE;
  if (directory) fs.writeFileSync(path.join(directory, `click-${String(++clickSequence).padStart(3, '0')}.json`), JSON.stringify({label, point, ...state}, null, 2), {mode: 0o600});
}

async function assertPrejoinOff(client, video) {
  await client.wait(hasLabel('Микрофон'));
  if (!await client.evaluate(`(${labelExpression('Микрофон')}).getAttribute('aria-checked')==='false'`)) throw Error('Prejoin microphone did not default OFF');
  if (video && !await client.evaluate(`(${labelExpression('Камера')}).getAttribute('aria-checked')==='false'`)) throw Error('Prejoin camera did not default OFF');
}

async function resumeIfBlocked(client) {
  if (await client.evaluate(hasLabel('Включить звук собеседника'))) await clickLabel(client, 'Включить звук собеседника');
}

function packetTotal(snapshot, type, kind) {
  return snapshot.stats.filter(row => row.type === type && row.kind === kind).reduce((sum, row) => sum + row.packets, 0);
}
async function assertRtpIncreasing(alice, bob, kind) {
  const before = await Promise.all([alice.evaluate(snapshotExpression), bob.evaluate(snapshotExpression)]);
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(250);
    const after = await Promise.all([alice.evaluate(snapshotExpression), bob.evaluate(snapshotExpression)]);
    if (after.every((state, index) => ['inbound-rtp', 'outbound-rtp'].every(type => packetTotal(state, type, kind) > packetTotal(before[index], type, kind)))) return after;
  }
  throw Error(`Both peers did not show increasing inbound/outbound ${kind} RTP packets`);
}

async function assertOneWayRtp(sender, receiver, kind) {
  const before = await Promise.all([sender.evaluate(snapshotExpression), receiver.evaluate(snapshotExpression)]);
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(250);
    const after = await Promise.all([sender.evaluate(snapshotExpression), receiver.evaluate(snapshotExpression)]);
    if (packetTotal(after[0], 'outbound-rtp', kind) > packetTotal(before[0], 'outbound-rtp', kind) &&
      packetTotal(after[1], 'inbound-rtp', kind) > packetTotal(before[1], 'inbound-rtp', kind)) return;
  }
  throw Error(`Receiving ${kind} RTP did not continue with receiver microphone OFF`);
}

async function assertAudioPlaying(client, video) {
  await resumeIfBlocked(client);
  const label = video ? 'Видео собеседника' : 'Звук собеседника';
  await client.wait(`(()=>{const e=document.querySelector('video[aria-label=${JSON.stringify(label)}]');return !!e?.srcObject&&!e.muted&&!e.paused&&e.readyState>=2&&e.srcObject.getAudioTracks().some(t=>t.readyState==='live')})()`);
}

async function assertChangingVideo(client) {
  await client.wait(`(()=>{const e=document.querySelector('video[aria-label="Видео собеседника"]');return !!e?.srcObject&&!e.paused&&e.videoWidth>0&&e.videoHeight>0})()`);
  const pixels = `(()=>{const e=document.querySelector('video[aria-label="Видео собеседника"]');const c=document.createElement('canvas');c.width=32;c.height=24;const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(e,0,0,32,24);const d=ctx.getImageData(0,0,32,24).data;let hash=0,total=0;for(let i=0;i<d.length;i+=4){hash=(Math.imul(hash,31)+d[i]+d[i+1]*3+d[i+2]*7)|0;total+=d[i]+d[i+1]+d[i+2];}return {hash,total,width:e.videoWidth,height:e.videoHeight}})()`;
  const first = await client.evaluate(pixels);
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(250);
    const next = await client.evaluate(pixels);
    if (first.total > 0 && next.total > 0 && first.hash !== next.hash) return {width: next.width, height: next.height, changing: true};
  }
  throw Error('Remote video pixels stayed black or did not change');
}

async function hangup(alice, bob) {
  await clickLabel(alice, 'Отклонить');
  await Promise.all([alice.wait(offDevices), bob.wait(offDevices)]);
  await sleep(2800);
  for (const client of [alice, bob]) {
    if (await client.evaluate(hasLabel('Закрыть'))) await clickLabel(client, 'Закрыть');
    await client.wait(`!(${hasLabel('Включить микрофон')})&&!(${hasLabel('Выключить микрофон')})`);
  }
}

async function prepareAndJoin(alice, bob, video) {
  const before = await Promise.all([alice.evaluate(snapshotExpression), bob.evaluate(snapshotExpression)]);
  await clickLabel(alice, video ? 'Видеозвонок' : 'Позвонить');
  await assertPrejoinOff(alice, video);
  const prepared = await alice.evaluate(snapshotExpression);
  if (prepared.captures.length !== before[0].captures.length || prepared.connections.length !== before[0].connections.length) throw Error('Outgoing preparation touched devices or created a peer connection before join');
  await clickLabel(alice, 'Позвонить');
  await assertPrejoinOff(bob, video);
  if ((await bob.evaluate(snapshotExpression)).captures.length !== before[1].captures.length) throw Error('Incoming ringing captured devices before consent');
  await clickLabel(bob, 'Присоединиться');
  for (const client of [alice, bob]) {
    await client.wait(hasLabel('Включить микрофон'));
    if (video) await client.wait(hasLabel('Включить камеру'));
    await client.wait(`window.__airchatCallEvidence.pcs.some(pc=>pc.signalingState==='stable'&&pc.getTransceivers().some(t=>t.receiver.track.kind==='audio'))`);
  }
  const joined = await Promise.all([alice.evaluate(snapshotExpression), bob.evaluate(snapshotExpression)]);
  if (!joined.every((state, index) => state.captures.length === before[index].captures.length)) throw Error('Joining OFF/OFF acquired devices');
}

async function callAcceptance(alice, bob) {
  const directory = process.env.AIRCHAT_E2E_CALL_EVIDENCE;
  if (!directory) throw Error('AIRCHAT_E2E_CALL_EVIDENCE must name a task-specific evidence directory');
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const results = [];
  async function record(name, details = {}) {
    results.push({name, ...details});
    fs.writeFileSync(path.join(directory, 'call-results.json'), JSON.stringify(results, null, 2), {mode: 0o600});
    console.log(`PASS: ${name}`);
  }
  async function capturePrejoinViewports(client) {
    for (const [name, width, height] of [['phone', 390, 640], ['desktop', 1280, 900], ['low-landscape', 700, 400]]) {
      await client.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
      await sleep(250);
      const screenshot = await client.send('Page.captureScreenshot', {format: 'png'});
      fs.writeFileSync(path.join(directory, `prejoin-${name}.png`), Buffer.from(screenshot.data, 'base64'), {mode: 0o600});
    }
    await client.send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: false});
    await client.wait('innerWidth===390&&innerHeight===844');
    await client.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
  }
  try {
    for (const client of [alice, bob]) {
      if (!await client.evaluate(`!!window.__airchatCallEvidence&&['127.0.0.1','localhost'].includes(location.hostname)`)) throw Error('Call instrumentation requires loopback fixture');
    }
    // Explicit preview toggles are local-only and closing releases every track.
    const baseline = await alice.evaluate(snapshotExpression);
    await clickLabel(alice, 'Видеозвонок');
    await assertPrejoinOff(alice, true);
    await capturePrejoinViewports(alice);
    if ((await alice.evaluate(snapshotExpression)).captures.length !== baseline.captures.length) throw Error('Prejoin default accessed hardware');
    await clickLabel(alice, 'Камера');
    await alice.wait(`(${labelExpression('Камера')})?.getAttribute('aria-checked')==='true'`);
    const cameras = await alice.evaluate(`navigator.mediaDevices.enumerateDevices().then(ds=>ds.filter(d=>d.kind==='videoinput').length)`);
    if (cameras !== 1) throw Error('This scenario expects exactly one fake physical camera');
    if (await alice.evaluate(hasLabel('Сменить камеру'))) throw Error('Flip offered with one camera in preview');
    await clickLabel(alice, 'Отмена');
    await alice.wait(offDevices);
    if ((await alice.evaluate(snapshotExpression)).connections.length !== baseline.connections.length) throw Error('Preview created a peer connection');
    await record('prejoin defaults OFF, explicit local preview, cancel releases capture, one-camera flip hidden');

    await prepareAndJoin(alice, bob, false);
    await clickLabel(alice, 'Включить микрофон');
    await alice.wait(hasLabel('Выключить микрофон'));
    await assertOneWayRtp(alice, bob, 'audio');
    await assertAudioPlaying(bob, false);
    if (!await bob.evaluate(`window.__airchatCallEvidence.captures.every(r=>!r.audio)`)) throw Error('Receiver captured microphone before explicit enable');
    await record('receiver plays incoming audio with its microphone never enabled');
    await clickLabel(bob, 'Включить микрофон');
    for (const client of [alice, bob]) await client.wait(hasLabel('Выключить микрофон'));
    const audio = await assertRtpIncreasing(alice, bob, 'audio');
    for (const client of [alice, bob]) await assertAudioPlaying(client, false);
    await record('voice-only call has two-way increasing audio RTP and active unmuted playback sinks', {peers: audio.map(state => ({inbound: packetTotal(state, 'inbound-rtp', 'audio'), outbound: packetTotal(state, 'outbound-rtp', 'audio')}))});
    await clickLabel(bob, 'Выключить микрофон');
    await bob.wait(hasLabel('Включить микрофон'));
    await assertOneWayRtp(alice, bob, 'audio');
    await assertAudioPlaying(bob, false);
    await record('receiver microphone OFF preserves increasing inbound audio and playback');
    await hangup(alice, bob);
    await record('voice hangup releases all owned capture tracks at both peers');

    await prepareAndJoin(bob, alice, true);
    for (const client of [alice, bob]) {
      await clickLabel(client, 'Включить микрофон');
      await client.wait(hasLabel('Выключить микрофон'));
      await clickLabel(client, 'Включить камеру');
      await client.wait(hasLabel('Выключить камеру'));
      if (await client.evaluate(hasLabel('Сменить камеру'))) throw Error('Flip offered with one camera during call');
    }
    await assertRtpIncreasing(alice, bob, 'audio');
    await assertRtpIncreasing(alice, bob, 'video');
    for (const client of [alice, bob]) await assertAudioPlaying(client, true);
    const frames = await Promise.all([assertChangingVideo(alice), assertChangingVideo(bob)]);
    await record('video call has two-way RTP, unmuted remote audio, changing nonblack decoded frames', {frames});

    await clickLabel(alice, 'Выключить камеру');
    await alice.wait(hasLabel('Включить камеру'));
    await alice.wait(`window.__airchatCallEvidence.captures.filter(r=>r.video).every(r=>!r.stream||r.stream.getVideoTracks().every(t=>t.readyState==='ended'))`);
    await alice.evaluate(`window.__airchatCallEvidence.holdNextCapture=true`);
    await clickLabel(alice, 'Включить камеру');
    await alice.wait(`!!window.__airchatCallEvidence.held`);
    await clickLabel(alice, 'Отменить включение камеры');
    await alice.evaluate(`window.__airchatCallEvidence.held.release()`);
    await alice.wait(hasLabel('Включить камеру'));
    await alice.wait(`window.__airchatCallEvidence.captures.filter(r=>r.video).every(r=>!r.stream||r.stream.getVideoTracks().every(t=>t.readyState==='ended'))`);
    await clickLabel(alice, 'Включить камеру');
    await alice.wait(hasLabel('Выключить камеру'));
    await assertChangingVideo(bob);
    await record('camera OFF, cancellation of pending enable and subsequent ON preserve working remote video');
    await hangup(alice, bob);
    await record('video hangup releases all owned capture tracks at both peers');
  } catch (error) {
    for (const [name, client] of [['alice', alice], ['bob', bob]]) {
      try {
        const snapshot = await client.evaluate(snapshotExpression);
        fs.writeFileSync(path.join(directory, `${name}-failure.json`), JSON.stringify(snapshot, null, 2), {mode: 0o600});
      } catch { /* a missing preload must not suppress the UI screenshot */ }
      try {
        const screenshot = await client.send('Page.captureScreenshot', {format: 'png'});
        fs.writeFileSync(path.join(directory, `${name}-failure.png`), Buffer.from(screenshot.data, 'base64'), {mode: 0o600});
      } catch { /* preserve the original bounded failure */ }
    }
    throw error;
  }
}

module.exports = callAcceptance;
module.exports.instrumentationSource = instrumentationSource;
module.exports.candidatePreflightExpression = candidatePreflightExpression;
module.exports.networkInstrumentationSource = `(${instrumentCalls.toString()})(false)`;
module.exports.snapshotExpression = snapshotExpression;
module.exports.clickLabel = clickLabel;
