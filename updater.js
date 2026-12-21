'use strict';
/*
 * updater.js — in-place updating.
 *
 * THE PROBLEM THIS EXISTS FOR
 * Windows will not let a running .exe overwrite itself. So an update can never
 * be applied by the app: something that outlives the app has to do it. This
 * module is the app's half of that handshake; updater-run.js is the other half.
 *
 * THE HANDOFF, IN ORDER
 *   1. The user presses Update in the notice. Nothing updates without that press.
 *   2. The app downloads the release's installer asset into data\updates\, and
 *      verifies what arrived: byte count against the release's size, and
 *      sha256 when the release publishes one. A file that fails either check is
 *      deleted, never applied.
 *   3. The app writes data\updates\pending.json: installer path, target version,
 *      the folder to install into, and its own PID.
 *   4. It copies the updater stub plus a copy of its own engine OUT of the app
 *      folder, into %TEMP%, and starts it detached. It has to live outside the
 *      tree it is about to replace: otherwise the installer has to overwrite the
 *      very exe the updater is running from, which on Windows ends with the
 *      updater being closed mid-install.
 *   5. The app answers the page, then exits, releasing its files.
 *   6. The stub waits for the app's PID to vanish, runs the installer silently
 *      against the app's own folder, then relaunches through the normal launcher.
 *   7. On the next start, reconcilePending() compares the running version with
 *      the target and either clears pending.json (applied) or keeps it and
 *      reports plainly that the update did not apply, with the log path.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *   - It never applies an update in the background. No timer, no boot-time
 *     apply, no "you were on holiday so I updated you".
 *   - It never elevates. The installer is per-user (PrivilegesRequired=lowest);
 *     /DIR= points at whichever folder the app is running from, so no registry
 *     memory is needed to find it and no admin path is touched.
 *   - It never deletes data\. The installer excludes data\ from its [Files]
 *     list, and nothing here writes inside it except data\updates\ itself.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseVersionTag, compareVersions } = require('./update-check');

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

// The flags the update runs with. Silent, no message boxes, no reboot prompt:
// nothing here needs a human, and an unattended install must never hang behind
// a dialog nobody is watching.
const SILENT_INSTALL_ARGS = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];

// A release asset is a few tens of MB. Ten minutes is generous for that and
// still bounded: a stalled download must fail rather than sit there forever.
const DOWNLOAD_TIMEOUT_MS = Number(process.env.CH_UPDATE_DOWNLOAD_MS || 600000);

// pending.json stages, in the order they can happen. Anything before 'done' on
// the next boot means the update did not get there.
const STAGE = {
  DOWNLOADED: 'downloaded',
  // Written by the server just before it exits, so the launcher sees an update
  // in flight and leaves the staged updater alive. The stub then owns the field.
  HANDOFF: 'handing-off',
  WAITING: 'waiting-for-exit',
  APP_EXITED: 'app-exited',
  INSTALLING: 'installing',
  DONE: 'done',
  FAILED: 'failed',
};

/* ------------------------------------------------------------------ */
/* Paths                                                               */
/* ------------------------------------------------------------------ */

function updatesDir(dataDir) { return path.join(dataDir, 'updates'); }
function pendingPath(dataDir) { return path.join(updatesDir(dataDir), 'pending.json'); }
function updaterLogPath(dataDir) { return path.join(updatesDir(dataDir), 'updater.log'); }

/** Keep an asset name to a harmless file name: no directories, no surprises. */
function safeAssetName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '');
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') return 'CategoryHopper-setup.exe';
  return clean;
}

/* ------------------------------------------------------------------ */
/* pending.json                                                        */
/* ------------------------------------------------------------------ */

/**
 * Read pending.json.
 * @returns {{ok:boolean, pending:object|null, reason?:string}}
 *   ok:false only when the file exists but cannot be understood - a broken
 *   handoff is reported, not silently ignored, because it is exactly the case
 *   where the user is owed an explanation.
 */
async function readPending(dataDir) {
  const file = pendingPath(dataDir);
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, pending: null };
    return { ok: false, pending: null, reason: `pending.json unreadable (${err && err.code ? err.code : 'error'})` };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string') {
      return { ok: false, pending: null, reason: 'pending.json is not an update record' };
    }
    return { ok: true, pending: parsed };
  } catch {
    return { ok: false, pending: null, reason: 'pending.json is not valid JSON' };
  }
}

/** Write pending.json through a temp file, so a half-written record is impossible. */
async function writePending(dataDir, record) {
  const dir = updatesDir(dataDir);
  await fsp.mkdir(dir, { recursive: true });
  const file = pendingPath(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(record, null, 2), 'utf8');
  await fsp.rename(tmp, file);
  return file;
}

/** Patch a field or two in place. Used by the stub as it moves through stages. */
async function patchPending(dataDir, patch) {
  const { ok, pending } = await readPending(dataDir);
  if (!ok || !pending) return null;
  const next = { ...pending, ...patch };
  await writePending(dataDir, next);
  return next;
}

async function clearPending(dataDir) {
  try { await fsp.unlink(pendingPath(dataDir)); } catch { /* already gone */ }
}

/* ------------------------------------------------------------------ */
/* Which tree is this, and what does it say on disk                    */
/* ------------------------------------------------------------------ */

/**
 * Do two paths name the same folder?
 *
 * Windows paths are case-insensitive and a trailing separator is noise, so the
 * comparison is on the resolved, lower-cased, de-slashed form. This is the check
 * that makes an update verdict belong to a folder rather than to a data dir.
 */
function sameDir(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const norm = (p) => {
    try { return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase(); } catch { return null; }
  };
  const na = norm(a);
  const nb = norm(b);
  return Boolean(na && nb && na === nb);
}

/**
 * The version the tree claims on disk, read right now.
 *
 * Deliberately NOT the in-process APP_VERSION: that is whatever package.json
 * said when this process loaded. Reading the file again is what distinguishes
 * "the tree was actually replaced" from "this process happens to be old", and
 * an installer that exits 0 without writing anything leaves this value where it
 * was - which is exactly the case that used to be reported as a success.
 */
async function readTreeVersion(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string') return pkg.version;
  } catch { /* fall through */ }
  // 2.2.0 and earlier shipped runtime\app without package.json, so the same
  // version also lives in server.js as `const VERSION = '2.2.0';`. Reading it
  // here is what keeps the verdict honest on such a tree instead of treating
  // the version as unreadable and calling a clean install "mixed".
  try {
    const src = await fsp.readFile(path.join(dir, 'server.js'), 'utf8');
    const m = src.match(/^const VERSION = '([^']+)';/m);
    return m ? m[1] : null;
  } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* Download + verify                                                   */
/* ------------------------------------------------------------------ */

/**
 * Fetch the installer into data\updates\ and prove what arrived.
 *
 * Verification is two-layered and both layers are honest about what they know:
 *   - size: only checked when the release published one (assetSize). A wrong
 *     byte count is a truncated or replaced file, and is refused.
 *   - sha256: only checked when the release published a digest. 1.3.x releases
 *     do not, so the size is the only check available, and that is stated
 *     rather than glossed.
 *
 * Nothing is written over an existing good file (a stale download has the
 * version in its name), and a failed download leaves no partial file behind.
 *
 * @returns {Promise<{ok:boolean, path?:string, bytes?:number, sha256?:string,
 *                    reason?:string, expected?:any, actual?:any}>}
 */
async function downloadInstaller({ dataDir, assetUrl, assetName, assetSize, assetSha256, log }) {
  const say = (m) => { if (typeof log === 'function') log(`[update] download: ${m}`); };
  if (typeof assetUrl !== 'string' || !/^https?:\/\//i.test(assetUrl)) {
    return { ok: false, reason: 'no-installer-asset' };
  }
  const dir = updatesDir(dataDir);
  await fsp.mkdir(dir, { recursive: true });
  const target = path.join(dir, safeAssetName(assetName));
  const part = `${target}.part`;

  let res;
  try {
    res = await fetch(assetUrl, {
      // GitHub's asset download redirects to release-assets.githubusercontent.com.
      // fetch follows it. No credential is sent - the repo is public and the
      // update path is unauthenticated by design.
      headers: { 'User-Agent': 'CategoryHopper-updater' },
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: 'download-failed', detail: err && err.name ? err.name : 'error' };
  }
  if (!res.ok || !res.body) {
    return { ok: false, reason: 'download-failed', detail: `HTTPS ${res.status}` };
  }

  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    const counter = new (require('node:stream').Transform)({
      transform(chunk, _enc, cb) { bytes += chunk.length; hash.update(chunk); cb(null, chunk); },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(part));
  } catch (err) {
    try { await fsp.unlink(part); } catch { /* nothing to clean */ }
    return { ok: false, reason: 'download-failed', detail: err && err.message ? err.message : 'stream error' };
  }
  const sha256 = hash.digest('hex');

  if (Number.isSafeInteger(assetSize) && assetSize > 0 && bytes !== assetSize) {
    try { await fsp.unlink(part); } catch { /* nothing to clean */ }
    say(`refused: ${bytes} bytes arrived, the release says ${assetSize}`);
    return { ok: false, reason: 'size-mismatch', expected: assetSize, actual: bytes };
  }
  if (typeof assetSha256 === 'string' && /^[0-9a-f]{64}$/i.test(assetSha256) && sha256 !== assetSha256.toLowerCase()) {
    try { await fsp.unlink(part); } catch { /* nothing to clean */ }
    say('refused: sha256 does not match the release digest');
    return { ok: false, reason: 'sha256-mismatch', expected: assetSha256.toLowerCase(), actual: sha256 };
  }

  try { await fsp.unlink(target); } catch { /* no previous download */ }
  await fsp.rename(part, target);
  say(`${bytes} bytes, sha256 ${sha256.slice(0, 16)}... -> ${target}`);
  return { ok: true, path: target, bytes, sha256, sizeChecked: Boolean(assetSize), digestChecked: Boolean(assetSha256) };
}

/* ------------------------------------------------------------------ */
/* %TEMP% copies the updater staged                                     */
/* ------------------------------------------------------------------ */

/*
 * cleanup.json, beside pending.json: the staged %TEMP% folders an update left
 * for the app to delete on its next start. The stub registers its own folder
 * before it does anything; it cannot delete the folder itself because its
 * engine copy is the image it is running from. Earlier builds parked a hidden
 * cmd+PowerShell helper for this, which failed when the launcher's job killed
 * it mid-spawn ("error 2147942632 (0x800700e8) when launching powershell.exe").
 * No helper process is needed: the app is running again by the time the stub
 * is done, so it does the delete itself.
 */
function cleanupPath(dataDir) { return path.join(updatesDir(dataDir), 'cleanup.json'); }

/**
 * Remove each staged folder listed in cleanup.json. Only an exact
 * categoryhopper-updater-<pid>-<ts> folder directly inside the system temp
 * folder is touched; anything else in the list is ignored, never deleted.
 */
async function cleanupStagedDirs({ dataDir, log }) {
  const say = (m) => { if (typeof log === 'function') log(`[update] cleanup: ${m}`); };
  const file = cleanupPath(dataDir);
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return { removed: [], remaining: [] };
  }
  const dirs = Array.isArray(parsed && parsed.dirs) ? parsed.dirs.filter((d) => typeof d === 'string') : [];
  const tmpRoot = path.resolve(require('node:os').tmpdir()).toLowerCase();
  const removed = [];
  const remaining = [];
  for (const raw of dirs) {
    let dir;
    try { dir = path.resolve(raw); } catch { say('ignoring a cleanup entry that is not a path'); continue; }
    const named = /^categoryhopper-updater-\d+-\d+$/.test(path.basename(dir));
    const insideTmp = path.dirname(dir).toLowerCase() === tmpRoot;
    if (!named || !insideTmp) { say('ignoring a cleanup entry that is not a staged folder'); continue; }
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      removed.push(dir);
      say(`removed ${path.basename(dir)}`);
    } catch (err) {
      remaining.push(dir);
      say(`could not remove ${path.basename(dir)} yet (${(err && err.code) || 'error'})`);
    }
  }
  try {
    if (remaining.length) await fsp.writeFile(file, JSON.stringify({ dirs: remaining }, null, 2), 'utf8');
    else await fsp.unlink(file);
  } catch { /* the next start tries again */ }
  return { removed, remaining };
}

/* ------------------------------------------------------------------ */
/* The stub's working copy, outside the tree being replaced             */
/* ------------------------------------------------------------------ */

/**
 * Copy the updater stub and a copy of this process's own engine into a temp
 * folder, and return the command that runs it.
 *
 * Why a copy is not optional: the installer replaces every file in the app
 * folder, including runtime\<engine>.exe. Inno's default CloseApplications
 * behaviour will close a process that holds one of those files open - in silent
 * mode, without asking. An updater running from inside the folder it is
 * installing into therefore dies halfway through its own install. Copying it out
 * first is what makes the handoff survive.
 *
 * The engine copy is the same binary the app is already running, so the update
 * path never depends on Node being installed or on PATH.
 */
async function stageUpdaterStub() {
  const base = path.join(require('node:os').tmpdir(), `categoryhopper-updater-${process.pid}-${Date.now()}`);
  await fsp.mkdir(base, { recursive: true });
  const engine = path.join(base, path.basename(process.execPath) || 'node.exe');
  await fsp.copyFile(process.execPath, engine);
  const stub = path.join(base, 'updater-run.js');
  await fsp.copyFile(path.join(__dirname, 'updater-run.js'), stub);
  return { dir: base, engine, stub };
}

/**
 * Start the stub detached, with its output going to data\updates\updater.log.
 *
 * Detached + unref is what lets it outlive the app: the app calls process.exit()
 * moments later and the stub keeps running in its own process.
 */
/*
 * Remove a staged copy the stub never got to run.
 *
 * The stub deletes its own folder when it exits (see updater-run.js), but that
 * only covers a stub that started. If spawnUpdater throws, the copy is orphaned
 * before the stub exists to clean up after itself, and ~90 MB stays in %TEMP%
 * forever. This is the one path that has to be handled from here.
 *
 * It deletes exactly the directory it staged, never a pattern.
 */
async function discardStaged(staged) {
  const dir = staged && typeof staged.dir === 'string' ? staged.dir : null;
  if (!dir) return false;
  if (!/^categoryhopper-updater-\d+-\d+$/.test(path.basename(dir))) return false;
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    return true;
  } catch {
    return false;
  }
}

async function spawnUpdater({ dataDir, stub, engine, log, onPid }) {
  const logPath = updaterLogPath(dataDir);
  await fsp.mkdir(updatesDir(dataDir), { recursive: true });
  const out = fs.openSync(logPath, 'a');
  const child = spawn(engine, [stub, '--pending', pendingPath(dataDir)], {
    cwd: stub ? path.dirname(stub) : undefined,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: { ...process.env, CH_UPDATER: '1' },
  });
  child.unref();
  try { fs.closeSync(out); } catch { /* the child holds its own handle */ }
  if (typeof onPid === 'function') onPid(child.pid);
  return { pid: child.pid, logPath };
}

/* ------------------------------------------------------------------ */
/* The app's half of the handoff                                       */
/* ------------------------------------------------------------------ */

/**
 * Everything the Update button does, up to (not including) exiting.
 *
 * Called by POST /api/update/apply. Returns an answer the route can send as-is,
 * so the page can say precisely what went wrong instead of "update failed".
 *
 * @returns {Promise<{ok:boolean, code:number, body:object}>}
 */
async function prepareUpdate({ dataDir, installDir, appDir, currentVersion, check, log }) {
  if (!check || !check.available) {
    return { ok: false, code: 409, body: { ok: false, reason: 'no-update-available' } };
  }
  if (!check.assetUrl) {
    // A release with no installer asset can only be installed by hand. Say so;
    // do not pretend a download happened.
    return { ok: false, code: 409, body: { ok: false, reason: 'no-installer-asset' } };
  }

  const dl = await downloadInstaller({
    dataDir,
    assetUrl: check.assetUrl,
    assetName: check.assetName,
    assetSize: check.assetSize,
    assetSha256: check.assetSha256,
    log,
  });
  if (!dl.ok) {
    return {
      ok: false,
      code: dl.reason === 'download-failed' ? 502 : 422,
      body: {
        ok: false,
        reason: dl.reason,
        expected: dl.expected === undefined ? null : dl.expected,
        actual: dl.actual === undefined ? null : dl.actual,
        detail: dl.detail || null,
      },
    };
  }

  const record = {
    version: check.latest,
    fromVersion: currentVersion,
    installerPath: dl.path,
    installerName: path.basename(dl.path),
    installerSize: dl.bytes,
    installerSha256: dl.sha256,
    installDir,
    // Where this process's own package.json lives. In the bundled launcher this
    // is <installDir>\runtime\app, not the install folder itself.
    appDir: appDir || installDir,
    appPid: process.pid,
    stage: STAGE.DOWNLOADED,
    sizeChecked: Boolean(dl.sizeChecked),
    digestChecked: Boolean(dl.digestChecked),
    requestedAt: new Date().toISOString(),
    logPath: updaterLogPath(dataDir),
  };
  await writePending(dataDir, record);

  return {
    ok: true,
    code: 202,
    body: {
      ok: true,
      version: record.version,
      bytes: record.installerSize,
      sha256: record.installerSha256,
      verified: record.digestChecked ? 'size+sha256' : 'size',
      restarting: true,
    },
    pending: record,
  };
}

/* ------------------------------------------------------------------ */
/* Next-boot reconciliation                                            */
/* ------------------------------------------------------------------ */

/**
 * Decide what the last update attempt amounted to, on this boot.
 *
 * THE RULE, AND WHY IT IS TWO CONDITIONS AND NOT ONE
 * Inno writes an install file by file. So "the version on disk is the new one"
 * is NOT proof that the update finished: a kill halfway through can leave
 * package.json replaced, public/ still old and the bundled engine missing, and
 * the app then starts and truthfully reports the OLD version while the tree is a
 * mixture of both. Reporting that as "updated" is exactly the silent lie this
 * record exists to prevent. So an update counts as applied only when both are
 * true:
 *
 *   - the folder that booted IS the folder the installer targeted, AND
 *   - the app reports exactly the target version, AND
 *   - the tree's own package.json, re-read from disk, says exactly that too, AND
 *   - the stub recorded that the installer exited 0 (stage "done")
 *
 * The first and third conditions are what a version number alone cannot give
 * you. pending.json lives in the DATA folder, and TCS_DATA_DIR can point that
 * anywhere, so a second copy of the app sharing one data folder would otherwise
 * inherit the first copy's verdict and announce an update of a tree nobody
 * touched. And an installer that exits 0 after writing nothing leaves the tree
 * at the old version; re-reading package.json from disk is what catches it.
 *
 * Everything else is a failure with a name:
 *
 *   no pending.json                     -> nothing to say (the ordinary boot)
 *   version reached, installer exit 0    -> applied: clear the record, delete the
 *                                          installer, report the new version
 *   version reached, installer did not   -> partial: the files moved but the
 *     report success                       install never finished. Not applied.
 *   version unchanged                    -> failed, with the stage it stopped at
 *   pending.json unreadable              -> unreadable; a handoff nobody can read
 *                                          is still a failed handoff
 *
 * @returns {Promise<object|null>} the outcome the page is shown, or null
 */
async function reconcilePending({ dataDir, installDir, appDir, currentVersion, log }) {
  const say = (m) => { if (typeof log === 'function') log(`[update] pending: ${m}`); };
  const read = await readPending(dataDir);

  if (!read.ok) {
    say(read.reason);
    return { status: 'unreadable', target: null, running: currentVersion, at: new Date().toISOString(), logPath: updaterLogPath(dataDir), detail: read.reason };
  }
  const pending = read.pending;
  if (!pending) return null;

  const running = parseVersionTag(currentVersion);
  const target = parseVersionTag(pending.version);
  if (!running || !target) {
    say(`cannot compare running "${currentVersion}" with target "${pending.version}"`);
    return { status: 'unreadable', target: pending.version, running: currentVersion, at: new Date().toISOString(), logPath: pending.logPath || updaterLogPath(dataDir), detail: 'version not comparable' };
  }

  // The verdict follows the FOLDER, not the data file. A record naming an
  // install folder that is not the one now running is a handoff for some other
  // copy of the app; saying anything about this tree from it would be reading
  // another install's mail. Reported plainly rather than swallowed, because it
  // means two copies are sharing state and the user should know.
  const bootAppDir = appDir || installDir;
  const recordAppDir = pending.appDir || pending.installDir;
  if (!sameDir(installDir, pending.installDir) || !sameDir(bootAppDir, recordAppDir)) {
    say(`record targets "${pending.installDir || '(none)'}" / "${recordAppDir || '(none)'}" but this is "${installDir || '(unknown)'}" / "${bootAppDir || '(unknown)'}" - not this install's update`);
    return {
      status: 'wrong-tree',
      target: pending.version,
      from: pending.fromVersion || null,
      running: currentVersion,
      installDir: installDir || null,
      recordInstallDir: pending.installDir || null,
      at: pending.lastUpdatedAt || pending.requestedAt || new Date().toISOString(),
      logPath: pending.logPath || updaterLogPath(dataDir),
      detail: 'the update record belongs to a different folder',
    };
  }

  // Two independent witnesses of "the new version is here": the app that is
  // running, and the package.json in the folder it booted from. They must agree
  // and both must equal the target exactly - "at or above" would let an older
  // tree claim a newer target on a version-ordering quirk, and it is not what
  // the user was promised.
  const diskVersion = await readTreeVersion(bootAppDir);
  const disk = parseVersionTag(diskVersion);
  const runningReached = compareVersions(running, target) === 0;
  const diskReached = Boolean(disk) && compareVersions(disk, target) === 0;
  const reachedVersion = runningReached && diskReached;
  const installerFinished = pending.stage === STAGE.DONE && pending.installExitCode === 0;

  // A record for an OLDER version than the one now booting is stale: this tree
  // got past it some other way (installed by hand, or a later release landed).
  // Calling that "the files may be mixed" is false and alarming. Clear the
  // record and the stale installer and stay quiet about it.
  if (compareVersions(running, target) > 0 && Boolean(disk) && compareVersions(disk, target) >= 0) {
    say(`superseded: running ${currentVersion} is newer than the record's ${pending.version} - clearing the stale record`);
    await clearPending(dataDir);
    if (typeof pending.installerPath === 'string') {
      try { await fsp.unlink(pending.installerPath); } catch { /* already gone */ }
    }
    return {
      status: 'superseded',
      target: pending.version,
      from: pending.fromVersion || null,
      running: currentVersion,
      diskVersion,
      installDir,
      at: new Date().toISOString(),
    };
  }

  if (reachedVersion && installerFinished) {
    say(`applied: ${pending.fromVersion} -> ${currentVersion} (installer exit 0)`);
    // The installer did its job. Clean up the two things it left behind: the
    // record, and the downloaded installer (tens of MB nobody needs now).
    await clearPending(dataDir);
    if (typeof pending.installerPath === 'string') {
      try { await fsp.unlink(pending.installerPath); } catch { /* already gone */ }
    }
    return {
      status: 'applied',
      target: pending.version,
      from: pending.fromVersion || null,
      running: currentVersion,
      diskVersion,
      installDir,
      at: new Date().toISOString(),
    };
  }

  if ((runningReached || diskReached) && !installerFinished) {
    // The tree says one version, the installer never said it finished. Both facts
    // are reported: a half-written install is the case where a reassuring
    // message does the most damage.
    say(`partial: the files read ${currentVersion} but the installer never finished (stage "${pending.stage || 'unknown'}")`);
    return {
      status: 'partial',
      target: pending.version,
      from: pending.fromVersion || null,
      running: currentVersion,
      diskVersion,
      stage: pending.stage || null,
      installExitCode: Number.isInteger(pending.installExitCode) ? pending.installExitCode : null,
      at: pending.lastUpdatedAt || pending.requestedAt || new Date().toISOString(),
      logPath: pending.logPath || updaterLogPath(dataDir),
    };
  }

  // The specific lie this used to tell: the installer exited 0 and the tree is
  // still the old one. Inno exits 0 for a run that wrote nothing - an aborted
  // install, a /DIR that was not honoured, a silent failure. "The installer said
  // it finished" is not "the files changed", so it gets its own name.
  const exitZeroButOld = installerFinished && !reachedVersion;
  const failure = exitZeroButOld ? 'tree-not-replaced'
    : (pending.failure || null);
  say(exitZeroButOld
    ? `did not apply: the installer exited 0 but this tree is still ${diskVersion || '(unreadable)'}, not ${pending.version}`
    : `did not apply: running ${currentVersion}, wanted ${pending.version}, stub stopped at "${pending.stage || 'unknown'}"`);
  return {
    status: 'failed',
    target: pending.version,
    from: pending.fromVersion || null,
    running: currentVersion,
    diskVersion,
    failure,
    stage: pending.stage || null,
    installExitCode: Number.isInteger(pending.installExitCode) ? pending.installExitCode : null,
    at: pending.lastUpdatedAt || pending.requestedAt || new Date().toISOString(),
    logPath: pending.logPath || updaterLogPath(dataDir),
  };
}

module.exports = {
  STAGE,
  SILENT_INSTALL_ARGS,
  updatesDir,
  pendingPath,
  cleanupPath,
  cleanupStagedDirs,
  updaterLogPath,
  safeAssetName,
  sameDir,
  readTreeVersion,
  readPending,
  writePending,
  patchPending,
  clearPending,
  downloadInstaller,
  stageUpdaterStub,
  discardStaged,
  spawnUpdater,
  prepareUpdate,
  reconcilePending,
};
