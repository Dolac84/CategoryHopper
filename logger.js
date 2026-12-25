'use strict';

/* =====================================================================
 * logger.js — where the server's own words go
 * =====================================================================
 *
 * The server runs with no terminal window, so it cannot talk to a console
 * nobody sees. Everything it would have printed is captured here instead:
 *
 *   - a ring buffer of the last RING_CAP lines, which the page shows in its
 *     console tab (bounded on purpose: a long session must not grow forever)
 *   - the same lines appended to data\server.log, capped and rotated, so a
 *     server that dies before the page can reach it still leaves a trace
 *   - nothing else. stdout and stderr stay silent.
 *
 * Two escape hatches, both for diagnosing a startup that never comes up:
 *   CATEGORYHOPPER_ECHO=1  also echo every line to the real stdout
 *   logger.fatal()         write straight to the real stderr, always
 * ===================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const RING_CAP = 500;                // lines kept in memory for the page
const FILE_CAP_BYTES = 256 * 1024;   // data\server.log is rotated past this

function createLogger(opts = {}) {
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : RING_CAP;
  const logPath = opts.logPath || null;
  // Silence is for the launcher, not for a person. Started from start.bat there
  // is no console at all; run by hand (`node server.js` in a terminal) the same
  // words appear there as well, which is what someone debugging expects.
  // CATEGORYHOPPER_ECHO=0 forces silence, =1 forces echoing.
  const echoSetting = String(process.env.CATEGORYHOPPER_ECHO || '');
  const echo = echoSetting === '1' || (echoSetting !== '0' && Boolean(process.stdout.isTTY));

  const lines = [];
  const listeners = new Set();
  let next = 1;
  let fileBytes = 0;
  let fileReady = false;

  // The real streams, kept before console is patched. Used only by fatal().
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);

  function formatArgs(args) {
    let out;
    try {
      out = util.format(...args);
    } catch {
      out = args.map((a) => String(a)).join(' ');
    }
    return scrub(out);
  }

  /**
   * Nothing Twitch-shaped leaves this module. The console tab is a forward of
   * the server's own words, so the last line of defence is here: key=value
   * pairs naming a token, and any long opaque run (a bearer token is ~30+
   * characters of base64url; a path or a game name is not).
   */
  function scrub(text) {
    return String(text == null ? '' : text)
      .replace(/((?:access|refresh|id|code)?_?token|client_secret|code|authorization|obs_?password|password|passwd)(["']?\s*[:=]\s*["']?)([^\s"'&,;}]+)/gi,
        (_m, key, sep) => key + sep + '[redacted]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [redacted]')
      .replace(/\b[A-Za-z0-9_-]{34,}\b/g, '[redacted]');
  }

  /**
   * Append one line to data\server.log. Best effort by design: a log that
   * cannot be written must never break the app it is logging.
   * @param {{n:number, at:number, level:string, text:string}} entry
   */
  function writeFile(entry) {
    if (!logPath) return;
    try {
      if (!fileReady) {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        try { fileBytes = fs.statSync(logPath).size; } catch { fileBytes = 0; }
        fileReady = true;
      }
      const row = new Date(entry.at).toISOString() + ' ' + entry.level + ' ' + entry.text + '\n';
      const size = Buffer.byteLength(row);
      if (fileBytes + size > FILE_CAP_BYTES) {
        // Rotate rather than grow: the file is a crash trace, not an archive.
        fs.writeFileSync(logPath, '', 'utf8');
        fileBytes = 0;
      }
      fs.appendFileSync(logPath, row, 'utf8');
      fileBytes += size;
    } catch {
      fileReady = false; // try again next line, in case the dir appeared
    }
  }

  /**
   * @param {'log'|'info'|'warn'|'error'|'debug'} level
   * @param {any[]} args  the arguments console would have printed
   * @returns {{n:number, at:number, level:string, text:string}}
   */
  function add(level, args) {
    const entry = { n: next++, at: Date.now(), level, text: formatArgs(args) };
    lines.push(entry);
    if (lines.length > cap) lines.splice(0, lines.length - cap);
    writeFile(entry);
    for (const fn of listeners) {
      try { fn(entry); } catch { /* one bad subscriber must not stop the others */ }
    }
    if (echo) {
      try { realOut(entry.text + '\n'); } catch { /* the console is gone */ }
    }
    return entry;
  }

  const api = {
    cap,
    logPath,
    log: (...a) => add('log', a),
    info: (...a) => add('info', a),
    warn: (...a) => add('warn', a),
    error: (...a) => add('error', a),
    debug: (...a) => add('debug', a),

    /** Snapshot of the ring, oldest first. A copy: callers may keep it. */
    lines: () => lines.slice(),

    /** How many lines this process has ever recorded (the ring keeps the last `cap`). */
    total: () => next - 1,

    /** @param {(entry:object)=>void} fn @returns {() => void} unsubscribe */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    /**
     * Something the app cannot recover from: record it, then say it on the
     * real stderr as well, so a failed start is visible even with no window.
     */
    fatal(message) {
      const entry = api.error(message);
      try { realErr('CategoryHopper: ' + entry.text + '\n'); } catch { /* nothing left */ }
      return entry;
    },

    /** Take over console. Called once, as early as possible in server.js. */
    install() {
      console.log = (...a) => add('log', a);
      console.info = (...a) => add('info', a);
      console.warn = (...a) => add('warn', a);
      console.error = (...a) => add('error', a);
      console.debug = (...a) => add('debug', a);

      process.on('uncaughtException', (err) => {
        api.error('uncaught exception: ' + ((err && err.stack) || String(err)));
        // Give the file write above a moment, then die honestly rather than
        // running on in an unknown state.
        setTimeout(() => process.exit(1), 50).unref();
      });
      process.on('unhandledRejection', (err) => {
        api.warn('unhandled rejection: ' + ((err && err.stack) || String(err)));
      });
      return api;
    },
  };

  return api;
}

module.exports = { createLogger, RING_CAP, FILE_CAP_BYTES };
