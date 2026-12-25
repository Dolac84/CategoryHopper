'use strict';

/* =====================================================================
 * obs-client.js — "is OBS live?" from obs-websocket 5.x, no npm packages
 * =====================================================================
 *
 * OBS Studio 28+ ships obs-websocket 5.x, listening on ws://127.0.0.1:4455 by
 * default. Its protocol (obsproject/obs-websocket, docs/generated/protocol.md):
 *
 *   server -> Hello        {op:0, d:{rpcVersion, authentication?:{challenge, salt}}}
 *   client -> Identify     {op:1, d:{rpcVersion:1, authentication?, eventSubscriptions}}
 *   server -> Identified   {op:2, d:{negotiatedRpcVersion}}
 *   server -> Event        {op:5, d:{eventType, eventIntent, eventData}}
 *   client -> Request      {op:6, d:{requestType, requestId, requestData?}}
 *   server -> RequestResponse {op:7, d:{requestType, requestId, requestStatus, responseData}}
 *
 * Authentication, as the protocol defines it:
 *   secret = base64(sha256(password + salt))
 *   auth   = base64(sha256(secret + challenge))
 * A wrong password is answered by the server closing the socket with code
 * 4009 (AuthenticationFailed), which is reported as its own state.
 *
 * Two ways the live state arrives, both used:
 *   - StreamStateChanged events (an Outputs-category event, subscription
 *     bit (1 << 6)), eventData.outputActive true/false
 *   - GetStreamStatus once after identifying, so an app started while the
 *     stream is already running knows at once
 *
 * The transport is the WebSocket client built into Node (global WebSocket,
 * Node 22+; the bundled runtime is Node 24). No npm dependency was added.
 * A Node without a global WebSocket simply reports "not available".
 *
 * The password only ever exists inside the Identify frame. It is never logged,
 * never returned in a status, and the logger scrubs the word anyway.
 * ===================================================================== */

const crypto = require('node:crypto');

const EVENT_SUBSCRIPTION_OUTPUTS = 1 << 6;
const CLOSE_AUTH_FAILED = 4009;

/** The Identify authentication string, exactly as the protocol specifies. */
function obsAuthString(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(String(password) + String(salt)).digest('base64');
  return crypto.createHash('sha256').update(secret + String(challenge)).digest('base64');
}

/**
 * @param {object} opts
 * @param {() => ({host?:string, port?:number, password?:string|null})} opts.getConfig
 * @param {(s:{connection:string, error:string|null}) => void} [opts.onStatus]
 * @param {(live:boolean) => void} [opts.onLive]
 * @param {(msg:string) => void} [opts.log]
 * @param {any} [opts.WebSocketImpl]   override for tests (default: global WebSocket)
 * @param {number} [opts.retryBaseMs]  first reconnect wait
 * @param {number} [opts.retryMaxMs]
 * @param {number} [opts.authRetryMs]  wait after a rejected password
 * @param {number} [opts.helloTimeoutMs]
 */
function createObsClient(opts = {}) {
  const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : () => ({ host: '127.0.0.1', port: 4455, password: null });
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};
  const onLive = typeof opts.onLive === 'function' ? opts.onLive : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const WS = opts.WebSocketImpl || (typeof WebSocket === 'function' ? WebSocket : null);
  const retryBaseMs = Number(opts.retryBaseMs) > 0 ? Number(opts.retryBaseMs) : 1500;
  const retryMaxMs = Number(opts.retryMaxMs) > 0 ? Number(opts.retryMaxMs) : 15000;
  const authRetryMs = Number(opts.authRetryMs) > 0 ? Number(opts.authRetryMs) : 15000;
  const helloTimeoutMs = Number(opts.helloTimeoutMs) > 0 ? Number(opts.helloTimeoutMs) : 5000;

  let running = false;
  let generation = 0;
  let socket = null;
  let retryTimer = null;
  let helloTimer = null;
  let attempts = 0;
  let status = { connection: 'off', error: null };

  function setStatus(connection, error) {
    if (status.connection === connection && (status.error || null) === (error || null)) return;
    status = { connection, error: error || null };
    try { onStatus(status); } catch { /* a listener must not break the client */ }
  }

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
  }

  function closeSocket() {
    const s = socket;
    socket = null;
    if (!s) return;
    try { s.close(); } catch { /* already gone */ }
    try { if (typeof s.terminate === 'function') s.terminate(); } catch { /* not supported */ }
  }

  function scheduleRetry(why, waitMs) {
    if (!running) return;
    clearTimers();
    closeSocket();
    const wait = Math.max(250, waitMs);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, wait);
    if (retryTimer.unref) retryTimer.unref();
    return why;
  }

  function send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* the close handler will run */ }
  }

  function connect() {
    if (!running) return;
    clearTimers();
    closeSocket();
    const myGen = ++generation;
    const cfg = getConfig() || {};
    const host = String(cfg.host || '127.0.0.1').trim() || '127.0.0.1';
    const port = Number(cfg.port) || 4455;
    const password = cfg.password == null ? '' : String(cfg.password);
    const addr = host + ':' + port;

    if (!WS) {
      setStatus('unsupported', 'this Node runtime has no built-in WebSocket');
      return;
    }
    setStatus('connecting', null);

    let ws;
    try {
      ws = new WS('ws://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port + '/');
    } catch (err) {
      setStatus('unreachable', 'OBS is not reachable at ' + addr);
      scheduleRetry('connect threw', Math.min(retryMaxMs, retryBaseMs * Math.pow(2, attempts++)));
      return;
    }
    socket = ws;

    const stale = () => myGen !== generation || !running;
    const fail = (connection, error, waitMs) => {
      if (stale()) return;
      setStatus(connection, error);
      generation += 1; // ignore this socket's close/error events
      closeSocket();
      scheduleRetry(error, waitMs);
    };

    helloTimer = setTimeout(() => {
      if (stale()) return;
      fail('unreachable', 'OBS did not answer at ' + addr, Math.min(retryMaxMs, retryBaseMs * Math.pow(2, attempts++)));
    }, helloTimeoutMs);
    if (helloTimer.unref) helloTimer.unref();

    ws.addEventListener('message', (ev) => {
      if (stale()) return;
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (!msg || typeof msg.op !== 'number') return;

      if (msg.op === 0) { // Hello
        if (helloTimer) { clearTimeout(helloTimer); helloTimer = null; }
        const d = msg.d || {};
        const auth = d.authentication || null;
        const identify = { rpcVersion: 1, eventSubscriptions: EVENT_SUBSCRIPTION_OUTPUTS };
        if (auth) {
          if (!password) {
            fail('auth-failed', 'OBS requires a password (OBS → Tools → WebSocket Server Settings)', authRetryMs);
            return;
          }
          identify.authentication = obsAuthString(password, auth.salt, auth.challenge);
        }
        send(ws, { op: 1, d: identify });
        return;
      }

      if (msg.op === 2) { // Identified
        attempts = 0;
        setStatus('connected', null);
        send(ws, { op: 6, d: { requestType: 'GetStreamStatus', requestId: 'ch-live-status' } });
        return;
      }

      if (msg.op === 5) { // Event
        const d = msg.d || {};
        if (d.eventType === 'StreamStateChanged' && d.eventData && typeof d.eventData.outputActive === 'boolean') {
          try { onLive(d.eventData.outputActive); } catch { /* listener error */ }
        }
        return;
      }

      if (msg.op === 7) { // RequestResponse
        const d = msg.d || {};
        if (d.requestId === 'ch-live-status' && d.requestStatus && d.requestStatus.result && d.responseData
            && typeof d.responseData.outputActive === 'boolean') {
          try { onLive(d.responseData.outputActive); } catch { /* listener error */ }
        }
      }
    });

    ws.addEventListener('error', () => { /* 'close' follows; nothing to say here */ });

    ws.addEventListener('close', (ev) => {
      if (stale()) return;
      const code = ev && typeof ev.code === 'number' ? ev.code : 0;
      if (code === CLOSE_AUTH_FAILED) {
        fail('auth-failed', 'OBS rejected the password (authentication failed)', authRetryMs);
        return;
      }
      fail('unreachable', 'OBS is not connected at ' + addr, Math.min(retryMaxMs, retryBaseMs * Math.pow(2, attempts++)));
    });
  }

  /** Start (or restart, after a settings change) the connection. */
  function start() {
    running = true;
    attempts = 0;
    connect();
  }

  /** Stop for good and forget the socket. The state becomes 'off'. */
  function stop() {
    running = false;
    generation += 1;
    clearTimers();
    closeSocket();
    setStatus('off', null);
  }

  function peek() {
    return { connection: status.connection, error: status.error };
  }

  return { start, stop, peek, obsAuthString };
}

module.exports = { createObsClient, obsAuthString, EVENT_SUBSCRIPTION_OUTPUTS, CLOSE_AUTH_FAILED };
