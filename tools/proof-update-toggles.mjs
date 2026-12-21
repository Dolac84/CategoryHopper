#!/usr/bin/env node
/**
 * proof-update-toggles.mjs - proves the update switches, the shared 90 s floor,
 * the server-side 24 h timer, and the Maintenance/notice UI in a real page.
 *
 * The GitHub API is a local stub; the version comes from package.json. The page
 * is loaded in headless Edge over CDP, so no window is opened on the desktop.
 * Ports are a spare 479x and a random localhost debugging port.
 *
 * Run: node tools/proof-update-toggles.mjs
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUNNING = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const [maj, min] = RUNNING.split('.').map(Number);
const NEXT = `${maj}.${Number.isFinite(min) ? min + 1 : 1}.0`;

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- stub GitHub ----------------------------------------------------------
let mode = 'uptodate';
let hits = 0;
const releaseBody = (tag) => ({
  tag_name: 'v' + tag,
  html_url: 'https://github.com/Dolac84/CategoryHopper/releases/tag/v' + tag,
  assets: [{
    name: `CategoryHopper-${tag}-setup-win64.exe`,
    browser_download_url: `https://example.test/CategoryHopper-${tag}-setup-win64.exe`,
    size: 12345,
    digest: 'sha256:' + 'a'.repeat(64),
  }],
});
const api = http.createServer((req, res) => {
  hits++;
  if (mode === 'rate') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(releaseBody(mode === 'newer' ? NEXT : RUNNING)));
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
const apiUrl = 'http://127.0.0.1:' + api.address().port + '/releases/latest';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const PORT = 4792;
const BASE = 'http://127.0.0.1:' + PORT;
const WORK = await fsp.mkdtemp(path.join(os.tmpdir(), 'ch-update-proof-'));
const DATA = path.join(WORK, 'data');
const SETTINGS = path.join(DATA, 'settings.json');
const EDGE_PROFILE = path.join(WORK, 'edge-profile');
let serverProc = null;
let edgeProc = null;
let ws = null;
const children = [];

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) { resolve(); return; }
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
  });
}

async function waitFor(fn, ms = 8000, label = 'condition') {
  const until = Date.now() + ms;
  let lastErr = null;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

function getJson(url) {
  return fetch(url, { cache: 'no-store' }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
function postJson(url, body) {
  return fetch(url, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
async function settings() {
  return (await getJson(BASE + '/api/settings')).body;
}

// ---- minimal CDP client ---------------------------------------------------
let nextId = 0;
const pending = new Map();
function cdp(method, params = {}, sessionId = undefined) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout ' + method)); }, 8000);
    pending.set(id, {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
let sessionId = null;
async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  }, sessionId);
  if (r.result && r.result.exceptionDetails) {
    throw new Error('page exception: ' + (r.result.exceptionDetails.text || 'unknown'));
  }
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function waitForText(id, needle, ms = 8000) {
  return waitFor(async () => {
    const t = await evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ''`);
    return String(t).toLowerCase().includes(String(needle).toLowerCase()) ? t : null;
  }, ms, id + ' text ' + needle);
}
async function click(id) {
  await evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
}
async function reloadPage() {
  await cdp('Page.navigate', { url: BASE + '/' }, sessionId);
  await waitFor(async () => await evaluate(`document.readyState === 'complete' && !!document.getElementById('updateStatus')`), 8000, 'page reload');
  await sleep(300);
}

try {
  // ---- server -------------------------------------------------------------
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CATEGORYHOPPER_PORT: String(PORT),
      TCS_DATA_DIR: DATA,
      CH_UPDATE_API: apiUrl,
      CH_UPDATE_TTL_MS: '0',
      CH_UPDATE_FLOOR_MS: '120',
      CH_UPDATE_SKIP_MS: '0',
      CH_UPDATE_INTERVAL_MS: '900',
      CH_UPDATE_TIMEOUT_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(serverProc.pid);
  serverProc.stderr.on('data', (d) => { if (process.env.DEBUG) process.stderr.write(d); });
  await waitFor(async () => {
    try { return (await getJson(BASE + '/api/state')).body.ok === true; } catch { return false; }
  }, 20000, 'server /api/state');
  console.log('server on ' + BASE + ', stub GitHub at ' + apiUrl);

  // ---- defaults and persistence ------------------------------------------
  const s0 = await settings();
  ok('both update switches default ON',
    s0.update.checkOnLaunch === true && s0.update.checkDaily === true && s0.defaults.checkDaily === true);

  // The 24 h timer wakes every 225 ms in this proof and checks because the day
  // stamp starts at 0. That is the server-side timer actually firing.
  await waitFor(() => hits >= 1, 4000, 'first timer check');
  ok('server-side daily timer runs when checkDaily is on', hits >= 1);
  const stateTimer = await waitFor(async () => {
    const s = (await getJson(BASE + '/api/state')).body;
    return s.update && s.update.timer ? s.update.timer : null;
  }, 4000, 'timer answer in /api/state');
  ok('timer result is exposed without opening the page',
    stateTimer.trigger === 'timer' && stateTimer.answer && stateTimer.answer.latest === RUNNING);

  let r = await postJson(BASE + '/api/settings', { update: { checkDaily: false } });
  ok('POST /api/settings writes checkDaily=false', r.status === 200 && r.body.update.checkDaily === false);
  const onDisk = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  ok('settings.json stores the nested update switches', onDisk.update && onDisk.update.checkDaily === false && onDisk.update.checkOnLaunch === true);

  const bad = await postJson(BASE + '/api/settings', { update: { checkDaily: 'no' } });
  ok('non-boolean switch value is refused, not coerced', bad.status === 400 && (await settings()).update.checkDaily === false);

  await sleep(1150);
  const hitsOff = hits;
  await sleep(1200);
  ok('with checkDaily off the server timer makes no requests', hits === hitsOff, `hits ${hitsOff} -> ${hits}`);

  await postJson(BASE + '/api/settings', { update: { checkDaily: true } });
  await waitFor(() => hits > hitsOff, 4000, 'timer after re-enable');
  ok('turning checkDaily on re-arms the timer without restart', hits > hitsOff);
  await postJson(BASE + '/api/settings', { update: { checkDaily: false } });
  await sleep(350);

  // ---- shared floor and manual bypass ------------------------------------
  hits = 0;
  const f1 = await getJson(BASE + '/api/update/check?fresh=1');
  const f2 = await getJson(BASE + '/api/update/check?fresh=1');
  ok('automatic check asks GitHub once and the next one in the floor is reused',
    f1.body.latest === RUNNING && hits === 1 && f2.body.reused === true && f2.body.latest === RUNNING);
  const f3 = await getJson(BASE + '/api/update/check?force=1');
  ok('force=1 bypasses the floor and asks GitHub again', hits === 2 && f3.body.reused === false);

  // ---- page harness: headless Edge over CDP -------------------------------
  const edgeExe = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].find((p) => fs.existsSync(p));
  ok('headless Edge is available for the page harness', Boolean(edgeExe));
  const debugPort = await freePort();
  edgeProc = spawn(edgeExe, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--user-data-dir=' + EDGE_PROFILE,
    '--remote-debugging-port=' + debugPort, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  children.push(edgeProc.pid);
  const version = await waitFor(async () => {
    try { return await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json(); } catch { return null; }
  }, 15000, 'Edge CDP');
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('WebSocket open failed'));
  });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'CDP error'));
      else p.resolve(m);
    }
  };

  const target = await cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
  sessionId = attached.result.sessionId;
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Page.enable', {}, sessionId);
  await reloadPage();
  await waitForText('updateStatus', 'up to date');
  ok('page launch check shows up to date when running the newest release', true);

  // Manual button: three honest states.
  await click('btnUpdateCheck');
  await waitForText('updateStatus', 'up to date');
  ok('manual Check for update: up-to-date state', true);

  mode = 'newer';
  await click('btnUpdateCheck');
  const avail = await waitForText('updateStatus', 'update available');
  const pop = await evaluate(`({hidden: document.getElementById('updatePop').hidden, version: document.getElementById('updatePopVersion').textContent, applyHidden: document.getElementById('btnUpdateApply').hidden, link: document.getElementById('updatePopLink').href})`);
  ok('manual Check for update: available state and update notice',
    avail.includes(NEXT) && pop.hidden === false && pop.version === NEXT && pop.applyHidden === false
    && pop.link.includes(`CategoryHopper-${NEXT}-setup-win64.exe`));

  await click('updateDismiss');
  ok('dismiss hides the notice for this session', await evaluate(`document.getElementById('updatePop').hidden === true`));
  await click('btnUpdateCheck');
  await waitFor(async () => await evaluate(`document.getElementById('updatePop').hidden === false`), 4000, 'notice after manual check');
  ok('a manual check clears the dismissal and can show the notice again', true);

  mode = 'rate';
  await click('btnUpdateCheck');
  const failedText = await waitForText('updateStatus', 'rate-limiting');
  ok('manual Check for update: failure is a distinct state, never "up to date"',
    failedText.includes('could not complete') && !failedText.includes('up to date'));

  // Post-update prompt: the server's boot reconciliation feeds this same card.
  await evaluate(`showUpdateOutcome({status:'applied', running:${JSON.stringify(NEXT)}, installDir:'C:\\\\ProgramData\\\\CategoryHopper', at:'2026-12-21T00:00:00.000Z'})`);
  const outcome = await evaluate(`({hidden: document.getElementById('updatePop').hidden, title: document.getElementById('updatePopTitle').textContent, text: document.getElementById('updatePopText').textContent, note: document.getElementById('updatePopNote').textContent})`);
  ok('applied-outcome prompt names the new version and says data was untouched',
    outcome.hidden === false && /updated/i.test(outcome.title) && outcome.text.includes(NEXT)
    && /not touched/i.test(outcome.note));

  // Switches in the page write through to the server.
  await click('updateDaily');
  await waitFor(async () => (await settings()).update.checkDaily === true, 4000, 'daily switch on');
  await click('updateDaily');
  await waitFor(async () => (await settings()).update.checkDaily === false, 4000, 'daily switch off');
  ok('Maintenance switch writes the server setting and the disk file',
    JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).update.checkDaily === false);

  // Launch switch OFF: a reload must not ask GitHub, and the page says so.
  mode = 'uptodate';
  await postJson(BASE + '/api/settings', { update: { checkOnLaunch: false, checkDaily: false } });
  hits = 0;
  await reloadPage();
  await waitForText('updateStatus', 'automatic update checks are off');
  await sleep(500);
  ok('with checkOnLaunch off, loading the page makes no check', hits === 0);

  // Launch switch ON: the same reload now checks.
  await postJson(BASE + '/api/settings', { update: { checkOnLaunch: true } });
  hits = 0;
  await reloadPage();
  await waitForText('updateStatus', 'up to date');
  ok('with checkOnLaunch on, loading the page performs the launch check', hits >= 1);

  // Page harness references and no stale CDP errors.
  const noErrors = await evaluate(`!!document.getElementById('maintenanceBlock') && typeof showUpdateOutcome === 'function'`);
  ok('Maintenance block and update prompt exist in the shipped page', noErrors);
} catch (err) {
  fail++;
  console.log('  FAIL harness aborted  -> ' + (err && err.stack ? err.stack : err));
} finally {
  try { if (ws) ws.close(); } catch { /* closed */ }
  for (const pid of children.reverse()) await killTree(pid);
  try { api.close(); } catch { /* closed */ }
  await sleep(300);
  await fsp.rm(WORK, { recursive: true, force: true }).catch(() => {});
  // Make sure the test port is free again.
  const still = await new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    setTimeout(() => { s.destroy(); resolve(false); }, 500);
  });
  if (still) { fail++; console.log('  FAIL port ' + PORT + ' still listening after cleanup'); }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}
