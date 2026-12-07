#!/usr/bin/env node
/**
 * Web smoke E2E over the exported bundle (dist/).
 *
 * Serves dist/ on a local port, drives headless Chrome over the DevTools
 * protocol (no extra npm dependencies: Node 22 has a global WebSocket) and
 * checks the first screen a new user sees:
 *   - the app boots without uncaught exceptions and renders text;
 *   - every button has a role and an accessible name;
 *   - no horizontal overflow at phone width (390px);
 *   - the restore path opens a text field;
 *   - nothing creates an account or writes to production servers.
 *
 * Usage: node e2e/web/run.js [distDir]   (CHROME_PATH overrides the browser)
 */
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DIST = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'dist'));
const WIDTH = 390;
const HEIGHT = 844;
const BOOT_TIMEOUT_MS = 30000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

function serve(root, port = 0) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = path.join(root, urlPath);
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(root, 'index.html'); // SPA fallback
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {server.off('error', reject); resolve(server);});
  });
}

function ownedTemporaryDirectory(prefix) {
  const parent = path.resolve(process.env.AIRCHAT_E2E_RESOURCE_DIR || os.tmpdir());
  fs.mkdirSync(parent, {recursive: true, mode: 0o700});
  const directory = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(directory, 0o700);
  fs.writeFileSync(path.join(directory, '.airchat-e2e-owner.json'), JSON.stringify({pid: process.pid, prefix}), {mode: 0o600});
  return directory;
}

function trashOwnedTemporaryDirectory(directory) {
  const marker = JSON.parse(fs.readFileSync(path.join(directory, '.airchat-e2e-owner.json'), 'utf8'));
  if (marker.pid !== process.pid || !path.basename(directory).startsWith(marker.prefix)) {
    throw new Error('Refusing to clean an unowned browser fixture directory');
  }
  const trash = path.join(os.homedir(), '.Trash');
  if (!fs.existsSync(trash)) {
    console.error(`Trash unavailable; retained owned fixture: ${directory}`);
    return null;
  }
  const destination = path.join(trash, `${path.basename(directory)}-${Date.now()}-${process.pid}`);
  fs.renameSync(directory, destination);
  if (fs.existsSync(directory) || !fs.existsSync(destination)) throw new Error('Fixture Trash move was not verified');
  return destination;
}

async function stopOwnedProcess(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  await Promise.race([exited, sleep(2000)]);
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill('SIGKILL');
    await Promise.race([exited, sleep(3000)]);
  }
  if (proc.exitCode === null && proc.signalCode === null) throw new Error(`Owned process did not exit: ${proc.pid}`);
}

async function launchChrome(chromePath, extraArgs = [], existingOwnedProfile) {
  if (!chromePath) throw new Error('Chrome not found (set CHROME_PATH)');
  const profile = existingOwnedProfile ? path.resolve(existingOwnedProfile) : ownedTemporaryDirectory('airchat-e2e-');
  if (existingOwnedProfile) {
    const markerPath = path.join(profile, '.airchat-e2e-owner.json');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (marker.prefix !== 'airchat-e2e-' || !path.basename(profile).startsWith(marker.prefix)) throw Error('Refusing to reuse an unowned browser profile');
    let previousOwnerAlive = false;
    try {process.kill(marker.pid, 0); previousOwnerAlive = true;} catch (error) {if (error.code !== 'ESRCH') throw error;}
    if (previousOwnerAlive && marker.pid !== process.pid) throw Error('The previous browser profile owner is still running');
    fs.writeFileSync(markerPath, JSON.stringify({...marker, pid: process.pid}), {mode: 0o600});
  }
  const proc = spawn(chromePath, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-sandbox',
    `--window-size=${WIDTH},${HEIGHT}`,
    ...extraArgs,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let wsUrl;
  try {
    wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start within 60s: ${buf.slice(-2000)}`)), 60000);
    proc.stderr.on('data', (d) => {
      buf = (buf + d).slice(-8000);
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited with ${code}: ${buf.slice(-2000)}`)); });
    proc.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
  } catch (error) {
    await stopOwnedProcess(proc);
    trashOwnedTemporaryDirectory(profile);
    throw error;
  }
  return {
    wsUrl,
    pid: proc.pid,
    profile,
    async close() {
      await stopOwnedProcess(proc);
      const trashed = trashOwnedTemporaryDirectory(profile);
      console.log(`Owned Chrome exited: ${proc.pid}; profile ${trashed ? `moved to Trash: ${trashed}` : `retained: ${profile}`}`);
      return trashed;
    },
  };
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      listeners.forEach((fn) => fn(msg));
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ send, on: (fn) => listeners.push(fn), close: () => ws.close() });
    ws.onerror = () => reject(new Error('CDP connection failed'));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    console.error(`e2e:web: ${DIST}/index.html not found — run "npm run web:export" first`);
    process.exit(1);
  }
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('e2e:web: Chrome not found (set CHROME_PATH)');
    process.exit(1);
  }

  const server = await serve(DIST);
  const base = `http://127.0.0.1:${server.address().port}/`;
  const chrome = await launchChrome(chromePath);
  const cdp = await connect(chrome.wsUrl);
  const failures = [];
  const fail = (msg) => failures.push(msg);

  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const s = (method, params) => cdp.send(method, params, sessionId);
    const evaluate = async (expression) => {
      const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
      return r.result.value;
    };

    const exceptions = [];
    const writes = [];
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      }
      if (msg.method === 'Network.requestWillBeSent') {
        const { method, url } = msg.params.request;
        if (method !== 'GET' && method !== 'OPTIONS' && !url.startsWith(base)) writes.push(`${method} ${url}`);
      }
    });

    await s('Runtime.enable');
    await s('Network.enable');
    await s('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: true });
    await s('Page.navigate', { url: base });

    // Wait until React has rendered something interactive.
    const started = Date.now();
    let booted = false;
    while (Date.now() - started < BOOT_TIMEOUT_MS) {
      booted = await evaluate(
        "document.body.innerText.trim().length > 20 && document.querySelectorAll('[role=button],button').length > 0",
      ).catch(() => false);
      if (booted) break;
      await sleep(250);
    }
    await sleep(1000); // let entrance animations settle
    if (!booted) fail(`first screen did not render within ${BOOT_TIMEOUT_MS / 1000}s`);

    if (booted) {
      const report = await evaluate(`(() => {
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '').trim();
        const buttons = [...document.querySelectorAll('[role=button],button')].filter(visible);
        const unnamed = buttons.filter((b) => !name(b)).map((b) => b.outerHTML.slice(0, 120));
        // Pressable elements rendered without a role (cursor:pointer but no role).
        const roleless = [...document.querySelectorAll('div[tabindex="0"]')]
          .filter((el) => visible(el) && !el.getAttribute('role') && getComputedStyle(el).cursor === 'pointer')
          .map((el) => (el.innerText || el.outerHTML).trim().slice(0, 60));
        return {
          buttons: buttons.map(name),
          unnamed,
          roleless,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);

      if (report.unnamed.length) fail(`buttons without accessible name: ${report.unnamed.join(' | ')}`);
      if (report.roleless.length) fail(`clickable elements without role: ${report.roleless.join(' | ')}`);
      if (report.scrollWidth > report.innerWidth + 1) {
        fail(`horizontal overflow at ${WIDTH}px: scrollWidth ${report.scrollWidth} > ${report.innerWidth}`);
      }
      console.log(`e2e:web: first screen buttons: ${report.buttons.join(' · ')}`);

      // Restore path: the restore button must lead to a text field.
      const clicked = await evaluate(`(() => {
        const b = [...document.querySelectorAll('[role=button],button')]
          .find((el) => /восстанов|restore|уже есть|have an account/i.test(el.getAttribute('aria-label') || el.innerText || ''));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!clicked) {
        fail('no restore / "already have an account" button on the first screen');
      } else {
        let hasField = false;
        for (let i = 0; i < 20 && !hasField; i++) {
          await sleep(250);
          hasField = await evaluate("document.querySelectorAll('input,textarea').length > 0");
        }
        if (!hasField) fail('restore path did not show a text field');
      }
    }

    if (exceptions.length) fail(`uncaught exceptions: ${exceptions.slice(0, 3).join(' | ')}`);
    if (writes.length) fail(`unexpected writes to external servers: ${writes.join(', ')}`);
  } finally {
    cdp.close();
    await chrome.close();
    server.close();
  }

  if (failures.length) {
    console.error('e2e:web: FAIL');
    failures.forEach((f) => console.error(`  - ${f}`));
    process.exit(1);
  }
  console.log('e2e:web: OK');
}

module.exports = { findChrome, serve, launchChrome, connect, sleep, ownedTemporaryDirectory, trashOwnedTemporaryDirectory, stopOwnedProcess };

if (require.main === module) main().catch((err) => {
  console.error(`e2e:web: ${err.stack || err}`);
  process.exit(1);
});
