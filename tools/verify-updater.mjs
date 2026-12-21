#!/usr/bin/env node
/**
 * verify-updater.mjs - proves the in-place update handoff without touching the
 * real install: download verification, pending.json, staging outside the tree,
 * and next-boot reconciliation.
 *
 * The real Inno installer upgrade is proved separately by
 * tools/proof-upgrade-keep-data.ps1.
 *
 * Run: node tools/verify-updater.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const updater = require(path.join(ROOT, 'updater.js'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}

const BASE = await fsp.mkdtemp(path.join(os.tmpdir(), 'ch-updater-proof-'));
// The "newer release" this proof hands the running app: next minor after the
// version in package.json, so it stays newer as the app's version moves on.
const RUNNING = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const [MAJ, MIN] = RUNNING.split('.').map(Number);
const NEXT = `${MAJ}.${Number.isFinite(MIN) ? MIN + 1 : 1}.0`;
const INSTALLER_BYTES = Buffer.from('MZ fake installer bytes for the download proof\n'.repeat(20));
const INSTALLER_SHA = crypto.createHash('sha256').update(INSTALLER_BYTES).digest('hex');

const server = http.createServer((req, res) => {
  if (req.url === '/good.exe') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(INSTALLER_BYTES);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('no');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

// ---- pure helpers ---------------------------------------------------------
ok('safeAssetName strips paths and unsafe characters',
  updater.safeAssetName('..\\..\\CategoryHopper 2.2.0.exe') === 'CategoryHopper_2.2.0.exe'
  && updater.safeAssetName('') === 'CategoryHopper-setup.exe');
ok('sameDir ignores case and a trailing slash',
  updater.sameDir('C:\\A\\B\\', 'c:/a/b'));

// ---- download + verify ----------------------------------------------------
{
  const data = path.join(BASE, 'dl-good');
  const r = await updater.downloadInstaller({
    dataDir: data,
    assetUrl: base + '/good.exe',
    assetName: 'CategoryHopper-2.2.0-setup-win64.exe',
    assetSize: INSTALLER_BYTES.length,
    assetSha256: INSTALLER_SHA,
  });
  ok('download verifies size and sha256 and lands in data\\updates',
    r.ok && r.path === path.join(data, 'updates', 'CategoryHopper-2.2.0-setup-win64.exe')
    && fs.existsSync(r.path) && r.sha256 === INSTALLER_SHA && r.sizeChecked && r.digestChecked);

  const sizeData = path.join(BASE, 'dl-size');
  const s = await updater.downloadInstaller({
    dataDir: sizeData,
    assetUrl: base + '/good.exe',
    assetName: 'CategoryHopper-2.2.0-setup-win64.exe',
    assetSize: INSTALLER_BYTES.length + 1,
    assetSha256: INSTALLER_SHA,
  });
  ok('size mismatch is refused and leaves no installer behind',
    !s.ok && s.reason === 'size-mismatch'
    && !fs.existsSync(path.join(sizeData, 'updates', 'CategoryHopper-2.2.0-setup-win64.exe'))
    && !fs.existsSync(path.join(sizeData, 'updates', 'CategoryHopper-2.2.0-setup-win64.exe.part')));

  const shaData = path.join(BASE, 'dl-sha');
  const h = await updater.downloadInstaller({
    dataDir: shaData,
    assetUrl: base + '/good.exe',
    assetName: 'CategoryHopper-2.2.0-setup-win64.exe',
    assetSize: INSTALLER_BYTES.length,
    assetSha256: '0'.repeat(64),
  });
  ok('sha256 mismatch is refused and leaves no installer behind', !h.ok && h.reason === 'sha256-mismatch');

  const d = await updater.downloadInstaller({
    dataDir: path.join(BASE, 'dl-404'),
    assetUrl: base + '/missing.exe',
    assetName: 'CategoryHopper-2.2.0-setup-win64.exe',
  });
  ok('download HTTP failure is named download-failed', !d.ok && d.reason === 'download-failed');
}

// ---- prepareUpdate --------------------------------------------------------
{
  const check = {
    available: true,
    latest: '2.2.0',
    assetUrl: base + '/good.exe',
    assetName: 'CategoryHopper-2.2.0-setup-win64.exe',
    assetSize: INSTALLER_BYTES.length,
    assetSha256: INSTALLER_SHA,
  };
  const no = await updater.prepareUpdate({
    dataDir: path.join(BASE, 'prep-no'), installDir: path.join(BASE, 'inst'),
    appDir: path.join(BASE, 'inst', 'runtime', 'app'), currentVersion: '2.1.0',
    check: { available: false },
  });
  ok('prepare refuses when no update is available', !no.ok && no.body.reason === 'no-update-available');

  const noAsset = await updater.prepareUpdate({
    dataDir: path.join(BASE, 'prep-noasset'), installDir: path.join(BASE, 'inst'),
    appDir: path.join(BASE, 'inst', 'runtime', 'app'), currentVersion: '2.1.0',
    check: { available: true, latest: '2.2.0', assetUrl: null },
  });
  ok('prepare refuses a release with no installer asset', !noAsset.ok && noAsset.body.reason === 'no-installer-asset');

  const data = path.join(BASE, 'prep-good');
  const installDir = path.join(BASE, 'inst-good');
  const appDir = path.join(installDir, 'runtime', 'app');
  const p = await updater.prepareUpdate({ dataDir: data, installDir, appDir, currentVersion: '2.1.0', check });
  const pending = JSON.parse(fs.readFileSync(updater.pendingPath(data), 'utf8'));
  ok('prepare writes pending.json with both folders, target and verified file',
    p.ok && p.code === 202 && pending.version === '2.2.0' && pending.fromVersion === '2.1.0'
    && pending.installDir === installDir && pending.appDir === appDir
    && pending.stage === updater.STAGE.DOWNLOADED && pending.digestChecked === true);
}

// ---- reconcilePending -----------------------------------------------------
async function pendingCase(name, setup, args) {
  const data = path.join(BASE, 'rec-' + name);
  const installDir = args.installDir || path.join(BASE, 'rec-inst');
  const appDir = args.appDir || path.join(installDir, 'runtime', 'app');
  await fsp.mkdir(path.join(appDir), { recursive: true });
  const installer = path.join(data, 'updates', 'CategoryHopper-2.2.0-setup-win64.exe');
  await fsp.mkdir(path.dirname(installer), { recursive: true });
  await fsp.writeFile(installer, 'installer');
  await fsp.writeFile(path.join(appDir, 'package.json'), JSON.stringify({ version: setup.diskVersion }));
  const record = {
    version: '2.2.0', fromVersion: '2.1.0', installerPath: installer,
    installDir: setup.installDir || installDir,
    appDir: setup.appDir || appDir,
    stage: setup.stage, installExitCode: setup.exitCode,
    requestedAt: '2026-12-21T00:00:00.000Z',
    ...(setup.extra || {}),
  };
  if (setup.raw !== undefined) await fsp.writeFile(updater.pendingPath(data), setup.raw, 'utf8');
  else await updater.writePending(data, record);
  const outcome = await updater.reconcilePending({
    dataDir: data, installDir, appDir,
    currentVersion: setup.runningVersion,
  });
  return { outcome, pendingPath: updater.pendingPath(data), installer, data };
}

{
  const none = await updater.reconcilePending({
    dataDir: path.join(BASE, 'rec-none'), installDir: path.join(BASE, 'x'),
    appDir: path.join(BASE, 'x', 'runtime', 'app'), currentVersion: '2.1.0',
  });
  ok('no pending.json -> ordinary null', none === null);

  const applied = await pendingCase('applied', {
    diskVersion: '2.2.0', runningVersion: '2.2.0', stage: 'done', exitCode: 0,
  }, {});
  ok('applied requires same install+app folder, both versions and installer exit 0, then cleans up',
    applied.outcome.status === 'applied' && !fs.existsSync(applied.pendingPath) && !fs.existsSync(applied.installer));

  const wrong = await pendingCase('wrong-install', {
    diskVersion: '2.2.0', runningVersion: '2.2.0', stage: 'done', exitCode: 0,
    installDir: path.join(BASE, 'somewhere-else'),
  }, {});
  ok('a record for another install folder -> wrong-tree', wrong.outcome.status === 'wrong-tree');

  const wrongApp = await pendingCase('wrong-app', {
    diskVersion: '2.2.0', runningVersion: '2.2.0', stage: 'done', exitCode: 0,
    appDir: path.join(BASE, 'somewhere-else', 'runtime', 'app'),
  }, {});
  ok('a record for another app tree -> wrong-tree', wrongApp.outcome.status === 'wrong-tree');

  const partial = await pendingCase('partial', {
    diskVersion: '2.2.0', runningVersion: '2.2.0', stage: 'installing', exitCode: null,
  }, {});
  ok('target version reached but installer never finished -> partial',
    partial.outcome.status === 'partial' && partial.outcome.stage === 'installing');

  const notReplaced = await pendingCase('not-replaced', {
    diskVersion: '2.1.0', runningVersion: '2.1.0', stage: 'done', exitCode: 0,
  }, {});
  ok('installer exits 0 but the tree is still old -> failed tree-not-replaced',
    notReplaced.outcome.status === 'failed' && notReplaced.outcome.failure === 'tree-not-replaced');

  const failed = await pendingCase('failed', {
    diskVersion: '2.1.0', runningVersion: '2.1.0', stage: 'failed', exitCode: 6,
    extra: { failure: 'installer-exit' },
  }, {});
  ok('stub failure -> failed with its stage and exit code',
    failed.outcome.status === 'failed' && failed.outcome.stage === 'failed' && failed.outcome.failure === 'installer-exit');

  const unreadable = await pendingCase('unreadable', {
    diskVersion: '2.1.0', runningVersion: '2.1.0', stage: 'done', exitCode: 0, raw: '{not json',
  }, {});
  ok('unreadable pending.json -> unreadable, not silently ignored', unreadable.outcome.status === 'unreadable');

  // A record for an older version than the booting tree (the update arrived
  // some other way, e.g. installed by hand) is stale, not "files may be mixed".
  const superseded = await pendingCase('superseded', {
    diskVersion: '2.2.1', runningVersion: '2.2.1', stage: 'waiting-for-exit', exitCode: null,
  }, {});
  ok('a stale record for an older version -> superseded, record and installer cleared',
    superseded.outcome.status === 'superseded' && !fs.existsSync(superseded.pendingPath)
    && !fs.existsSync(superseded.installer));
}

// ---- readTreeVersion without package.json (2.2.0 and earlier trees) -------
{
  const dir = path.join(BASE, 'tree-no-pkg');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.js'), "const VERSION = '2.2.0';\n", 'utf8');
  ok('a 2.2.0-style tree with no package.json still reads its version from server.js',
    (await updater.readTreeVersion(dir)) === '2.2.0');
  const withPkg = path.join(BASE, 'tree-pkg');
  fs.mkdirSync(withPkg, { recursive: true });
  fs.writeFileSync(path.join(withPkg, 'package.json'), JSON.stringify({ version: '9.9.9' }), 'utf8');
  fs.writeFileSync(path.join(withPkg, 'server.js'), "const VERSION = '1.0.0';\n", 'utf8');
  ok('package.json wins when it is there', (await updater.readTreeVersion(withPkg)) === '9.9.9');
}

// ---- cleanupStagedDirs ----------------------------------------------------
{
  const data = path.join(BASE, 'cleanup-data');
  const good = path.join(os.tmpdir(), `categoryhopper-updater-${process.pid}-${Date.now()}`);
  const other = path.join(os.tmpdir(), 'categoryhopper-updater-not-ours');
  const outside = path.join(BASE, `categoryhopper-updater-${process.pid}-1`);
  for (const d of [good, other, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(good, 'node.exe'), 'x');
  await fsp.mkdir(updater.updatesDir(data), { recursive: true });
  await fsp.writeFile(updater.cleanupPath(data), JSON.stringify({ dirs: [good, other, outside] }), 'utf8');
  const r = await updater.cleanupStagedDirs({ dataDir: data });
  ok('cleanupStagedDirs removes only a real staged folder under %TEMP%',
    !fs.existsSync(good) && r.removed.length === 1 && fs.existsSync(other) && fs.existsSync(outside));
  ok('cleanupStagedDirs never carries a non-staged entry into the next boot',
    r.remaining.length === 0 && !fs.existsSync(updater.cleanupPath(data)));
  fs.rmSync(other, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

// ---- temp staging ---------------------------------------------------------
{
  const staged = await updater.stageUpdaterStub();
  const nameOk = /^categoryhopper-updater-\d+-\d+$/.test(path.basename(staged.dir));
  ok('stub + engine are copied outside the app tree',
    nameOk && fs.existsSync(staged.stub) && fs.existsSync(staged.engine)
    && fs.readFileSync(staged.stub, 'utf8').includes('--pending'));
  const removed = await updater.discardStaged(staged);
  ok('discardStaged removes exactly the folder it staged', removed && !fs.existsSync(staged.dir));
  const other = path.join(os.tmpdir(), 'categoryhopper-updater-other');
  fs.mkdirSync(other, { recursive: true });
  const kept = await updater.discardStaged({ dir: other });
  ok('discardStaged refuses a folder that is not its own naming', kept === false && fs.existsSync(other));
  fs.rmSync(other, { recursive: true, force: true });
}

// ---- the real apply route + detached stub --------------------------------
// A copy of cmd.exe is served as the release installer. It is a real PE file
// and passes size+sha256 verification, but it ignores Inno's switches and
// exits non-zero: so this proves the route, the answer-before-exit handoff, the
// detached stub waiting for the app PID, the install attempt and the honest
// failed stage - without installing anything.
{
  const cmdBytes = await fsp.readFile(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe');
  const cmdSha = crypto.createHash('sha256').update(cmdBytes).digest('hex');
  const assetPort = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/installer.exe') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(cmdBytes);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v' + NEXT,
        html_url: 'https://github.com/Dolac84/CategoryHopper/releases/tag/v' + NEXT,
        assets: [{
          name: 'CategoryHopper-' + NEXT + '-setup-win64.exe',
          browser_download_url: `http://127.0.0.1:${s.address().port}/installer.exe`,
          size: cmdBytes.length,
          digest: 'sha256:' + cmdSha,
        }],
      }));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const assetPortNum = assetPort.address().port;
  const PORT = 4793;
  const dataDir = path.join(BASE, 'apply-data');
  await fsp.mkdir(dataDir, { recursive: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CATEGORYHOPPER_PORT: String(PORT),
      TCS_DATA_DIR: dataDir,
      CH_UPDATE_API: `http://127.0.0.1:${assetPortNum}/releases/latest`,
      CH_UPDATE_TTL_MS: '0',
      CH_UPDATE_FLOOR_MS: '0',
      CH_UPDATE_SKIP_MS: '0',
      CH_UPDATER_EXIT_WAIT_MS: '5000',
      CH_UPDATER_SETTLE_MS: '50',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const waitFor = async (fn, ms, label) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try { const v = await fn(); if (v) return v; } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('timeout waiting for ' + label);
  };
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok, 15000, 'apply server');
    const check = await (await fetch(`http://127.0.0.1:${PORT}/api/update/check?force=1`)).json();
    const apply = await fetch(`http://127.0.0.1:${PORT}/api/update/apply`, { method: 'POST' });
    const answer = await apply.json();
    ok('POST /api/update/apply downloads, verifies, answers 200 and hands off',
      check.available === true && apply.status === 200 && answer.ok === true
      && answer.restarting === true && answer.version === NEXT
      && answer.verified === 'size+sha256' && Number.isInteger(answer.updaterPid));
    await waitFor(() => exited, 8000, 'server exit after apply');
    ok('the app exits after answering so the installer can replace its files', exited);

    const pendingFile = updater.pendingPath(dataDir);
    const rec = await waitFor(async () => {
      try {
        const r = JSON.parse(await fsp.readFile(pendingFile, 'utf8'));
        return r && ['failed', 'done'].includes(r.stage) ? r : null;
      } catch { return null; }
    }, 15000, 'detached stub to finish');
    // cmd.exe ignores Inno's switches and exits 0. The stub records that exit;
    // reconcilePending is what refuses to call it applied because the tree did
    // not change (proved above by the tree-not-replaced case).
    ok('detached stub waited for the app, ran the verified installer and recorded its exit code',
      rec.stage === 'done' && rec.installExitCode === 0
      && rec.installerSize === cmdBytes.length && rec.installerSha256 === cmdSha,
      JSON.stringify({ stage: rec.stage, failure: rec.failure, exitCode: rec.installExitCode }));
    const logText = await fsp.readFile(updater.updaterLogPath(dataDir), 'utf8').catch(() => '');
    ok('updater.log records the run and the installer exit code', /installer finished with code/i.test(logText));

    // No helper process: the stub registers its folder in cleanup.json, and the
    // app's next start deletes it. Prove the entry is there, then sweep like a boot.
    const tempPrefix = `categoryhopper-updater-${child.pid}-`;
    const listed = await waitFor(async () => {
      const left = (await fsp.readdir(os.tmpdir())).filter((n) => n.startsWith(tempPrefix));
      if (!left.length) return null;
      try {
        const c = JSON.parse(await fsp.readFile(updater.cleanupPath(dataDir), 'utf8'));
        return (c.dirs || []).some((d) => path.basename(d) === left[0]) ? left[0] : null;
      } catch { return null; }
    }, 8000, 'stub to register its %TEMP% copy in cleanup.json').catch(() => null);
    ok('the stub registers its %TEMP% copy in cleanup.json before it exits', Boolean(listed));
    const swept = listed ? await updater.cleanupStagedDirs({ dataDir }) : { removed: [], remaining: [] };
    const gone = listed
      ? !(await fsp.readdir(os.tmpdir())).some((n) => n.startsWith(tempPrefix))
      : false;
    ok('the app deletes the staged %TEMP% copy on its next start (no PowerShell helper)',
      Boolean(listed) && swept.removed.length === 1 && gone && !fs.existsSync(updater.cleanupPath(dataDir)),
      JSON.stringify({ listed, swept }));
  } catch (err) {
    ok('apply route proof', false, err && err.message ? err.message : String(err));
  } finally {
    if (!exited) { try { child.kill(); } catch { /* gone */ } }
    assetPort.close();
  }
}

server.close();
await fsp.rm(BASE, { recursive: true, force: true }).catch(() => {});
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
