/**
 * twitch-category-map.js — the persisted Steam appid -> Twitch category answer.
 *
 * WHY THIS EXISTS
 * ---------------
 * Name matching is the fragile step in this whole feature: the Steam manifest
 * name, the IGDB name and the Twitch name are three independently-spelled
 * strings, and every fuzzy matcher anyone writes gets some of them wrong.
 * The ids are not fragile. Once a game has resolved (Steam appid -> IGDB id ->
 * Helix game id) that triple is a fact, and there is no reason to rediscover it
 * on every launch or every restart.
 *
 * So this file is the memory of that fact. It is keyed on the Steam appid, the
 * one identifier a library game always has, and it is read before any name work
 * happens.
 *
 * WHAT A ROW IS
 * -------------
 *   {
 *     categoryId:  "1944669176",  // the Helix game id - what Twitch is sent
 *     name:        "Trust Your Gut", // the name Twitch held at LAST VALIDATION
 *     gameName:    "Trust Your Gut", // the library's own name for the game
 *     igdbId:      "402214",      // the IGDB id that produced it
 *     via:         "helix",       // how it was resolved: see VIAS below
 *     at:          "2026-11-25T…",// when this answer was first recorded
 *     validatedAt: "2026-11-25T…",// when Twitch last CONFIRMED the id
 *     suspect:     false,         // the last check could not confirm the id
 *     suspectAt:   null,          // when it stopped resolving
 *     suspectReason: null         // what the check saw, in words
 *   }
 *
 * `at` is history; `validatedAt` is what staleness is measured from. A row
 * written before this file knew about `validatedAt` falls back to `at`, so an
 * existing file needs no migration to start being re-validated.
 *
 * FORWARD COMPATIBILITY. normalizeRow() carries every field it does not
 * recognise straight through. A build that adds a field therefore writes it,
 * and an older build reading that file neither drops it nor refuses the row -
 * so adding a field later is a code change, not a data migration. That is why
 * fields beyond the ones named here are preserved rather than whitelisted.
 *
 * HOW IT WAS RESOLVED (`via`) - one marker per tier, so a wrong category is
 * attributable to the method that produced it:
 *
 *   helix             tier 1: GET /helix/games?igdb_id= translated this id
 *   helix-name        tier 2: no translation, so the IGDB *name* was looked
 *                     up and matched a Twitch category exactly
 *   helix-steam-name  tier 3: the game has no IGDB id at all, so the Steam
 *                     manifest name was looked up and matched exactly
 *   manual            the user picked the category themselves
 *   none              Twitch answered and had no such category. This is a
 *                     NEGATIVE: no categoryId, never sent, kept so the same
 *                     miss is not re-asked on every arm.
 *
 * NO SECRETS. This file holds public category ids and game names only, so it is
 * safe to read, log and copy. Credentials live in the DPAPI vault, not here.
 *
 * THE HONEST LIMIT
 * ----------------
 * A game launched outside Steam has no appid, so its FIRST resolve still needs
 * a name. After that first success this map cannot help it either - there is no
 * stable key to file it under. That gap is not closed here; see the README note.
 * Everything from a supported launcher is keyed on appid and needs no name at
 * all after the first resolve.
 */
'use strict';

const fsp = require('fs/promises');
const path = require('path');

const CURRENT_VERSION = 1;
// A library is a few hundred games; a runaway file means something is wrong.
const MAX_ROWS = 5000;

// Every provenance this file writes. A row whose `via` is not in here was
// written by something this build does not know about; it is read as a plain
// Helix answer, which is the pre-1.4.1 shape.
const VIAS = Object.freeze(['helix', 'helix-name', 'helix-steam-name', 'manual', 'none']);

function emptyMap() {
  return { version: CURRENT_VERSION, updatedAt: null, entries: {} };
}

/**
 * Coerce one stored row into the shape callers rely on, or null when unusable.
 *
 * Tolerant on read: a row written by a future version that carries extra fields
 * keeps working - and keeps those fields, because they are copied through onto
 * the returned row. See the FORWARD COMPATIBILITY note at the top of the file.
 *
 * A row with no categoryId is not a mapping - with ONE exception, the `none`
 * negative, which is kept on purpose so the miss is remembered rather than
 * re-asked forever.
 *
 * What an OLDER build makes of a `none` row: its own normaliser drops every row
 * with no categoryId, so the marker is simply absent as far as it is concerned
 * and it asks again. A negative can never mask a real fix on an older build; it
 * only saves work on this one.
 *
 * @param {any} raw
 * @returns {object|null} the normalised row, unknown fields included
 */
/** Every distinct question a `none` row has already answered "no" to. */
function triedList(raw) {
  const out = [];
  const push = (v) => {
    const t = v == null ? '' : String(v).trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (raw && raw.triedName != null) push(raw.triedName);
  if (raw && Array.isArray(raw.alsoTried)) for (const t of raw.alsoTried) push(t);
  return out;
}

/**
 * Fields this file defines. Anything else on a stored row is carried through
 * untouched so a later build's field survives a round trip through this one.
 */
const KNOWN_FIELDS = Object.freeze([
  'categoryId', 'name', 'gameName', 'igdbId', 'via', 'at',
  'validatedAt', 'suspect', 'suspectAt', 'suspectReason',
  'triedName', 'alsoTried',
]);

/** Null-or-trimmed-string, so JSON never holds `undefined`. */
function strOrNull(v) {
  if (v == null) return null;
  const s = String(v);
  return s === '' ? null : s;
}

function normalizeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const via = VIAS.includes(raw.via) ? raw.via : 'helix';
  const categoryId = raw.categoryId == null ? '' : String(raw.categoryId).trim();
  const tried = triedList(raw);
  const triedName = tried.length ? tried[0] : null;
  const alsoTried = tried.slice(1);
  if (!categoryId && via !== 'none') return null;

  const row = {
    categoryId,
    name: strOrNull(raw.name),
    gameName: strOrNull(raw.gameName),
    igdbId: strOrNull(raw.igdbId),
    via: categoryId ? via : 'none',
    at: strOrNull(raw.at),
    // A row that pre-dates validatedAt is as old as its original answer, so
    // `at` is the honest starting point for its staleness clock.
    validatedAt: strOrNull(raw.validatedAt) || strOrNull(raw.at),
    suspect: raw.suspect === true,
    suspectAt: strOrNull(raw.suspectAt),
    suspectReason: strOrNull(raw.suspectReason),
    triedName,
    alsoTried,
  };
  // Unknown fields from a newer build ride along unchanged.
  for (const [k, v] of Object.entries(raw)) {
    if (KNOWN_FIELDS.includes(k)) continue;
    if (k === 'triedName' || k === 'alsoTried') continue;
    row[k] = v;
  }
  return row;
}

/** Is this row a recorded negative: Twitch answered and had no category? */
function isNoneRow(row) {
  return Boolean(row && row.via === 'none');
}

/**
 * Read the map from disk. A missing or unreadable file is an empty map, never an
 * error: the app must boot on a fresh copy with no data directory at all.
 *
 * @param {string} file absolute path to data/twitch-category-map.json
 * @returns {Promise<{version:number, updatedAt:string|null, entries:Record<string,object>}>}
 */
async function load(file) {
  let doc;
  try {
    doc = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return emptyMap();
  }
  if (!doc || typeof doc !== 'object') return emptyMap();
  const out = emptyMap();
  out.updatedAt = typeof doc.updatedAt === 'string' ? doc.updatedAt : null;
  const raw = doc.entries && typeof doc.entries === 'object' ? doc.entries : null;
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    const row = normalizeRow(value);
    if (!row) continue;
    out.entries[String(key)] = row;
    if (Object.keys(out.entries).length >= MAX_ROWS) break;
  }
  return out;
}

/**
 * Write the map atomically. A failure is reported to the caller, which decides
 * whether the feature can carry on: it always can, this is a cache of facts.
 *
 * @param {string} file
 * @param {{entries:Record<string,object>}} doc
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
async function save(file, doc) {
  const entries = doc && doc.entries && typeof doc.entries === 'object' ? doc.entries : {};
  const trimmed = {};
  let n = 0;
  for (const [key, value] of Object.entries(entries)) {
    const row = normalizeRow(value);
    if (!row) continue;
    trimmed[String(key)] = row;
    if (++n >= MAX_ROWS) break;
  }
  const body = { version: CURRENT_VERSION, updatedAt: new Date().toISOString(), entries: trimmed };
  const tmp = file + '.tmp-' + process.pid;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
    await fsp.rename(tmp, file);
    return { ok: true };
  } catch (err) {
    try { await fsp.unlink(tmp); } catch { /* nothing to clean */ }
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Merge freshly-resolved answers into a map document in place.
 *
 * `appidToHit` is the resolve layer's own answer shape (appid -> {gameId,name,
 * igdbId, via}), so the caller never reshapes it. A later answer always wins: a
 * game that Twitch has since given a different id is a correction, not a
 * conflict.
 *
 * `via` is written through unchanged so the file records WHICH tier produced
 * the row. A hit with `via: 'none'` and no gameId is a negative and is stored
 * as one; the caller is responsible for only sending `none` for a pair that was
 * genuinely asked.
 *
 * @param {{entries:Record<string,object>}} doc
 * @param {Map<string,{gameId?:string,name?:string,igdbId?:string,via?:string,triedName?:string}>|Record<string,any>} appidToHit
 * @param {string} [at] ISO timestamp; defaults to now
 * @returns {number} how many rows were added or changed
 */
function merge(doc, appidToHit, at) {
  if (!doc || typeof doc !== 'object') return 0;
  if (!doc.entries || typeof doc.entries !== 'object') doc.entries = {};
  const stamp = at || new Date().toISOString();
  const pairs = appidToHit instanceof Map ? appidToHit.entries() : Object.entries(appidToHit || {});
  let changed = 0;
  for (const [appid, hit] of pairs) {
    if (!hit) continue;
    const key = String(appid);
    if (!key) continue;
    const via = VIAS.includes(hit.via) ? hit.via : 'helix';
    const categoryId = hit.gameId == null
      ? (hit.categoryId == null ? '' : String(hit.categoryId))
      : String(hit.gameId);
    // Only a negative may have no category; anything else without one is not an
    // answer and must not be written.
    if (!categoryId && via !== 'none') continue;

    const prev = doc.entries[key] || null;

    /*
     * A `none` row remembers EVERY question it answered "no" to, not just the last
     * one. The three tiers ask three different questions about the same game
     * ('igdb:<id>', its IGDB name, its Steam name); keeping only one would leave
     * the other two to be re-asked on every single arm, which is the cost negatives
     * exist to remove. Unioning them is also what stops a negative masking a fix:
     * the row is binding only for questions it actually answered, so a game IGDB
     * re-matches to a new id arrives as a question this row does not cover.
     */
    let triedName = hit.triedName == null ? null : String(hit.triedName).trim() || null;
    let alsoTried = Array.isArray(hit.alsoTried) ? hit.alsoTried.map((x) => String(x).trim()).filter(Boolean) : [];
    if (via === 'none' && prev && prev.via === 'none') {
      const all = [];
      const push = (v) => { const s = String(v == null ? '' : v).trim(); if (s && !all.includes(s)) all.push(s); };
      for (const q of triedList(prev)) push(q);
      push(triedName);
      for (const q of alsoTried) push(q);
      triedName = all.length ? all[0] : null;
      alsoTried = all.slice(1);
    }

    const next = normalizeRow({
      categoryId,
      name: hit.name == null ? (prev && prev.name) || null : hit.name,
      gameName: hit.gameName == null ? (prev && prev.gameName) || null : hit.gameName,
      igdbId: hit.igdbId == null ? (prev && prev.igdbId) || null : hit.igdbId,
      via,
      // `at` is when this answer was FIRST recorded; a re-answer keeps the
      // original date so the file still says how long the row has existed.
      at: prev && prev.at ? prev.at : stamp,
      // A fresh answer from Twitch is also a validation of the id.
      validatedAt: stamp,
      suspect: false,
      suspectAt: null,
      suspectReason: null,
      triedName,
      alsoTried,
      ...carryUnknown(prev, KNOWN_FIELDS),
    });
    if (!next) continue;

    // Same answer on file: leave the row alone rather than rewriting the whole
    // map on every arm. Compared on the answer, never on the clocks.
    if (sameAnswer(prev, next)) continue;
    doc.entries[key] = next;
    changed++;
  }
  return changed;
}


/** Another row's unknown fields, so a merge never drops a newer build's data. */
function carryUnknown(prev, fields) {
  const out = {};
  if (!prev || typeof prev !== 'object') return out;
  for (const [k, v] of Object.entries(prev)) {
    if (fields.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Is this row the same answer as that one? Compared on the answer only - not on
 * the clocks - which is what stops an arm from rewriting the whole file.
 */
function sameAnswer(prev, next) {
  if (!prev) return false;
  const triedKey = (row) => (row.alsoTried || []).join('|');
  return prev.categoryId === next.categoryId
    && prev.via === next.via
    && String(prev.igdbId || '') === String(next.igdbId || '')
    && String(prev.name || '') === String(next.name || '')
    && String(prev.gameName || '') === String(next.gameName || '')
    && Boolean(prev.suspect) === Boolean(next.suspect)
    && String(prev.triedName || '') === String(next.triedName || '')
    && triedKey(prev) === triedKey(next);
}

/**
 * Stamp every answered appid onto the index rows, before any name work.
 *
 * This is step 2 of "match ids before names": a running exe resolves to an index
 * row by basename (exact, no fuzz), and that row's category comes straight out
 * of the persisted map. Nothing here looks at a game's name.
 *
 * @param {{entries:Array<object>}} index
 * @param {{entries:Record<string,object>}} doc
 * @returns {number} rows that gained a category
 */
function applyToIndex(index, doc) {
  if (!index || !Array.isArray(index.entries)) return 0;
  const entries = doc && doc.entries ? doc.entries : null;
  if (!entries) return 0;
  let stamped = 0;
  for (const row of index.entries) {
    if (!row || !row.appid) continue;
    if (row.categoryId) continue;         // a manual entry already knows
    if (row.source !== 'auto') continue;
    const hit = entries[String(row.appid)];
    // A `none` row carries no categoryId, so it fails this test and stamps
    // nothing - the negative is memory for the resolver, never an answer.
    if (!hit || !hit.categoryId) continue;
    row.categoryId = String(hit.categoryId);
    if (hit.name && (!row.name || row.name === row.exe)) row.name = hit.name;
    stamped++;
  }
  return stamped;
}

/* --------------------------------------------------------------- */
/* Re-validation: is a stored id still an id Twitch knows?          */
/* --------------------------------------------------------------- */

/*
 * WHY ROWS GO STALE. A category id is stable until Twitch merges, splits or
 * retires a category - which does happen, quietly, without telling this app.
 * The id in the file then keeps being sent, and Twitch either rejects the write
 * or accepts an id the channel shows as a different (or blank) category. That
 * is worse than a slow lookup, because nothing here would notice.
 *
 * So a row older than the configured interval is still SERVED - a roll never
 * waits on the network - and a check is fired afterwards. Three outcomes:
 *
 *   still listed  the id came back from /helix/games. validatedAt moves up and
 *                 the stored name is refreshed. Nothing the user sees changes.
 *   gone          Twitch answered and the id was not in the answer. The last
 *                 good id stays on file and keeps being sent (a rejected write
 *                 is visible; a blank category is not), and the row is marked
 *                 suspect with a reason, so the pane can say the name may be
 *                 out of date instead of asserting it.
 *   failed        the request did not complete. NOT suspect: a network blip is
 *                 not evidence about an id. Nothing is written and the next pass
 *                 tries again.
 *
 * Nothing in this section is called from any path a roll depends on. See
 * runValidationPass() below for the pass itself and server.js for the timer.
 */

/** The default staleness interval: a week. Overridden by the Twitch setting. */
const DEFAULT_REVALIDATE_MS = 7 * 24 * 60 * 60 * 1000;

/** Smallest interval the app will honour, so a typo cannot turn into a storm. */
const MIN_REVALIDATE_MS = 60 * 60 * 1000;             // one hour
/** Largest: beyond this a category has had a decade to move. */
const MAX_REVALIDATE_MS = 90 * 24 * 60 * 60 * 1000;   // 90 days

/** Most rows one pass will check, so a big library cannot become a request storm. */
const MAX_PER_PASS = 400;

/** The sentence a suspect row carries. */
const SUSPECT_REASON =
  'Twitch no longer lists this category; the last id Twitch did list is still being sent';

function clampInterval(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REVALIDATE_MS;
  return Math.min(Math.max(n, MIN_REVALIDATE_MS), MAX_REVALIDATE_MS);
}


/** When was this row last confirmed, in ms since the epoch? `at` as fallback. */
function validatedAtMs(row) {
  if (!row) return 0;
  const raw = row.validatedAt || row.at || null;
  if (!raw) return 0;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Rows worth re-asking about right now.
 *
 * Only positive rows: a negative carries no id to validate, and re-asking it
 * is what the Settings rescan is for. A row with no readable timestamp is
 * treated as due - it is the oldest thing in the file by definition, and the
 * alternative is a row that is never checked at all.
 *
 * @param {{entries:Record<string,object>}} doc
 * @param {{intervalMs?:number, now?:number, limit?:number}} [opts]
 * @returns {Array<{appid:string, categoryId:string, name:string|null}>}
 */
function dueForValidation(doc, opts = {}) {
  const entries = doc && doc.entries ? doc.entries : null;
  if (!entries) return [];
  const interval = clampInterval(opts.intervalMs == null ? DEFAULT_REVALIDATE_MS : opts.intervalMs);
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Number(opts.limit) : Infinity;
  const out = [];
  for (const [appid, row] of Object.entries(entries)) {
    if (!row || !row.categoryId || row.via === 'none') continue;
    const last = validatedAtMs(row);
    if (last && now - last < interval) continue;
    out.push({ appid: String(appid), categoryId: String(row.categoryId), name: row.name || null });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Twitch confirmed this id still exists: move the clock and take its current
 * name. Returns true when the row actually changed.
 */
function markValidated(doc, appid, opts = {}) {
  const row = doc && doc.entries ? doc.entries[String(appid)] : null;
  if (!row || !row.categoryId) return false;
  const at = opts.at || new Date().toISOString();
  const name = opts.name == null ? row.name : String(opts.name);
  const wasSuspect = row.suspect === true;
  if (row.validatedAt === at && row.name === name && !wasSuspect) return false;
  row.validatedAt = at;
  if (name) row.name = name;
  // A confirmed id is no longer in doubt, and the doubt's history goes with it.
  row.suspect = false;
  row.suspectAt = null;
  row.suspectReason = null;
  return true;
}

/**
 * Twitch answered and this id was not in the answer. The id stays - it is still
 * the last thing that worked - and the row says so.
 */
function markSuspect(doc, appid, opts = {}) {
  const row = doc && doc.entries ? doc.entries[String(appid)] : null;
  if (!row || !row.categoryId) return false;
  if (row.suspect === true && row.suspectReason === (opts.reason || row.suspectReason)) return false;
  row.suspect = true;
  row.suspectAt = opts.at || new Date().toISOString();
  row.suspectReason = opts.reason == null ? 'Twitch no longer lists this category' : String(opts.reason);
  return true;
}

/** How many positive rows are marked suspect, for the pane. */
function suspectCount(doc) {
  const entries = doc && doc.entries ? doc.entries : null;
  if (!entries) return 0;
  let n = 0;
  for (const row of Object.values(entries)) if (row && row.categoryId && row.suspect === true) n++;
  return n;
}

/**
 * Run one re-validation pass.
 *
 * NEVER AWAITED BY ANYTHING A ROLL NEEDS. This is housekeeping: it reads the
 * map, asks Twitch about the rows that are stale, and writes the answers back.
 * A caller that wants a category reads the map; it does not call this.
 *
 * The cheap path is the whole point: with nothing stale it makes zero requests,
 * which is the state a warm library is permanently in.
 *
 * @param {object} deps
 * @param {{entries:Record<string,object>}} deps.doc      the map, mutated in place
 * @param {{resolveCategoryNamesByIds:Function}} deps.helix  the live Helix client
 * @param {number} [deps.intervalMs]  how old a row must be to be checked
 * @param {number} [deps.now]         clock, for tests
 * @param {number} [deps.limit]
 * @param {string} [deps.at]          ISO stamp for a successful check
 * @param {Function} [deps.save]      async () => {ok,error}; called when a row changed
 * @returns {Promise<{checked:number, confirmed:number, suspect:number, due:number,
 *                    requested:number, saved:boolean, error?:string}>}
 */
async function runValidationPass(deps = {}) {
  const empty = { checked: 0, confirmed: 0, suspect: 0, due: 0, requested: 0, saved: false };
  const doc = deps.doc;
  const helix = deps.helix;
  if (!doc || !helix || typeof helix.resolveCategoryNamesByIds !== 'function') return empty;

  const due = dueForValidation(doc, {
    intervalMs: deps.intervalMs == null ? DEFAULT_REVALIDATE_MS : deps.intervalMs,
    now: deps.now,
    limit: Number(deps.limit) > 0 ? Number(deps.limit) : MAX_PER_PASS,
  });
  // THE CHEAP PATH, and the one that matters: nothing stale means no request at
  // all. Every boot, every arm, every roll on a warm cache lands here.
  if (!due.length) return { ...empty, due: 0 };

  const ids = due.map((r) => r.categoryId);
  let alive;
  try {
    // resolveCategoryNamesByIds is the read this needs: it asks /helix/games by
    // id and returns only the ids Twitch still has, with their current names.
    alive = await helix.resolveCategoryNamesByIds(ids);
  } catch (err) {
    // Nothing marked, nothing saved: the rows keep their old stamps, so the next
    // pass asks again. A network blip is not evidence about an id.
    return {
      ...empty,
      due: due.length,
      requested: ids.length,
      error: err && err.message ? err.message : String(err),
    };
  }

  const at = deps.at || new Date().toISOString();
  let confirmed = 0;
  let suspect = 0;
  let changed = false;
  for (const row of due) {
    if (alive.has(row.categoryId)) {
      if (markValidated(doc, row.appid, { at, name: alive.get(row.categoryId) })) changed = true;
      confirmed++;
    } else {
      if (markSuspect(doc, row.appid, { at, reason: SUSPECT_REASON })) changed = true;
      suspect++;
    }
  }

  let saved = false;
  if (changed && typeof deps.save === 'function') {
    const wrote = await deps.save();
    saved = Boolean(wrote && wrote.ok);
  }
  return {
    checked: due.length, confirmed, suspect, due: due.length, requested: ids.length, saved,
  };
}

/**
 * Wire the pass to a repeating timer. Returns {stop, tick}.
 *
 * @param {{run:Function, everyMs?:number}} opts
 */
function startValidationTimer(opts = {}) {
  const every = Number(opts.everyMs) > 0 ? Number(opts.everyMs) : 24 * 60 * 60 * 1000;
  const timer = setInterval(() => { Promise.resolve(opts.run && opts.run()).catch(() => {}); }, every);
  // Housekeeping must never be the reason a closed app stays alive.
  if (typeof timer.unref === 'function') timer.unref();
  return {
    stop() { clearInterval(timer); },
    tick() { return Promise.resolve(opts.run && opts.run()).catch(() => {}); },
  };
}

module.exports = {
  CURRENT_VERSION,
  MAX_ROWS,
  VIAS,
  DEFAULT_REVALIDATE_MS,
  MIN_REVALIDATE_MS,
  MAX_REVALIDATE_MS,
  MAX_PER_PASS,
  SUSPECT_REASON,
  KNOWN_FIELDS,
  clampInterval,
  emptyMap,
  normalizeRow,
  isNoneRow,
  triedList,
  load,
  save,
  merge,
  applyToIndex,
  validatedAtMs,
  dueForValidation,
  markValidated,
  markSuspect,
  suspectCount,
  runValidationPass,
  startValidationTimer,
};
