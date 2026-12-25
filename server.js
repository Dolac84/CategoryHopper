'use strict';

/* =====================================================================
 * server.js — the whole app, one page, one job
 * =====================================================================
 *
 * Sets a Twitch stream's category from a Steam game. Nothing else: no
 * roulette, no art, no library UI.
 *
 * Three ways in, all on the one page:
 *   1. watcher   — off by default, a toggle turns on local process polling
 *   2. manual pick from the installed Steam games list
 *   3. manual entry of a category name, plus the Just Chatting / Games default
 *
 * WHERE EACH PIECE CAME FROM (all from RNGesus `Dolac84/RNGesus`,
 * origin/master = a6d7d97, "1.15.0"):
 *   twitch-auth.js        byte for byte, unchanged
 *   twitch-helix.js       byte for byte, unchanged
 *   twitch-category-map.js byte for byte, unchanged
 *   watcher.js            byte for byte, unchanged
 *   steam-library.js      byte for byte, unchanged
 *   name-match.js         extracted from server.js 2094-2137 + looksLikeATitle
 *   memory-store.js       NEW — replaces secrets.js so no token is ever written
 *   this file             NEW glue: HTTP routes and nothing else
 *
 * The five ported modules are unmodified copies. That is deliberate: the
 * category matching is the fiddly part and it is the part that must not drift
 * from RNGesus, so it is the same code, not a re-implementation of it.
 * ===================================================================== */

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const { createLogger } = require('./logger');
const { createTokenStore } = require('./token-store');
const steamArt = require('./steam-art');
const { createTwitchAuth, SHIPPED_CLIENT_ID, DEFAULT_REDIRECT_URI } = require('./twitch-auth');
const { createTwitchHelix } = require('./twitch-helix');
const categoryMap = require('./twitch-category-map');
const steamLibrary = require('./steam-library');
const watcherModule = require('./watcher');
const nameMatch = require('./name-match');
const resolvePlan = require('./resolve-plan');
const updateCheck = require('./update-check');
const updater = require('./updater');
const startupModule = require('./startup');
const obsClientModule = require('./obs-client');
const obsFollow = require('./obs-follow');

const APP_NAME = 'CategoryHopper';
const VERSION = '2.4.0';

// In the packaged app the launcher owns CategoryHopper.exe and unpacks this app
// into <installDir>\runtime\app. The launcher passes the install folder, so an
// in-place update targets the exe's own folder (and /DIR= is never guessed).
// Running `node server.js` straight from the repo is its own install dir.
const ROOT = __dirname;
const LAUNCHED_BY_EXE = process.env.CATEGORYHOPPER_LAUNCHER === '1';
const INSTALL_DIR = process.env.CATEGORYHOPPER_INSTALL_DIR
  ? path.resolve(process.env.CATEGORYHOPPER_INSTALL_DIR)
  : (LAUNCHED_BY_EXE ? path.dirname(ROOT) : ROOT);

// The registered redirect lives on this port and no other. Twitch's console
// matches it byte for byte, and the shipped client ID is registered against
// http://localhost:4780/api/twitch/callback — so the port is not a preference.
const PORT = Number(process.env.CATEGORYHOPPER_PORT || 4780);
const REDIRECT_URI = DEFAULT_REDIRECT_URI;

const DATA_DIR = process.env.TCS_DATA_DIR || path.join(ROOT, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const MAP_FILE = path.join(DATA_DIR, 'category-map.json');
const LINK_FILE = process.env.CATEGORYHOPPER_LINK_FILE || path.join(DATA_DIR, 'twitch-link.enc');
// The OBS WebSocket password, encrypted with the same at-rest scheme as the
// Twitch link (token-store.js: AES-256-GCM keyed to this machine). Never in
// settings.json, never in a response, never in the console ring.
const OBS_LINK_FILE = path.join(DATA_DIR, 'obs.enc');
const LOG_FILE = path.join(DATA_DIR, 'server.log');
const ART_CACHE = path.join(DATA_DIR, 'art-cache.json');

// The app window belongs to the launcher, and the server belongs to the window.
// The page keeps /api/presence open for as long as it is on screen; once a page
// has connected and then none is left for a short grace period (so a reload
// never counts), a launcher-owned server stops. This is the backstop for every
// window path - WebView2, the Edge fallback and the default browser - and
// covers a launcher that was killed some other way. A hand-run `node server.js`
// (no launcher) is never touched.
const UI_PRESENCE_GRACE_MS = Math.max(1000, Number(process.env.CATEGORYHOPPER_UI_GONE_MS || 15000));
const UI_PRESENCE_ENFORCED = LAUNCHED_BY_EXE && process.env.CATEGORYHOPPER_NO_PRESENCE_EXIT !== '1';
const uiPresence = { clients: 0, seen: false, closedAt: 0, trayHeld: false };

// Art: two addresses are arithmetic, and the third (Steam's content-hashed
// header, the only one newer titles have) is asked of Steam once per game and
// remembered in this cache. The app rebuilds that file by itself.
const artResolver = steamArt.createArtResolver({ cachePath: ART_CACHE });

// The server has no console window of its own, so everything console.* would
// have printed is captured here and shown in the page's console tab.
const logger = createLogger({ logPath: LOG_FILE, cap: 500 }).install();
logger.log('[boot] starting, pid ' + process.pid);

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const state = {
  // The encrypted link (token-store.js). The access token still only ever
  // lives inside twitch-auth.js, in memory.
  auth: null,
  linkStore: null,
  helix: null,
  watcher: null,
  broadcasterId: null,
  // appid -> {gameId, name} answers, and the persisted map over the top.
  map: categoryMap.emptyMap(),
  index: { byBase: new Map(), byFull: new Map(), entries: [], stats: null },
  indexError: null,
  // What this process last pushed to Twitch. Memory only.
  lastSend: null,
  sends: 0,
  lastError: null,
  started: false,
  restoredFromDisk: false,
  settings: {
    defaultCategory: 'gamesDemos',
    watchOn: false,
    // 2.4.0: the launcher reads minimizeOnClose from settings.json on every
    // close; launchAtStartup mirrors the HKCU Run value written by startup.js.
    minimizeOnClose: false,
    launchAtStartup: false,
    // The OBS password is NOT here: it lives encrypted in data\obs.enc.
    obs: { follow: false, host: '127.0.0.1', port: 4455 },
    update: { checkOnLaunch: true, checkDaily: true },
    updateLastCheckAt: 0,
  },
  // 2.4.0 additions: launch-at-startup helper, the OBS connection and the
  // follow-OBS-live-state machine.
  startup: null,
  obsStore: null,
  obsClient: null,
  obsPassword: null,
  obsConnection: 'off',
  obsError: null,
  obsLive: null,
  followState: obsFollow.createFollowState(),
  watchOrigin: null, // 'obs' | 'manual' | null — who last flipped the watcher
  resolvedFallbacks: {},
  // appids whose picture address this server has already worked out (any tier),
  // including the content-hashed ones the page cannot compute for itself.
  artReady: new Set(),
};

/* ------------------------------------------------------------------ */
/* Small HTTP helpers                                                  */
/* ------------------------------------------------------------------ */

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) break; // a 64 KB body is already absurd here
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function text(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': (type || 'text/html') + '; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function errText(err) {
  if (!err) return null;
  return typeof err.message === 'string' && err.message ? err.message : String(err);
}

/* ------------------------------------------------------------------ */
/* Settings — the only thing this app writes that is not a category    */
/* ------------------------------------------------------------------ */

async function loadSettings() {
  try {
    const raw = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
    if (raw && (raw.defaultCategory === 'gamesDemos' || raw.defaultCategory === 'justChatting')) {
      state.settings.defaultCategory = raw.defaultCategory;
    }
    // watchOn is remembered so the toggle comes back the way the user left it,
    // but it is honoured only at boot: the app never arms itself silently on a
    // first run, because the default for a fresh install is off.
    if (raw && typeof raw.watchOn === 'boolean') state.settings.watchOn = raw.watchOn;
    // 2.4.0: the two window/startup switches. Booleans only, as with the
    // update switches; a fresh install has neither key and both are off.
    if (raw && typeof raw.minimizeOnClose === 'boolean') state.settings.minimizeOnClose = raw.minimizeOnClose;
    if (raw && typeof raw.launchAtStartup === 'boolean') state.settings.launchAtStartup = raw.launchAtStartup;
    // OBS: host/port/follow only. The password lives in obs.enc.
    const o = raw && typeof raw.obs === 'object' && raw.obs ? raw.obs : {};
    if (typeof o.follow === 'boolean') state.settings.obs.follow = o.follow;
    if (typeof o.host === 'string' && o.host.trim() && o.host.length <= 255) state.settings.obs.host = o.host.trim();
    const op = Number(o.port);
    if (Number.isInteger(op) && op >= 1 && op <= 65535) state.settings.obs.port = op;
    // The two update-check switches default ON, as in RNGesus. A value that is
    // not a boolean is ignored rather than coerced, so a hand-edited file
    // cannot invent a third state.
    const u = raw && typeof raw.update === 'object' && raw.update ? raw.update : {};
    if (typeof u.checkOnLaunch === 'boolean') state.settings.update.checkOnLaunch = u.checkOnLaunch;
    if (typeof u.checkDaily === 'boolean') state.settings.update.checkDaily = u.checkDaily;
    const last = Number(raw && raw.updateLastCheckAt);
    state.settings.updateLastCheckAt = Number.isFinite(last) && last > 0 ? last : 0;
  } catch {
    /* first run: the defaults stand */
  }
}

async function saveSettings() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = SETTINGS_FILE + '.tmp-' + process.pid;
    await fs.writeFile(tmp, JSON.stringify(state.settings, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, SETTINGS_FILE);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
}

/* ------------------------------------------------------------------ */
/* Steam index + category resolution                                   */
/* ------------------------------------------------------------------ */

/**
 * Build the exe -> game lookup from Steam's own files. Read-only, no key.
 * steam-library.js does the work; this only wires it to our data dir.
 */
async function buildIndex() {
  try {
    const index = await steamLibrary.loadIndex({ dataDir: DATA_DIR });
    // The persisted map first: it is keyed on appid, so it stamps a category
    // without reading a single game name.
    categoryMap.applyToIndex(index, state.map);
    state.index = index;
    state.indexError = null;
  } catch (err) {
    state.indexError = errText(err);
  }
}

/**
 * Ask Twitch which category each still-uncategorised installed game belongs
 * to, and remember the answer.
 *
 * THE CHAIN IS RNGESUS'S TIER 3, because tiers 1 and 2 need IGDB ids and this
 * app deliberately has no IGDB credential: the whole point is that a user
 * clicks one button and never sees a developer console twice.
 *
 *   Steam manifest name -> GET /helix/games?name= -> accepted only when the
 *   returned category name matches the game at RNGesus's 0.98 tier
 *
 * A pair Twitch answers with a near-miss (its own search returns "Dead Cells:
 * Return to Castlevania" for "Dead Cells") is REFUSED, not accepted: a wrong
 * category is broadcast, so this errs toward leaving the game unpicked and
 * letting the user choose from the list.
 *
 * @param {boolean} [force] re-ask games the map already answered
 */
async function resolveCategories(force) {
  if (!state.helix || !state.index.entries.length) return { resolved: 0 };

  const autoRows = state.index.entries.filter((e) => e && e.source === 'auto');
  const pending = resolvePlan.planCandidates(autoRows, state.map.entries, { force });
  if (!pending.size) {
    applyResolved();
    return { resolved: state.map.entries ? Object.keys(state.map.entries).length : 0, asked: 0 };
  }

  let answered = 0;
  let answeredByStrip = 0;
  let refused = 0;
  const hits = new Map();
  const negatives = new Map();

  /* THE FIRST QUESTION: the name as Steam spells it. */
  const firstAsk = new Map();
  for (const [appid, plan] of pending) if (plan.name) firstAsk.set(appid, plan.name);

  // THE WALK IS RNGESUS'S OWN. resolveGameIdsByNames() dedupes names, sends them
  // as REPEATED `name` parameters up to 100 per request (the documented
  // combined-100 ceiling), paces itself, and stops early when Twitch's
  // Ratelimit-Remaining says the minute's budget is nearly spent. On a 254-game
  // library that is at most 3 requests, not 254.
  let walk = { hits: new Map(), asked: new Set(), skipped: new Set(), stopped: false };
  if (firstAsk.size) {
    try {
      walk = await state.helix.resolveGameIdsByNames(firstAsk, { via: 'helix-steam-name' });
    } catch (err) {
      state.lastError = errText(err);
      applyResolved();
      return { resolved: Object.keys(state.map.entries || {}).length, asked: 0, error: errText(err) };
    }
  }
  if (walk.stopped) {
    console.log('[twitch] name walk stopped on the rate budget; the rest are left unmatched rather than guessed');
  }

  const unanswered = new Set();
  for (const [appid, hit] of walk.hits) {
    const gameName = firstAsk.get(appid) || '';
    // The ported walk only ever returns an exact case-insensitive name match;
    // this app then applies RNGesus's own 0.98 test on top, so the acceptance
    // rule is the same one used everywhere else.
    if (hit && hit.gameId && nameMatch.acceptsName(gameName, hit.name)) {
      hits.set(appid, { gameId: String(hit.gameId), name: String(hit.name || gameName), gameName, via: 'helix-steam-name' });
      answered++;
    } else if (hit && hit.gameId) {
      // Twitch answered with something this app will not accept as the same
      // game. Refused on purpose, and NOT recorded as a negative - a better
      // match may be added to Twitch later, and a refusal is our caution, not
      // Twitch's answer.
      refused++;
    }
  }
  for (const appid of walk.asked) if (!hits.has(appid)) unanswered.add(appid);

  /* THE SECOND QUESTION: the stripped name, for the misses only. */
  const variantAsk = new Map();
  for (const appid of unanswered) {
    const plan = pending.get(appid);
    const known = state.map.entries[appid] || null;
    if (!resolvePlan.shouldAskVariant(known, plan)) continue;
    if (refusedAppid(appid)) continue;
    variantAsk.set(appid, plan.variant);
  }
  let variantWalk = { hits: new Map(), asked: new Set(), skipped: new Set(), stopped: false };
  if (variantAsk.size) {
    try {
      variantWalk = await state.helix.resolveGameIdsByNames(variantAsk, { via: 'helix-steam-name' });
    } catch (err) {
      // A network failure is not evidence about a game: record nothing about
      // the variant, and the next resolve asks again.
      state.lastError = errText(err);
      applyResolved();
      return { resolved: Object.keys(state.map.entries || {}).length, asked: walk.asked.size, bySteamName: answered, error: errText(err) };
    }
    if (variantWalk.stopped) console.log('[twitch] stripped-name walk stopped on the rate budget');
    for (const [appid, hit] of variantWalk.hits) {
      const plan = pending.get(appid);
      if (!plan) continue;
      if (hit && hit.gameId && nameMatch.acceptsName(plan.variant, hit.name)) {
        hits.set(appid, {
          gameId: String(hit.gameId),
          name: String(hit.name || plan.variant),
          gameName: plan.name,
          via: 'helix-steam-name',
        });
        answered++;
        answeredByStrip++;
      } else if (hit && hit.gameId) {
        refused++;
      }
    }
  }

  // A game Twitch really was asked about and had no category for is a negative,
  // remembered so the same miss is not re-asked on every resolve. A game the
  // rate guard kept out of the walk was never asked, so it is NOT recorded —
  // and a name a negative already covered is not recorded again, because that
  // question was answered before this pass.
  const askedAny = new Set([...walk.asked, ...variantWalk.asked]);
  for (const appid of askedAny) {
    if (hits.has(appid)) continue;
    if (refusedAppid(appid)) continue;
    const plan = pending.get(appid);
    if (!plan) continue;
    const known = state.map.entries[appid] || null;
    const askedVariant = variantWalk.asked.has(appid);
    const rawAlreadyAnswered = Boolean(plan.name && resolvePlan.suppressed(known, plan.name));
    // Nothing new was asked about this game: leave the row exactly as it was.
    if (rawAlreadyAnswered && !askedVariant) continue;
    negatives.set(appid, resolvePlan.negativeFor(plan, { askedVariant }));
  }

  function refusedAppid(appid) {
    const hit = walk.hits.get(appid);
    return Boolean(hit && hit.gameId);
  }

  if (hits.size || negatives.size) {
    const changed = categoryMap.merge(state.map, hits) + categoryMap.merge(state.map, negatives);
    categoryMap.applyToIndex(state.index, state.map);
    if (changed) await categoryMap.save(MAP_FILE, state.map);
  }
  applyResolved();
  return {
    resolved: Object.keys(state.map.entries).length,
    asked: walk.asked.size,
    askedStripped: variantWalk.asked.size,
    skipped: walk.skipped.size,
    bySteamName: answered,
    byStrip: answeredByStrip,
    refused,
    unmatched: negatives.size,
    stopped: Boolean(walk.stopped || variantWalk.stopped),
  };
}

/**
 * What Twitch suggests for a game that did not resolve, so the user can pick.
 *
 * Asked under the stripped name first — that is the name most likely to exist —
 * then the raw Steam name if the stripped one found nothing. Never sets
 * anything: the caller shows the rows and a second call writes the pair the
 * user picked.
 *
 * @param {string} appid
 * @returns {Promise<{gameName:string, tried:Array<string>, suggestions:Array<{id:string,name:string}>}>}
 */
async function suggestForAppid(appid) {
  const row = state.index.entries.find((e) => e && String(e.appid) === String(appid));
  if (!row) throw Object.assign(new Error('No installed Steam game with that appid.'), { status: 404 });
  const gameName = String(row.name || row.exe || '');
  const variants = nameMatch.askVariants(gameName);
  const stripped = variants.length > 1 ? variants[1] : nameMatch.stripTitle(gameName);
  const tried = [];
  const suggestions = [];
  const seen = new Set();

  for (const q of [stripped, gameName]) {
    const key = nameMatch.normalizeName(q);
    // A title in a script normalizeName cannot keep (CJK, for example) still
    // has a valid name to search by: it is Twitch's search box that decides,
    // not this app's ASCII key. Fall back to the raw text rather than skipping.
    const attempt = key || String(q || '').trim();
    if (!attempt || tried.includes(attempt)) continue;
    tried.push(attempt);
    const rows = await state.helix.searchCategories(attempt, { limit: 8 });
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      suggestions.push({ id: r.id, name: r.name });
    }
    if (suggestions.length >= 5) break;
  }
  return { gameName, tried, suggestions: suggestions.slice(0, 6) };
}

/**
 * The user picked a category for a game. Record it, then send it.
 *
 * This is the one click that ends the "no twitch category matched" loop: the
 * appid -> category pair goes into the same map name matching writes to, so the
 * next launch reads it without asking Twitch anything.
 *
 * @param {string} appid
 * @param {string} categoryId
 */
async function assignCategory(appid, categoryId) {
  const id = String(categoryId == null ? '' : categoryId).trim();
  if (!id || id === '0') throw Object.assign(new Error('No category was picked.'), { status: 400 });
  const row = state.index.entries.find((e) => e && String(e.appid) === String(appid));
  if (!row) throw Object.assign(new Error('No installed Steam game with that appid.'), { status: 404 });

  let name = null;
  try {
    const names = await state.helix.resolveCategoryNamesByIds([id]);
    name = names.get(id) || null;
  } catch { /* the id is the fact; the name is cosmetic */ }

  const hit = {
    gameId: id,
    name: name || null,
    gameName: row.name || row.exe || null,
    via: 'manual',
  };
  const changed = categoryMap.merge(state.map, new Map([[String(appid), hit]]));
  if (changed) await categoryMap.save(MAP_FILE, state.map);
  categoryMap.applyToIndex(state.index, state.map);
  applyResolved();

  const result = await sendCategory(id, { reason: 'picked from suggestions', gameName: hit.gameName });
  return { ...result, appid: String(appid), gameName: hit.gameName };
}

/**
 * Fold the freshly resolved answers into the in-memory appid -> {gameId,name}
 * lookup the rest of the server reads, so a resolve is one write not two.
 */
function applyResolved() {
  for (const [appid, row] of Object.entries(state.map.entries || {})) {
    if (row && row.categoryId && row.via !== 'none' && !row.suspect) {
      const entry = state.index.entries.find((e) => e && String(e.appid) === String(appid));
      if (entry) {
        if (!entry.categoryId) entry.categoryId = String(row.categoryId);
        if (row.name && (!entry.name || entry.name === entry.exe)) entry.name = row.name;
      }
    }
  }
  // Rebuild the merged lookup the watcher runs on: categoryId now rides on the
  // auto entries, which is the only thing watcher.js reads.
  const mapping = steamLibrary.buildMapping({ auto: state.index.entries });
  state.index.byBase = mapping.byBase;
  state.index.byFull = mapping.byFull;
}

/* ------------------------------------------------------------------ */
/* The one write                                                       */
/* ------------------------------------------------------------------ */

/**
 * Set the channel's category. This is the only mutating call to Twitch in the
 * whole app, and every path (watcher, pick, manual entry) ends up here.
 *
 * @param {string} categoryId
 * @param {{reason?: string, gameName?: string}} [meta]
 */
async function sendCategory(categoryId, meta = {}) {
  const id = String(categoryId == null ? '' : categoryId).trim();
  if (!id || id === '0') {
    throw new Error('Refusing to send an empty category: that would clear the channel category.');
  }
  const broadcasterId = await ensureBroadcasterId();
  const result = await state.helix.setChannelCategory(broadcasterId, id);

  let name = null;
  try {
    const names = await state.helix.resolveCategoryNamesByIds([id]);
    name = names.get(id) || null;
  } catch {
    /* a missing display name is cosmetic; the id is the fact */
  }

  const at = Date.now();
  state.lastSend = {
    categoryId: id,
    name,
    gameName: meta.gameName || null,
    reason: meta.reason || null,
    at,
    atIso: new Date(at).toISOString(),
  };
  state.sends += 1;
  state.lastError = null;
  console.log('[category] -> ' + id + (name ? ' (' + name + ')' : '') + (meta.reason ? ' [' + meta.reason + ']' : ''));
  return { ...result, name, gameName: state.lastSend.gameName };
}

async function ensureBroadcasterId() {
  if (state.broadcasterId) return state.broadcasterId;
  const status = await state.auth.getStatus();
  if (status && status.userId) {
    state.broadcasterId = String(status.userId);
    return state.broadcasterId;
  }
  const user = await state.helix.getUser();
  state.broadcasterId = user.id;
  await state.auth.updateLink({ login: user.login, userId: user.id });
  return state.broadcasterId;
}

/** The channel's category right now, or null. Never throws at the caller. */
async function readCurrentCategory() {
  try {
    const broadcasterId = await ensureBroadcasterId();
    const channel = await state.helix.getCurrentChannel(broadcasterId);
    return channel ? channel.gameId : null;
  } catch (err) {
    state.lastError = errText(err);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* The default category (Just Chatting / Games)                        */
/* ------------------------------------------------------------------ */

function defaultCategoryId() {
  const key = state.settings.defaultCategory;
  const cached = state.resolvedFallbacks[key];
  if (cached && cached.categoryId) return String(cached.categoryId);
  return watcherModule.FALLBACKS[key].categoryId;
}

/**
 * Both fallback ids are resolved by name once a token exists, so a category
 * that Twitch moved cannot silently send the wrong thing.
 */
async function resolveFallbacks() {
  if (!state.helix) return;
  for (const [key, fb] of Object.entries(watcherModule.FALLBACKS)) {
    if (state.resolvedFallbacks[key]) continue;
    try {
      const hit = await state.helix.resolveGameIdByName(fb.label);
      if (hit && hit.gameId) state.resolvedFallbacks[key] = { categoryId: hit.gameId, name: hit.name };
    } catch (err) {
      state.lastError = errText(err);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Update checks and the server-side 24 h timer                        */
/* ------------------------------------------------------------------ */

const UPDATE_DEFAULTS = Object.freeze({ checkOnLaunch: true, checkDaily: true });
const UPDATE_INTERVAL_MS = (() => {
  const raw = process.env.CH_UPDATE_INTERVAL_MS;
  if (raw === undefined || raw === '') return 24 * 60 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
})();
// Wake at most once a minute, and often enough to hit the period promptly when
// a harness shortens it to seconds.
const UPDATE_TICK_MS = Math.max(50, Math.min(60 * 1000, Math.floor(UPDATE_INTERVAL_MS / 4)));

let updateTimer = null;
let updateCheckInFlight = false;
let updateOutcome = null;
let lastTimerAnswer = null;

/** The exact public shape of a check answer; never carries internal details. */
function sanitizeUpdateAnswer(answer) {
  if (!answer || typeof answer !== 'object') return null;
  return {
    current: answer.current || VERSION,
    latest: answer.latest || null,
    available: Boolean(answer.available),
    url: answer.url || null,
    reason: answer.reason || null,
    assetUrl: answer.assetUrl || null,
    assetName: answer.assetName || null,
    assetSize: answer.assetSize || null,
    assetSha256: answer.assetSha256 || null,
    assetSha256Reason: answer.assetSha256Reason || null,
    reused: Boolean(answer.reused || answer.skipped),
    reusedAgoMs: Number.isFinite(answer.reusedAgoMs) ? answer.reusedAgoMs
      : (Number.isFinite(answer.skippedAgoMs) ? answer.skippedAgoMs : null),
  };
}

/**
 * One tick of the 24 h timer. Never installs anything: the Update button is the
 * only thing that does. A successful request starts the day clock; a reused
 * floor/window answer keeps the wall-clock time of the real check.
 */
async function updateTimerTick({ force = false } = {}) {
  if (!state.settings.update.checkDaily && !force) return null;
  if (updateCheckInFlight) return null;
  const now = Date.now();
  const last = Number(state.settings.updateLastCheckAt) || 0;
  if (!force && last && now - last < UPDATE_INTERVAL_MS) return null;

  updateCheckInFlight = true;
  try {
    const answer = await updateCheck.checkForUpdate({ current: VERSION, fresh: true });
    if (!answer.cached) {
      state.settings.updateLastCheckAt = answer.skipped
        ? Date.now() - Math.max(0, Number(answer.skippedAgoMs) || 0)
        : Date.now();
      await saveSettings();
    }
    lastTimerAnswer = { at: Date.now(), trigger: 'timer', answer: sanitizeUpdateAnswer(answer) };
    console.log('[update] timer: ' + (answer.reason
      ? 'no verdict (' + answer.reason + ')'
      : 'latest ' + answer.latest + (answer.available ? ' - update available' : ' - up to date')));
    return answer;
  } catch (err) {
    console.log('[update] timer threw (' + (err && err.message ? err.message : 'error') + ')');
    return null;
  } finally {
    updateCheckInFlight = false;
  }
}

/** (Re)arm the timer from the current switch. Off means no interval exists. */
function armUpdateTimer() {
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  if (!state.settings.update.checkDaily) {
    console.log('[update] daily background check: off');
    return;
  }
  updateTimer = setInterval(() => { void updateTimerTick(); }, UPDATE_TICK_MS);
  if (updateTimer.unref) updateTimer.unref();
  console.log('[update] daily background check: on (every ' + Math.round(UPDATE_INTERVAL_MS / 1000) + 's)');
}

/* ------------------------------------------------------------------ */
/* The watcher                                                         */
/* ------------------------------------------------------------------ */

function makeWatcher() {
  return watcherModule.createWatcher({
    index: state.index,
    sendCategory: (categoryId, meta) => sendCategory(categoryId, meta),
    getCurrentCategory: () => readCurrentCategory(),
    getDefaultCategory: () => defaultCategoryId(),
    onUncategorised: async () => {
      // A library game is running and still has no category. That is the
      // watcher's own re-resolve hook: ask now rather than after a restart.
      const before = Object.keys(state.map.entries || {}).length;
      await resolveCategories(false);
      applyResolved();
      return Object.keys(state.map.entries || {}).length > before;
    },
    log: (m) => console.log(m),
  });
}

/**
 * Turn the watcher on or off.
 *
 * Arming reconciles the channel once ('arm'), which is RNGesus's behaviour and
 * the reason a game quit while the watcher was off does not leave a dead
 * category behind.
 */
async function setWatching(enabled, opts = {}) {
  if (!enabled) {
    if (state.watcher) state.watcher.stop();
    state.settings.watchOn = false;
    await saveSettings();
    return { ok: true, armed: false };
  }

  const status = await state.auth.getStatus();
  if (!status.linked) {
    return { ok: false, armed: false, error: 'Authorize with Twitch first. Nothing is switched on your channel until you do.' };
  }

  if (opts.refresh || !state.index.entries.length) {
    await buildIndex();
  }
  await resolveFallbacks();
  if (opts.refresh) await resolveCategories(false);

  // The watcher is rebuilt on every arm so a stopped one never keeps a stale
  // process table or a stale category cache.
  if (state.watcher) state.watcher.stop();
  state.watcher = makeWatcher();
  state.watcher.start('arm');
  state.settings.watchOn = true;
  await saveSettings();
  return { ok: true, armed: true };
}

/* ------------------------------------------------------------------ */
/* 2.4.0: OBS live state -> the watcher                                */
/* ------------------------------------------------------------------ */

const OBS_CONNECTION_TEXT = {
  off: 'OBS: not connected',
  connecting: 'OBS: connecting…',
  connected: 'OBS: connected',
  'auth-failed': 'OBS: password rejected',
  unreachable: 'OBS: not connected',
  unsupported: 'OBS: not available on this Node runtime',
};

function obsStatusText() {
  const c = state.obsConnection;
  if (!state.settings.obs.follow) return 'OBS follow is off — the watcher stays under your control.';
  if (c === 'connected') {
    if (state.obsLive === true) return 'OBS: live — the watcher follows it.';
    if (state.obsLive === false) return 'OBS: connected — offline.';
    return 'OBS: connected — asking whether you are live…';
  }
  if (c === 'auth-failed') return 'OBS: password rejected (authentication failed). Check OBS → Tools → WebSocket Server Settings.';
  if (c === 'unsupported') return 'OBS: not available — this Node runtime has no built-in WebSocket.';
  if (c === 'connecting') return 'OBS: connecting to ' + state.settings.obs.host + ':' + state.settings.obs.port + '…';
  return 'OBS: not connected (' + state.settings.obs.host + ':' + state.settings.obs.port + ')';
}

function obsSnapshot() {
  return {
    follow: Boolean(state.settings.obs.follow),
    host: state.settings.obs.host,
    port: state.settings.obs.port,
    hasPassword: Boolean(state.obsPassword),
    connection: state.obsConnection,
    error: state.obsError,
    live: state.obsLive,            // true | false | null (not heard yet)
    status: obsStatusText(),
    override: state.followState.override,
  };
}

/** What OBS said about being live, fed through the follow rule. */
async function onObsLive(live) {
  const was = state.obsLive;
  state.obsLive = live;
  if (live !== was) {
    if (live) console.log('[obs] OBS is live');
    else if (was === true) console.log('[obs] OBS is no longer live');
  }
  const step = obsFollow.status(state.followState, live);
  state.followState = step.state;
  if (step.action === 'arm') {
    const already = Boolean(state.watcher && state.watcher.armed);
    if (already) {
      console.log('[obs] stream started — the watcher is already on');
      state.watchOrigin = state.watchOrigin || 'obs';
    } else {
      const r = await setWatching(true);
      if (r.ok) {
        state.watchOrigin = 'obs';
        console.log('[obs] stream started — watcher on');
      } else {
        console.log('[obs] stream started — watcher could not start: ' + (r.error || 'unknown reason'));
      }
    }
  } else if (step.action === 'disarm') {
    const wasOn = Boolean(state.watcher && state.watcher.armed);
    await setWatching(false);
    if (wasOn) console.log('[obs] stream ended — watcher off');
    state.watchOrigin = null;
  }
}

function obsOnStatus(st) {
  const before = state.obsConnection;
  state.obsConnection = st.connection;
  state.obsError = st.error || null;
  if (before === st.connection) return;
  const addr = state.settings.obs.host + ':' + state.settings.obs.port;
  if (st.connection === 'connected') console.log('[obs] connected to OBS at ' + addr);
  else if (st.connection === 'auth-failed') console.warn('[obs] ' + (st.error || 'OBS rejected the password'));
  else if (st.connection === 'unreachable') console.log('[obs] not connected at ' + addr + ' — will keep trying');
  else if (st.connection === 'unsupported') console.warn('[obs] not available: ' + (st.error || 'no WebSocket'));
  else if (st.connection === 'off' && before !== 'off') console.log('[obs] OBS follow is off');
}

/** (Re)start the OBS connection from the current settings. */
function applyObsFollow() {
  if (state.obsClient) {
    state.obsClient.stop();
    state.obsClient = null;
  }
  state.obsLive = null;
  state.obsConnection = 'off';
  state.obsError = null;
  state.followState = obsFollow.setFollow(state.followState, state.settings.obs.follow).state;
  if (!state.settings.obs.follow) {
    console.log('[obs] OBS follow is off — the watcher is manual');
    return;
  }
  console.log('[obs] following OBS live state at ' + state.settings.obs.host + ':' + state.settings.obs.port);
  state.obsClient = obsClientModule.createObsClient({
    getConfig: () => ({
      host: state.settings.obs.host,
      port: state.settings.obs.port,
      password: state.obsPassword,
    }),
    onStatus: obsOnStatus,
    onLive: (live) => { onObsLive(live).catch((e) => console.log('[obs] follow step failed: ' + errText(e))); },
    log: (m) => console.log(m),
  });
  state.obsClient.start();
}

async function loadObsPassword() {
  if (!state.obsStore) return null;
  try {
    const v = await state.obsStore.get('obs.password');
    state.obsPassword = typeof v === 'string' && v ? v : null;
  } catch {
    state.obsPassword = null;
  }
  return state.obsPassword;
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

async function startCore() {
  await loadSettings();
  await fs.mkdir(DATA_DIR, { recursive: true });
  state.map = await categoryMap.load(MAP_FILE);

  // The previous update attempt's verdict, decided once at boot. The page asks
  // GET /api/update/pending for it; null means "nothing was pending".
  updateOutcome = await updater.reconcilePending({
    dataDir: DATA_DIR,
    installDir: INSTALL_DIR,
    appDir: ROOT,
    currentVersion: VERSION,
    log: (m) => console.log(m),
  });
  if (updateOutcome) console.log('[update] previous attempt: ' + updateOutcome.status);

  // %TEMP% copies left by an update: the stub writes its folder to cleanup.json
  // before it starts and deletes what it can when it exits, but its own engine
  // copy is still running then. This is the thing that removes the rest - no
  // helper process, no PowerShell. A retry covers the stub still exiting while
  // the relaunched app boots.
  let cleanupTries = 0;
  const sweepStaged = () => {
    updater.cleanupStagedDirs({ dataDir: DATA_DIR, log: (m) => console.log(m) })
      .then((r) => {
        if (r.remaining.length && cleanupTries < 4) {
          cleanupTries += 1;
          const t = setTimeout(sweepStaged, 5000);
          if (t.unref) t.unref();
        }
      })
      .catch(() => { /* best effort */ });
  };
  sweepStaged();

  // THE CLIENT. Still PKCE against the shipped public client id: there is no
  // secret, here or anywhere. What changed in 1.2.0 is where the refresh token
  // lives — an encrypted file on this PC, so a restart does not need a click.
  state.linkStore = createTokenStore({ filePath: LINK_FILE, logger });
  state.auth = createTwitchAuth({ store: state.linkStore, redirectUri: REDIRECT_URI });
  state.helix = createTwitchHelix({ auth: state.auth });

  // 2.4.0: launch at windows startup. One HKCU Run value naming the exe; a
  // remembered "on" is re-synced at boot so a portable folder that was moved
  // repairs its own entry. A copy running from source has no exe to register
  // and leaves the registry alone.
  state.startup = startupModule.createStartup({ exePath: path.join(INSTALL_DIR, 'CategoryHopper.exe') });
  if (state.settings.launchAtStartup) {
    if (state.startup.available()) {
      const r = await state.startup.sync(true);
      if (!r.ok) console.log('[startup] could not refresh the startup entry: ' + r.error);
    } else {
      console.log('[startup] launch at startup is on in settings but this copy runs from source; no Run entry written');
    }
  }

  // 2.4.0: the OBS password lives encrypted beside the Twitch link.
  state.obsStore = createTokenStore({ filePath: OBS_LINK_FILE, logger });
  await loadObsPassword();
  if (state.settings.obs.follow) applyObsFollow();

  state.started = true;

  if (state.linkStore.condition() === 'unreadable') {
    logger.warn('[link] the saved link on this PC could not be opened; authorize again to sign back in');
  }

  // Restore the session before anything else looks at it: a stored refresh
  // token is exchanged for a fresh access token, which stays in memory.
  await restoreSession();
  // The remembered "on" is honoured here — the toggle comes back the way the
  // user left it. A fresh install has no settings file at all, so it is off.
  // Nothing is armed yet: arming needs a link, and a link needs the user.
  if (state.settings.watchOn) {
    console.log('[watcher] the toggle was on last time; it arms again once Twitch is authorized');
  }

  // The 24 h timer is server-owned so a page reload cannot reset it. A page
  // still performs the launch check at boot when "Check on launch" is on.
  armUpdateTimer();
}

/**
 * Turn a stored refresh token into a live session, with no browser involved.
 *
 * Failure is expected and harmless: a revoked grant, an expired token, or a
 * file from another machine all land here. The answer is the Authorize button,
 * not an exception, so the failure is recorded as a line and nothing else.
 */
async function restoreSession() {
  if (!state.linkStore || !state.linkStore.hasStoredLink()) {
    logger.log('[link] no saved authorization on this PC; the authorize button starts one');
    return false;
  }
  try {
    const status = await state.auth.getStatus();
    if (!status.linked) {
      logger.log('[link] the saved link is not usable; authorize again');
      return false;
    }
    await state.auth.refreshAccessToken();
    // The login name is stored with the token so the page can name the account
    // without a Helix call; ask only when it is missing.
    if (!status.login) {
      try {
        const user = await state.helix.getUser();
        await state.auth.updateLink({ login: user.login, userId: user.id });
        state.broadcasterId = user.id;
      } catch { /* the name is cosmetic; the session still stands */ }
    }
    logger.log('[link] signed in again from the saved authorization'
      + (status.login ? ' as ' + status.login : '')
      + ' (no browser round-trip)');
    state.restoredFromDisk = true;
    resolveFallbacks().catch(() => {});
    resolveCategories(false).catch(() => {});
    if (state.settings.watchOn) {
      try { await setWatching(true, { refresh: false }); } catch { /* stays off on screen */ }
    }
    return true;
  } catch (err) {
    // Include the reason, scrubbed: it is the difference between "expired" and
    // "the file was tampered with", and neither is a crash.
    logger.warn('[link] the saved authorization could not be renewed (' + errText(err) + '); authorize again');
    return false;
  }
}

/**
 * Rebuild the Steam index off the request path.
 *
 * Walking five Steam libraries for .exe candidates takes tens of seconds cold,
 * which is far too long to hold the page hostage: the window opens first, the
 * page says "reading steam", and the list fills in when the scan lands.
 */
/**
 * Work out every game's picture in the background, once per install.
 *
 * The page can load the two computable addresses by itself; only the third
 * needs the server, and asking Steam's store once per game is far cheaper done
 * in one quiet pass here than one request per row as each comes into view.
 * Whatever is already in data\art-cache.json is skipped, so after the first
 * run this costs nothing.
 */
async function warmArt() {
  const appids = state.index.entries.filter((e) => e && e.source === 'auto' && e.appid).map((e) => String(e.appid));
  if (!appids.length) return;
  try {
    const before = artResolver.size();
    const res = await artResolver.warm(appids, {
      concurrency: 4,
      onOne: (id) => { state.artReady.add(String(id)); },
    });
    if (res.asked) {
      console.log('[art] worked out ' + res.asked + ' picture address(es) for ' + appids.length + ' games'
        + (before ? ' (' + before + ' were already known)' : ''));
    }
  } catch (err) {
    // Art is decoration: a failed lookup must never keep the list from working.
    console.log('[art] picture lookup stopped early: ' + errText(err));
  }
}

async function startIndexScan() {
  state.scanning = true;
  await buildIndex();
  state.scanning = false;
  const autoCount = state.index.entries.filter((e) => e && e.source === 'auto').length;
  const root = state.index.stats && state.index.stats.autoStats ? state.index.stats.autoStats.steamRoot : null;
  console.log(`[steam] ${autoCount} installed game(s) indexed from ${root || '(steam not found)'}`);

  // Pictures are decoration and are resolved after the list can be used, so a
  // slow Steam CDN never holds the page up.
  warmArt().catch(() => {});

  // A remembered "on" can only be honoured now: arming reads the index, and it
  // reconciles the channel, which needs a link. No link at boot means the
  // toggle stays off on screen and the user presses Authorize.
  if (state.settings.watchOn) {
    try {
      const status = await state.auth.getStatus();
      if (status.linked) {
        resolveFallbacks().catch(() => {});
        resolveCategories(false).catch(() => {});
        await setWatching(true, { refresh: false });
        console.log('[watcher] re-armed from the saved setting');
      }
    } catch {
      /* the toggle simply stays off */
    }
  }
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

async function handle(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  try {
    /* ---- the one page ------------------------------------------- */
    if ((p === '/' || p === '/index.html') && req.method === 'GET') {
      const html = await fs.readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
      return text(res, 200, html);
    }
    if (p === '/app.js' && req.method === 'GET') {
      const js = await fs.readFile(path.join(ROOT, 'public', 'app.js'), 'utf8');
      return text(res, 200, js, 'application/javascript');
    }
    if (p === '/styles.css' && req.method === 'GET') {
      const css = await fs.readFile(path.join(ROOT, 'public', 'styles.css'), 'utf8');
      return text(res, 200, css, 'text/css');
    }
    if (p === '/sw.js' && req.method === 'GET') {
      const js = await fs.readFile(path.join(ROOT, 'public', 'sw.js'), 'utf8');
      // A service worker must be served from the scope it controls, with a
      // JavaScript type, or the browser refuses to register it.
      return text(res, 200, js, 'application/javascript');
    }
    if (p === '/manifest.webmanifest' && req.method === 'GET') {
      const mf = await fs.readFile(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8');
      return text(res, 200, mf, 'application/manifest+json');
    }
    if (p === '/offline.html' && req.method === 'GET') {
      const html = await fs.readFile(path.join(ROOT, 'public', 'offline.html'), 'utf8');
      return text(res, 200, html);
    }
    if (p.startsWith('/icons/') && req.method === 'GET' && /^\/icons\/[\w.-]+\.(png|ico|svg)$/.test(p)) {
      // Only the icons the app ships, by exact name: no path traversal, no
      // arbitrary file reads dressed up as a picture request.
      const f = path.join(ROOT, 'public', 'icons', path.basename(p));
      try {
        const img = await fs.readFile(f);
        res.writeHead(200, {
          'Content-Type': /\.ico$/i.test(p) ? 'image/x-icon' : /\.svg$/i.test(p) ? 'image/svg+xml' : 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Content-Length': img.length,
        });
        return res.end(img);
      } catch {
        return json(res, 404, { ok: false, error: 'no such icon' });
      }
    }

    /* ---- art: decide one game's picture, whole chain, once ---------- */
    if (p.startsWith('/api/art/') && req.method === 'GET') {
      // The page asks only for a game it is showing whose plain address failed,
      // so this is never a burst of 254 requests. The answer is remembered, in
      // memory and in data\art-cache.json, so it is asked once ever.
      const appid = steamArt.cleanAppid(p.slice('/api/art/'.length));
      if (!appid) return json(res, 400, { ok: false, error: 'no appid' });
      const found = await artResolver.resolve(appid);
      if (!found || !found.url) return json(res, 200, { ok: true, url: null, tier: 'none', appid });
      // Only Steam's own host is allowed back: an answer naming anywhere else
      // would turn this into an open image proxy.
      if (!steamArt.isSteamArt(found.url)) {
        return json(res, 200, { ok: true, url: null, tier: 'none', appid });
      }
      return json(res, 200, { ok: true, url: found.url, tier: found.tier, appid });
    }

    /* ---- presence: the open page holds this stream; closing the window
       ends it, and the watchdog below stops the server ---- */
    if (p === '/api/presence' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      uiPresence.clients += 1;
      uiPresence.seen = true;
      uiPresence.closedAt = 0;
      const beat = setInterval(() => { try { res.write(': present\n\n'); } catch { /* closed */ } }, 15000);
      if (beat.unref) beat.unref();
      let done = false;
      const close = () => {
        if (done) return;
        done = true;
        clearInterval(beat);
        uiPresence.clients = Math.max(0, uiPresence.clients - 1);
        if (uiPresence.clients === 0) uiPresence.closedAt = Date.now();
        try { res.end(); } catch { /* already closed */ }
      };
      req.on('close', close);
      req.on('error', close);
      req.on('aborted', close);
      res.write(': present\n\n');
      return;
    }

    /* ---- console: the server's own output, for the page's tab ---- */
    if (p === '/api/console' && req.method === 'GET') {
      // A snapshot first, so an opening tab is never blank...
      const lines = logger.lines();
      return json(res, 200, {
        ok: true,
        cap: logger.cap,
        dropped: Math.max(0, logger.total() - lines.length),
        lines: lines.map((l) => ({ n: l.n, at: l.at, level: l.level, text: l.text })),
      });
    }
    if (p === '/api/console/stream' && req.method === 'GET') {
      // ...then everything new as it happens. Server-sent events: one HTTP
      // response, no dependency, and the browser reconnects on its own.
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = (entry) => {
        try {
          res.write('data: ' + JSON.stringify({ n: entry.n, at: entry.at, level: entry.level, text: entry.text }) + '\n\n');
        } catch { /* the page went away; the unsubscribe below runs */ }
      };
      // A comment keeps the connection alive through a quiet stretch.
      const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 25000);
      if (beat.unref) beat.unref();
      const stop = logger.subscribe(send);
      const close = () => {
        clearInterval(beat);
        stop();
        try { res.end(); } catch { /* already closed */ }
      };
      req.on('close', close);
      req.on('error', close);
      res.write(': connected\n\n');
      return;
    }

    /* ---- sign out: kill the grant at Twitch, then here ---- */
    if (p === '/api/revoke' && req.method === 'POST') {
      const result = await state.auth.revoke();
      // Whatever Twitch answered, the local half is done: no stored token is
      // left, and the next launch asks again. The page reports the remote
      // outcome honestly rather than claiming a revoke that did not happen.
      if (state.linkStore && state.linkStore.hasStoredLink()) {
        await state.linkStore.clearAll();
      }
      if (state.settings.watchOn) {
        state.settings.watchOn = false;
        await saveSettings();
      }
      if (state.watcher) { state.watcher.stop(); state.watcher = null; }
      state.broadcasterId = null;
      console.log('[link] authorization revoked locally'
        + (result.remote === 'ok' ? ' and at Twitch'
          : ' (Twitch said: ' + result.remote + ', so the grant may still exist there)'));
      return json(res, 200, {
        ok: true,
        revoked: result.revoked,
        remote: result.remote,
        remoteStatus: result.remoteStatus,
        stored: result.stored,
      });
    }

    /* ---- auth -------------------------------------------------- */
    if (p === '/api/link' && req.method === 'POST') {
      if (!SHIPPED_CLIENT_ID) {
        return json(res, 500, { ok: false, error: 'This build has no Twitch client ID registered in it.' });
      }
      const attempt = await state.auth.buildAuthorizeUrl({ forceVerify: true });
      return json(res, 200, { ok: true, url: attempt.url });
    }

    if (p === '/api/twitch/callback' && req.method === 'GET') {
      const refused = url.searchParams.get('error');
      if (refused) {
        return text(res, 400, pageResult('Twitch refused the authorization', 'Twitch said: ' + escapeHtml(refused)));
      }
      try {
        await state.auth.handleCallback(url.searchParams.get('code') || '', url.searchParams.get('state') || '');
        const user = await state.helix.getUser();
        await state.auth.updateLink({ login: user.login, userId: user.id });
        state.broadcasterId = user.id;
        state.lastError = null;
        // A token exists now, so the Steam rows can finally get categories.
        resolveFallbacks().catch(() => {});
        resolveCategories(false).catch(() => {});
        return text(res, 200, pageResult(
          'Authorized',
          'Linked as <b>' + escapeHtml(user.displayName || user.login) + '</b>. Close this window and go back to the app.'
        ));
      } catch (err) {
        state.lastError = errText(err);
        return text(res, 400, pageResult('Could not authorize Twitch', escapeHtml(errText(err))));
      }
    }

    /* ---- state ------------------------------------------------- */
    if (p === '/api/state' && req.method === 'GET') {
      const status = await state.auth.getStatus();
      return json(res, 200, {
        ok: true,
        app: { name: APP_NAME, version: VERSION },
        update: {
          checkOnLaunch: Boolean(state.settings.update.checkOnLaunch),
          checkDaily: Boolean(state.settings.update.checkDaily),
          updateLastCheckAt: state.settings.updateLastCheckAt || null,
          timer: lastTimerAnswer,
        },
        linked: Boolean(status.linked),
        login: status.login || null,
        usingShippedApp: Boolean(status.usingShippedApp),
        pkce: Boolean(status.pkce),
        watching: Boolean(state.watcher && state.watcher.armed),
        watchOn: Boolean(state.settings.watchOn),
        // 2.4.0: window/startup switches and the OBS follow state. The OBS
        // password is never part of this: hasPassword is a boolean and nothing more.
        window: {
          minimizeOnClose: Boolean(state.settings.minimizeOnClose),
          launchAtStartup: Boolean(state.settings.launchAtStartup),
          startupAvailable: Boolean(state.startup && state.startup.available()),
        },
        obs: obsSnapshot(),
        watchOrigin: state.watchOrigin,
        lastSend: state.lastSend,
        sends: state.sends,
        lastError: state.lastError,
        defaultCategory: {
          key: state.settings.defaultCategory,
          categoryId: defaultCategoryId(),
          label: watcherModule.FALLBACKS[state.settings.defaultCategory].label,
        },
        choices: Object.entries(watcherModule.FALLBACKS).map(([key, fb]) => {
          const cached = state.resolvedFallbacks[key];
          return {
            key,
            categoryId: cached && cached.categoryId ? String(cached.categoryId) : fb.categoryId,
            label: fb.label,
          };
        }),
        games: summarizeGames(),
        scanning: Boolean(state.scanning),
        steam: state.index.stats && state.index.stats.autoStats
          ? { steamRoot: state.index.stats.autoStats.steamRoot, libraries: state.index.stats.autoStats.libraries }
          : null,
        indexError: state.indexError,
        // How the link survives a restart, and what the page may say about it.
        // Booleans and a state word: no token, no key, no fingerprint of one.
        link: {
          stored: Boolean(state.linkStore && state.linkStore.hasStoredLink()),
          condition: state.linkStore ? state.linkStore.condition() : 'empty',
          // A saved link is restored before the page is served, so `linked`
          // above already reflects it. This says whether that happened without
          // a click, which is what "signed in as …" describes.
          restored: Boolean(state.restoredFromDisk),
          accountName: status.login || null,
        },
        tokenInMemoryOnly: false,
        tokenStorage: 'encrypted refresh token on this PC; access token in memory',
      });
    }

    /* ---- update switches (server-owned, as in RNGesus) --------- */
    if (p === '/api/settings' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        update: { ...state.settings.update },
        defaults: { ...UPDATE_DEFAULTS },
        updateLastCheckAt: state.settings.updateLastCheckAt || null,
        updateIntervalMs: UPDATE_INTERVAL_MS,
        window: {
          minimizeOnClose: Boolean(state.settings.minimizeOnClose),
          launchAtStartup: Boolean(state.settings.launchAtStartup),
          startupAvailable: Boolean(state.startup && state.startup.available()),
        },
        obs: obsSnapshot(),
      });
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const patch = body && typeof body.update === 'object' && body.update ? body.update : null;
      if (!patch) {
        return json(res, 400, { ok: false, error: 'body must be { update: { checkOnLaunch?, checkDaily? } }' });
      }
      for (const k of ['checkOnLaunch', 'checkDaily']) {
        if (k in patch && typeof patch[k] !== 'boolean') {
          return json(res, 400, { ok: false, error: k + ' must be true or false' });
        }
      }
      const before = { ...state.settings.update };
      if ('checkOnLaunch' in patch) state.settings.update.checkOnLaunch = patch.checkOnLaunch;
      if ('checkDaily' in patch) state.settings.update.checkDaily = patch.checkDaily;
      const saved = await saveSettings();
      if (!saved.ok) {
        state.settings.update = before;
        armUpdateTimer();
        return json(res, 500, { ok: false, error: saved.error });
      }
      armUpdateTimer();
      return json(res, 200, {
        ok: true,
        update: { ...state.settings.update },
        updateLastCheckAt: state.settings.updateLastCheckAt || null,
      });
    }

    /* ---- 2.4.0: window switches and launch at startup ---------- */
    if (p === '/api/window-settings' && req.method === 'POST') {
      const body = await readBody(req);
      for (const k of ['minimizeOnClose', 'launchAtStartup']) {
        if (k in body && typeof body[k] !== 'boolean') {
          return json(res, 400, { ok: false, error: k + ' must be true or false' });
        }
      }
      if (!('minimizeOnClose' in body) && !('launchAtStartup' in body)) {
        return json(res, 400, { ok: false, error: 'body must be { minimizeOnClose?, launchAtStartup? }' });
      }
      if ('launchAtStartup' in body) {
        const want = body.launchAtStartup;
        let r;
        if (want) {
          r = await state.startup.enable();
          if (!r.ok) return json(res, 400, { ok: false, error: r.error });
        } else {
          r = await state.startup.disable();
          if (!r.ok) return json(res, 500, { ok: false, error: r.error || 'could not remove the startup entry' });
        }
        state.settings.launchAtStartup = want;
        console.log('[startup] launch at windows startup ' + (want ? 'on — HKCU Run entry written' : 'off — HKCU Run entry removed'));
      }
      if ('minimizeOnClose' in body) {
        state.settings.minimizeOnClose = body.minimizeOnClose;
        console.log('[window] minimize on close ' + (body.minimizeOnClose ? 'on — the X hides the window to the tray' : 'off — the X quits'));
      }
      const saved = await saveSettings();
      if (!saved.ok) return json(res, 500, { ok: false, error: saved.error });
      return json(res, 200, {
        ok: true,
        window: {
          minimizeOnClose: Boolean(state.settings.minimizeOnClose),
          launchAtStartup: Boolean(state.settings.launchAtStartup),
          startupAvailable: Boolean(state.startup && state.startup.available()),
        },
      });
    }

    /* ---- 2.4.0: OBS WebSocket settings ------------------------- */
    if (p === '/api/obs' && req.method === 'POST') {
      const body = await readBody(req);
      if ('follow' in body && typeof body.follow !== 'boolean') {
        return json(res, 400, { ok: false, error: 'follow must be true or false' });
      }
      if ('host' in body && (typeof body.host !== 'string' || !body.host.trim() || body.host.length > 255)) {
        return json(res, 400, { ok: false, error: 'host must be a hostname or address' });
      }
      if ('port' in body) {
        const port = Number(body.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return json(res, 400, { ok: false, error: 'port must be a whole number from 1 to 65535' });
        }
      }
      if ('password' in body && body.password !== null && typeof body.password !== 'string') {
        return json(res, 400, { ok: false, error: 'password must be a string, or null to clear it' });
      }
      if ('password' in body) {
        const pw = body.password === null ? '' : String(body.password);
        if (pw) await state.obsStore.set('obs.password', pw);
        else await state.obsStore.delete('obs.password');
        state.obsPassword = pw ? pw : null;
        // Never echo it, never log it: only whether one is now stored.
        console.log('[obs] password ' + (pw ? 'saved (encrypted)' : 'cleared'));
      }
      if ('host' in body) state.settings.obs.host = body.host.trim();
      if ('port' in body) state.settings.obs.port = Number(body.port);
      if ('follow' in body) state.settings.obs.follow = body.follow;
      const saved = await saveSettings();
      if (!saved.ok) return json(res, 500, { ok: false, error: saved.error });
      // Any change reconnects with the new values; turning follow off stops it.
      applyObsFollow();
      return json(res, 200, { ok: true, obs: obsSnapshot() });
    }

    /* ---- 2.4.0: the launcher says whether the window is in the tray --- */
    if (p === '/api/tray' && req.method === 'POST') {
      const body = await readBody(req);
      const hidden = Boolean(body.hidden);
      uiPresence.trayHeld = hidden;
      if (!hidden && uiPresence.clients === 0) uiPresence.closedAt = Date.now();
      console.log('[window] ' + (hidden ? 'hidden to the tray — the server stays up' : 'shown from the tray'));
      return json(res, 200, { ok: true, trayHeld: uiPresence.trayHeld });
    }

    /* ---- 2.4.0: quit for real (the maintenance button) --------- */
    if (p === '/api/quit' && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(() => { shutdown('quit from the app'); }, 150);
      return;
    }

    /* ---- update checks ----------------------------------------- */
    if (p === '/api/update/check' && req.method === 'GET') {
      // force=1: manual button, skip memo + floor + launch window.
      // fresh=1: automatic launch/timer check, skip memo but keep floor/window.
      const force = url.searchParams.get('force') === '1';
      const fresh = url.searchParams.get('fresh') === '1';
      try {
        const answer = await updateCheck.checkForUpdate({ current: VERSION, force, fresh });
        if (!answer.cached) {
          state.settings.updateLastCheckAt = Date.now();
          void saveSettings();
        }
        return json(res, 200, sanitizeUpdateAnswer(answer));
      } catch (err) {
        console.log('[update] check threw (' + (err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : 'error') + ')');
        return json(res, 200, {
          current: VERSION, latest: null, available: false, url: null,
          reason: 'github-error', assetUrl: null, assetName: null,
          assetSize: null, assetSha256: null, assetSha256Reason: null,
          reused: false, reusedAgoMs: null,
        });
      }
    }

    if (p === '/api/update/pending' && req.method === 'GET') {
      return json(res, 200, { outcome: updateOutcome });
    }

    /* ---- apply the update the check found ---------------------- */
    if (p === '/api/update/apply' && req.method === 'POST') {
      let prepared;
      try {
        const check = await updateCheck.checkForUpdate({ current: VERSION });
        prepared = await updater.prepareUpdate({
          dataDir: DATA_DIR,
          installDir: INSTALL_DIR,
          appDir: ROOT,
          currentVersion: VERSION,
          check,
          log: (m) => console.log(m),
        });
      } catch (err) {
        console.log('[update] apply threw (' + (err && err.message ? err.message : 'error') + ')');
        return json(res, 500, { ok: false, reason: 'internal-error' });
      }
      if (!prepared.ok) return json(res, prepared.code, prepared.body);

      let run;
      let staged = null;
      try {
        staged = await updater.stageUpdaterStub();
        run = await updater.spawnUpdater({
          dataDir: DATA_DIR,
          stub: staged.stub,
          engine: staged.engine,
          log: (m) => console.log(m),
        });
        // Written before this process exits so the launcher can tell an update
        // handoff from an ordinary exit: the staged updater is a child of this
        // server and inherits the launcher's job, and in 2.1.1 the launcher
        // ended that job on server exit, killing the updater before it ran.
        await updater.patchPending(DATA_DIR, { stage: updater.STAGE.HANDOFF, updaterPid: run.pid });
        console.log(`[update] handoff: updater pid ${run.pid}, log ${run.logPath}`);
      } catch (err) {
        console.log('[update] could not start the updater (' + (err && err.message ? err.message : 'error') + ')');
        if (staged) await updater.discardStaged(staged);
        await updater.clearPending(DATA_DIR);
        return json(res, 500, { ok: false, reason: 'updater-not-started' });
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...prepared.body, updaterPid: run.pid }));
      setTimeout(() => { shutdown('handing off to the updater'); }, 400);
      return;
    }

    /* ---- the settings the page can change ---------------------- */
    if (p === '/api/default-category' && req.method === 'POST') {
      const body = await readBody(req);
      const raw = String(body.key || '').trim();
      const ALIASES = { 'just-chatting': 'justChatting', 'games-demos': 'gamesDemos' };
      const wanted = ALIASES[raw] || raw;
      if (!watcherModule.FALLBACKS[wanted]) {
        return json(res, 400, { ok: false, error: 'unknown default category: ' + (wanted || '(empty)') });
      }
      state.settings.defaultCategory = wanted;
      const saved = await saveSettings();
      return json(res, saved.ok ? 200 : 500, { ok: saved.ok, error: saved.error || null });
    }

    /* ---- the watcher toggle ------------------------------------ */
    if (p === '/api/watch' && req.method === 'POST') {
      const body = await readBody(req);
      const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
      const result = await setWatching(enabled, { refresh: enabled });
      if (result.ok) {
        // 2.4.0: while OBS is live and follow is on, a manual flip is recorded
        // so OBS saying "still live" does not undo it; the next live edge
        // starts a fresh session and follow takes over again.
        const before = state.followState.override;
        state.followState = obsFollow.manual(state.followState, enabled);
        if (state.followState.override && state.followState.override !== before) {
          console.log('[obs] watcher turned ' + (enabled ? 'on' : 'off') + ' by hand while live — it stays that way until the next live start');
        }
        state.watchOrigin = 'manual';
      }
      return json(res, result.error ? 400 : 200, result);
    }

    /* ---- rescan: rebuild the library, re-ask Twitch about everything */
    if (p === '/api/rescan' && req.method === 'POST') {
      await buildIndex();
      const result = await resolveCategories(true);
      applyResolved();
      if (state.watcher && state.watcher.armed) {
        // The running watcher holds the previous lookup; re-arm so it sees the
        // new one. 'arm' is the reconcile event and re-reads the channel once.
        await setWatching(true, { refresh: false });
      }
      return json(res, 200, { ok: true, ...result });
    }

    /* ---- paths that set a category ----------------------------- */
    if (p === '/api/category' && req.method === 'POST') {
      const body = await readBody(req);

      // (a) by id: a row in the list already carries its resolved id.
      if (body.categoryId) {
        const result = await sendCategory(body.categoryId, { reason: body.reason || 'picked', gameName: body.gameName || null });
        return json(res, 200, { ok: true, ...result });
      }

      // (b) by game: resolve the appid through the same chain the watcher uses.
      if (body.appid) {
        const appid = String(body.appid).trim();
        const row = state.index.entries.find((e) => e && String(e.appid) === appid);
        if (!row) return json(res, 404, { ok: false, error: 'No installed Steam game with that appid.' });
        if (!row.categoryId) {
          await resolveCategories(false);
          applyResolved();
        }
        const known = state.map.entries[appid];
        const categoryId = row.categoryId || (known && known.categoryId) || null;
        if (!categoryId) {
          return json(res, 422, {
            ok: false,
            error: 'Twitch has no category named "'
              + nameMatch.stripTitle(row.name || row.exe || '')
              + '". Pick one of the suggestions, or type the category name instead.',
            gameName: row.name || row.exe,
            suggestable: true,
          });
        }
        const result = await sendCategory(categoryId, { reason: 'picked game', gameName: row.name || row.exe });
        return json(res, 200, { ok: true, ...result });
      }

      // (c) by typed name: exact-or-refused, then set.
      if (body.name) {
        const wanted = String(body.name).trim();
        if (wanted.length < 2) return json(res, 400, { ok: false, error: 'Type at least two characters of a category name.' });
        const hit = await state.helix.resolveGameIdByName(wanted);
        if (!hit || !hit.gameId) {
          return json(res, 404, { ok: false, error: 'Twitch has no category called "' + wanted + '".' });
        }
        // Same standard as the game path: the name Twitch returned must be the
        // name asked for, or at least the same once edition noise is removed.
        if (!nameMatch.acceptsName(wanted, hit.name)) {
          const near = await state.helix.searchCategories(wanted, { limit: 5 }).catch(() => []);
          return json(res, 409, {
            ok: false,
            error: 'Twitch answered with "' + hit.name + '", which is not the category you typed. Nothing was sent.',
            suggestions: near.map((r) => ({ id: r.id, name: r.name })),
          });
        }
        const result = await sendCategory(hit.gameId, { reason: 'typed name', gameName: null });
        return json(res, 200, { ok: true, ...result });
      }

      return json(res, 400, { ok: false, error: 'Nothing to set: give a categoryId, an appid or a name.' });
    }

    /* ---- picker: search Twitch by text ------------------------- */
    if (p === '/api/search' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim();
      if (q.length < 2) return json(res, 200, { ok: true, results: [] });
      const rows = await state.helix.searchCategories(q, { limit: 20 });
      return json(res, 200, { ok: true, results: rows.map((r) => ({ id: r.id, name: r.name })) });
    }

    /* ---- suggest: a game with no match, and what Twitch calls it ---- */
    if (p === '/api/suggest' && req.method === 'POST') {
      const body = await readBody(req);
      const appid = String(body.appid || '').trim();
      if (!appid) return json(res, 400, { ok: false, error: 'No game was named.' });
      const status = await state.auth.getStatus();
      if (!status.linked) {
        return json(res, 400, { ok: false, error: 'Authorize with Twitch first: the suggestions come from Twitch.' });
      }
      const result = await suggestForAppid(appid);
      return json(res, 200, { ok: true, ...result });
    }

    /* ---- assign: the user picked one, so remember it and set it ---- */
    if (p === '/api/assign' && req.method === 'POST') {
      const body = await readBody(req);
      const appid = String(body.appid || '').trim();
      const categoryId = String(body.categoryId || '').trim();
      if (!appid || !categoryId) {
        return json(res, 400, { ok: false, error: 'Give both the game and the category you picked.' });
      }
      const status = await state.auth.getStatus();
      if (!status.linked) {
        return json(res, 400, { ok: false, error: 'Authorize with Twitch first: nothing can be set on your channel until you do.' });
      }
      const result = await assignCategory(appid, categoryId);
      return json(res, 200, { ok: true, ...result });
    }

    return json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    state.lastError = errText(err);
    console.error('[error] ' + errText(err));
    return json(res, 500, { ok: false, error: errText(err), code: err.code || null });
  }
}

/**
 * The installed games the page lists, with the category id beside the name.
 * No art, no stats: the list exists to be clicked.
 */
function summarizeGames() {
  const rows = state.index.entries.filter((e) => e && e.source === 'auto' && e.appid);
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = String(row.appid);
    if (seen.has(key)) continue;
    seen.add(key);
    const known = state.map.entries[key];
    const categoryId = row.categoryId || (known && known.via !== 'none' ? known.categoryId : null) || null;
    // Steam's CDN is keyless: most addresses are arithmetic from the appid, so
    // no art is stored or maintained here. What the server has already worked
    // out for this game (including the content-hashed header, which cannot be
    // computed) is used first; otherwise the plain portrait is tried and the
    // page asks the server only if that fails on screen.
    const artKnown = artResolver.peek(key);
    const plain = steamArt.artFor(key);
    out.push({
      appid: key,
      game: String(row.name || row.exe || key),
      exe: row.exe || null,
      art: artKnown && artKnown.url ? artKnown.url : plain.portrait,
      artTier: artKnown ? artKnown.tier : null,
      artFallback: plain.header,
      categoryId: categoryId ? String(categoryId) : null,
      categoryName: categoryId && known && known.name ? String(known.name) : null,
      // A recorded negative: Twitch was asked and had no such category. The
      // page says so, and it is not asked again until a rescan.
      noMatch: Boolean(!categoryId && known && known.via === 'none'),
      stripped: nameMatch.stripTitle(row.name || row.exe || ''),
    });
  }
  out.sort((a, b) => a.game.localeCompare(b.game));
  return out;
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** The little page Twitch's redirect lands on. */
function pageResult(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<title>' + escapeHtml(title) + '</title>'
    + '<style>body{background:#000;color:#fff;font:300 24px/1.35 "Helvetica Neue",Helvetica,Arial,sans-serif;'
    + 'padding:64px;max-width:900px}h1{font-weight:200;font-size:56px;line-height:1;margin:0 0 32px;'
    + 'text-transform:lowercase}em{color:#ff4612;font-style:normal}b{font-weight:300}</style></head><body>'
    + '<h1>' + escapeHtml(title.toLowerCase()) + '</h1><p>' + body + '</p></body></html>';
}

/* ------------------------------------------------------------------ */
/* Listen — loopback only, both families, port 4780                    */
/* ------------------------------------------------------------------ */

/*
 * Two listeners, one per loopback family, exactly as RNGesus does it. Windows
 * resolves `localhost` to ::1 first, so an IPv4-only bind would send Twitch's
 * redirect to a dead socket. Omitting the host would bind every interface,
 * which a port that can change a broadcast must never do.
 */
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];
const httpServers = [];

/** Stop the watcher, close the listeners and exit cleanly. */
function shutdown(reason) {
  console.log('[exit] ' + (reason || 'shutting down') + '; tokens discarded');
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  if (state.obsClient) {
    try { state.obsClient.stop(); } catch { /* already stopped */ }
    state.obsClient = null;
  }
  if (state.watcher) {
    try { state.watcher.stop(); } catch { /* already stopped */ }
    state.watcher = null;
  }
  for (const sv of httpServers) { try { sv.close(); } catch { /* already closed */ } }
  process.exit(0);
}

function listenOn(server, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(PORT, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

(async () => {
  await startCore();

  for (let i = 0; i < LOOPBACK_HOSTS.length; i++) {
    httpServers.push(http.createServer((req, res) => { handle(req, res); }));
  }
  const bound = [];
  for (let i = 0; i < LOOPBACK_HOSTS.length; i++) {
    try {
      await listenOn(httpServers[i], LOOPBACK_HOSTS[i]);
      bound.push(LOOPBACK_HOSTS[i]);
    } catch (err) {
      console.log('[listen] ' + LOOPBACK_HOSTS[i] + ':' + PORT + ' refused (' + (err.code || err.message) + ')');
    }
  }
  if (!bound.length) {
    // Cannot listen at all: this is the one case that also goes to the real
    // stderr, so a hand-run in a terminal says why instead of exiting silently.
    logger.fatal('Could not listen on ' + LOOPBACK_HOSTS.join(' or ') + ' port ' + PORT + '.');
    logger.fatal('Another program is probably using it (port ' + PORT + '), so close that and start again.');
    process.exit(1);
  }

  console.log('');
  console.log('  ' + APP_NAME + ' ' + VERSION);
  console.log('  http://localhost:' + PORT + '  (loopback only: ' + bound.join(', ') + ')');
  console.log('  Twitch tokens: the refresh token is kept encrypted on this PC; the access token is memory only.');
  console.log('');

  // The scan starts after the page can be served, so the window is never blank.
  if (bound.length) startIndexScan().catch((e) => console.log('[steam] scan failed: ' + errText(e)));

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { shutdown(sig); });
  }

  // See UI_PRESENCE_* above: the server stops itself when the page that has
  // been talking to it goes away.
  if (UI_PRESENCE_ENFORCED) {
    const presenceTimer = setInterval(() => {
      // trayHeld: the launcher hid the window to the notification area, so a
      // closed presence stream is not "the app closed" and the server stays up.
      if (!uiPresence.trayHeld && uiPresence.seen && uiPresence.clients === 0 && uiPresence.closedAt > 0
          && Date.now() - uiPresence.closedAt >= UI_PRESENCE_GRACE_MS) {
        shutdown('app window closed');
      }
    }, 1000);
    if (presenceTimer.unref) presenceTimer.unref();
  }
})().catch((err) => {
  console.error('Failed to start: ' + errText(err));
  process.exit(1);
});
