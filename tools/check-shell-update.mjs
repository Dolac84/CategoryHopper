#!/usr/bin/env node
/**
 * check-shell-update.mjs - what the live window does right after an update.
 *
 * The old service worker is still in charge of the first page load after the
 * new version is installed, and 2.2.1 and older answered app.js/styles.css
 * from its old cache ("cache first"). That is how a freshly installed 2.2.1
 * showed 2.2.0's page: lowercase title and the old 17-click rainbow rule.
 *
 * This harness reproduces the exact path with headless Edge and a persistent
 * profile:
 *   1. serve the previous release's public folder on a spare 479x port
 *   2. open the page so the old service worker installs and fills its cache
 *   3. switch the same server to the current public folder (the "update")
 *   4. FIRST load after the update: the new page must already be the new
 *      build -- new app.js, new styles.css, working 17-on / 3-off and
 *      theme-pick-off, title reading CategoryHopper, the bigger outlined mark
 *   5. the new worker takes over and only its versioned cache remains
 *   6. a second load is still the new build
 *
 * Run: node tools/check-shell-update.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;

const PORT = 4796;
const BASE = 'http://127.0.0.1:' + PORT;
const WORK = await fsp.mkdtemp(path.join(os.tmpdir(), 'ch-shell-update-'));
const OLD_DIR = path.join(WORK, 'old');
const NEW_DIR = path.join(ROOT, 'public');
const EDGE_PROFILE = path.join(WORK, 'edge-profile');

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) { resolve(); return; }
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
  });
}
async function waitFor(fn, ms = 8000, label = 'condition') {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    try { const v = await fn(); if (v) return v; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + label + (last ? ' (' + last.message + ')' : ''));
}

/* ---- the "previous release" shell: the v2.2.1 tag's public folder -------- */
function gitShow(rev, rel) {
  return execFile('git', ['show', rev + ':' + rel], { cwd: ROOT, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
}
async function exportOldPublic() {
  let rev = process.env.CH_OLD_REV || 'v2.2.1';
  try { await new Promise((resolve, reject) => execFile('git', ['rev-parse', '--verify', rev], { cwd: ROOT }, (e) => e ? reject(e) : resolve())); }
  catch { rev = 'HEAD~1'; }
  const list = (await new Promise((resolve, reject) => execFile('git', ['ls-tree', '-r', '--name-only', rev, 'public'], { cwd: ROOT, encoding: 'utf8' }, (e, out) => e ? reject(e) : resolve(out)))).split(/\r?\n/).filter(Boolean);
  for (const rel of list) {
    const data = await new Promise((resolve, reject) => execFile('git', ['show', rev + ':' + rel], { cwd: ROOT, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }, (e, out) => e ? reject(e) : resolve(out)));
    const dest = path.join(OLD_DIR, rel.replace(/^public\//, ''));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, data);
  }
  return rev;
}

/* ---- a static server that mirrors server.js's response headers ----------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
};
const seen = [];
let serveDir = OLD_DIR;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, BASE);
  seen.push(u.pathname + u.search);
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
  const file = path.join(serveDir, rel);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    const ext = path.extname(file).toLowerCase();
    // Same as server.js: page, script, css, sw and manifest are no-store.
    const noStore = ['.html', '.js', '.css', '.webmanifest'].includes(ext);
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': noStore ? 'no-store' : 'public, max-age=86400',
      'Content-Length': data.length,
    });
    res.end(data);
  });
});

let ws = null;
let edgeProc = null;
let sessionId = null;
let nextId = 0;
const pending = new Map();
function cdp(method, params = {}, sid = undefined) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout ' + method)); }, 10000);
    pending.set(id, {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
  });
}
async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.result && r.result.exceptionDetails) {
    throw new Error('page exception: ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || 'unknown'));
  }
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function navigateAndWait() {
  await cdp('Page.navigate', { url: BASE + '/' }, sessionId);
  await waitFor(async () => await evaluate(`document.readyState === 'complete' && !!document.getElementById('mark')`), 10000, 'page load');
  await sleep(300);
}

try {
  const oldRev = await exportOldPublic();
  console.log('old shell: ' + oldRev + '  new shell: ' + VERSION);
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const edgeExe = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].find((p) => fs.existsSync(p));
  ok('headless Edge is available for the shell update harness', Boolean(edgeExe));
  const debugPort = await freePort();
  edgeProc = spawn(edgeExe, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--user-data-dir=' + EDGE_PROFILE,
    '--remote-debugging-port=' + debugPort, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const version = await waitFor(async () => {
    try { return await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json(); } catch { return null; }
  }, 15000, 'Edge CDP');
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('WebSocket open failed')); });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'CDP error')); else p.resolve(m);
    }
  };
  const target = await cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
  sessionId = attached.result.sessionId;
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Page.enable', {}, sessionId);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

  // ---- 1. the old release in a fresh profile: old worker installs ----------
  await navigateAndWait();
  const oldShell = await waitFor(async () => await evaluate(`(async () => {
    const keys = await caches.keys();
    const reg = await navigator.serviceWorker.getRegistration();
    return { keys, active: !!(reg && reg.active), controlled: !!navigator.serviceWorker.controller };
  })()`).then((v) => (v.keys.some((k) => k.startsWith('categoryhopper-shell-')) && v.controlled ? v : null)), 12000, 'old service worker cache');
  ok('the old service worker installed and cached the old shell', oldShell.keys.some((k) => k === 'categoryhopper-shell-v2.2.1' || k === 'categoryhopper-shell-v2.2.0'), JSON.stringify(oldShell.keys));

  // ---- 2. swap the folder on the same origin: the update -------------------
  serveDir = NEW_DIR;
  const before = seen.length;
  await navigateAndWait();

  // This is the FIRST load after the update. Everything below must already hold.
  const first = await evaluate(`(async () => {
    const t = document.querySelector('header .title');
    const m = document.querySelector('header .mark');
    const img = m.querySelector('img');
    for (let i = 0; i < 80 && !(img.complete && img.naturalWidth > 0); i++) await new Promise((r) => setTimeout(r, 50));
    const box = m.getBoundingClientRect();
    const hb = document.querySelector('header').getBoundingClientRect();
    return {
      build: document.documentElement.dataset.build || null,
      title: t.textContent.trim(), rendered: t.innerText.trim(), transform: getComputedStyle(t).textTransform,
      markW: Math.round(box.width), markH: Math.round(box.height), headerH: Math.round(hb.height),
      filter: getComputedStyle(img).filter,
      markSrc: img.getAttribute('src') || '',
      markNatural: img.naturalWidth + 'x' + img.naturalHeight,
      markComplete: img.complete,
      script: (document.querySelector('script[src*="app.js"]') || {}).getAttribute ? document.querySelector('script[src*="app.js"]').getAttribute('src') : null,
      link: document.querySelector('link[rel="stylesheet"]').getAttribute('href'),
    };
  })()`);
  ok('first load after the update already runs the ' + VERSION + ' app.js (no stale script)',
    first.build === VERSION, JSON.stringify({ build: first.build, script: first.script }));
  ok('first load asks for versioned css/js (' + VERSION + ')', first.script === '/app.js?v=' + VERSION && first.link === '/styles.css?v=' + VERSION,
    JSON.stringify({ script: first.script, link: first.link }));
  ok('the page requested /app.js?v=' + VERSION + ' from the server on that first load',
    seen.slice(before).includes('/app.js?v=' + VERSION) && seen.slice(before).includes('/styles.css?v=' + VERSION),
    JSON.stringify(seen.slice(before).filter((x) => /app\.js|styles\.css/.test(x))));
  ok('first load title is rendered as CategoryHopper with no lowercase transform',
    first.title === 'CategoryHopper' && first.rendered === 'CategoryHopper' && first.transform === 'none', JSON.stringify(first));
  ok('first load has the 40 px SVG mascot mark from the new stylesheet',
    first.markW >= 38 && first.markW <= 44 && first.markH >= 38 && first.markH <= 44
      && first.markH <= first.headerH && first.headerH === 50
      && /^\/icons\/mark\.svg\?v=/.test(first.markSrc)
      && first.markNatural === '256x256' && first.markComplete === true,
    JSON.stringify({ mark: first.markW + 'x' + first.markH, headerH: first.headerH, src: first.markSrc, natural: first.markNatural }));

  // the two live behaviours Dolac reported, on the DOM that actually loaded
  const clickMark = (n) => evaluate(`(() => { const m = document.getElementById('mark'); for (let i = 0; i < ${n}; i++) m.click(); return 0; })()`);
  const rainbowCls = () => evaluate(`document.documentElement.classList.contains('rainbow')`);
  await clickMark(17);
  const onAfter17 = await rainbowCls();
  await clickMark(2);
  const onAfter2 = await rainbowCls();
  await clickMark(1);
  const offAfter3 = await rainbowCls();
  ok('first load after the update: 17 clicks on, +2 still on, +1 off (real 3-click rule)',
    onAfter17 === true && onAfter2 === true && offAfter3 === false, JSON.stringify({ onAfter17, onAfter2, offAfter3 }));
  await clickMark(17);
  await sleep(200);
  const onAgain = await rainbowCls();
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(200);
  const afterPick = await rainbowCls();
  ok('first load after the update: picking a theme while rainbow is on stops it',
    onAgain === true && afterPick === false, JSON.stringify({ onAgain, afterPick }));
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);

  // ---- 3. the new worker takes over and replaces the old cache -------------
  const newShell = await waitFor(async () => await evaluate(`(async () => {
    const keys = await caches.keys();
    const reg = await navigator.serviceWorker.getRegistration();
    return { keys, active: !!(reg && reg.active), controlled: !!navigator.serviceWorker.controller };
  })()`).then((v) => (v.keys.length === 1 && v.keys[0] === 'categoryhopper-shell-v' + PKG.version && v.controlled ? v : null)), 12000, 'new service worker cache');
  ok('the new worker replaced the old cache with categoryhopper-shell-v' + VERSION, newShell.keys.length === 1, JSON.stringify(newShell.keys));
  const cachedKeys = await evaluate(`(async () => {
    const c = await caches.open('categoryhopper-shell-v${VERSION}');
    return (await c.keys()).map((r) => new URL(r.url).pathname + new URL(r.url).search);
  })()`);
  ok('the new cache keys the page the page asks for: /app.js?v=' + VERSION + ' and /styles.css?v=' + VERSION,
    cachedKeys.includes('/app.js?v=' + VERSION) && cachedKeys.includes('/styles.css?v=' + VERSION), JSON.stringify(cachedKeys));

  // ---- 4. reload once more: steady state is the new build ------------------
  await navigateAndWait();
  const second = await evaluate(`({ build: document.documentElement.dataset.build || null, title: document.querySelector('header .title').innerText.trim() })`);
  ok('a later reload is still the new build', second.build === VERSION && second.title === 'CategoryHopper', JSON.stringify(second));
} catch (err) {
  fail++;
  console.log('  FAIL harness aborted  -> ' + (err && err.stack ? err.stack : err));
} finally {
  try { if (ws) ws.close(); } catch { /* closed */ }
  try { server.close(); } catch { /* closed */ }
  if (edgeProc) await killTree(edgeProc.pid);
  await sleep(300);
  await fsp.rm(WORK, { recursive: true, force: true }).catch(() => {});
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}
