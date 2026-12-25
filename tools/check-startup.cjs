'use strict';
/*
 * tools/check-startup.cjs — "launch at windows startup", "minimize on close",
 * the tray-hold presence guard and the quit route.
 *
 *   A. startup.js against a FAKE reg.exe runner: exact command lines, the
 *      quoted path, idempotent enable, disable, the read parser, and the
 *      refusal when there is no packaged exe. NOTHING is written to the real
 *      registry: the real reg.exe is only ever asked `query`.
 *   B. the real server on a spare 479x port with a throwaway data folder:
 *      /api/state + /api/settings carry window.{minimizeOnClose, launchAtStartup},
 *      POST /api/window-settings persists minimizeOnClose to settings.json,
 *      launchAtStartup is refused from source with a plain reason (and the
 *      setting is not saved as on), bad types are 400.
 *   C. a launcher-owned server (CATEGORYHOPPER_LAUNCHER=1): /api/tray
 *      {hidden:true} keeps the server up after the page's presence stream
 *      closes; {hidden:false} lets the presence watchdog stop it again.
 *      POST /api/quit stops the server at once.
 *
 * The launcher's own read of minimizeOnClose from settings.json is covered by
 * `cargo test` in hopper-rs (tests::minimize_on_close_reads_the_setting_robustly).
 *
 * Run: node tools/check-startup.cjs
 */

const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const ROOT = path.dirname(__dirname);
const startupMod = require(path.join(ROOT, 'startup.js'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* A. startup.js with a fake registry runner                           */
/* ------------------------------------------------------------------ */

(async () => {
  console.log('\nA. launch at windows startup (fake reg.exe runner)\n');

  const calls = [];
  let queryAnswer = { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.' };
  let addCode = 0;
  const fakeRun = async (args) => {
    calls.push(args);
    if (args[0] === 'query') return queryAnswer;
    if (args[0] === 'add') return { code: addCode, stdout: '', stderr: addCode ? 'ERROR: Access is denied.' : '' };
    if (args[0] === 'delete') return { code: 0, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const EXE = 'C:\\Users\\Dolac\\Apps\\CategoryHopper\\CategoryHopper.exe';
  const s = startupMod.createStartup({ exePath: EXE, run: fakeRun, platform: 'win32', exists: () => true });

  ok('the Run key is the per-user one, no admin needed',
    startupMod.RUN_KEY === 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' && startupMod.VALUE_NAME === 'CategoryHopper');
  ok('the registered command is the quoted exe path', s.commandLine() === '"' + EXE + '"', s.commandLine());

  let r = await s.enable();
  ok('enable runs reg add on HKCU Run with REG_SZ and the quoted exe',
    r.ok === true && JSON.stringify(calls[calls.length - 1]) === JSON.stringify(['add', startupMod.RUN_KEY, '/v', 'CategoryHopper', '/t', 'REG_SZ', '/d', '"' + EXE + '"', '/f']),
    JSON.stringify(calls[calls.length - 1]));
  const firstAdd = JSON.stringify(calls[calls.length - 1]);
  await s.enable();
  ok('enable is idempotent: the same single value is rewritten, nothing is appended',
    JSON.stringify(calls[calls.length - 1]) === firstAdd && calls.filter((c) => c[0] === 'add').length === 2);

  r = await s.disable();
  ok('disable deletes the value', r.ok === true && JSON.stringify(calls[calls.length - 1]) === JSON.stringify(['delete', startupMod.RUN_KEY, '/v', 'CategoryHopper', '/f']));

  queryAnswer = { code: 0, stdout: '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    CategoryHopper    REG_SZ    "' + EXE + '"\r\n\r\n', stderr: '' };
  let rd = await s.read();
  ok('read parses the value reg query prints', rd.registered === true && rd.value === '"' + EXE + '"', JSON.stringify(rd));
  queryAnswer = { code: 1, stdout: '', stderr: '' };
  rd = await s.read();
  ok('read says not registered when the value is missing', rd.registered === false && rd.value === null);

  const countBefore = calls.length;
  const unavailable = startupMod.createStartup({ exePath: 'C:\\nowhere\\CategoryHopper.exe', run: fakeRun, platform: 'win32', exists: () => false });
  r = await unavailable.enable();
  ok('no exe at that path: enable is refused and reg is never called',
    r.ok === false && /packaged CategoryHopper\.exe/.test(r.error) && calls.length === countBefore, JSON.stringify(r));
  const notWindows = startupMod.createStartup({ exePath: EXE, run: fakeRun, platform: 'linux', exists: () => true });
  r = await notWindows.enable();
  ok('non-Windows: enable is refused without touching reg', r.ok === false && calls.length === countBefore);
  addCode = 1;
  r = await s.enable();
  ok('a reg failure is reported, not swallowed', r.ok === false && /refused the startup entry/.test(r.error), JSON.stringify(r));
  addCode = 0;

  // The real registry, read-only: query the user's own Run key. No add, no delete.
  const real = startupMod.createStartup({ exePath: path.join(ROOT, 'dist', 'CategoryHopper.exe') });
  const realRead = await real.read();
  ok('real reg query (read-only) answers without error', typeof realRead.registered === 'boolean');
  console.log('       (this machine\'s Run value for CategoryHopper: ' + (realRead.registered ? 'present' : 'absent') + ')');

  /* ---------------------------------------------------------------- */
  /* B. the real server: window settings                               */
  /* ---------------------------------------------------------------- */

  console.log('\nB. server: window settings (port 4798)\n');
  const PORT = Number(process.env.CATEGORYHOPPER_STARTUP_TEST_PORT || 4798);
  const BASE = 'http://127.0.0.1:' + PORT;
  const WORK = path.join(ROOT, '.tmp-startup-check');
  const DATA = path.join(WORK, 'data');
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  async function api(base, pathname, body) {
    const res = await fetch(base + pathname, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    let j = null;
    try { j = await res.json(); } catch { j = null; }
    return { status: res.status, body: j };
  }
  async function waitUp(base, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try { if ((await fetch(base + '/api/state')).ok) return true; } catch { /* not yet */ }
      await sleep(200);
    }
    return false;
  }
  async function waitDown(port, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const up = await new Promise((resolve) => {
        const sock = require('node:net').connect(port, '127.0.0.1');
        sock.once('connect', () => { sock.destroy(); resolve(true); });
        sock.once('error', () => resolve(false));
        setTimeout(() => { sock.destroy(); resolve(false); }, 400);
      });
      if (!up) return true;
      await sleep(200);
    }
    return false;
  }

  const env = Object.assign({}, process.env, {
    CATEGORYHOPPER_PORT: String(PORT), TCS_DATA_DIR: DATA,
    CH_UPDATE_API: 'http://127.0.0.1:9/releases/latest', CH_UPDATE_TIMEOUT_MS: '400', CH_UPDATE_SKIP_MS: '0',
  });
  delete env.CATEGORYHOPPER_LAUNCHER;
  let child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  try {
    ok('server is up', await waitUp(BASE, 20000));
    let st = (await api(BASE, '/api/state')).body;
    ok('/api/state window: minimizeOnClose off, launchAtStartup off, startup not available from source',
      st.window.minimizeOnClose === false && st.window.launchAtStartup === false && st.window.startupAvailable === false, JSON.stringify(st.window));

    let r2 = await api(BASE, '/api/window-settings', { minimizeOnClose: true });
    ok('minimize on close can be turned on', r2.status === 200 && r2.body.ok === true && r2.body.window.minimizeOnClose === true, JSON.stringify(r2.body));
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'));
    ok('settings.json holds minimizeOnClose: true (the launcher reads this on close)', disk.minimizeOnClose === true, JSON.stringify(disk));
    st = (await api(BASE, '/api/state')).body;
    ok('/api/state reflects minimizeOnClose: true', st.window.minimizeOnClose === true);
    const g = (await api(BASE, '/api/settings')).body;
    ok('/api/settings mirrors it too', g.window && g.window.minimizeOnClose === true);

    r2 = await api(BASE, '/api/window-settings', { launchAtStartup: true });
    ok('launch at startup from a source run is refused with a plain reason',
      r2.status === 400 && /packaged CategoryHopper\.exe/.test(r2.body.error || ''), JSON.stringify(r2.body));
    const disk2 = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'));
    ok('the refused launchAtStartup is not saved as on', disk2.launchAtStartup === false);

    r2 = await api(BASE, '/api/window-settings', { minimizeOnClose: 'yes' });
    ok('a non-boolean is refused with 400', r2.status === 400 && /true or false/.test(r2.body.error || ''));
    r2 = await api(BASE, '/api/window-settings', {});
    ok('an empty body is refused with 400', r2.status === 400);

    r2 = await api(BASE, '/api/window-settings', { minimizeOnClose: false });
    ok('minimize on close can be turned off again', r2.status === 200 && r2.body.window.minimizeOnClose === false);

    // quit for real: the maintenance button's route
    const q = await api(BASE, '/api/quit', {});
    ok('/api/quit answers ok', q.status === 200 && q.body.ok === true);
    ok('the server exits after /api/quit', await waitDown(PORT, 5000));
  } finally {
    try { child.kill(); } catch { /* gone */ }
    await sleep(300);
    fs.rmSync(WORK, { recursive: true, force: true });
  }

  /* ---------------------------------------------------------------- */
  /* C. tray-hold presence guard (launcher-owned server)               */
  /* ---------------------------------------------------------------- */

  console.log('\nC. hidden-in-tray server is not stopped by the presence watchdog (port 4799)\n');
  const PORT2 = PORT + 1;
  const BASE2 = 'http://127.0.0.1:' + PORT2;
  const WORK2 = path.join(ROOT, '.tmp-tray-presence');
  fs.rmSync(WORK2, { recursive: true, force: true });
  fs.mkdirSync(WORK2, { recursive: true });
  const env2 = Object.assign({}, process.env, {
    CATEGORYHOPPER_PORT: String(PORT2), TCS_DATA_DIR: path.join(WORK2, 'data'),
    CATEGORYHOPPER_LAUNCHER: '1', CATEGORYHOPPER_UI_GONE_MS: '1200',
    CATEGORYHOPPER_NO_PRESENCE_EXIT: '',
    CH_UPDATE_API: 'http://127.0.0.1:9/releases/latest', CH_UPDATE_TIMEOUT_MS: '400', CH_UPDATE_SKIP_MS: '0',
  });
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: env2, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    ok('launcher-owned server is up', await waitUp(BASE2, 20000));
    // The page opens its presence stream once, then goes away (as when the window hides).
    const pres = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: PORT2, path: '/api/presence' }, (res) => resolve({ req, res }));
      req.on('error', reject);
    });
    await sleep(300);
    await api(BASE2, '/api/tray', { hidden: true });
    pres.req.destroy();
    await sleep(3000); // well past the 1.2 s grace
    ok('with the window hidden to the tray the server stays up after the presence stream closes', await waitUp(BASE2, 500));
    const back = await api(BASE2, '/api/tray', { hidden: false });
    ok('/api/tray {hidden:false} answers ok', back.status === 200 && back.body.trayHeld === false);
    ok('after showing the window again, the presence watchdog stops the server as before', await waitDown(PORT2, 8000));
  } finally {
    try { child.kill(); } catch { /* gone */ }
    await sleep(300);
    fs.rmSync(WORK2, { recursive: true, force: true });
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  if (fail) console.log('server output was:\n' + out);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('harness failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
