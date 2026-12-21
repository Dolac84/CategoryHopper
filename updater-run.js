'use strict';
/*
 * updater-run.js — the stub that applies an update after the app has gone.
 *
 * WHY THIS FILE RUNS OUTSIDE THE APP FOLDER
 * This program is copied, together with a copy of the engine that runs it, into
 * %TEMP% before it starts (see stageUpdaterStub in updater.js). It has to be
 * outside the folder it is about to replace: the installer overwrites every file
 * in that folder, including the engine this stub would otherwise be running
 * from, and Inno's silent mode closes any process holding those files without
 * asking first. An updater living inside the folder it installs into therefore
 * kills itself halfway through its own job.
 *
 * WHAT IT DOES, IN ORDER
 *   1. read data\updates\pending.json (path given as --pending)
 *   2. wait for the app's PID to disappear - that is the point at which the
 *      app's files are released
 *   3. re-verify the downloaded installer against the record
 *   4. run it:   /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=<the app folder>
 *      That installer removes the previous version's files before it writes
 *      (CleanPreviousVersion in installer/CategoryHopper.iss), so this path gets the
 *      same "no orphans left behind" behaviour as a user running setup.exe by
 *      hand. There is no second implementation here on purpose: the upgrade
 *      logic lives in the installer, which is the only thing that knows what
 *      the old version actually shipped.
 *   5. relaunch the app through its normal launcher, whatever the install did
 *   6. leave an honest stage and exit code in pending.json
 *
 * IT NEVER ELEVATES, AND NEVER TOUCHES data\
 * The installer is per-user (PrivilegesRequired=lowest) and its [Files] list
 * excludes data\, so the user's picks, links and settings are not in its scope
 * at all. Nothing here writes inside the app folder except by running that
 * installer.
 *
 * ZERO DEPENDENCIES ON PURPOSE. It requires nothing from the app tree: it may
 * have to run when that tree is half-replaced.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SILENT_INSTALL_ARGS = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];

// How long to wait for the app to let go of its files. The app exits within a
// second of answering the page; this is slack for a slow shutdown, not a hope.
const APP_EXIT_TIMEOUT_MS = Number(process.env.CH_UPDATER_EXIT_WAIT_MS || 120000);
// A short pause after the PID is gone before the installer starts: Windows and
// any antivirus both keep handles open for a moment after a process exits, and
// starting the install into that window is how an install fails for no reason
// the user could ever guess at. It is also the window the failure proof kills
// the stub in.
const POST_EXIT_SETTLE_MS = Number(process.env.CH_UPDATER_SETTLE_MS || 1500);
const POLL_MS = 200;

/* ------------------------------------------------------------------ */
/* removing this copy from %TEMP%                                      */
/* ------------------------------------------------------------------ */
/*
 * WHY THIS EXISTS
 * The app copies this stub, plus a ~90 MB copy of its own engine, into
 * %TEMP%\categoryhopper-updater-<pid>-<ts> before starting it (stageUpdaterStub in
 * updater.js). Nothing used to remove that folder afterwards, so every real
 * update left one behind for good - about 90 MB per update, forever.
 *
 * WHY IT IS NOT JUST fs.rm
 * The engine copy is the very file this process is running from, so Windows
 * will not let the process delete it: the image is mapped and the handle is
 * ours. Deleting the folder from inside therefore always fails on node.exe,
 * no matter how many retries it gets. Two things together do the job:
 *
 *   1. an in-process attempt in a finally block - it removes everything that
 *      is not locked (the stub script, any stray file), so a failed reaper is
 *      still better off than before this existed, and
 *   2. a helper parked at start-up, outside this folder, which waits for this
 *      PID to disappear and only then removes the folder. It survives a crash
 *      or a kill of this process, which is the case a finally block cannot see.
 *
 * WHAT IT WILL NOT DELETE
 * Only the folder this script is actually running from, and only when that
 * folder carries the exact name stageUpdaterStub gives it. There is no glob
 * here on purpose: %TEMP%\rngesus-* could hold another copy's engine or a
 * second update in flight, and a wildcard would eat both.
 */

const SELF_DIR = path.resolve(__dirname);
const STAGED_DIR_RE = /^categoryhopper-updater-\d+-\d+$/;

/** True only for the folder this stub is running from, named as we name it. */
function ownStagedDir(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  const resolved = path.resolve(dir);
  if (!STAGED_DIR_RE.test(path.basename(resolved))) return null;  // not our naming
  if (resolved !== SELF_DIR) return null;                          // not this folder
  if (resolved === path.parse(resolved).root) return null;         // belt and braces
  return resolved;
}

/** Best effort, synchronous: removes whatever is not held open. */
function deleteOwnDirNow() {
  const dir = ownStagedDir(SELF_DIR);
  if (!dir) { log('not a staged stub folder - leaving it alone'); return 'skipped'; }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 1, retryDelay: 200 });
    return 'removed';
  } catch (err) {
    // EBUSY/EPERM here is expected: it is our own engine. The parked helper
    // finishes the job the moment this process is gone.
    return `partial (${(err && err.code) || (err && err.message) || 'error'})`;
  }
}

/**
 * Park a helper that outlives us and removes our folder once we are gone.
 *
 * WHY A SEPARATE PROCESS AT ALL
 * The engine copy in this folder is the file this process is running from, and
 * Windows will not let a process delete its own image. A finally block alone
 * can therefore never finish the job; something that runs after this process is
 * gone has to do it. It also covers the case a finally block cannot reach at
 * all: the stub being killed, or crashing hard.
 *
 * WHY cmd "start /b"
 * A detached PowerShell parented to us exits before it does anything on this
 * platform - measured, not assumed: with `detached: true` it returned 0 at once
 * having removed nothing, and only `cmd /c start "" /b` produced a helper that
 * actually outlived the stub and deleted the folder. `/b` means "do not create
 * a new window", together with windowsHide, so nothing appears on screen.
 *
 * WHY A .ps1 FILE RATHER THAN -Command
 * The script is a loop with quotes and braces in it, and cmd re-parses whatever
 * is on the line. A file takes all of that out of cmd's reach. It lives beside
 * the staged folder, not inside it, and removes itself when it is done.
 */
function parkReaper() {
  const dir = ownStagedDir(SELF_DIR);
  if (!dir) return null;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = path.join(systemRoot, 'System32', 'cmd.exe');
  try {
    if (!fs.statSync(ps).isFile() || !fs.statSync(cmd).isFile()) return null;
  } catch { return null; }

  const scriptPath = path.join(path.dirname(dir), `categoryhopper-cleanup-${process.pid}-${Date.now()}.ps1`);
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const script = [
    `$d=${q(dir)};`,
    `$me=${q(scriptPath)};`,
    `$p=${process.pid};`,
    '$deadline=(Get-Date).AddMinutes(10);',
    'while((Get-Process -Id $p -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)){Start-Sleep -Milliseconds 250};',
    'Start-Sleep -Milliseconds 400;',
    'for($i=0;$i -lt 120;$i++){',
    'if(-not (Test-Path -LiteralPath $d)){break};',
    'try{Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction Stop;break}catch{Start-Sleep -Milliseconds 500}',
    '}',
    'Remove-Item -LiteralPath $me -Force -ErrorAction SilentlyContinue;',
  ].join('');

  try {
    // UTF-8 WITH A BOM. Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI,
    // turns it into mojibake and executes nothing - measured: the helper started,
    // wrote no log and deleted nothing. The BOM is what makes it run.
    fs.writeFileSync(scriptPath, '\ufeff' + script, 'utf8');
    const child = spawn(cmd, ['/c', 'start', '', '/b', ps,
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // OUTSIDE the folder to be deleted. This one is not cosmetic: this
      // process runs with its working directory set to the staged folder, so a
      // helper spawned without an explicit cwd inherits it, and Windows refuses
      // to remove a directory that is any process's current directory - measured,
      // it reports "because it is in use" on every one of 120 attempts. Parking
      // it in %TEMP% itself is what lets the delete actually succeed.
      cwd: path.dirname(dir),
    });
    child.unref();
    return child.pid;
  } catch {
    try { fs.rmSync(scriptPath, { force: true }); } catch { /* best effort */ }
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* logging                                                             */
/* ------------------------------------------------------------------ */

let logFile = null;
function log(msg) {
  const line = `${new Date().toISOString()} [updater] ${msg}`;
  try { console.log(line); } catch { /* no console in a detached process */ }
  if (logFile) { try { fs.appendFileSync(logFile, line + '\n'); } catch { /* log is best effort */ } }
}

/* ------------------------------------------------------------------ */
/* pending.json (self-contained: the app tree may be gone)             */
/* ------------------------------------------------------------------ */

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    log(`could not write ${path.basename(file)}: ${err && err.message ? err.message : err}`);
    return false;
  }
}

function patch(pendingFile, record, fields) {
  const next = { ...record, ...fields, lastUpdatedAt: new Date().toISOString() };
  writeJson(pendingFile, next);
  return next;
}

/* ------------------------------------------------------------------ */
/* waiting                                                             */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);   // signal 0: existence check only, no signal sent
    return true;
  } catch (err) {
    // EPERM means the process exists and belongs to someone else - alive.
    return Boolean(err && err.code === 'EPERM');
  }
}

async function waitForExit(pid) {
  const deadline = Date.now() + APP_EXIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(POLL_MS);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* verify                                                              */
/* ------------------------------------------------------------------ */

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

async function verifyInstaller(record) {
  const file = record.installerPath;
  let st;
  try { st = await fsp.stat(file); } catch { return { ok: false, reason: 'installer-missing' }; }
  if (!st.isFile() || st.size === 0) return { ok: false, reason: 'installer-missing' };
  if (Number.isSafeInteger(record.installerSize) && record.installerSize > 0 && st.size !== record.installerSize) {
    return { ok: false, reason: 'size-mismatch', expected: record.installerSize, actual: st.size };
  }
  if (typeof record.installerSha256 === 'string' && /^[0-9a-f]{64}$/i.test(record.installerSha256)) {
    const got = await sha256File(file);
    if (got !== record.installerSha256.toLowerCase()) {
      return { ok: false, reason: 'sha256-mismatch', expected: record.installerSha256, actual: got };
    }
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* the install                                                         */
/* ------------------------------------------------------------------ */

function runInstaller({ installerPath, installDir, logPath }) {
  return new Promise((resolve) => {
    const args = [
      ...SILENT_INSTALL_ARGS,
      // The app folder it is being installed over. The installer is per-user and
      // takes this from the command line rather than from a registry entry, so an
      // app running from a portable folder updates that folder and nothing else.
      `/DIR=${installDir}`,
      // Inno writes its own install log; it is the only thing that can explain a
      // bare exit code, so always ask for it.
      `/LOG=${logPath}`,
    ];
    log(`running ${path.basename(installerPath)} ${args.join(' ')}`);
    let child;
    try {
      child = spawn(installerPath, args, {
        cwd: path.dirname(installerPath),
        detached: false,
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: -1, error: err && err.message ? err.message : 'spawn failed' });
      return;
    }
    child.on('error', (err) => resolve({ code: -1, error: err && err.message ? err.message : 'spawn error' }));
    child.on('exit', (code, signal) => resolve({ code: code === null ? -1 : code, signal: signal || null }));
  });
}

/* ------------------------------------------------------------------ */
/* relaunch                                                            */
/* ------------------------------------------------------------------ */

/*
 * Relaunch through the app's own launcher, so the app comes back exactly the way
 * the user's shortcut would start it: same port, same data folder, same window.
 *
 * CH_UPDATE_NO_BROWSER exists for the test harness and nothing else: a headless
 * proof must not pop a window on Dolac's desktop. In a real update it is unset,
 * so the launcher opens the app window as usual.
 */
function relaunch(record) {
  const dir = record.installDir;
  const launcher = path.join(dir, 'CategoryHopper.exe');
  try { fs.statSync(launcher); } catch {
    log(`cannot relaunch: ${launcher} is missing`);
    return null;
  }
  const args = [];
  if (process.env.CH_UPDATE_NO_BROWSER === '1') args.push('--no-open');
  log(`relaunching: ${path.basename(launcher)}${args.length ? ' ' + args.join(' ') : ''}`);
  try {
    const child = spawn(launcher, args, {
      cwd: dir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    child.on('error', (err) => {
      log(`relaunch failed: ${err && err.message ? err.message : err}`);
    });
    child.unref();
    return child.pid;
  } catch (err) {
    log(`relaunch failed: ${err && err.message ? err.message : err}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function runUpdate() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--pending');
  const pendingFile = i !== -1 ? argv[i + 1] : null;

  // The updater's own log lives next to pending.json, so one folder explains the
  // whole attempt. Until the record is read, log to stderr only.
  if (!pendingFile) { log('no --pending argument'); process.exitCode = 2; return; }
  logFile = path.join(path.dirname(pendingFile), 'updater.log');
  log(`start (pid ${process.pid}) for ${pendingFile}`);

  const record = readJson(pendingFile);
  if (!record) {
    log('pending.json is missing or unreadable - nothing to do');
    process.exitCode = 3;
    return;
  }
  if (typeof record.installDir !== 'string' || !record.installDir) {
    log('pending.json has no installDir - refusing to run an installer with no target');
    patch(pendingFile, record, { stage: 'failed', failure: 'no-install-dir' });
    process.exitCode = 4;
    return;
  }

  let rec = patch(pendingFile, record, { stage: 'waiting-for-exit', updaterPid: process.pid });

  const appExited = await waitForExit(record.appPid);
  if (!appExited) {
    log(`app pid ${record.appPid} is still alive after ${Math.round(APP_EXIT_TIMEOUT_MS / 1000)}s - not installing`);
    patch(pendingFile, rec, { stage: 'failed', failure: 'app-did-not-exit' });
    process.exitCode = 5;
    return;
  }
  log(`app pid ${record.appPid} is gone`);
  rec = patch(pendingFile, rec, { stage: 'app-exited' });

  await sleep(POST_EXIT_SETTLE_MS);

  const verified = await verifyInstaller(rec);
  if (!verified.ok) {
    log(`refusing to install: ${verified.reason}${verified.expected !== undefined ? ` (expected ${verified.expected}, got ${verified.actual})` : ''}`);
    patch(pendingFile, rec, { stage: 'failed', failure: verified.reason });
    relaunch(rec);
    process.exitCode = 6;
    return;
  }

  rec = patch(pendingFile, rec, { stage: 'installing' });
  const installLog = path.join(path.dirname(pendingFile), 'install.log');
  const result = await runInstaller({ installerPath: rec.installerPath, installDir: rec.installDir, logPath: installLog });

  if (result.code === 0) {
    log('installer finished with code 0');
    patch(pendingFile, rec, { stage: 'done', installExitCode: 0, installLog });
  } else {
    log(`installer finished with code ${result.code}${result.error ? ` (${result.error})` : ''} - the old version is still installed`);
    patch(pendingFile, rec, {
      stage: 'failed',
      failure: 'installer-exit',
      installExitCode: result.code,
      installLog,
    });
  }

  // Relaunch either way. A failed update that also leaves the user with no app
  // running is a worse outcome than the failed update.
  const relaunched = relaunch(rec);
  if (relaunched) patch(pendingFile, readJson(pendingFile) || rec, { relaunchedPid: relaunched });

  log('done');
  process.exitCode = result.code === 0 ? 0 : 7;
}

/*
 * The whole of main() is one try/finally so the %TEMP% copy is removed on every
 * way out of this program: a clean install, an installer that exits non-zero, a
 * relaunch that fails, a refusal before the install ever starts, and a crash.
 *
 * The order matters. The reaper is parked BEFORE any work begins, because it has
 * to exist to clean up after a crash in that work. The in-process attempt runs
 * last and will only get a partial result - this process is still holding its
 * own engine open - but it removes the rest of the folder, and the parked helper
 * finishes the job the moment this process is gone.
 */
async function main() {
  const reaperPid = parkReaper();
  if (reaperPid) log(`cleanup helper parked (pid ${reaperPid}) for ${SELF_DIR}`);
  try {
    await runUpdate();
  } finally {
    const how = deleteOwnDirNow();
    log(`%TEMP% copy cleanup: ${how}${reaperPid ? ' - the parked helper finishes after exit' : ''}`);
  }
}

main().catch((err) => {
  log(`crashed: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
