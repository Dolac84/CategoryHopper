'use strict';
/**
 * steam-library.js — the exe index behind the Twitch category watcher.
 *
 * What it does
 *   Reads Steam's own `libraryfolders.vdf`, parses every `appmanifest_*.acf` in
 *   every library, walks each install dir for `.exe` files, drops the noise
 *   (installers, JRE, crash handlers, anti-cheat, launchers), and picks the
 *   candidate game binary. The result is a lookup the watcher can hit with a
 *   running process basename:  basename -> { appid, name, categoryId, path }.
 *
 * Scope
 *   Steam only for the automatic path (docs/twitch-category-changer-plan.md §7).
 *   Everything else comes in through the manual map, which is launcher-agnostic:
 *   an entry there is just `exe -> Twitch category` and needs no Steam manifest.
 *
 * Precedence, highest wins:  manual > pin > auto.
 * Within manual: a full-path entry beats a bare-basename entry.
 *
 * Reads Steam's manifests and `data\*.json`. Writes nothing, ever.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

/* ------------------------------------------------------------------ */
/* Steam KeyValues (VDF/ACF) parsing                                    */
/* Mirrors server.js tokenizeVdf/parseVdf so we read manifests the same  */
/* way RNGesus already does. Kept here so the module stands alone.        */
/* ------------------------------------------------------------------ */

function tokenizeVdf(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '{' || c === '}') { tokens.push(c); i++; continue; }
    if (c === '"') {
      let j = i + 1;
      let out = '';
      while (j < n) {
        if (text[j] === '\\' && j + 1 < n) {
          const e = text[j + 1];
          out += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          j += 2;
          continue;
        }
        if (text[j] === '"') { j++; break; }
        out += text[j++];
      }
      tokens.push({ str: out });
      i = j;
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    let j = i;
    while (j < n && !/[\s{}"]/.test(text[j])) j++;
    tokens.push({ str: text.slice(i, j) });
    i = j;
  }
  return tokens;
}

function parseVdf(text) {
  const tokens = tokenizeVdf(text);
  let pos = 0;
  function parseObject() {
    const obj = {};
    while (pos < tokens.length) {
      const t = tokens[pos];
      if (t === '}') { pos++; return obj; }
      if (t === '{') { pos++; continue; }
      const key = t.str;
      pos++;
      const next = tokens[pos];
      if (next === undefined) break;
      if (next === '{') {
        pos++;
        obj[key] = parseObject();
      } else if (next === '}') {
        obj[key] = '';
        pos++;
        return obj;
      } else {
        obj[key] = next.str;
        pos++;
      }
    }
    return obj;
  }
  if (tokens.length && tokens[0] !== '{') {
    const key = tokens[0].str;
    pos = 1;
    if (tokens[pos] === '{') { pos++; return { [key]: parseObject() }; }
    return { [key]: '' };
  }
  return parseObject();
}

/* ------------------------------------------------------------------ */
/* Steam discovery                                                      */
/* ------------------------------------------------------------------ */

function regQuery(keyPath, valueName) {
  return new Promise((resolve) => {
    execFile('reg', ['query', keyPath, '/v', valueName], { windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const m = stdout.match(new RegExp(valueName + '\\s+REG_SZ\\s+(.+)', 'i'));
      resolve(m ? m[1].trim() : null);
    });
  });
}

async function findSteamRoot() {
  const candidates = [];
  const hkcu = await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  if (hkcu) candidates.push(hkcu);
  const exe = await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamExe');
  if (exe) candidates.push(path.dirname(exe));
  const hklm = await regQuery('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath');
  if (hklm) candidates.push(hklm);
  candidates.push('C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam');

  for (const c of candidates) {
    const clean = path.win32.normalize(String(c).replace(/\//g, '\\'));
    try {
      const st = await fsp.stat(path.join(clean, 'steamapps'));
      if (st.isDirectory()) return clean;
    } catch { /* try the next candidate */ }
  }
  return null;
}

async function findLibraryFolders(steamRoot) {
  const seen = new Map();
  const add = (p) => {
    if (typeof p !== 'string' || !p) return;
    const norm = path.win32.normalize(p.replace(/\//g, '\\'));
    const key = norm.toLowerCase().replace(/\\+$/, '');
    if (!seen.has(key)) seen.set(key, norm);
  };
  add(steamRoot);
  const vdfPath = path.join(steamRoot, 'steamapps', 'libraryfolders.vdf');
  try {
    const parsed = parseVdf(await fsp.readFile(vdfPath, 'utf8'));
    const body = parsed.libraryfolders || parsed.LibraryFolders || {};
    for (const [k, v] of Object.entries(body)) {
      if (v && typeof v === 'object' && typeof v.path === 'string') add(v.path);
      else if (/^\d+$/.test(k) && typeof v === 'string') add(v);
    }
  } catch { /* single-library install: steamRoot alone is enough */ }
  return [...seen.values()];
}

/* ------------------------------------------------------------------ */
/* Noise filters                                                        */
/* The same lists tools/verify-twitch-mapping.mjs measured on this box. */
/* ------------------------------------------------------------------ */

// Directories that never hold the game's own launch binary.
const SKIP_DIRS = new Set(['redist', '_commonredist', 'installers', 'support', 'directx', 'redistributables']);

// Hard noise: installer / anti-cheat / crash / engine-service / launcher binaries.
// These never go in the index at all.
const HARD_NOISE = /^(unins|uninstall|setup$|.*_setup$|vcredist|vc_redist|dxsetup|dxwebsetup|dotnet|ndp\d|unitycrashhandler|crashreportclient|crashhandler|crashpad_handler|easyanticheat|eaa?nticheat|beservice|battleye|eosbootstrapper|epiconlineservicesinstaller|epicwebhelper|ubisoftconnectinstaller|eadesktop|ealauncher|eaconnect|steam$|steamwebhelper|epicgameslauncher|battle\.net|agent$|ubisoftconnect|ubisoftgamelauncher|galaxyclient|goggalaxy|coherentui_host|glewinfo|crashupload|ffmpeg|obs64|createdump|elevate|miniticketdbg|notification_helper|launcher_helper|installer$|msiexec|unwise)/i;

// A JRE/JDK shipped inside a game directory is not that game's launcher.
const JRE_BASENAMES = new Set([
  'java.exe', 'javaw.exe', 'javaws.exe', 'jabswitch.exe', 'jaccessinspector.exe',
  'jaccesswalker.exe', 'jfr.exe', 'jrunscript.exe', 'jwebserver.exe', 'keytool.exe',
  'kinit.exe', 'klist.exe', 'ktab.exe', 'jdeps.exe', 'jarsigner.exe', 'jcmd.exe',
  'jconsole.exe', 'jdb.exe', 'jinfo.exe', 'jmap.exe', 'jps.exe', 'jstack.exe',
  'jstat.exe', 'rmiregistry.exe', 'servertool.exe', 'tnameserv.exe', 'pack200.exe',
  'unpack200.exe', 'orbd.exe', 'policytool.exe', 'rmid.exe',
]);

// Soft noise: shims / editors / tools. Real launch target for some engines, so
// they stay in the index and stay pinnable, but are never the auto-suggestion.
const SOFT_NOISE = /(launcher|editor$|toolkit|moduploader|patcher|benchmark|server$|config|setup|installer|helper$)/i;

const NAME_NOISE = /\b(definitive|deluxe|ultimate|premium|gold|complete|enhanced|anniversary|goty|game of the year|remastered|remake|directors cut|special|digital|standard|collectors|legacy|upgrade|starter|bundle|edition|vr)\b/g;

function normName(s) {
  return String(s || '').toLowerCase().replace(NAME_NOISE, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function compactName(s) {
  return normName(s).replace(/ /g, '');
}

function isHardNoise(basename) {
  const stem = String(basename || '').toLowerCase().replace(/\.exe$/, '');
  return HARD_NOISE.test(stem) || /^(unins|vcredist|vc_redist)/.test(stem);
}
function isJreBasename(basename) {
  return JRE_BASENAMES.has(String(basename || '').toLowerCase());
}
function isSoftNoise(basename) {
  return SOFT_NOISE.test(String(basename || ''));
}

/* ------------------------------------------------------------------ */
/* Install-dir walk                                                     */
/* ------------------------------------------------------------------ */

async function collectExes(dir, depth, out) {
  if (depth > 6) return;
  let items;
  try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const it of items) {
    const full = path.join(dir, it.name);
    if (it.isDirectory()) {
      if (SKIP_DIRS.has(it.name.toLowerCase())) continue;
      await collectExes(full, depth + 1, out);
    } else if (it.isFile() && /\.exe$/i.test(it.name)) {
      if (isHardNoise(it.name) || isJreBasename(it.name)) continue;
      let size = 0;
      try { size = (await fsp.stat(full)).size; } catch { continue; }
      out.push({ basename: it.name, size, full });
    }
  }
}

function resemble(basename, gameName, installdir) {
  const b = compactName(String(basename || '').replace(/\.exe$/i, ''));
  if (!b) return false;
  for (const hay of [compactName(gameName), compactName(installdir)]) {
    if (!hay) continue;
    if (b === hay) return true;
    if (hay.length >= 5 && b.includes(hay)) return true;
    if (b.length >= 5 && hay.includes(b)) return true;
  }
  const words = normName(gameName).split(' ').filter((w) => w.length >= 4 && !/^(the|and|with|from)$/.test(w));
  return words.some((w) => b.includes(w));
}

/**
 * The auto-suggestion for one installed game: the largest exe that is not soft
 * noise (falling back to the largest surviving exe at all).
 */
function pickCandidate(exes) {
  if (!Array.isArray(exes) || !exes.length) return null;
  const clean = exes.filter((e) => !isSoftNoise(e.basename));
  const pool = clean.length ? clean : exes;
  return pool.slice().sort((a, b) => b.size - a.size)[0];
}

/* ------------------------------------------------------------------ */
/* Steam → auto index                                                   */
/* ------------------------------------------------------------------ */

async function readManifests() {
  const steamRoot = await findSteamRoot();
  if (!steamRoot) return { steamRoot: null, libs: [], apps: [], libReport: [] };
  const libs = await findLibraryFolders(steamRoot);

  const apps = [];
  const libReport = [];
  for (const lib of libs) {
    const steamapps = path.join(lib, 'steamapps');
    let files = [];
    try {
      files = (await fsp.readdir(steamapps)).filter((f) => /^appmanifest_\d+\.acf$/i.test(f));
    } catch {
      libReport.push({ path: lib, readable: false, manifests: 0 });
      continue;
    }
    let count = 0;
    for (const f of files) {
      let acf;
      try { acf = parseVdf(await fsp.readFile(path.join(steamapps, f), 'utf8')); } catch { continue; }
      const app = acf.AppState || acf.appstate;
      if (!app) continue;
      const appid = String(app.appid || (f.match(/(\d+)/) || [])[1] || '');
      const name = String(app.name || '').trim();
      const installdir = String(app.installdir || '').trim();
      const flags = Number(app.StateFlags || 0);
      apps.push({
        appid,
        name,
        installdir,
        library: lib,
        installPath: installdir ? path.join(lib, 'steamapps', 'common', installdir) : null,
        fullyInstalled: (flags & 4) === 4,
      });
      count++;
    }
    libReport.push({ path: lib, readable: true, manifests: count });
  }
  return { steamRoot, libs, apps, libReport };
}

/**
 * Build the automatic layer: one entry per installed game, keyed on the picked
 * exe's basename.
 *
 * @param {object} [opts]
 * @param {string} [opts.steamRoot]  override discovery (tests)
 * @param {(appid:string)=>string|null} [opts.categoryForAppid]  optional resolver
 * @returns {Promise<{entries:Array, stats:object}>}
 */
async function buildAutoIndex(opts = {}) {
  let steamRoot = opts.steamRoot || null;
  let libs;
  let apps = [];
  let libReport = [];

  if (steamRoot) {
    libs = await findLibraryFolders(steamRoot);
    // same manifest pass, but from the supplied root
    for (const lib of libs) {
      const steamapps = path.join(lib, 'steamapps');
      let files = [];
      try { files = (await fsp.readdir(steamapps)).filter((f) => /^appmanifest_\d+\.acf$/i.test(f)); } catch { continue; }
      for (const f of files) {
        let acf;
        try { acf = parseVdf(await fsp.readFile(path.join(steamapps, f), 'utf8')); } catch { continue; }
        const app = acf.AppState || acf.appstate;
        if (!app) continue;
        const installdir = String(app.installdir || '').trim();
        apps.push({
          appid: String(app.appid || (f.match(/(\d+)/) || [])[1] || ''),
          name: String(app.name || '').trim(),
          installdir,
          installPath: installdir ? path.join(lib, 'steamapps', 'common', installdir) : null,
          fullyInstalled: (Number(app.StateFlags || 0) & 4) === 4,
        });
      }
    }
  } else {
    const m = await readManifests();
    steamRoot = m.steamRoot;
    libs = m.libs;
    apps = m.apps;
    libReport = m.libReport;
  }

  const entries = [];
  let dirsWalked = 0;
  let dirsWithExe = 0;
  let exeCount = 0;

  for (const a of apps) {
    if (!a.installPath || !a.fullyInstalled) continue;
    try {
      const st = await fsp.stat(a.installPath);
      if (!st.isDirectory()) continue;
    } catch { continue; }
    dirsWalked++;
    const exes = [];
    await collectExes(a.installPath, 0, exes);
    exeCount += exes.length;
    const pick = pickCandidate(exes);
    if (!pick) continue;
    dirsWithExe++;
    entries.push({
      exe: pick.basename,
      exePath: pick.full,
      appid: a.appid,
      name: a.name || a.installdir || '',
      installPath: a.installPath,
      categoryId: opts.categoryForAppid ? (opts.categoryForAppid(a.appid) || null) : null,
      source: 'auto',
      confident: resemble(pick.basename, a.name, a.installdir),
    });
  }

  return {
    entries,
    stats: { steamRoot, libraries: libs ? libs.length : 0, manifests: apps.length, libReport, dirsWalked, dirsWithExe, exeCount, entries: entries.length },
  };
}

/* ------------------------------------------------------------------ */
/* Manual map + pins: plain JSON files, tolerant of both shapes         */
/* ------------------------------------------------------------------ */

/** Accepts `[ {...} ]` or `{ entries: [ {...} ] }` or a bare object map. */
function normalizeEntryList(raw, source) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.entries)) list = raw.entries;
    else {
      // { "UNO.exe": {categoryId...} } shorthand
      list = Object.entries(raw)
        .filter(([, v]) => v && typeof v === 'object')
        .map(([exe, v]) => ({ exe, ...v }));
    }
  }
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    // `exe` is required and must name a .exe basename (or a full path, which we split).
    const rawExe = typeof e.exe === 'string' ? e.exe.trim() : '';
    const rawPath = typeof e.exePath === 'string' ? e.exePath.trim() : '';
    const named = rawPath || rawExe;
    if (!named) continue;
    if (!/\.exe$/i.test(named)) continue;
    const exe = path.win32.basename(named.replace(/\//g, '\\'));
    const categoryId = e.categoryId != null && String(e.categoryId).trim() !== '' ? String(e.categoryId).trim() : null;
    out.push({
      exe,
      exePath: rawPath ? path.win32.normalize(rawPath.replace(/\//g, '\\')) : null,
      categoryId,
      igdbId: e.igdbId != null ? String(e.igdbId) : null,
      appid: e.appid != null ? String(e.appid) : null,
      name: typeof e.name === 'string' ? e.name : (typeof e.label === 'string' ? e.label : exe),
      installPath: null,
      source,
    });
  }
  return out;
}

async function loadEntryFile(filePath, source) {
  if (!filePath) return [];
  try {
    const raw = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    return normalizeEntryList(raw, source);
  } catch {
    // Missing file is normal (no manual entries yet). A malformed file must not
    // take the watcher down either: the index just keeps its other layers.
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Merge + lookup                                                       */
/* ------------------------------------------------------------------ */

const RANK = { auto: 0, pin: 1, manual: 2 };

/**
 * Merge layers into one lookup. manual > pin > auto; on an equal rank the later
 * entry wins (so a manual entry added after another manual one is the one used).
 *
 * @param {{auto?:Array, pins?:Array, manual?:Array}} layers
 * @returns {{byBase:Map<string,object>, byFull:Map<string,object>, entries:Array}}
 */
function buildMapping(layers = {}) {
  const byBase = new Map();
  const byFull = new Map();
  const all = [];

  const put = (entry) => {
    if (!entry || !entry.exe) return;
    const base = String(entry.exe).toLowerCase();
    const prev = byBase.get(base);
    const rank = RANK[entry.source] ?? 0;
    if (prev && (RANK[prev.source] ?? 0) > rank) return;
    byBase.set(base, entry);
    if (entry.exePath) byFull.set(path.win32.normalize(entry.exePath).toLowerCase(), entry);
    all.push(entry);
  };

  for (const a of layers.auto || []) put({ ...a, source: a.source || 'auto' });
  for (const p of layers.pins || []) put({ ...p, source: 'pin' });
  for (const m of layers.manual || []) put({ ...m, source: 'manual' });

  return { byBase, byFull, entries: all };
}

/**
 * Resolve one running process to a mapping entry.
 * A full-path entry wins over any basename entry.
 *
 * @param {{byBase:Map, byFull:Map}} mapping
 * @param {string} exeOrPath  a basename ("UNO.exe") or a full path
 * @returns {object|null}
 */
function resolveProcess(mapping, exeOrPath) {
  if (!mapping || typeof exeOrPath !== 'string' || !exeOrPath) return null;
  const full = path.win32.normalize(exeOrPath.replace(/\//g, '\\')).toLowerCase();
  if (mapping.byFull && mapping.byFull.has(full)) return mapping.byFull.get(full);
  const base = path.win32.basename(full);
  return (mapping.byBase && mapping.byBase.get(base)) || null;
}

/* ------------------------------------------------------------------ */
/* One call the watcher uses                                            */
/* ------------------------------------------------------------------ */

/**
 * Load every layer and return the merged lookup.
 *
 * @param {object} [opts]
 * @param {string} [opts.dataDir]      RNGesus's data dir (manual map + pins live here)
 * @param {string} [opts.manualPath]   override data\twitch-manual-map.json
 * @param {string} [opts.pinsPath]     override data\twitch-pins.json
 * @param {boolean} [opts.includeSteam=true]
 * @param {string} [opts.steamRoot]    override Steam discovery (tests)
 * @param {string} [opts.igdbCachePath] optional igdb-cache.json for appid -> igdbId
 */
async function loadIndex(opts = {}) {
  const includeSteam = opts.includeSteam !== false;
  const dataDir = opts.dataDir || path.join(__dirname, 'data');

  let igdbByAppid = new Map();
  const cachePath = opts.igdbCachePath === undefined ? path.join(dataDir, 'igdb-cache.json') : opts.igdbCachePath;
  if (cachePath) {
    try {
      const j = JSON.parse(await fsp.readFile(cachePath, 'utf8'));
      const entries = j.entries || j;
      for (const [key, v] of Object.entries(entries)) {
        if (v && typeof v === 'object' && v.status === 'ok' && v.igdbId) igdbByAppid.set(String(key), String(v.igdbId));
      }
    } catch { /* no cache: the index just carries no igdb ids */ }
  }

  let auto = [];
  let autoStats = null;
  if (includeSteam) {
    const built = await buildAutoIndex({ steamRoot: opts.steamRoot || undefined });
    autoStats = built.stats;
    auto = built.entries.map((e) => ({ ...e, igdbId: igdbByAppid.get(e.appid) || null }));
  }

  const manual = await loadEntryFile(opts.manualPath || path.join(dataDir, 'twitch-manual-map.json'), 'manual');
  const pins = await loadEntryFile(opts.pinsPath || path.join(dataDir, 'twitch-pins.json'), 'pin');

  const mapping = buildMapping({ auto, pins, manual });
  mapping.stats = { auto: auto.length, pins: pins.length, manual: manual.length, total: mapping.entries.length, autoStats };
  return mapping;
}

module.exports = {
  // parsing / discovery
  tokenizeVdf,
  parseVdf,
  findSteamRoot,
  findLibraryFolders,
  readManifests,
  // index building
  buildAutoIndex,
  buildMapping,
  loadIndex,
  loadEntryFile,
  normalizeEntryList,
  // lookup
  resolveProcess,
  // helpers exposed for the verifier
  collectExes,
  pickCandidate,
  resemble,
  isHardNoise,
  isJreBasename,
  isSoftNoise,
  RANK,
};
