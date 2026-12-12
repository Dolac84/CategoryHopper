'use strict';

/* =====================================================================
 * steam-art.js — where a game's picture comes from
 * =====================================================================
 *
 * Steam's public images need no key and no account: the appid is already in
 * the library data, so most addresses are arithmetic. Three tiers, tried in
 * this order, and the first one that answers wins:
 *
 *   1. portrait capsule, plain address
 *      https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/<appid>/library_600x900.jpg
 *   2. header capsule, plain address
 *      https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/<appid>/header.jpg
 *   3. the same header capsule under Steam's content-hashed path, which is the
 *      only address a newer title has. It cannot be computed, so Steam's own
 *      keyless store endpoint is asked once per game:
 *      https://store.steampowered.com/api/appdetails?appids=<appid>&filters=basic
 *      -> data.header_image
 *
 *   4. nothing above answered: the page draws its own initials tile.
 *
 * Tiers 1 and 2 were checked against the live CDN before shipping (HTTP 200,
 * image/jpeg, `access-control-allow-origin: *`, so a browser may load them
 * directly). Tier 3 was checked on 18 of Dolac's own games whose plain
 * addresses all 404: 18 of 18 had a loadable hashed header.
 *
 * Nothing is bundled and nothing is maintained by hand. The answers are kept
 * in data\art-cache.json, which the app writes and rebuilds by itself; delete
 * it and the next scan fills it again.
 * ===================================================================== */

const fs = require('node:fs');
const path = require('node:path');

const CDN = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps';
const APPDETAILS = 'https://store.steampowered.com/api/appdetails';
const UA = 'CategoryHopper/1.2.0 (local app; art address lookup)';

/** Only digits: an appid that is anything else is not addressable. */
function cleanAppid(appid) {
  const id = String(appid == null ? '' : appid).trim();
  return /^\d{1,12}$/.test(id) ? id : null;
}

/**
 * The two computable addresses for one game.
 * @param {string|number} appid
 * @returns {{portrait: string|null, header: string|null}}
 */
function artFor(appid) {
  const id = cleanAppid(appid);
  if (!id) return { portrait: null, header: null };
  return {
    portrait: CDN + '/' + id + '/library_600x900.jpg',
    header: CDN + '/' + id + '/header.jpg',
  };
}

/** True when the address is one of Steam's. */
function isSteamArt(url) {
  return typeof url === 'string' && /^https:\/\/[a-z.]*steamstatic\.com\//i.test(url);
}

/**
 * The resolver: decides the whole chain once per game and remembers it.
 *
 * @param {object} [opts]
 * @param {string} [opts.cachePath] data\art-cache.json
 * @param {(url:string, init?:object)=>Promise<any>} [opts.fetchImpl]
 * @param {number} [opts.gapMs] minimum gap between store requests
 */
function createArtResolver(opts = {}) {
  const cachePath = opts.cachePath || null;
  const fetchImpl = opts.fetchImpl || ((...a) => globalThis.fetch(...a));
  const gapMs = Number.isFinite(opts.gapMs) ? opts.gapMs : 150;

  /** @type {Map<string, {url:string|null, tier:string, at:number}>} */
  const cache = new Map();
  let loaded = false;
  let lastAsk = 0;
  let storeChain = Promise.resolve();

  function loadCache() {
    if (loaded) return;
    loaded = true;
    if (!cachePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      for (const [id, v] of Object.entries((raw && raw.entries) || {})) {
        if (v && typeof v.tier === 'string') {
          cache.set(id, { url: typeof v.url === 'string' ? v.url : null, tier: v.tier, at: Number(v.at) || 0 });
        }
      }
    } catch { /* no cache, or not ours: it fills itself in as games are seen */ }
  }

  function saveCache() {
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const entries = {};
      for (const [id, v] of cache) entries[id] = { url: v.url, tier: v.tier, at: v.at };
      fs.writeFileSync(cachePath, JSON.stringify({ v: 1, entries }), 'utf8');
    } catch { /* an unwritable cache is a slower next run, not a failure */ }
  }

  /** HEAD an image: 200 means the browser will get a picture. */
  async function reachable(url) {
    if (!url) return false;
    try {
      const res = await fetchImpl(url, { method: 'HEAD', headers: { 'User-Agent': UA } });
      return Boolean(res && res.status === 200);
    } catch {
      return false;
    }
  }

  /** Ask Steam's store endpoint for the hashed header. One at a time. */
  function askStore(id) {
    storeChain = storeChain.then(async () => {
      const since = Date.now() - lastAsk;
      if (since < gapMs) await new Promise((r) => setTimeout(r, gapMs - since));
      lastAsk = Date.now();
      let url = null;
      try {
        const res = await fetchImpl(APPDETAILS + '?appids=' + id + '&filters=basic', {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
        });
        if (res && res.ok) {
          const body = await res.json();
          const row = body && body[id];
          const data = row && row.success ? row.data : null;
          if (data) {
            const candidate = data.header_image || data.capsule_imagev5 || data.capsule_image || null;
            if (isSteamArt(candidate)) url = candidate;
          }
        }
      } catch { url = null; }
      return url;
    });
    return storeChain;
  }

  return {
    /**
     * Decide one game's picture, the whole chain, and remember it.
     * @param {string} appid
     * @param {{force?: boolean}} [o]
     * @returns {Promise<{url: string|null, tier: 'portrait'|'header'|'hashed'|'none'}>}
     */
    async resolve(appid, o = {}) {
      const id = cleanAppid(appid);
      if (!id) return { url: null, tier: 'none' };
      loadCache();
      const hit = cache.get(id);
      if (hit && !o.force) return { url: hit.url, tier: hit.tier };

      const plain = artFor(id);
      let url = null;
      let tier = 'none';
      if (await reachable(plain.portrait)) { url = plain.portrait; tier = 'portrait'; }
      else if (await reachable(plain.header)) { url = plain.header; tier = 'header'; }
      else {
        const hashed = await askStore(id);
        if (hashed && await reachable(hashed)) { url = hashed; tier = 'hashed'; }
      }
      cache.set(id, { url, tier, at: Date.now() });
      saveCache();
      return { url, tier };
    },

    /** What is known already, without touching the network. undefined = unknown. */
    peek(appid) {
      loadCache();
      const id = cleanAppid(appid);
      return id ? cache.get(id) : undefined;
    },

    /** Store what the page learned for itself (an address that loaded on screen). */
    remember(appid, url, tier) {
      const id = cleanAppid(appid);
      if (!id) return;
      cache.set(id, { url: url || null, tier: tier || (url ? 'portrait' : 'none'), at: Date.now() });
      saveCache();
    },

    /** How many games have an answer (any tier). */
    size() { loadCache(); return cache.size; },

    /**
     * Fill in every game that has no answer yet, a few at a time.
     * @param {string[]} appids
     * @param {{concurrency?: number, onOne?: (id:string, res:object)=>void}} [o]
     */
    async warm(appids, o = {}) {
      loadCache();
      const todo = [...new Set(appids.map(cleanAppid).filter(Boolean))].filter((id) => !cache.has(id));
      if (!todo.length) return { asked: 0 };
      const concurrency = Math.max(1, Math.min(6, Number(o.concurrency) || 4));
      let i = 0;
      let asked = 0;
      async function worker() {
        while (i < todo.length) {
          const id = todo[i++];
          const res = await this.resolve(id);
          asked++;
          if (o.onOne) { try { o.onOne(id, res); } catch { /* a listener may not stop the warm */ } }
        }
      }
      await Promise.all(Array.from({ length: concurrency }, worker.bind(this)));
      return { asked, remaining: todo.length - asked };
    },
  };
}

module.exports = { artFor, cleanAppid, isSteamArt, createArtResolver, CDN, APPDETAILS };
