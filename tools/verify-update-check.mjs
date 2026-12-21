#!/usr/bin/env node
/**
 * verify-update-check.mjs - proves the update check without trusting GitHub's
 * current state, then checks the real public repository once.
 *
 * Stubbed: api.github.com, with real GitHub response shapes and status codes.
 * Real: update-check.js parsing, version comparison, asset selection, digest and
 * companion checksum resolution, memo, 90 s floor and the launch window.
 *
 * Run: node tools/verify-update-check.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CHECK_PATH = path.join(ROOT, 'update-check.js');

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
}

// ---- stub GitHub ----------------------------------------------------------
let mode = { status: 200, body: {} };
let hits = 0;
let assetText = '';
const server = http.createServer(async (req, res) => {
  if (req.url === '/asset.sha256') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(assetText);
    return;
  }
  hits++;
  if (req.url === '/slow') {
    await new Promise((r) => setTimeout(r, 300));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mode.body));
    return;
  }
  if (mode.status === 200) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(typeof mode.body === 'string' ? mode.body : JSON.stringify(mode.body));
    return;
  }
  res.writeHead(mode.status, { 'Content-Type': 'application/json' });
  res.end(typeof mode.body === 'string' ? mode.body : JSON.stringify(mode.body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

function freshModule(extraEnv = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-update-check-'));
  const old = { ...process.env };
  Object.assign(process.env, {
    CH_UPDATE_API: base + '/releases/latest',
    TCS_DATA_DIR: data,
    CH_UPDATE_TTL_MS: '0',
    CH_UPDATE_FLOOR_MS: '0',
    CH_UPDATE_SKIP_MS: '0',
    CH_UPDATE_TIMEOUT_MS: '1000',
    ...extraEnv,
  });
  delete require.cache[CHECK_PATH];
  const mod = require(CHECK_PATH);
  process.env = old;
  return { mod, data };
}

const body = (over = {}) => ({
  tag_name: 'v2.2.0',
  html_url: 'https://github.com/Dolac84/CategoryHopper/releases/tag/v2.2.0',
  assets: [
    {
      name: 'CategoryHopper-2.2.0-portable.zip',
      browser_download_url: 'https://example.test/portable.zip',
      size: 100,
      digest: 'sha256:' + 'a'.repeat(64),
    },
    {
      name: 'CategoryHopper-2.2.0-setup-win64.exe',
      browser_download_url: 'https://example.test/setup.exe',
      size: 200,
      digest: 'sha256:' + 'b'.repeat(64),
    },
  ],
  ...over,
});

console.log('stub GitHub at ' + base);

// ---- 1. parsing and version order ----------------------------------------
{
  const { mod } = freshModule();
  ok('v2.2.0 / 2.2 / 2.2.0-beta parse to 2.2.0',
    mod.parseVersionTag('v2.2.0').version === '2.2.0'
    && mod.parseVersionTag('2.2').version === '2.2.0'
    && mod.parseVersionTag('2.2.0-beta').version === '2.2.0');
  ok('junk tags are refused',
    mod.parseVersionTag('nightly') === null && mod.parseVersionTag('release-2.2.0') === null && mod.parseVersionTag('v') === null);
  ok('version comparison uses numeric parts',
    mod.compareVersions(mod.parseVersionTag('2.10.0'), mod.parseVersionTag('2.9.9')) === 1
    && mod.compareVersions(mod.parseVersionTag('2.1.0'), mod.parseVersionTag('2.1')) === 0);
}

// ---- 2. asset selection and digest shapes --------------------------------
{
  const { mod } = freshModule();
  const pick = (assets) => mod.pickInstallerAsset(assets);
  const proper = pick(body().assets);
  ok('prefers the CategoryHopper setup exe over zip and other exe',
    proper && proper.name === 'CategoryHopper-2.2.0-setup-win64.exe' && proper.size === 200 && proper.sha256 === 'b'.repeat(64));
  ok('any .exe is the only fallback',
    pick([{ name: 'renamed.exe', browser_download_url: 'https://x.test/a.exe', size: 9 }])?.name === 'renamed.exe');
  ok('zip alone is not an apply target', pick([body().assets[0]]) === null);
  ok('checksum-only release has no installer',
    pick([{ name: 'CategoryHopper-2.2.0-setup-win64.exe.sha256', browser_download_url: 'https://x.test/a.sha256', size: 64 }]) === null);
  ok('companion lookup accepts <exe>.sha256',
    mod.findCompanionSha256Asset([
      { name: 'CategoryHopper-2.2.0-setup-win64.exe.sha256', browser_download_url: 'https://x.test/c' },
    ], 'CategoryHopper-2.2.0-setup-win64.exe') !== null);
  ok('sha256 companion text parser accepts plain and sha256sum forms',
    mod.parseSha256Companion('c'.repeat(64)) === 'c'.repeat(64)
    && mod.parseSha256Companion('d'.repeat(64) + '  setup.exe') === 'd'.repeat(64));
}

// ---- 3. success, companion digest and missing digest ----------------------
{
  mode = { status: 200, body: body() };
  const { mod } = freshModule();
  const a = await mod.checkForUpdate({ current: '2.1.0', force: true });
  ok('newer release is available and carries the API digest',
    a.available === true && a.latest === '2.2.0' && a.reason === null
    && a.assetName === 'CategoryHopper-2.2.0-setup-win64.exe'
    && a.assetSha256 === 'b'.repeat(64) && a.assetSha256Reason === null);

  const noDigest = body();
  delete noDigest.assets[1].digest;
  noDigest.assets.push({
    name: 'CategoryHopper-2.2.0-setup-win64.exe.sha256',
    browser_download_url: base + '/asset.sha256',
    size: 64,
  });
  assetText = 'c'.repeat(64) + '  CategoryHopper-2.2.0-setup-win64.exe\n';
  mode = { status: 200, body: noDigest };
  const { mod: mod2 } = freshModule();
  const b = await mod2.checkForUpdate({ current: '2.1.0', force: true });
  ok('missing API digest falls back to the companion .sha256 asset',
    b.assetSha256 === 'c'.repeat(64) && b.assetSha256Reason === null);

  const bare = body();
  delete bare.assets[1].digest;
  mode = { status: 200, body: bare };
  const { mod: mod3 } = freshModule();
  const c = await mod3.checkForUpdate({ current: '2.1.0', force: true });
  ok('no digest anywhere omits assetSha256 and names why',
    c.assetSha256 === null && c.assetSha256Reason === 'no-digest' && c.reason === null);

  const older = body({ tag_name: 'v2.1.0' });
  mode = { status: 200, body: older };
  const { mod: mod4 } = freshModule();
  const d = await mod4.checkForUpdate({ current: '2.1.0', force: true });
  ok('equal version is up to date, not available', d.available === false && d.latest === '2.1.0' && d.assetUrl === null);
}

// ---- 4. every failure has its own reason, never "up to date" --------------
{
  const cases = [
    ['no-release', 404, { message: 'Not Found' }],
    ['rate-limited', 403, { message: 'API rate limit exceeded' }],
    ['rate-limited', 429, { message: 'Too many requests' }],
    ['github-error', 500, { message: 'boom' }],
    ['bad-response', 200, 'not json'],
    ['bad-response', 200, { message: 'API rate limit exceeded' }],
    ['bad-response', 200, { tag_name: 'nightly' }],
  ];
  for (const [want, status, b] of cases) {
    mode = { status, body: b };
    const { mod } = freshModule();
    const a = await mod.checkForUpdate({ current: '2.1.0', force: true });
    ok(status + ' ' + JSON.stringify(b).slice(0, 34) + ' -> ' + want,
      a.reason === want && a.latest === null && a.available === false,
      JSON.stringify(a));
  }

  const { mod } = freshModule({ CH_UPDATE_API: base + '/slow', CH_UPDATE_TIMEOUT_MS: '60' });
  mode = { status: 200, body: body() };
  const t = await mod.checkForUpdate({ current: '2.1.0', force: true });
  ok('slow GitHub -> github-timeout', t.reason === 'github-timeout' && t.latest === null);

  const { mod: mod2 } = freshModule({ CH_UPDATE_API: 'http://127.0.0.1:1/releases/latest', CH_UPDATE_TIMEOUT_MS: '500' });
  const u = await mod2.checkForUpdate({ current: '2.1.0', force: true });
  ok('refused connection -> github-unreachable', u.reason === 'github-unreachable' && u.latest === null);

  const { mod: mod3 } = freshModule();
  const v = await mod3.checkForUpdate({ current: 'not-a-version', force: true });
  ok('unparseable own version -> version-unparseable', v.reason === 'version-unparseable');
}

// ---- 5. memos, 90 s floor, launch window, force bypass --------------------
{
  mode = { status: 200, body: body() };
  hits = 0;
  const { mod } = freshModule({
    CH_UPDATE_TTL_MS: '0',
    CH_UPDATE_FLOOR_MS: '200',
    CH_UPDATE_SKIP_MS: '60000',
  });
  const first = await mod.checkForUpdate({ current: '2.1.0', fresh: true });
  const immediate = await mod.checkForUpdate({ current: '2.1.0', fresh: true });
  ok('first automatic check asks GitHub', hits === 1 && first.available === true);
  ok('second automatic check inside 90 s floor reuses, does not ask',
    hits === 1 && immediate.reused === true && immediate.reusedAgoMs >= 0);
  await new Promise((r) => setTimeout(r, 260));
  const windowed = await mod.checkForUpdate({ current: '2.1.0', fresh: true });
  ok('after the floor, the launch window replays the last verdict without a request',
    hits === 1 && windowed.skipped === true && windowed.latest === '2.2.0');
  const forced = await mod.checkForUpdate({ current: '2.1.0', force: true });
  ok('manual force=1 bypasses the floor and the window', hits === 2 && forced.latest === '2.2.0' && !forced.reused);

  mode = { status: 500, body: { message: 'boom' } };
  await mod.checkForUpdate({ current: '2.1.0', force: true });
  // The failed attempt itself is held by the floor, so wait it out before the
  // next launch asks; what the failure must not leave behind is the 1 h window.
  await new Promise((r) => setTimeout(r, 260));
  mode = { status: 200, body: body() };
  const afterFailure = await mod.checkForUpdate({ current: '2.1.0', fresh: true });
  ok('a failed check clears the launch window, so the next launch asks again',
    hits === 4 && afterFailure.latest === '2.2.0' && !afterFailure.skipped);
}

// ---- 6. the real public repo ---------------------------------------------
{
  const { mod } = freshModule({ CH_UPDATE_API: '', CH_UPDATE_FLOOR_MS: '0', CH_UPDATE_TTL_MS: '0' });
  const real = await mod.checkForUpdate({ current: '1.0.0', force: true });
  ok('real Dolac84/CategoryHopper releases/latest answers with an installer and sha256',
    real.reason === null && /^\d+\.\d+\.\d+$/.test(String(real.latest))
    && /^CategoryHopper-[\w.-]*-setup-win64\.exe$/.test(String(real.assetName))
    && /^[0-9a-f]{64}$/.test(String(real.assetSha256))
    && /^https:\/\/github\.com\/Dolac84\/CategoryHopper\//.test(String(real.url)),
    JSON.stringify(real));
  console.log('       real release: ' + real.latest + ' / ' + real.assetName + ' / ' + String(real.assetSha256).slice(0, 16) + '...');
}

server.close();
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
