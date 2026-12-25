#!/usr/bin/env node
/**
 * check-ui.mjs - the page harness: themes, the header logo, the header title
 * case, the themed scrollbar and the rainbow easter egg (17 on, 3 off, or a
 * theme pick), in the real page in headless Edge over CDP.
 * No window opens on the desktop; the server runs on a spare 479x port with a
 * throwaway data folder and the GitHub check pointed at a closed port.
 *
 * Run: node tools/check-ui.mjs [--shots <folder>]
 * With --shots it also writes the screenshots for Dolac into that folder.
 */
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const shotsAt = process.argv.indexOf('--shots');
const SHOTS = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = 4795;
const BASE = 'http://127.0.0.1:' + PORT;
const WORK = await fsp.mkdtemp(path.join(os.tmpdir(), 'ch-ui-check-'));
const DATA = path.join(WORK, 'data');
const EDGE_PROFILE = path.join(WORK, 'edge-profile');
const children = [];
let ws = null;
let serverProc = null;
let edgeProc = null;
let sessionId = null;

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
    try { const v = await fn(); if (v) return v; } catch (err) { lastErr = err; }
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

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
async function reloadPage() {
  await cdp('Page.navigate', { url: BASE + '/' }, sessionId);
  await waitFor(async () => await evaluate(`document.readyState === 'complete' && !!document.getElementById('mark')`), 8000, 'page reload');
  await sleep(250);
}
async function shots(name, clip) {
  if (!SHOTS) return;
  const params = { format: 'png', captureBeyondViewport: false };
  if (clip) params.clip = { ...clip, scale: 2 };
  const r = await cdp('Page.captureScreenshot', params, sessionId);
  await fsp.writeFile(path.join(SHOTS, name), Buffer.from(r.result.data, 'base64'));
  console.log('  shot ' + name);
}

try {
  if (SHOTS) await fsp.mkdir(SHOTS, { recursive: true });

  // ---- server -------------------------------------------------------------
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CATEGORYHOPPER_PORT: String(PORT),
      TCS_DATA_DIR: DATA,
      // no GitHub call from a test: a closed local port fails at once
      CH_UPDATE_API: 'http://127.0.0.1:9/releases/latest',
      CH_UPDATE_TIMEOUT_MS: '400',
      CH_UPDATE_SKIP_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(serverProc.pid);
  serverProc.stderr.on('data', (d) => { if (process.env.DEBUG) process.stderr.write(d); });
  const state = await waitFor(async () => {
    try {
      const r = await fetch(BASE + '/api/state', { cache: 'no-store' });
      const j = await r.json();
      return j.ok ? j : null;
    } catch { return null; }
  }, 20000, 'server /api/state');
  ok('/api/state reports version ' + PKG.version, state.app && state.app.version === PKG.version, JSON.stringify(state.app));
  console.log('server on ' + BASE);

  // ---- headless Edge over CDP --------------------------------------------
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
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await reloadPage();

  // ---- 1. theme list names ------------------------------------------------
  const options = await evaluate(`[...document.querySelectorAll('#accent option')].map(o => [o.value, o.textContent.trim()])`);
  const values = options.map((o) => o[0]);
  const labels = options.map((o) => o[1]);
  ok('theme list has twitch violet and carcocan blood under their new ids',
    values.includes('twitch-violet') && values.includes('carcosan-blood'));
  ok('theme list labels read "twitch violet" and "carcosan blood"',
    labels.includes('twitch violet') && labels.includes('carcosan blood'));
  ok('old ids and old names are gone from the list',
    !values.includes('dusk-violet') && !values.includes('ember-amber')
    && !labels.includes('dusk violet') && !labels.includes('ember amber'));
  ok('the list still has all eight themes', options.length === 8, String(options.length));

  // ---- 2. colours ---------------------------------------------------------
  const accentNow = () => evaluate(`(() => {
    const cs = getComputedStyle(document.documentElement);
    return { accent: cs.getPropertyValue('--accent').trim(), on: cs.getPropertyValue('--on-accent').trim(),
             header: getComputedStyle(document.querySelector('header')).backgroundColor,
             attr: document.documentElement.dataset.accent, select: document.getElementById('accent').value };
  })()`);
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450); // the page transitions colour over 0.3 s
  let a = await accentNow();
  ok('twitch violet sets --accent to Twitch purple #9146ff', a.accent === 'rgb(145, 70, 255)' && a.attr === 'twitch-violet', JSON.stringify(a));
  ok('twitch violet paints the header rgb(145, 70, 255)', a.header === 'rgb(145, 70, 255)', a.header);
  ok('twitch violet puts white on it', a.on === 'rgb(255, 255, 255)' || a.on === '#ffffff', a.on);
  const storedViolet = await evaluate(`localStorage.getItem('categoryhopper.accent')`);
  ok('the picker saves the new id', storedViolet === 'twitch-violet', String(storedViolet));

  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'carcosan-blood'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);
  a = await accentNow();
  ok('carcosan blood keeps the old ember amber colour #fbbf24', a.accent === 'rgb(251, 191, 36)' && a.attr === 'carcosan-blood', JSON.stringify(a));

  // ---- 3. migration of saved old ids --------------------------------------
  await evaluate(`localStorage.setItem('categoryhopper.accent', 'dusk-violet')`);
  await reloadPage();
  a = await accentNow();
  const violetAfter = await evaluate(`localStorage.getItem('categoryhopper.accent')`);
  ok('a saved "dusk-violet" opens as Twitch Violet (and is rewritten to the new id)',
    a.attr === 'twitch-violet' && a.select === 'twitch-violet' && a.accent === 'rgb(145, 70, 255)' && violetAfter === 'twitch-violet',
    JSON.stringify({ a, violetAfter }));

  await evaluate(`localStorage.setItem('categoryhopper.accent', 'ember-amber')`);
  await reloadPage();
  a = await accentNow();
  const amberAfter = await evaluate(`localStorage.getItem('categoryhopper.accent')`);
  ok('a saved "ember-amber" opens as Carcosan Blood (and is rewritten to the new id)',
    a.attr === 'carcosan-blood' && a.select === 'carcosan-blood' && a.accent === 'rgb(251, 191, 36)' && amberAfter === 'carcosan-blood',
    JSON.stringify({ a, amberAfter }));

  // ---- 4. header logo -----------------------------------------------------
  const logo = await evaluate(`(async () => {
    const img = document.querySelector('header .mark img');
    const wrap = document.querySelector('header .mark');
    if (!img) return { ok: false };
    await img.decode().catch(() => {});
    const c = document.createElement('canvas'); c.width = 256; c.height = 256;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, 256, 256);
    const px = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
    const corner = px(0, 0), corner2 = px(255, 255);
    const data = g.getImageData(0, 0, 256, 256).data;
    let white = 0, cream = 0, violet = 0, black = 0, other = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], gg = data[i + 1], b = data[i + 2], al = data[i + 3];
      if (al < 200) continue;
      if (r > 245 && gg > 245 && b > 245) white++;
      else if (Math.abs(r - 235) <= 8 && Math.abs(gg - 232) <= 8 && Math.abs(b - 226) <= 8) cream++;
      else if (b > 220 && r >= 120 && r <= 180 && gg >= 45 && gg <= 105) violet++;
      else if (r < 30 && gg < 30 && b < 30) black++;
      else other++;
    }
    const box = wrap.getBoundingClientRect();
    const hb = document.querySelector('header').getBoundingClientRect();
    // Traced sticker geometry: one sticker box, two separate ear blades at the
    // top with the notch between them, one head run lower down.
    let sx0 = 256, sy0 = 256, sx1 = -1, sy1 = -1;
    const runsAt = (row) => {
      const out = []; let start = -1;
      for (let x = 0; x < 256; x++) {
        const on = data[(row * 256 + x) * 4 + 3] >= 200;
        if (on && start < 0) start = x;
        if (!on && start >= 0) { out.push([start, x - 1]); start = -1; }
      }
      if (start >= 0) out.push([start, 255]);
      return out;
    };
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 200) continue;
      const px = ((i - 3) / 4) % 256, py = Math.floor(((i - 3) / 4) / 256);
      if (px < sx0) sx0 = px; if (px > sx1) sx1 = px;
      if (py < sy0) sy0 = py; if (py > sy1) sy1 = py;
    }
    const sw = sx1 - sx0 + 1, sh = sy1 - sy0 + 1;
    const earsTop = runsAt(sy0 + Math.round(sh * 0.12));
    const headMid = runsAt(sy0 + Math.round(sh * 0.78));
    // Headset layering probe (256 viewBox): the band runs behind the face, so
    // the left eye / slash area must be cream with no violet on it, while the
    // band is still drawn across the left ear above the head edge.
    const violetIn = (x0, y0, x1, y1) => {
      let n = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = (y * 256 + x) * 4;
        const r = data[i], gg = data[i + 1], b = data[i + 2], al = data[i + 3];
        if (al >= 200 && b > 220 && r >= 120 && r <= 180 && gg >= 45 && gg <= 105) n++;
      }
      return n;
    };
    const leftEyeViolet = violetIn(58, 155, 95, 205);
    const leftEarBandViolet = violetIn(55, 90, 100, 125);
    return { ok: true, src: img.getAttribute('src'), natural: img.naturalWidth + 'x' + img.naturalHeight,
      text: wrap.textContent.trim(), tag: wrap.tagName, corner, corner2, white, cream, violet, black, other,
      w: Math.round(box.width), h: Math.round(box.height), headerH: Math.round(hb.height),
      silW: sw, silH: sh, earsTop, headMid, leftEyeViolet, leftEarBandViolet,
      filter: getComputedStyle(img).filter };
  })()`);
  ok('header logo is the SVG mascot mark, not the old white glyph',
    logo.ok && logo.src === '/icons/mark.svg?v=' + PKG.version && logo.natural === '256x256' && logo.text === '',
    JSON.stringify(logo));
  ok('header logo has a transparent background (corners alpha 0)', logo.corner[3] === 0 && logo.corner2[3] === 0, JSON.stringify(logo));
  ok('header logo is a rabbit-tech sticker: cream fill, black line, white keyline, Twitch Violet headset',
    logo.cream > 8000 && logo.black > 2000 && logo.white > 1500 && logo.violet > 1500 && logo.other < 4000,
    JSON.stringify({ cream: logo.cream, black: logo.black, white: logo.white, violet: logo.violet, other: logo.other }));
  ok('header logo is clickable artwork 40 px square inside the 50 px bar',
    logo.tag === 'BUTTON' && logo.w >= 38 && logo.w <= 44 && logo.w === logo.h && logo.h <= logo.headerH && logo.headerH === 50,
    JSON.stringify({ w: logo.w, h: logo.h, headerH: logo.headerH }));
  ok('header logo needs no CSS outline filter: the sticker carries its own black line and white keyline',
    logo.filter === 'none' || logo.filter === '' || logo.filter === 'none', logo.filter);
  ok('header logo is the traced rabbit: one sticker box, two ear blades split by the notch, one head run',
    logo.silW > 150 && logo.silW < 205 && logo.silH > 200 && logo.silH < 236
      && logo.silW / logo.silH > 0.72 && logo.silW / logo.silH < 0.92
      && logo.earsTop.length === 2 && logo.earsTop[0][1] < logo.earsTop[1][0] - 4
      && logo.headMid.length === 1,
    JSON.stringify({ silW: logo.silW, silH: logo.silH, ratio: +(logo.silW / logo.silH).toFixed(3), earsTop: logo.earsTop, headMid: logo.headMid }));
  ok('headband goes behind the face: the left eye/slash is cream, not violet, while the band still crosses the left ear',
    logo.leftEyeViolet === 0 && logo.leftEarBandViolet > 100,
    JSON.stringify({ leftEyeViolet: logo.leftEyeViolet, leftEarBandViolet: logo.leftEarBandViolet }));
  const appIconKept = await evaluate(`fetch('/icons/icon-512.png').then(r => r.ok)`);
  ok('the app icon is still shipped as before', appIconKept === true);

  // ---- 4b. title case and themed scrollbars -------------------------------
  const headTitle = await evaluate(`(() => {
    const t = document.querySelector('header .title');
    return { text: t.textContent.trim(), rendered: t.innerText.trim(), transform: getComputedStyle(t).textTransform, doc: document.title,
             build: document.documentElement.dataset.build || null };
  })()`);
  ok('the top bar reads CategoryHopper in the DOM and on screen (not lowercased)',
    headTitle.text === 'CategoryHopper' && headTitle.rendered === 'CategoryHopper'
      && headTitle.transform === 'none' && headTitle.doc === 'CategoryHopper', JSON.stringify(headTitle));
  ok('the page is built from the versioned app.js of this release', headTitle.build === PKG.version, String(headTitle.build));

  // Back to hopper orange for the scrollbar probe.
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);

  // A real overflowing box gets our custom scrollbar, not the OS one: the
  // rules set it 12 px wide, while the default in Edge is wider (~17 px).
  await evaluate(`(() => {
    const probe = document.createElement('div');
    probe.id = 'sbProbe';
    probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:80px;overflow-y:scroll;';
    const inner = document.createElement('div');
    inner.style.height = '400px';
    probe.appendChild(inner);
    document.body.appendChild(probe);
    return 0;
  })()`);
  const sbWidth = await evaluate(`(() => { const p = document.getElementById('sbProbe'); return p.offsetWidth - p.clientWidth; })()`);
  ok('scrollbars are the custom 12 px ones, not the default OS scrollbar', sbWidth === 12, String(sbWidth));
  const sbPseudo = () => evaluate(`(() => {
    const p = document.getElementById('sbProbe');
    const thumb = getComputedStyle(p, '::-webkit-scrollbar-thumb');
    const track = getComputedStyle(p, '::-webkit-scrollbar-track');
    return { thumb: thumb.backgroundColor, track: track.backgroundColor, radius: thumb.borderRadius };
  })()`);
  const sb0 = await sbPseudo();
  ok('scrollbar thumb is the selected accent (hopper orange), track is the theme line colour, rounded',
    sb0.thumb === 'rgb(255, 70, 18)' && sb0.track === 'rgb(26, 26, 26)' && sb0.radius === '6px', JSON.stringify(sb0));
  // They are theme variables, not fixed colours: the thumb follows the accent
  // and the track follows the light/dark --line.
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);
  let sbx = await sbPseudo();
  ok('picking a theme recolours the scrollbar thumb (twitch violet)', sbx.thumb === 'rgb(145, 70, 255)', JSON.stringify(sbx));
  await evaluate(`document.getElementById('theme').click()`);
  await sleep(450);
  sbx = await sbPseudo();
  ok('the light theme recolours the scrollbar track (line colour #9ca3ae)',
    sbx.track === 'rgb(156, 163, 174)' && sbx.thumb === 'rgb(145, 70, 255)', JSON.stringify(sbx));
  await evaluate(`document.getElementById('theme').click()`);
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);
  await evaluate(`(() => { document.getElementById('sbProbe').remove(); return 0; })()`);

  // ---- 4c. 2026-12 (2.4.0): startup, minimize on close, OBS live state ----
  const newUi = await evaluate(`(() => {
    const $id = (id) => document.getElementById(id);
    const has = (id) => !!$id(id);
    return {
      present: ['startupToggle','minimizeToggle','obsFollowToggle','obsHost','obsPort','obsPassword','obsSave','obsStatus','watchObs','quitBtn'].every(has),
      startupChecked: $id('startupToggle') && $id('startupToggle').getAttribute('aria-checked'),
      minimizeChecked: $id('minimizeToggle') && $id('minimizeToggle').getAttribute('aria-checked'),
      obsChecked: $id('obsFollowToggle') && $id('obsFollowToggle').getAttribute('aria-checked'),
      host: $id('obsHost') && $id('obsHost').value,
      port: $id('obsPort') && $id('obsPort').value,
      pwType: $id('obsPassword') && $id('obsPassword').type,
      obsStatus: $id('obsStatus') && $id('obsStatus').textContent,
      windowFine: $id('windowFine') && $id('windowFine').textContent,
    };
  })()`);
  ok('2.4.0 controls exist: launch at startup, minimize on close, OBS group, quit',
    newUi.present && newUi.pwType === 'password', JSON.stringify(newUi));
  ok('the new switches start off; OBS host/port default to 127.0.0.1:4455',
    newUi.startupChecked === 'false' && newUi.minimizeChecked === 'false' && newUi.obsChecked === 'false'
      && newUi.host === '127.0.0.1' && newUi.port === '4455', JSON.stringify(newUi));
  ok('the OBS status line starts with follow off', /OBS follow is off/.test(newUi.obsStatus || ''), newUi.obsStatus);
  ok('a source run says launch at startup needs the packaged exe',
    /running from source/.test(newUi.windowFine || ''), newUi.windowFine);

  // minimize on close: click -> POST /api/window-settings -> saved -> switch on
  await evaluate(`document.getElementById('minimizeToggle').click()`);
  await waitFor(async () => await evaluate(`document.getElementById('minimizeToggle').getAttribute('aria-checked') === 'true'`), 6000, 'minimize on close on');
  const minSaved = await evaluate(`fetch('/api/settings').then(r => r.json()).then(j => j.window)`);
  ok('minimize on close is saved by the server (settings.json / /api/settings)',
    minSaved && minSaved.minimizeOnClose === true, JSON.stringify(minSaved));
  // launch at startup from a source server: honest refusal, switch stays off
  await evaluate(`document.getElementById('startupToggle').click()`);
  await waitFor(async () => await evaluate(`/packaged CategoryHopper\\.exe|running from source/.test(document.getElementById('windowFine').textContent)`), 6000, 'startup refusal shown');
  const startupAfter = await evaluate(`({ checked: document.getElementById('startupToggle').getAttribute('aria-checked'), fine: document.getElementById('windowFine').textContent })`);
  ok('clicking launch at startup from source shows the reason and leaves the switch off',
    startupAfter.checked === 'false', JSON.stringify(startupAfter));

  // OBS follow with nothing on 127.0.0.1:4455: honest "not connected", never blocks the page
  await evaluate(`document.getElementById('obsFollowToggle').click()`);
  await waitFor(async () => await evaluate(`document.getElementById('obsFollowToggle').getAttribute('aria-checked') === 'true'`), 6000, 'OBS follow on');
  await waitFor(async () => await evaluate(`/OBS: (not connected|connecting)/.test(document.getElementById('obsStatus').textContent)`), 12000, 'OBS not-connected status');
  const obsUi = await evaluate(`({ status: document.getElementById('obsStatus').textContent, watch: document.getElementById('watchState').textContent, follow: document.getElementById('obsFollowToggle').getAttribute('aria-checked') })`);
  ok('OBS with nothing listening reads "not connected" (or connecting), honestly',
    /OBS: (not connected|connecting)/.test(obsUi.status), JSON.stringify(obsUi));
  ok('the watcher toggle is still usable while OBS is not connected', obsUi.follow === 'true');
  // and back off so the rest of the page is in its normal state
  await evaluate(`document.getElementById('obsFollowToggle').click()`);
  await waitFor(async () => await evaluate(`document.getElementById('obsFollowToggle').getAttribute('aria-checked') === 'false'`), 6000, 'OBS follow off');

  // ---- 5. the easter egg: 17 clicks ---------------------------------------
  const rainbowState = () => evaluate(`(() => {
    const cs = getComputedStyle(document.documentElement);
    return { cls: document.documentElement.classList.contains('rainbow'),
             accent: cs.getPropertyValue('--accent').trim(),
             anim: cs.animationName, header: getComputedStyle(document.querySelector('header')).backgroundColor,
             shadow: getComputedStyle(document.querySelector('header')).boxShadow };
  })()`);
  const clickMark = (n) => evaluate(`(() => { const m = document.getElementById('mark'); for (let i = 0; i < ${n}; i++) m.click(); return 0; })()`);

  // clean starting point: hopper orange, no rainbow
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  if (await evaluate(`document.documentElement.classList.contains('rainbow')`)) await clickMark(3);

  await clickMark(16);
  let r = await rainbowState();
  ok('16 clicks: nothing happens', r.cls === false && r.anim === 'none', JSON.stringify(r));
  await clickMark(1);
  await sleep(450); // the header colour transitions over 0.3 s
  r = await rainbowState();
  ok('17th click: html.rainbow is on', r.cls === true, JSON.stringify(r));
  ok('rainbow mode runs the slow animation', r.anim === 'rainbow-accent', r.anim);
  const dur = await evaluate(`getComputedStyle(document.documentElement).animationDuration`);
  ok('the cycle is slow (12 s)', dur === '12s', dur);
  const firstAccent = r.accent, firstHeader = r.header;
  // the header follows --accent through its 0.3 s colour transition, so while
  // the accent is animating it trails a frame or two behind; both must have
  // left the static hopper orange.
  ok('rainbow mode tints the header with the animated accent',
    firstAccent !== 'rgb(255, 70, 18)' && firstHeader !== 'rgb(255, 70, 18)',
    firstAccent + ' / ' + firstHeader);
  ok('rainbow mode adds a neon glow on the header', r.shadow !== 'none' && r.shadow.includes('28px'), r.shadow);
  await sleep(1400);
  r = await rainbowState();
  ok('the colour moves on its own (different after 1.4 s)',
    r.accent !== firstAccent && r.header !== firstHeader, firstAccent + ' -> ' + r.accent);

  // the scrollbar handle joins the rainbow because its thumb reads --accent
  await evaluate(`(() => {
    const probe = document.createElement('div');
    probe.id = 'sbProbe';
    probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:80px;overflow-y:scroll;';
    const inner = document.createElement('div');
    inner.style.height = '400px';
    probe.appendChild(inner);
    document.body.appendChild(probe);
    return 0;
  })()`);
  const rb1 = await sbPseudo();
  await sleep(1200);
  const rb2 = await sbPseudo();
  ok('rainbow mode colours the scrollbar thumb with the animated accent',
    rb1.thumb !== 'rgb(255, 70, 18)' && rb2.thumb !== rb1.thumb, JSON.stringify({ rb1, rb2 }));
  await evaluate(`(() => { document.getElementById('sbProbe').remove(); return 0; })()`);

  await clickMark(2);
  r = await rainbowState();
  ok('2 clicks while rainbow is on: still on (3 are needed)', r.cls === true, JSON.stringify(r));
  await clickMark(1);
  await sleep(450);
  r = await rainbowState();
  ok('3 clicks while rainbow is on: it turns off', r.cls === false && r.anim === 'none', JSON.stringify(r));
  const back = await accentNow();
  ok('the accent selected before the easter egg is back (hopper orange)',
    back.accent === 'rgb(255, 70, 18)' && back.header === 'rgb(255, 70, 18)' && back.attr === 'hopper-orange', JSON.stringify(back));

  // picking a theme from the list also stops rainbow mode and takes over
  await clickMark(17);
  await sleep(450);
  r = await rainbowState();
  ok('rainbow on again for the theme-pick check', r.cls === true);
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);
  r = await rainbowState();
  const picked = await accentNow();
  ok('picking a theme while rainbow is on turns rainbow off', r.cls === false && r.anim === 'none', JSON.stringify(r));
  ok('the picked theme colour takes over (twitch violet)',
    picked.accent === 'rgb(145, 70, 255)' && picked.header === 'rgb(145, 70, 255)' && picked.attr === 'twitch-violet', JSON.stringify(picked));
  await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(450);

  // ---- 6. prefers-reduced-motion ------------------------------------------
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, sessionId);
  await clickMark(17);
  await sleep(450);
  r = await rainbowState();
  ok('prefers-reduced-motion: rainbow on, animation stopped', r.cls === true && r.anim === 'none', JSON.stringify(r));
  ok('prefers-reduced-motion: one still rainbow colour (hsl(270 100% 70%))', r.accent === 'rgb(179, 102, 255)', r.accent);
  await cdp('Emulation.setEmulatedMedia', { features: [] }, sessionId);
  await clickMark(3);
  r = await rainbowState();
  ok('rainbow off again after the reduced-motion check (3 clicks)', r.cls === false);

  // ---- 7. screenshots for Dolac -------------------------------------------
  if (SHOTS) {
    // header with the white logo, on the default instrument colour
    await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); document.documentElement.classList.remove('rainbow'); })()`);
    await sleep(400);
    await shots('01-header-white-logo.png', { x: 0, y: 0, width: 1280, height: 120 });
    await shots('02-page-default.png');

    // the theme list, expanded so every name is visible, on Twitch Violet
    await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); s.size = 9; s.style.position = 'fixed'; s.style.top = '56px'; s.style.left = '640px'; s.style.zIndex = '9999'; s.style.background = 'var(--panel)'; s.style.color = 'var(--text)'; })()`);
    await sleep(400);
    await shots('03-theme-list-twitch-violet-carcosan-blood.png');
    await evaluate(`(() => { const s = document.getElementById('accent'); s.size = 0; s.style = ''; })()`);

    // rainbow easter egg, mid-cycle, on the default accent
    await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await clickMark(17);
    await sleep(900);
    await shots('04-rainbow-easter-egg.png');
    await sleep(2500);
    await shots('05-rainbow-easter-egg-later.png', { x: 0, y: 0, width: 1280, height: 120 });
    await clickMark(3);
    await sleep(450);

    // the themed scrollbar: an overflowing pane beside the page.
    await evaluate(`(() => {
      const box = document.createElement('div');
      box.id = 'shotScroll';
      box.style.cssText = 'position:fixed;right:16px;top:70px;width:360px;height:320px;overflow-y:scroll;background:var(--panel);border:1px solid var(--line);padding:12px;z-index:50;font-size:20px;';
      box.innerHTML = Array.from({ length: 20 }, (_, i) => '<div>row ' + (i + 1) + ' &mdash; theme scrollbar</div>').join('');
      document.body.appendChild(box);
      return 0;
    })()`);
    await sleep(300);
    await shots('06-scrollbar-normal.png');
    await clickMark(17);
    await sleep(900);
    await shots('07-scrollbar-rainbow.png');
    await clickMark(3);

    // the outlined 40 px mark on the bright themes and the light theme
    await sleep(450);
    await shots('08-header-mark-hopper-orange.png', { x: 0, y: 0, width: 640, height: 120 });
    await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'twitch-violet'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(450);
    await shots('09-header-mark-twitch-violet.png', { x: 0, y: 0, width: 640, height: 120 });
    await evaluate(`document.getElementById('theme').click()`);
    await sleep(450);
    await shots('10-header-mark-light.png', { x: 0, y: 0, width: 640, height: 120 });
    await evaluate(`document.getElementById('theme').click()`);
    await evaluate(`(() => { const s = document.getElementById('accent'); s.value = 'hopper-orange'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(450);

    // 2.4.0: the watcher + OBS live state block, and the "this PC" block
    await evaluate(`document.querySelector('#obsBlock').scrollIntoView({ block: 'start' })`);
    await sleep(350);
    await shots('11-obs-live-state-settings.png');
    await evaluate(`document.querySelector('#windowBlock').scrollIntoView({ block: 'start' })`);
    await sleep(350);
    await shots('12-launch-at-startup-minimize-on-close.png');
    await evaluate(`window.scrollTo(0, 0)`);
    await sleep(250);
  }
} catch (err) {
  fail++;
  console.log('  FAIL harness aborted  -> ' + (err && err.stack ? err.stack : err));
} finally {
  try { if (ws) ws.close(); } catch { /* closed */ }
  for (const pid of children.reverse()) await killTree(pid);
  await sleep(300);
  await fsp.rm(WORK, { recursive: true, force: true }).catch(() => {});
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
