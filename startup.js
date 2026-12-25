'use strict';

/* =====================================================================
 * startup.js — "launch at windows startup": one value in the per-user Run key
 * =====================================================================
 *
 * Windows starts anything listed in
 *
 *     HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 *
 * at sign-in, under the same user, with no admin rights. That is the whole
 * mechanism: one REG_SZ value named CategoryHopper whose data is the quoted
 * path of CategoryHopper.exe.
 *
 * WHY NOT A STARTUP-FOLDER SHORTCUT: a .lnk needs COM or a shell script to
 * write; reg.exe ships with every Windows and is a single line to add or
 * remove. One value, one path, nothing hidden.
 *
 * THE PORTABLE BUILD. A portable copy lives wherever it was unzipped. A stale
 * Run value pointing at a folder that no longer exists is never written here:
 *   - enable() refuses unless the exe exists at the path it would register,
 *   - sync() rewrites the value whenever the app starts, so a portable folder
 *     that was moved and then run again repairs its own entry,
 *   - disable() removes the value whether or not the exe still exists.
 * Turning the toggle on while running from source (no exe next to the app)
 * is refused with a plain reason instead of registering node.exe.
 *
 * The registry is touched through an injectable `run(args)` so the tests can
 * check the exact command line without writing anything to a real machine.
 * ===================================================================== */

const { execFile } = require('node:child_process');
const fs = require('node:fs');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'CategoryHopper';

/** The default runner: reg.exe, hidden, no shell. */
function realRun(args) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

/**
 * @param {object} opts
 * @param {string} opts.exePath      full path of CategoryHopper.exe (or where it would be)
 * @param {(a:string[])=>Promise<{code:number,stdout:string,stderr:string}>} [opts.run]
 * @param {string} [opts.platform]   override for tests
 * @param {(p:string)=>boolean} [opts.exists]
 */
function createStartup(opts = {}) {
  const exePath = String(opts.exePath || '');
  const run = typeof opts.run === 'function' ? opts.run : realRun;
  const platform = opts.platform || process.platform;
  const exists = typeof opts.exists === 'function' ? opts.exists : (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

  /** The quoted command line Windows should run. */
  function commandLine() {
    return '"' + exePath + '"';
  }

  /** Can this copy register itself at all? Needs a real exe on Windows. */
  function available() {
    return platform === 'win32' && Boolean(exePath) && exists(exePath);
  }

  /** Read the current value. Read-only. */
  async function read() {
    if (platform !== 'win32') return { registered: false, value: null, error: 'not windows' };
    const r = await run(['query', RUN_KEY, '/v', VALUE_NAME]);
    if (r.code !== 0) return { registered: false, value: null };
    // reg query prints:  "    CategoryHopper    REG_SZ    C:\...\CategoryHopper.exe"
    const line = String(r.stdout || '').split(/\r?\n/)
      .find((l) => new RegExp('^\\s*' + VALUE_NAME + '\\s+REG_', 'i').test(l));
    if (!line) return { registered: false, value: null };
    const m = line.match(new RegExp('^\\s*' + VALUE_NAME + '\\s+REG_\\w+\\s+(.*)$', 'i'));
    return { registered: true, value: m ? m[1].trim() : '' };
  }

  /** Turn it on. Idempotent: the same value is written again, nothing piles up. */
  async function enable() {
    if (platform !== 'win32') return { ok: false, error: 'launch at windows startup only exists on Windows.' };
    if (!available()) {
      return {
        ok: false,
        error: 'launch at startup needs the packaged CategoryHopper.exe. This copy is running from source, so there is no exe to register.',
      };
    }
    const r = await run(['add', RUN_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', commandLine(), '/f']);
    if (r.code !== 0) {
      return { ok: false, error: 'Windows refused the startup entry: ' + (String(r.stderr || '').trim() || ('reg exited ' + r.code)) };
    }
    return { ok: true, value: commandLine() };
  }

  /** Turn it off. Missing value counts as success. */
  async function disable() {
    if (platform !== 'win32') return { ok: true, removed: false };
    const r = await run(['delete', RUN_KEY, '/v', VALUE_NAME, '/f']);
    return { ok: true, removed: r.code === 0 };
  }

  /** Make the registry match the setting. */
  async function sync(on) {
    return on ? enable() : disable();
  }

  return { exePath, commandLine, available, read, enable, disable, sync, RUN_KEY, VALUE_NAME };
}

module.exports = { createStartup, RUN_KEY, VALUE_NAME };
