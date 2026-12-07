#!/usr/bin/env node
'use strict';

// A user-authorized synthetic browser peer for a physical Android call.
// Account/contact changes use the UI; stdin accepts only predefined actions.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const os = require('node:os');
const {findChrome, serve, launchChrome, connect, sleep} = require('./run');
const {networkInstrumentationSource, snapshotExpression, clickLabel} = require('./call-acceptance');

const exportDirectory = path.resolve(process.argv[2] || '');
const evidenceDirectory = path.resolve(process.argv[3] || '');
const androidContact = process.env.AIRCHAT_TEST_ANDROID_CONTACT;
const resume = process.argv.includes('--resume');
const allowedServiceOrigins = ['https://vault.dobropalm.tech', 'https://signaling.dobropalm.tech', 'https://ntfy.sh'];
const callLabels = new Set(['Позвонить', 'Видеозвонок', 'Присоединиться', 'Отмена', 'Отклонить', 'Закрыть',
  'Микрофон', 'Камера', 'Включить микрофон', 'Выключить микрофон', 'Отменить включение микрофона',
  'Включить камеру', 'Выключить камеру', 'Отменить включение камеры', 'Сменить камеру', 'Включить звук собеседника']);
const safeName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(name);

function restrictWebSockets(origins) {
  const allowed = new Set(origins);
  const Original = window.WebSocket;
  window.WebSocket = new Proxy(Original, {
    construct(Target, args) {
      if (!allowed.has(new URL(args[0], location.href).origin)) throw Error('Unapproved WebSocket origin');
      return new Target(...args);
    },
  });
}

async function main() {
  if (!process.argv[2] || !process.argv[3] || !fs.existsSync(path.join(exportDirectory, 'index.html'))) throw Error('Usage: android-companion.js <fresh-export> <task-evidence-directory>');
  if (androidContact && !/^https:\/\/air\.dobropalm\.tech\/l\/u\/[A-Za-z0-9_-]+$/.test(androidContact)) throw Error('Android contact must be the explicitly authorized public AirChat link');
  fs.mkdirSync(evidenceDirectory, {recursive: true, mode: 0o700});
  process.env.AIRCHAT_E2E_CALL_EVIDENCE = evidenceDirectory;
  const previous = resume ? JSON.parse(fs.readFileSync(path.join(evidenceDirectory, 'resources.json'), 'utf8')) : null;
  if (previous && previous.state !== 'stopped') throw Error('Companion resume requires a stopped owned session');
  let restoredProfile;
  if (previous) {
    restoredProfile = previous.profile;
    if (!fs.existsSync(restoredProfile)) {
      const trash = path.join(os.homedir(), '.Trash');
      const from = process.env.AIRCHAT_COMPANION_RESUME_PROFILE || previous.trashedProfile;
      if (!from || path.dirname(from) !== trash || !path.basename(from).startsWith(`${path.basename(restoredProfile)}-`) || !path.basename(from).endsWith(`-${previous.ownerPid}`)) throw Error('An exact owned profile Trash receipt is required');
      const marker = JSON.parse(fs.readFileSync(path.join(from, '.airchat-e2e-owner.json'), 'utf8'));
      if (marker.pid !== previous.ownerPid) throw Error('Recoverable profile owner mismatch');
      fs.renameSync(from, restoredProfile);
    }
  }
  const staticServer = await serve(exportDirectory, previous ? Number(new URL(previous.origin).port) : 0);
  const origin = `http://127.0.0.1:${staticServer.address().port}`;
  let chrome, cdp;
  const deniedOrigins = new Set();
  const metadata = {ownerPid: process.pid, exportDirectory, origin, allowedServiceOrigins, state: 'starting'};
  const recordMetadata = () => fs.writeFileSync(path.join(evidenceDirectory, 'resources.json'), JSON.stringify(metadata, null, 2), {mode: 0o600});
  const stage = value => {metadata.lastStage = value; recordMetadata();};
  recordMetadata();
  try {
    // Real production TLS/ICE/resolution. Only fake capture and owned profile
    // flags differ from a normal browser; no ignored certificates or mDNS flags.
    chrome = await launchChrome(findChrome(), ['--disable-background-networking', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], restoredProfile);
    Object.assign(metadata, {chromePid: chrome.pid, profile: chrome.profile});
    recordMetadata();
    cdp = await connect(chrome.wsUrl);
    const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
    const send = (method, params) => cdp.send(method, params, sessionId);
    const allowedOrigins = new Set([origin, ...allowedServiceOrigins]);
    const allowedWsOrigins = allowedServiceOrigins.map(value => value.replace('https:', 'wss:'));
    cdp.on(message => {
      if (message.sessionId !== sessionId || message.method !== 'Fetch.requestPaused') return;
      const requestOrigin = new URL(message.params.request.url).origin;
      const allowed = allowedOrigins.has(requestOrigin);
      if (!allowed) deniedOrigins.add(requestOrigin);
      void send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', {requestId: message.params.requestId, ...(!allowed ? {errorReason: 'BlockedByClient'} : {})}).catch(() => {});
    });
    await send('Fetch.enable', {patterns: [{urlPattern: 'http*'}]});
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', {cacheDisabled: true});
    await send('Network.setBypassServiceWorker', {bypass: true});
    await send('Page.addScriptToEvaluateOnNewDocument', {source: `${networkInstrumentationSource};(${restrictWebSockets.toString()})(${JSON.stringify(allowedWsOrigins)});`});
    await send('Page.navigate', {url: origin});
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', {expression, returnByValue: true, userGesture: true, awaitPromise: true});
      if (result.exceptionDetails) throw Error('Companion browser evaluation failed');
      return result.result.value;
    };
    const wait = async expression => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await evaluate(expression).catch(() => false)) return;
        await sleep(250);
      }
      throw Error('Companion UI condition timed out');
    };
    const client = {send, evaluate, wait};
    async function physical(expression) {
      const hit = `(()=>{const leaf=(${expression});const e=leaf?.closest('button,[role=button],input,[tabindex="0"]')||leaf;if(!e||e.disabled||e.getAttribute('aria-disabled')==='true')return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,top=document.elementFromPoint(x,y);return top&&(top===e||e.contains(top))?{x,y}:null})()`;
      await wait(hit);
      await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
      const point = await evaluate(hit);
      if (!point) throw Error('Companion physical click target changed');
      await send('Input.dispatchMouseEvent', {type: 'mouseMoved', buttons: 0, ...point});
      await send('Input.dispatchMouseEvent', {type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point});
      await sleep(50);
      await send('Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...point});
    }
    const testId = id => physical(`document.querySelector('[data-testid=${JSON.stringify(id)}]')`);
    const text = value => `Array.from(document.querySelectorAll('*')).filter(e=>e.childElementCount===0&&e.textContent===${JSON.stringify(value)}&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})).at(-1)`;
    async function fill(id, value) {
      const selector = `[data-testid=${JSON.stringify(id)}]`;
      await wait(`!!document.querySelector(${JSON.stringify(selector)})`);
      await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select();})()`);
      await send('Input.insertText', {text: value});
    }
    await wait('!!window.__airchatCallEvidence');
    if (!resume) {
      stage('onboarding');
      await physical(`document.querySelector('[aria-label="Создать новый аккаунт"]')`);
      await testId('btn_seed_confirmed');
      await testId('btn_seed_verify_later');
      await fill('login_username_input', 'Call QA Browser');
      await testId('btn_login');
    }
    stage('profile');
    await wait('!!document.querySelector(\'[data-testid="tab_profile"]\')');
    await testId('tab_profile');
    await wait(`/версия\\s+\\d+\\.\\d+\\.\\d+/i.test(document.body.innerText)`);
    metadata.observedVersion = await evaluate(`document.body.innerText.match(/версия\\s+(\\d+\\.\\d+\\.\\d+)/i)?.[1]??null`);
    if (process.env.AIRCHAT_EXPECTED_VERSION && metadata.observedVersion !== process.env.AIRCHAT_EXPECTED_VERSION) throw Error('Companion UI version does not match the fresh export');
    recordMetadata();
    await cdp.send('Browser.grantPermissions', {origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']});
    await testId('user_did');
    const contactLink = await evaluate('navigator.clipboard.readText()');
    if (!/^https:\/\/air\.dobropalm\.tech\/l\/u\/[A-Za-z0-9_-]+$/.test(contactLink)) throw Error('Browser public contact link was not copied through UI');
    if (resume && fs.readFileSync(path.join(evidenceDirectory, 'public-contact.txt'), 'utf8').trim() !== contactLink) throw Error('Restored browser public contact changed');
    fs.writeFileSync(path.join(evidenceDirectory, 'public-contact.txt'), `${contactLink}\n`, {mode: 0o600});
    let contactAdded = false;
    async function addAndroidContact() {
      if (!androidContact) throw Error('No authorized Android public contact supplied');
      if (contactAdded) return;
      stage('contact-profile');
      await testId('tab_profile');
      stage('contact-list');
      await testId('profile_plaque_contacts');
      const peerPrefix = new URL(androidContact).pathname.split('/').at(-1).replace(/-/g, '+').replace(/_/g, '/').slice(0, 8);
      const peerRow = `contact_${peerPrefix}`;
      if (resume) {
        // Contact rows load asynchronously. A resumed fixture already owns this
        // contact; wait for its exact public test ID instead of adding it twice.
        stage('contact-existing-row');
        await testId(peerRow);
        contactAdded = true; stage('contact-ready'); return;
      }
      if (await evaluate(`!!(${text('Android Call QA')})`)) {
        await physical(text('Android Call QA'));
        contactAdded = true; stage('contact-ready'); return;
      }
      stage('contact-add');
      await testId('contacts_add');
      stage('contact-id');
      await fill('contacts_add_id_input', androidContact);
      stage('contact-name');
      await fill('contacts_add_name_input', 'Android Call QA');
      stage('contact-save');
      await physical(text('Готово'));
      stage('contact-open-chat');
      await testId(peerRow);
      contactAdded = true;
      stage('contact-ready');
    }
    async function status() {
      return {version: metadata.observedVersion, snapshot: await evaluate(snapshotExpression), controls: await evaluate(`Array.from(document.querySelectorAll('[aria-label]')).filter(e=>e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&${JSON.stringify([...callLabels])}.includes(e.getAttribute('aria-label'))).map(e=>({label:e.getAttribute('aria-label'),role:e.getAttribute('role'),checked:e.getAttribute('aria-checked'),disabled:e.getAttribute('aria-disabled')}))`), deniedOriginCount: deniedOrigins.size};
    }
    metadata.state = 'ready';
    recordMetadata();
    console.log(JSON.stringify({ready: true, ownerPid: process.pid, chromePid: chrome.pid, publicContactArtifact: path.join(evidenceDirectory, 'public-contact.txt'), evidenceDirectory}));
    const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
    for await (const line of input) {
      let command;
      try {
        command = JSON.parse(line);
        if (command.action === 'stop') {console.log(JSON.stringify({stopping: true})); break;}
        if (command.action === 'press') {
          if (!callLabels.has(command.label)) throw Error('Unsupported companion control');
          await clickLabel(client, command.label);
        } else if (command.action === 'contact') await addAndroidContact();
        else if (command.action === 'viewport') {
          const viewport = {phone: [390, 640], desktop: [1280, 900], landscape: [700, 400], standby: [390, 844]}[command.name];
          if (!viewport) throw Error('Unsupported companion viewport');
          const [width, height] = viewport;
          await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
          await wait(`innerWidth===${width}&&innerHeight===${height}`);
          await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
        }
        else if (command.action === 'snapshot') {
          if (!safeName(command.name)) throw Error('Invalid artifact name');
          fs.writeFileSync(path.join(evidenceDirectory, `${command.name}.json`), JSON.stringify(await status(), null, 2), {mode: 0o600});
        } else if (command.action === 'screenshot') {
          if (!safeName(command.name)) throw Error('Invalid artifact name');
          const screenshot = await send('Page.captureScreenshot', {format: 'png'});
          fs.writeFileSync(path.join(evidenceDirectory, `${command.name}.png`), Buffer.from(screenshot.data, 'base64'), {mode: 0o600});
        } else if (command.action !== 'status') throw Error('Unsupported companion command');
        console.log(JSON.stringify({action: command.action, ok: true, ...(command.action === 'status' ? await status() : {})}));
      } catch (error) {console.log(JSON.stringify({action: command?.action, ok: false, error: error.message}));}
    }
  } finally {
    cdp?.close();
    if (chrome) metadata.trashedProfile = await chrome.close();
    staticServer.closeAllConnections?.();
    await new Promise(resolve => staticServer.close(resolve));
    metadata.state = 'stopped';
    recordMetadata();
  }
}

main().then(() => process.exit(0)).catch(error => {console.error(error.message); process.exit(1);});
