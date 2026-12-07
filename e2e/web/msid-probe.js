#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {serve, launchChrome, findChrome, connect, ownedTemporaryDirectory, trashOwnedTemporaryDirectory} = require('./run');

async function browserProbe() {
  let gumCalls = 0;
  navigator.mediaDevices.getUserMedia = async () => {gumCalls++; throw Error('Hardware capture forbidden');};
  navigator.mediaDevices.getDisplayMedia = async () => {gumCalls++; throw Error('Display capture forbidden');};
  const describe = sdp => sdp.split(/\r?\nm=/).slice(1).map(section => {
    const lines = section.split(/\r?\n/);
    const msids = lines.filter(line => line.startsWith('a=msid:')).map(line => line.slice(7).split(' ')[0]);
    return {kind: lines[0].split(' ')[0], msidCount: msids.length, bound: msids.filter(id => id && id !== '-').length, streamless: msids.filter(id => id === '-').length};
  });
  const stripAssociation = sdp => sdp.split(/\r?\n/).filter(line => !/^a=msid:|^a=msid-semantic:|^a=ssrc:\d+ msid:/.test(line)).join('\r\n');
  const bindAssociation = window.__associateLocalCallSdp;
  const audioContext = new AudioContext();
  const synthetic = [];
  const makeTracks = () => {
    const audio = audioContext.createMediaStreamDestination().stream.getAudioTracks()[0];
    const canvas = document.createElement('canvas');canvas.width = 16;canvas.height = 16;
    canvas.getContext('2d').fillRect(0, 0, 16, 16);
    const video = canvas.captureStream(1).getVideoTracks()[0];
    synthetic.push(audio, video);
    return new MediaStream([audio, video]);
  };
  const results = [];
  async function run(name, options) {
    // Relay-only without any server prevents even a host transport path. This
    // probe negotiates descriptions/events only and cannot send media/RTP.
    const a = new RTCPeerConnection({iceServers: [], iceTransportPolicy: 'relay'});
    const b = new RTCPeerConnection({iceServers: [], iceTransportPolicy: 'relay'});
    const oldA = [], oldB = [];
    const oldHandler = list => event => {if (event.streams[0]) list.push({kind: event.track.kind, stream: event.streams[0]});};
    a.ontrack = oldHandler(oldA);b.ontrack = oldHandler(oldB);
    const result = {name};
    try {
      const anchorA = new MediaStream();
      if (options.callerOn) {
        const source = makeTracks();source.getTracks().forEach(track => a.addTrack(track, source));
      } else for (const kind of ['audio', 'video']) a.addTransceiver(kind, {direction: 'sendrecv', ...(options.anchor ? {streams: [anchorA]} : {})});
      const offer = await a.createOffer();
      result.offer = describe(offer.sdp);
      await a.setLocalDescription(offer);
      await b.setRemoteDescription(offer);
      const beforeCount = b.getTransceivers().length;
      b.getTransceivers().forEach(transceiver => {transceiver.direction = 'sendrecv';});
      if (options.answerOn) {
        const source = makeTracks();
        if (options.answerAddTrack) source.getTracks().forEach(track => b.addTrack(track, source));
        else for (const transceiver of b.getTransceivers()) await transceiver.sender.replaceTrack(source.getTracks().find(track => track.kind === transceiver.receiver.track.kind));
      }
      const answer = await b.createAnswer();
      result.rawAnswer = describe(answer.sdp);
      const anchorB = new MediaStream();
      const transmitted = options.normalize ? {type: 'answer', sdp: bindAssociation(answer.sdp, anchorB.id)} : answer;
      result.nonAssociationVerbatim = stripAssociation(answer.sdp) === stripAssociation(transmitted.sdp);
      await b.setLocalDescription(options.signalOnly ? answer : transmitted);
      result.appliedAnswer = describe(b.localDescription.sdp);
      result.signaledAnswer = describe(transmitted.sdp);
      await a.setRemoteDescription(transmitted);
      result.answerTransceiverCountBefore = beforeCount;
      result.answerTransceiverCountAfter = b.getTransceivers().length;
      const report = events => ({acceptedEvents: events.length, kinds: events.map(event => event.kind).sort(), lastStreamAudio: events.at(-1)?.stream.getAudioTracks().length ?? 0, lastStreamVideo: events.at(-1)?.stream.getVideoTracks().length ?? 0});
      result.oldCallerReceiver = report(oldA);
      result.oldCalleeReceiver = report(oldB);
      if (options.late) {
        const source = makeTracks();
        for (const transceiver of b.getTransceivers()) await transceiver.sender.replaceTrack(source.getTracks().find(track => track.kind === transceiver.receiver.track.kind));
        result.lateReplacementAttached = b.getTransceivers().every(transceiver => !!transceiver.sender.track);
        result.lateReplacementTransceiverCount = b.getTransceivers().length;
        result.oldCallerAfterLateReplace = report(oldA);
      }
      result.accepted = true;
    } catch (error) {result.accepted = false;result.errorName = error.name;}
    finally {a.close();b.close();}
    results.push(result);
  }
  try {
    await run('baseline-off-off-streamless', {anchor: false});
    await run('empty-anchor-off-off-raw-answer', {anchor: true});
    await run('current-on-answer-replace-track', {anchor: true, answerOn: true});
    await run('legacy-on-answer-add-track', {callerOn: true, answerOn: true, answerAddTrack: true});
    await run('normalized-off-answer-before-sld', {anchor: true, normalize: true, late: true});
    await run('normalized-off-answer-signal-only', {anchor: true, normalize: true, signalOnly: true, late: true});
    return {gumCalls, noMediaTransport: true, results};
  } finally {synthetic.forEach(track => track.stop());await audioContext.close();}
}

async function browserRtpProbe() {
  let gumCalls = 0;
  navigator.mediaDevices.getUserMedia = async () => {gumCalls++;throw Error('Forbidden hardware capture');};
  navigator.mediaDevices.getDisplayMedia = async () => {gumCalls++;throw Error('Forbidden display capture');};
  const activationAtStart = navigator.userActivation.isActive;
  const context = new AudioContext();await context.resume();
  const wait = async predicate => {for(let n=0;n<80;n++){if(await predicate())return;await new Promise(r=>setTimeout(r,100));}throw Error('Bounded media condition failed');};
  const strip = sdp => sdp.split(/\r?\n/).filter(line=>!/^a=msid:|^a=msid-semantic:|^a=ssrc:\d+ msid:/.test(line)).join('\r\n');
  const bind = window.__associateLocalCallSdp;
  const results=[];
  async function run(name, mode) {
    const peers=[new RTCPeerConnection({iceServers:[]}),new RTCPeerConnection({iceServers:[]})];
    const pending=[[],[]],sources=[],sourceTracks=[],localMeters=[],audioNodes=[];
    const meter=node=>{const analyser=context.createAnalyser();analyser.fftSize=2048;const silence=context.createGain();silence.gain.value=0;node.connect(analyser).connect(silence).connect(context.destination);audioNodes.push(node,analyser,silence);return analyser;};
    const rms=analyser=>{if(!analyser)return null;const samples=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(samples);return Math.sqrt(samples.reduce((sum,value)=>sum+value*value,0)/samples.length);};
    const receivers=peers.map(()=>({stream:null,video:null,meter:null,events:0,assignments:0,firstEvent:null,firstMicrotask:null}));
    const counts=s=>({audio:s.getAudioTracks().length,video:s.getVideoTracks().length});
    peers.forEach((pc,index)=>{
      pc.onicecandidate=event=>{if(!event.candidate)return;const other=peers[1-index];if(other.remoteDescription)void other.addIceCandidate(event.candidate).catch(()=>{});else pending[1-index].push(event.candidate);};
      pc.ontrack=event=>{
        const receiver=receivers[index];receiver.events++;
        const stream=event.streams[0];
        // Literal old-service gate, including same-stream early return.
        if(!stream||receiver.stream===stream)return;
        receiver.stream=stream;receiver.assignments++;
        receiver.firstEvent=counts(stream);
        const video=document.createElement('video');video.autoplay=true;video.playsInline=true;video.muted=false;video.volume=1;
        video.srcObject=stream;document.body.appendChild(video);receiver.video=video;
        // Consume the actual legacy AV element at unity volume. Software mute
        // follows the analyser, so neither the test nor WebRTC receive-level
        // measurements are zeroed by HTMLMediaElement.volume=0.
        receiver.meter=meter(context.createMediaElementSource(video));
        void video.play().catch(()=>{});
        queueMicrotask(()=>{receiver.firstMicrotask=counts(stream);});
      };
    });
    const synth=(audio,video)=>{
      const tracks=[],cleanup=[];
      if(audio){const destination=context.createMediaStreamDestination();const oscillator=context.createOscillator();const gain=context.createGain();gain.gain.value=0.05;oscillator.connect(gain).connect(destination);localMeters.push(meter(gain));oscillator.start();tracks.push(destination.stream.getAudioTracks()[0]);cleanup.push(()=>oscillator.stop());}
      if(video){const canvas=document.createElement('canvas');canvas.width=64;canvas.height=48;const ctx=canvas.getContext('2d');let frame=0;const paint=()=>{frame++;ctx.fillStyle=`rgb(${(frame*17)%250},${(frame*29)%250},${(frame*43)%250})`;ctx.fillRect(0,0,64,48);};paint();const timer=setInterval(paint,100);tracks.push(canvas.captureStream(10).getVideoTracks()[0]);cleanup.push(()=>clearInterval(timer));}
      sourceTracks.push(...tracks);
      const stream=new MediaStream(tracks);sources.push(()=>{tracks.forEach(track=>track.stop());cleanup.forEach(fn=>fn());});return stream;
    };
    const stats=async pc=>{const out={audioIn:0,audioOut:0,videoIn:0,videoOut:0,energy:0,hasEnergy:false,samplesDuration:0,sourceEnergy:null,frames:0};for(const row of(await pc.getStats()).values()){const kind=row.kind||row.mediaType;if(row.type==='inbound-rtp'){if(kind==='audio'){out.audioIn+=row.packetsReceived||0;out.hasEnergy=typeof row.totalAudioEnergy==='number';out.energy+=row.totalAudioEnergy||0;out.samplesDuration+=row.totalSamplesDuration||0;}if(kind==='video'){out.videoIn+=row.packetsReceived||0;out.frames+=row.framesDecoded||0;}}if(row.type==='media-source'&&kind==='audio'&&typeof row.totalAudioEnergy==='number')out.sourceEnergy=(out.sourceEnergy||0)+row.totalAudioEnergy;if(row.type==='outbound-rtp'){if(kind==='audio')out.audioOut+=row.packetsSent||0;if(kind==='video')out.videoOut+=row.packetsSent||0;}}return out;};
    const result={name,phase:'negotiation'};
    try{
      const [a,b]=peers;const anchors=[new MediaStream(),new MediaStream()];
      if(mode==='legacy-on'){
        const source=synth(true,true);source.getTracks().forEach(track=>a.addTrack(track,source));
      }else if(mode==='wire-mixed'){
        const source=synth(true,false);a.addTrack(source.getAudioTracks()[0],anchors[0]);a.addTransceiver('video',{direction:'sendrecv',streams:[anchors[0]]});
      }else for(const kind of['audio','video'])a.addTransceiver(kind,{direction:'sendrecv',streams:[anchors[0]]});
      const offer=await a.createOffer();await a.setLocalDescription(offer);await b.setRemoteDescription(offer);
      for(const candidate of pending[1].splice(0))await b.addIceCandidate(candidate);
      b.getTransceivers().forEach(transceiver=>{transceiver.direction='sendrecv';});
      if(mode==='legacy-on'){const source=synth(true,true);source.getTracks().forEach(track=>b.addTrack(track,source));}
      else if(mode==='wire-mixed'){const source=synth(true,false);b.addTrack(source.getAudioTracks()[0],anchors[1]);}
      const answer=await b.createAnswer();
      const wms=answer.sdp.split(/\r?\n/).filter(line=>line.startsWith('a=msid-semantic:'));
      result.rawAnswerWms={count:wms.length,empty:wms.some(line=>/^a=msid-semantic:\s*WMS\s*$/.test(line)),wildcard:wms.some(line=>/^a=msid-semantic:\s*WMS \*$/.test(line)),ownAnchorOnly:wms.some(line=>line.trim()===`a=msid-semantic: WMS ${anchors[1].id}`)};
      const transmitted=mode==='legacy-on'?answer:{type:'answer',sdp:bind(answer.sdp,anchors[1].id)};
      result.nonAssociationVerbatim=strip(answer.sdp)===strip(transmitted.sdp);
      await b.setLocalDescription(mode==='before-sld'?transmitted:answer);
      await a.setRemoteDescription(transmitted);
      for(const candidate of pending[0].splice(0))await a.addIceCandidate(candidate);
      await wait(()=>peers.every(pc=>pc.connectionState==='connected'));
      result.phase='rtp-and-energy';
      result.firstReceivers=receivers.map(receiver=>({rawEvents:receiver.events,assignments:receiver.assignments,firstEvent:receiver.firstEvent,firstMicrotask:receiver.firstMicrotask,afterSrd:counts(receiver.stream)}));
      result.transceiversBeforeLate=peers.map(pc=>pc.getTransceivers().length);
      if(mode!=='legacy-on')for(const pc of peers){const source=synth(mode!=='wire-mixed',true);for(const track of source.getTracks()){const transceiver=pc.getTransceivers().find(item=>item.receiver.track.kind===track.kind);await transceiver.sender.replaceTrack(track);}}
      result.transceiversAfterLate=peers.map(pc=>pc.getTransceivers().length);
      await wait(async()=>{const values=await Promise.all(peers.map(stats));return values.every(s=>s.audioIn>0&&s.audioOut>0&&s.videoIn>0&&s.videoOut>0&&s.energy>0&&s.frames>0)&&localMeters.every(m=>rms(m)>0.005);});
      const before=await Promise.all(peers.map(stats));
      await new Promise(resolve=>setTimeout(resolve,300));
      const after=await Promise.all(peers.map(stats));
      result.rtpIncreasing=after.every((s,i)=>['audioIn','audioOut','videoIn','videoOut','frames','energy'].every(key=>s[key]>before[i][key]));
      result.rtp=after;
      result.localRms=localMeters.map(rms);result.remoteRms=receivers.map(receiver=>rms(receiver.meter));result.contextState=context.state;
      result.sinks=await Promise.all(receivers.map(async receiver=>{
        const v=receiver.video;await wait(()=>v.videoWidth>0&&v.videoHeight>0&&!v.paused);
        const canvas=document.createElement('canvas');canvas.width=16;canvas.height=12;const ctx=canvas.getContext('2d',{willReadFrequently:true});
        const sample=()=>{ctx.drawImage(v,0,0,16,12);const pixels=ctx.getImageData(0,0,16,12).data;let hash=0,total=0;for(let i=0;i<pixels.length;i+=4){hash=(Math.imul(hash,31)+pixels[i]+pixels[i+1]*3+pixels[i+2]*7)|0;total+=pixels[i]+pixels[i+1]+pixels[i+2];}return {hash,total};};
        const first=sample();let changing=false;for(let n=0;n<12;n++){await new Promise(r=>setTimeout(r,150));const next=sample();if(first.total>0&&next.total>0&&first.hash!==next.hash){changing=true;break;}}
        return {width:v.videoWidth,height:v.videoHeight,paused:v.paused,muted:v.muted,volume:v.volume,changing};
      }));
      result.oldHandlerAssignmentsAfterLate=receivers.map(receiver=>receiver.assignments);
      result.passed=result.nonAssociationVerbatim&&result.rtpIncreasing&&result.sinks.every(s=>s.changing)&&result.transceiversAfterLate.every(n=>n===2)&&receivers.every(r=>r.assignments===1);
    }catch(error){
      result.passed=false;result.errorName=error.name;result.errorMessage=error.message==='Bounded media condition failed'?error.message:'Standard WebRTC probe rejected';
      result.contextState=context.state;
      result.finalStats=await Promise.all(peers.map(stats));
      result.localRms=localMeters.map(rms);result.remoteRms=receivers.map(receiver=>rms(receiver.meter));
      result.sourceTracks=sourceTracks.map(track=>({kind:track.kind,enabled:track.enabled,state:track.readyState,muted:track.muted}));
      result.sinkStates=receivers.map(receiver=>receiver.video?{width:receiver.video.videoWidth,height:receiver.video.videoHeight,paused:receiver.video.paused,ready:receiver.video.readyState,muted:receiver.video.muted,volume:receiver.video.volume}:null);
    }
    finally{peers.forEach(pc=>pc.close());sources.forEach(stop=>stop());audioNodes.forEach(node=>node.disconnect());receivers.forEach(receiver=>{if(receiver.video){receiver.video.srcObject=null;receiver.video.remove();}});}
    results.push(result);
  }
  try{
    if(!window.__candidatesOnly)await run('legacy-initial-on-add-track','legacy-on');
    if(!window.__baselineOnly&&(window.__candidatesOnly||results[0].passed)){
      await run('empty-anchor-off-wire-only','wire');
      if(results.at(-1).passed)await run('empty-anchor-off-before-sld','before-sld');
      if(results.at(-1).passed)await run('shared-anchor-audio-on-video-off-wire','wire-mixed');
    }
    return {gumCalls,syntheticOnly:true,activationAtStart,results};
  }finally{await context.close();}
}

async function main() {
  const directory = path.resolve(process.argv[2] || '');
  if (!process.argv[2]) throw Error('Task evidence directory required');
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const temporary = ownedTemporaryDirectory('airchat-sdp-probe-');
  fs.writeFileSync(path.join(temporary, 'index.html'), '<!doctype html><title>Local SDP association probe</title>', {mode:0o600});
  let server, chrome, cdp;
  try {
    server = await serve(temporary);
    const origin = `http://127.0.0.1:${server.address().port}/`;
    const rtp=process.argv.includes('--rtp');
    chrome = await launchChrome(findChrome(), ['--disable-background-networking', '--mute-audio', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',...(rtp?['--disable-features=WebRtcHideLocalIpsWithMdns']:[])]);
    fs.writeFileSync(path.join(directory, 'resources.json'), JSON.stringify({ownerPid:process.pid,chromePid:chrome.pid,profile:chrome.profile,temporary},null,2), {mode:0o600});
    cdp = await connect(chrome.wsUrl);
    const {targetId} = await cdp.send('Target.createTarget',{url:origin});
    const {sessionId} = await cdp.send('Target.attachToTarget',{targetId,flatten:true});
    const ts=require('typescript');
    const helper=ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../../src/core/social/callMediaSdp.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
    await cdp.send('Runtime.evaluate',{expression:`window.__associateLocalCallSdp=(()=>{const exports={};${helper};return exports.associateLocalCallSdp;})();`,returnByValue:true},sessionId);
    await cdp.send('Runtime.evaluate',{expression:`window.__baselineOnly=${process.argv.includes('--baseline-only')};window.__candidatesOnly=${process.argv.includes('--candidates-only')};const start=document.createElement('button');start.textContent='Start synthetic probe';start.style.cssText='position:fixed;left:20px;top:20px;width:220px;height:60px';start.onclick=()=>{start.disabled=true;window.probeResult=(${(rtp?browserRtpProbe:browserProbe).toString()})();};document.body.appendChild(start);`,returnByValue:true},sessionId);
    const point={x:100,y:50};
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point},sessionId);
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',buttons:1,clickCount:1,...point},sessionId);
    await new Promise(resolve=>setTimeout(resolve,50));
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',buttons:0,clickCount:1,...point},sessionId);
    const result = await cdp.send('Runtime.evaluate',{expression:'window.probeResult',awaitPromise:true,returnByValue:true},sessionId);
    if (result.exceptionDetails) throw Error('Bounded SDP probe failed');
    fs.writeFileSync(path.join(directory,'results.json'),JSON.stringify(result.result.value,null,2),{mode:0o600});
    console.log(JSON.stringify(result.result.value));
    if(result.result.value.gumCalls!==0 || result.result.value.results.some(value=>rtp?!value.passed:!value.accepted)) throw Error('Probe gate did not pass');
  } finally {
    cdp?.close();
    if(chrome)await chrome.close();
    server?.closeAllConnections?.();
    if(server)await new Promise(resolve=>server.close(resolve));
    console.log(`Owned SDP fixture moved to Trash: ${trashOwnedTemporaryDirectory(temporary)}`);
  }
}
main().then(()=>process.exit(0)).catch(()=>{console.error('SDP association probe failed');process.exit(1);});
