'use strict';
/*
 * tools/check-obs-follow.mjs — OBS live state -> watcher, end to end
 *
 *   A. the pure follow rule (obs-follow.js): live edges, manual override while
 *      live, stream end, follow off
 *   B. the obs-websocket 5.x authentication vector from the protocol docs
 *   C. THE REAL SERVER against a mock OBS WebSocket server (obs-websocket 5.x
 *      handshake: Hello with challenge/salt, Identify with the SHA-256 answer,
 *      Identified, StreamStateChanged events, GetStreamStatus) and a stubbed
 *      Twitch, on a spare 479x port with a throwaway data folder:
 *        - follow on, password stored encrypted (not in settings.json, not in
 *          the console ring, not in /api/state or /api/settings)
 *        - stream live -> watcher on; stream ends -> watcher off
 *        - manual off while live sticks until the next live edge
 *        - manual on while live, then stream ends -> off; next live -> on
 *        - OBS disconnect keeps the manual override across the reconnect
 *        - follow off leaves manual control
 *        - a wrong password reports "auth-failed" specifically
 *
 * Nothing here touches Dolac's real OBS, Twitch, or port 4780.
 * Run: node tools/check-obs-follow.mjs
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PORT = Number(process.env.CATEGORYHOPPER_OBS_TEST_PORT || 4797);
const BASE = 'http://127.0.0.1:' + PORT;
const WORK = path.join(HERE, '..', '.tmp-obs-follow');
const DATA = path.join(WORK, 'data');

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000, label = 'condition') {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try { const v = await fn(); if (v) return v; } catch (err) { last = err; }
    await sleep(100);
  }
  throw new Error('timeout waiting for ' + label + (last ? ' (' + last.message + ')' : ''));
}

/* ------------------------------------------------------------------ */
/* A minimal obs-websocket 5.x server (RFC 6455 handshake + text frames) */
/* ------------------------------------------------------------------ */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  let head;
  if (payload.length < 126) {
    head = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, payload]);
}

function wsCloseFrame(code) {
  const b = Buffer.alloc(4);
  b[0] = 0x88; b[1] = 2;
  b.writeUInt16BE(code, 2);
  return b;
}

/** Parse whatever complete frames sit in `buf`; returns {frames, rest}. */
function wsParse(buf) {
  const frames = [];
  let at = 0;
  while (buf.length - at >= 2) {
    const b0 = buf[at], b1 = buf[at + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = at + 2;
    if (len === 126) { if (buf.length < p + 2) break; len = buf.readUInt16BE(p); p += 2; }
    else if (len === 127) { if (buf.length < p + 8) break; len = Number(buf.readBigUInt64BE(p)); p += 8; }
    const maskLen = masked ? 4 : 0;
    if (buf.length < p + maskLen + len) break;
    const mask = masked ? buf.subarray(p, p + 4) : null;
    p += maskLen;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    frames.push({ opcode, data });
    at = p + len;
  }
  return { frames, rest: buf.subarray(at) };
}

function createMockObs({ password = '', live = false } = {}) {
  const state = { password, live, connections: 0, identified: 0, sockets: new Set() };
  const challenge = '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=';
  const salt = 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=';
  const expectedAuth = (pw) => crypto.createHash('sha256')
    .update(crypto.createHash('sha256').update(pw + salt).digest('base64') + challenge)
    .digest('base64');

  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    state.connections += 1;
    state.sockets.add(socket);
    let buf = Buffer.alloc(0);
    const send = (obj) => { try { socket.write(wsFrame(JSON.stringify(obj))); } catch { /* closed */ } };
    const close = (code) => { try { socket.write(wsCloseFrame(code)); } catch { /* closed */ } try { socket.end(); } catch { /* closed */ } };

    // Hello (op 0). Authentication object present when a password is set.
    const hello = { op: 0, d: { obsWebSocketVersion: '5.5.2', rpcVersion: 1 } };
    if (state.password) hello.d.authentication = { challenge, salt };
    send(hello);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = wsParse(buf);
      buf = parsed.rest;
      for (const f of parsed.frames) {
        if (f.opcode === 8) { try { socket.end(); } catch { /* closed */ } continue; }
        if (f.opcode !== 1) continue;
        let msg;
        try { msg = JSON.parse(f.data.toString('utf8')); } catch { continue; }
        if (msg.op === 1) { // Identify
          const d = msg.d || {};
          if (state.password) {
            if (!d.authentication || d.authentication !== expectedAuth(state.password)) {
              close(4009);
              return;
            }
          }
          state.identified += 1;
          send({ op: 2, d: { negotiatedRpcVersion: 1 } });
        } else if (msg.op === 6 && msg.d && msg.d.requestType === 'GetStreamStatus') {
          send({
            op: 7,
            d: {
              requestType: 'GetStreamStatus', requestId: msg.d.requestId,
              requestStatus: { result: true, code: 100 },
              responseData: { outputActive: state.live, outputReconnecting: false, outputBytes: 0 },
            },
          });
        }
      }
    });
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => state.sockets.delete(socket));
  });

  return {
    state,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    /** Push a StreamStateChanged event to every identified client. */
    setLive(active) {
      state.live = active;
      const frame = wsFrame(JSON.stringify({
        op: 5,
        d: {
          eventType: 'StreamStateChanged',
          eventIntent: 64,
          eventData: { outputActive: active, outputState: active ? 'OBS_WEBSOCKET_OUTPUT_STARTED' : 'OBS_WEBSOCKET_OUTPUT_STOPPED' },
        },
      }));
      for (const s of state.sockets) { try { s.write(frame); } catch { /* closed */ } }
    },
    /** Drop every client socket, as OBS quitting would. */
    dropClients() {
      for (const s of [...state.sockets]) { try { s.destroy(); } catch { /* closed */ } }
      state.sockets.clear();
    },
    async close() {
      for (const s of [...state.sockets]) { try { s.destroy(); } catch { /* closed */ } }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/* ------------------------------------------------------------------ */
/* A. the pure rule                                                    */
/* ------------------------------------------------------------------ */

const follow = await import(pathToFileURL(path.join(ROOT, 'obs-follow.js')).href).then((m) => m.default || m);

console.log('\nA. follow rule (pure)\n');
{
  let st = follow.createFollowState();
  let r = follow.status(st, true);
  ok('follow off: OBS live does nothing', r.action === 'none' && st.live === null);
  st = follow.setFollow(st, true).state;
  r = follow.status(st, true);
  ok('follow on + first status live -> arm', r.action === 'arm' && r.edge === true);
  st = r.state;
  r = follow.status(st, true);
  ok('OBS still live is not an edge: no second arm', r.action === 'none' && r.edge === false);
  st = follow.manual(st, false);
  r = follow.status(st, true);
  ok('manual off while live: OBS saying live again does not re-arm', r.action === 'none' && st.override === 'off');
  r = follow.status(st, false);
  ok('stream ends -> disarm even after a manual flip', r.action === 'disarm' && r.edge === true);
  st = r.state;
  r = follow.status(st, true);
  ok('next live edge arms again and clears the override', r.action === 'arm' && r.state.override === null);
  st = follow.manual(r.state, true);
  r = follow.status(st, false);
  ok('manually turned on while live, stream ends -> disarm', r.action === 'disarm');
  st = follow.setFollow(r.state, false).state;
  r = follow.status(st, true);
  ok('follow switched off: OBS live is ignored and the override is cleared', r.action === 'none' && st.override === null && st.live === null);
  // reconnect: the caller keeps the remembered live state, so a manual stop
  // is not undone by the first status after reconnecting
  st = follow.setFollow(follow.createFollowState(), true).state;
  st = follow.status(st, true).state;
  st = follow.manual(st, false);
  r = follow.status(st, true);
  ok('after a reconnect (same live state) a manual stop still sticks', r.action === 'none' && r.state.override === 'off');
}

/* ------------------------------------------------------------------ */
/* B. the protocol's own authentication example                        */
/* ------------------------------------------------------------------ */

const obsClient = await import(pathToFileURL(path.join(ROOT, 'obs-client.js')).href).then((m) => m.default || m);
console.log('\nB. obs-websocket authentication (protocol steps)\n');
{
  // The protocol (obs-websocket docs/generated/protocol.md, Authentication):
  //   secret = base64(sha256(password + salt))
  //   auth   = base64(sha256(secret + challenge))
  // Recomputed here step by step with node:crypto, independent of obs-client.js.
  const pw = 'supersecretpassword';
  const salt = 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=';
  const challenge = '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=';
  const sha = (s) => crypto.createHash('sha256').update(s).digest('base64');
  const expected = sha(sha(pw + salt) + challenge);
  ok('obsAuthString matches the two-step SHA-256 answer the protocol specifies',
    obsClient.obsAuthString(pw, salt, challenge) === expected, obsClient.obsAuthString(pw, salt, challenge));
  ok('the answer is a 44-character base64 SHA-256 digest', /^[A-Za-z0-9+/]{43}=$/.test(expected), expected);
  ok('a different password gives a different answer',
    obsClient.obsAuthString('other', salt, challenge) !== expected);
  ok('Identify subscribes to Outputs (1 << 6), the category StreamStateChanged is in',
    obsClient.EVENT_SUBSCRIPTION_OUTPUTS === 64);
  ok('AuthenticationFailed is close code 4009', obsClient.CLOSE_AUTH_FAILED === 4009);
}

/* ------------------------------------------------------------------ */
/* C. the real server + mock OBS                                       */
/* ------------------------------------------------------------------ */

console.log('\nC. server: OBS live state -> watcher (mock obs-websocket + stubbed Twitch)\n');

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
const STUB_LOG = path.join(WORK, 'stub.log');

const mock = createMockObs({ password: 's3cret-obs-pw', live: false });
const OBS_PORT = await mock.listen();

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await res.json(); } catch { j = null; }
  return { status: res.status, body: j };
}
const stateNow = async () => (await api('/api/state')).body;

const child = spawn(process.execPath, [
  '--require', path.join(ROOT, 'tools', 'stub-twitch.cjs'),
  path.join(ROOT, 'server.js'),
], {
  cwd: ROOT,
  env: Object.assign({}, process.env, {
    CATEGORYHOPPER_PORT: String(PORT),
    TCS_DATA_DIR: DATA,
    TCS_STUB_LOG: STUB_LOG,
    // no GitHub call from a test
    CH_UPDATE_API: 'http://127.0.0.1:9/releases/latest',
    CH_UPDATE_TIMEOUT_MS: '400',
    CH_UPDATE_SKIP_MS: '0',
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let out = '';
child.stdout.on('data', (d) => { out += d.toString(); });
child.stderr.on('data', (d) => { out += d.toString(); });

try {
  await waitFor(async () => { try { return (await fetch(BASE + '/api/state')).ok; } catch { return false; } }, 20000, 'server boot');

  // link through the app's own PKCE flow against the stubbed Twitch
  const link = await api('/api/link', {});
  const lstate = new URL(link.body.url).searchParams.get('state');
  const cb = await fetch(BASE + '/api/twitch/callback?code=stub-code&state=' + encodeURIComponent(lstate));
  ok('the app links against the stubbed Twitch', cb.ok);

  // wait for the boot Steam scan so arming has an index
  await waitFor(async () => !(await stateNow()).scanning, 180000, 'steam scan');

  let st = await stateNow();
  ok('fresh state: OBS follow off, not connected, no live state', st.obs.follow === false && st.obs.live === null && st.obs.connection === 'off' && st.obs.hasPassword === false, JSON.stringify(st.obs));
  ok('/api/state carries window settings (minimizeOnClose off, launchAtStartup off)',
    st.window && st.window.minimizeOnClose === false && st.window.launchAtStartup === false, JSON.stringify(st.window));

  // ---- settings: host/port/password, follow on ----
  const saved = await api('/api/obs', { follow: true, host: '127.0.0.1', port: OBS_PORT, password: 's3cret-obs-pw' });
  ok('saving OBS settings answers ok, follow on, hasPassword true, never the password',
    saved.status === 200 && saved.body.ok === true && saved.body.obs.follow === true && saved.body.obs.hasPassword === true
      && !JSON.stringify(saved.body).includes('s3cret-obs-pw'), JSON.stringify(saved.body));

  await waitFor(async () => (await stateNow()).obs.connection === 'connected', 8000, 'OBS connected');
  st = await stateNow();
  ok('OBS connects (Hello -> Identify with auth -> Identified)', st.obs.connection === 'connected' && mock.state.identified >= 1);
  await waitFor(async () => (await stateNow()).obs.live === false, 5000, 'initial GetStreamStatus');
  ok('GetStreamStatus on connect says offline; the watcher stays off', (await stateNow()).watching === false);
  ok('the password is not in settings.json', !fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8').includes('s3cret-obs-pw'));
  ok('the password is stored encrypted in data/obs.enc and not readable there',
    fs.existsSync(path.join(DATA, 'obs.enc')) && !fs.readFileSync(path.join(DATA, 'obs.enc'), 'utf8').includes('s3cret-obs-pw'));
  const settingsGet = await api('/api/settings');
  ok('/api/settings has no password either', !JSON.stringify(settingsGet.body).includes('s3cret-obs-pw') && settingsGet.body.obs.hasPassword === true);

  // ---- stream live -> watcher on ----
  mock.setLive(true);
  await waitFor(async () => {
    const s = await stateNow();
    return s.watching === true && s.obs.live === true && s.watchOrigin === 'obs';
  }, 8000, 'watcher on after live');
  st = await stateNow();
  ok('OBS live -> watcher turns on by itself', st.watching === true && st.obs.live === true && st.watchOrigin === 'obs', JSON.stringify({ watching: st.watching, live: st.obs && st.obs.live, origin: st.watchOrigin }));
  const savedJson = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'));
  ok('watchOn true is persisted in settings.json', savedJson.watchOn === true);
  let con = (await api('/api/console')).body.lines.map((l) => l.text).join('\n');
  ok('the console logs the OBS trigger', /\[obs\] stream started — watcher on/.test(con), con.split('\n').slice(-6).join(' | '));

  // ---- manual off while live sticks ----
  mock.setLive(true); // the same state again: not an edge
  await sleep(400);
  ok('OBS repeating live does not re-arm anything', (await stateNow()).watching === true);
  let w = await api('/api/watch', { enabled: false });
  ok('manual off while live succeeds', w.status === 200 && w.body.armed === false);
  st = await stateNow();
  ok('watcher is off and the override is recorded', st.watching === false && st.obs.override === 'off');
  mock.setLive(true);
  await sleep(700);
  ok('OBS saying live again does NOT re-arm after a manual stop', (await stateNow()).watching === false);
  mock.setLive(false);
  await sleep(300);

  // ---- next live edge arms again ----
  mock.setLive(true);
  await waitFor(async () => (await stateNow()).watching === true, 8000, 'watcher on at next live edge');
  st = await stateNow();
  ok('next live edge arms again and clears the manual override', st.watching === true && st.obs.override === null);

  // ---- manual on while live, then stream ends -> off ----
  await api('/api/watch', { enabled: false });
  await sleep(150);
  w = await api('/api/watch', { enabled: true });
  ok('manual on while live works', w.status === 200 && w.body.armed === true);
  mock.setLive(false);
  await waitFor(async () => (await stateNow()).watching === false, 8000, 'watcher off after stream end');
  ok('OBS stream ended -> watcher off (even after a manual on)', (await stateNow()).watching === false);

  // ---- live again, manual off, OBS disconnect + reconnect keeps the override ----
  mock.setLive(true);
  await waitFor(async () => (await stateNow()).watching === true, 8000, 'watcher on for the disconnect check');
  await api('/api/watch', { enabled: false });
  await sleep(200);
  mock.dropClients();
  await waitFor(async () => (await stateNow()).obs.connection !== 'connected', 5000, 'OBS disconnect noticed');
  st = await stateNow();
  ok('OBS gone: status says not connected, not an error crash', ['unreachable', 'connecting'].includes(st.obs.connection), st.obs.connection);
  await waitFor(async () => (await stateNow()).obs.connection === 'connected', 10000, 'OBS reconnect');
  await sleep(500);
  st = await stateNow();
  ok('after reconnect the manual stop still holds (no new live edge)', st.watching === false && st.obs.live === true && st.obs.override === 'off');
  mock.setLive(false);
  await sleep(300);

  // ---- follow off leaves manual control ----
  mock.setLive(true);
  await waitFor(async () => (await stateNow()).watching === true, 8000, 'armed before follow-off check');
  const off = await api('/api/obs', { follow: false });
  ok('follow off answers ok and connection becomes off', off.status === 200 && off.body.obs.follow === false && off.body.obs.connection === 'off');
  await api('/api/watch', { enabled: false });
  mock.setLive(true);
  await sleep(800);
  ok('with follow off, OBS live events no longer touch the watcher', (await stateNow()).watching === false);
  w = await api('/api/watch', { enabled: true });
  ok('with follow off, the manual toggle works', w.status === 200 && w.body.armed === true);
  await api('/api/watch', { enabled: false });

  // ---- wrong password -> auth-failed specifically ----
  mock.state.password = 'the-real-obs-pw';
  const bad = await api('/api/obs', { follow: true, password: 'not-the-password' });
  ok('wrong password request is accepted as settings (connection is tested, not refused)', bad.status === 200);
  await waitFor(async () => (await stateNow()).obs.connection === 'auth-failed', 8000, 'auth-failed');
  st = await stateNow();
  ok('OBS auth failure is reported specifically', st.obs.connection === 'auth-failed' && /password rejected/i.test(st.obs.status), st.obs.status);
  ok('the failed password never reaches the status', !JSON.stringify(st.obs).includes('not-the-password'));
  // manual toggle still works while OBS is not connecting
  w = await api('/api/watch', { enabled: true });
  ok('a failed OBS connection does not block the manual watcher toggle', w.status === 200 && w.body.armed === true);
  await api('/api/watch', { enabled: false });

  // ---- nothing secret in the console ring or the logs ----
  con = (await api('/api/console')).body.lines.map((l) => l.text).join('\n');
  const logFile = fs.existsSync(path.join(DATA, 'server.log')) ? fs.readFileSync(path.join(DATA, 'server.log'), 'utf8') : '';
  ok('the OBS password is never in the console ring or server.log',
    !con.includes('s3cret-obs-pw') && !con.includes('not-the-password') && !logFile.includes('s3cret-obs-pw') && !logFile.includes('not-the-password'));

  // ---- disconnecting follow turns the client off for good ----
  await api('/api/obs', { follow: false });
  st = await stateNow();
  ok('follow off: connection off, live unknown again', st.obs.connection === 'off' && st.obs.live === null && st.obs.follow === false);
} catch (err) {
  fail++;
  console.log('  FAIL harness aborted  -> ' + (err && err.stack ? err.stack : err));
} finally {
  try { child.kill(); } catch { /* gone */ }
  await sleep(400);
  await mock.close();
  fs.rmSync(WORK, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
if (fail) console.log('server output was:\n' + out);
process.exit(fail ? 1 : 0);
