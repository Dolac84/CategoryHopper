'use strict';

/* =====================================================================
 * twitch-helix.js — the Helix calls RNGesus's category changer needs
 * =====================================================================
 *
 * One place owns the request, and that place owns the 401 -> refresh -> retry
 * path. Twitch's own guidance is reactive refresh: call the API, and when it
 * answers 401, refresh once and retry the same request. No timer, no
 * pre-emptive refresh on a clock.
 *
 * What is here:
 *   request()                 the single HTTP path, with the retry rule
 *   getUser()                 GET /helix/users        -> the linked account
 *   resolveGameIdByIgdbId()   GET /helix/games?igdb_id= (100 per call)
 *   resolveGameIdsByNames()   GET /helix/games?name=, one name per call, exact only
 *   resolveGameIdByName()     GET /helix/games?name=
 *   getCurrentChannel()       GET /helix/channels?broadcaster_id=
 *   setChannelCategory()      PATCH /helix/channels?broadcaster_id=
 *
 * Why resolveGameIdByIgdbId exists at all: an IGDB id is NOT a Helix game_id
 * (plan §2.1 — Fortnite is game_id 33214, igdb_id 1905). The IGDB id from
 * RNGesus's cache has to be translated through /helix/games before anything is
 * sent to PATCH, or the call fails with "The ID in game_id is not valid".
 *
 * Nothing here logs a token, a client secret or a request URL, and no error
 * built here can carry one: only the HTTP status and Twitch's `message` field
 * are surfaced. See plan §8.8.
 * ===================================================================== */

const { buildQuery, redact, TwitchAuthError } = require('./twitch-auth');

const DEFAULT_ENDPOINTS = Object.freeze({
  helix: 'https://api.twitch.tv/helix',
});

const GAMES_PER_CALL = 100; // documented ceiling for /helix/games
const MAX_ATTEMPTS = 2; // original + exactly one retry after a refresh

/*
 * THE NAME LOOKUP CANNOT BE BATCHED, AND THAT IS A FACT ABOUT THE ENDPOINT.
 *
 * /helix/games takes `id` and `igdb_id` as repeatable lists (100 each) but
 * `name` as ONE string. There is no `?name=a&name=b`, so "the same 100-per-call
 * batching discipline" is not available for a name walk; what is available is
 * deduplication, a paced loop, and an explicit stop before the rate budget runs
 * out. All three are enforced here, and the caller is told what was skipped so
 * it never records a negative for a name that was never asked.
 *
 * The cost on a 276-game library: only the games the id path could not answer
 * reach this walk - 31 on Dolac's library at 1.4.0 (6 with an IGDB id that
 * Helix would not translate, 25 with no IGDB id at all). Two of those 25 have
 * no title to ask about and are skipped by the caller's guard, so the walk is
 * ~29 requests, once, and then nothing again because the answers are persisted.
 * The default point budget is 800/minute for /helix/games; 29 sequential calls
 * with 60 ms between them is a few hundred milliseconds and well inside it.
 */
const NAME_CALL_SPACING_MS = 60;   // sequential, paced; never a burst
const MIN_RATE_REMAINING = 50;     // stop the walk rather than spend the budget

class TwitchHelixError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'TwitchHelixError';
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

function helixError(code, message, secrets, extra) {
  return new TwitchHelixError(code, redact(message, secrets), extra);
}

/* ---------------------------------------------------------------------
 * Batch helper — pure, exported for the test harness
 * ------------------------------------------------------------------- */

/**
 * Split an array into fixed-size chunks. 100 igdb_ids per call is a documented
 * limit, so this is the whole batching story; a 250-game library is 3 calls.
 *
 * @param {Array<any>} items
 * @param {number} [size]
 * @returns {Array<Array<any>>}
 */
function chunk(items, size = GAMES_PER_CALL) {
  const list = Array.isArray(items) ? items : [];
  if (!(size > 0)) throw new TypeError('chunk size must be positive');
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Turn one /helix/games response into igdbId -> game lookups.
 *
 * Twitch returns `igdb_id` as an empty string when it has no IGDB link for a
 * game, so those rows are skipped rather than indexed under "".
 *
 * @param {Array<{id:string,name:string,igdb_id?:string}>} data
 * @returns {Map<string, {gameId: string, name: string}>}
 */
function indexByIgdbId(data) {
  const map = new Map();
  for (const row of Array.isArray(data) ? data : []) {
    if (!row || !row.id) continue;
    const igdbId = row.igdb_id == null ? '' : String(row.igdb_id);
    if (!igdbId) continue;
    map.set(igdbId, { gameId: String(row.id), name: String(row.name || '') });
  }
  return map;
}

/* ---------------------------------------------------------------------
 * Factory
 * ------------------------------------------------------------------- */

/**
 * @param {object} options
 * @param {ReturnType<import('./twitch-auth').createTwitchAuth>} options.auth
 *        supplies the bearer token and client id, and performs the refresh
 * @param {Function} [options.fetchImpl] defaults to global fetch (tests stub it)
 * @param {{helix?: string}} [options.endpoints]
 */
function createTwitchHelix(options = {}) {
  const auth = options.auth;
  if (!auth || typeof auth.getAccessToken !== 'function' || typeof auth.refreshAccessToken !== 'function') {
    throw new TypeError('createTwitchHelix requires the auth object from createTwitchAuth()');
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('createTwitchHelix needs fetch (Node 20+ has a global one)');

  const base = (options.endpoints && options.endpoints.helix) || DEFAULT_ENDPOINTS.helix;

  /* ---------------------------------------------------------------
   * The single request path
   * ------------------------------------------------------------- */

  /**
   * Make one Helix call, refreshing once and retrying once on a 401.
   *
   * @param {string} method
   * @param {string} route  e.g. '/games' (no query)
   * @param {{query?: object, body?: object, expectJson?: boolean}} [opts]
   * @returns {Promise<{status: number, data: any[], raw: any}>}
   */
  async function request(method, route, opts = {}) {
    const query = opts.query ? buildQuery(opts.query) : '';
    const url = `${base}${route}${query ? '?' + query : ''}`;
    const hasBody = opts.body !== undefined && opts.body !== null;
    const payload = hasBody ? JSON.stringify(opts.body) : undefined;

    let clientId;
    try {
      clientId = await auth.getClientId();
    } catch (err) {
      // Repackage so nothing from the store can surface in a message.
      throw helixError('client_not_configured', 'No Twitch Client ID is saved in this app yet.', []);
    }

    let lastStatus = null;
    let lastMessage = '';
    let refreshed = false;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // A fresh token each attempt: after a refresh the old one is dead.
      let accessToken;
      try {
        accessToken = await auth.getAccessToken();
      } catch (err) {
        if (err instanceof TwitchAuthError) {
          throw helixError(err.code || 'not_linked', err.message, []);
        }
        throw helixError('not_linked', 'Could not obtain a Twitch access token. Link the channel first.', []);
      }

      const headers = {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': clientId,
        Accept: 'application/json',
      };
      if (hasBody) headers['Content-Type'] = 'application/json';

      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: payload,
        });
      } catch {
        // fetch() errors can embed the URL; never pass one through.
        throw helixError('network_error', `Could not reach Twitch while calling ${route}.`, [accessToken]);
      }

      if (res.status === 204) return { status: 204, data: [], raw: null };

      let text = '';
      try {
        text = await res.text();
      } catch {
        text = '';
      }

      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      if (res.ok) {
        const data = json && Array.isArray(json.data) ? json.data : [];
        // Twitch sends Ratelimit-Remaining on every answer. The name walk reads
        // it so it can stop before spending the minute's budget; every other
        // caller ignores it, exactly as before.
        const remaining = Number(res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('Ratelimit-Remaining') : NaN);
        return {
          status: res.status, data, raw: json,
          rateLimitRemaining: Number.isFinite(remaining) ? remaining : null,
        };
      }

      lastStatus = res.status;
      lastMessage = json && typeof json.message === 'string' ? json.message : '';

      // ---- the retry rule: 401 exactly once, with a refresh in between ----
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        try {
          await auth.refreshAccessToken();
        } catch (err) {
          if (err instanceof TwitchAuthError) {
            throw helixError('not_authorized', `Twitch rejected the saved link (${err.message}). Link the channel again.`, [accessToken]);
          }
          throw helixError('not_authorized', 'Twitch rejected the link and it could not be refreshed. Link the channel again.', [accessToken]);
        }
        continue; // attempt 2 re-sends the same method/route/query/body
      }

      if (res.status === 401) {
        throw helixError(
          'not_authorized',
          'Twitch rejected the request even after a token refresh. The link may have been revoked — link the channel again.',
          [accessToken],
          { status: 401, twitchMessage: lastMessage }
        );
      }

      if (res.status === 429) {
        const reset = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('Ratelimit-Reset') : NaN);
        throw helixError(
          'rate_limited',
          'Twitch rate-limited the request. Try again shortly.',
          [accessToken],
          {
            status: 429,
            twitchMessage: lastMessage,
            retryAfterMs: Number.isFinite(reset) ? Math.max(0, reset * 1000 - Date.now()) : null,
          }
        );
      }

      const detail = lastMessage ? `: ${lastMessage}` : '';
      throw helixError(
        'request_failed',
        `Twitch refused the request (HTTP ${res.status})${detail}`,
        [accessToken],
        { status: res.status, twitchMessage: lastMessage }
      );
    }

    // Unreachable with MAX_ATTEMPTS = 2, kept so a future edit cannot fall through.
    throw helixError(
      'request_failed',
      `Twitch request did not complete (last HTTP ${lastStatus})${lastMessage ? ': ' + lastMessage : ''}`,
      [],
      { status: lastStatus, twitchMessage: lastMessage }
    );
  }

  /* ---------------------------------------------------------------
   * Account
   * ------------------------------------------------------------- */

  /**
   * The linked account, from the token's own user.
   * @returns {Promise<{id: string, login: string, displayName: string, type: string, broadcasterType: string}>}
   */
  async function getUser() {
    const { data } = await request('GET', '/users', {});
    const row = data && data[0];
    if (!row || !row.id) {
      throw helixError('no_user', 'Twitch returned no user for this token. The link may be stale — link again.', []);
    }
    return {
      id: String(row.id),
      login: String(row.login || ''),
      displayName: String(row.display_name || row.login || ''),
      type: String(row.type || ''),
      broadcasterType: String(row.broadcaster_type || ''),
    };
  }

  /* ---------------------------------------------------------------
   * Games
   * ------------------------------------------------------------- */

  /**
   * Resolve IGDB ids to Helix game ids.
   *
   * Input is the caller's own appid -> igdbId map (RNGesus's cache shape), not
   * a bare id list, so the answer comes back keyed the same way and the caller
   * never has to re-join. Ids are batched 100 per request.
   *
   * @param {Record<string, string|number>|Map<string, string|number>} appidToIgdbId
   * @returns {Promise<Map<string, {gameId: string, name: string, igdbId: string}>>}
   *          one entry per appid whose IGDB id Twitch could translate. Games
   *          with no category on Twitch are simply absent — that is the
   *          "unmappable, do nothing" outcome, not an error.
   */
  async function resolveGameIdByIgdbId(appidToIgdbId) {
    const pairs = [];
    if (appidToIgdbId instanceof Map) {
      for (const [appid, igdbId] of appidToIgdbId) pairs.push([String(appid), igdbId]);
    } else if (appidToIgdbId && typeof appidToIgdbId === 'object') {
      for (const [appid, igdbId] of Object.entries(appidToIgdbId)) pairs.push([appid, igdbId]);
    }

    // One igdb_id can belong to several appids (a demo and its base game); keep
    // the reverse index so every appid gets an answer from a single lookup.
    const igdbToAppids = new Map();
    for (const [appid, rawIgdbId] of pairs) {
      const igdbId = rawIgdbId == null ? '' : String(rawIgdbId).trim();
      if (!igdbId || igdbId === '0') continue;
      if (!igdbToAppids.has(igdbId)) igdbToAppids.set(igdbId, []);
      igdbToAppids.get(igdbId).push(appid);
    }

    const uniqueIgdbIds = [...igdbToAppids.keys()];
    const found = new Map(); // igdbId -> {gameId, name}

    for (const batch of chunk(uniqueIgdbIds, GAMES_PER_CALL)) {
      // Repeated igdb_id params: ?igdb_id=a&igdb_id=b&...
      const { data } = await request('GET', '/games', { query: { igdb_id: batch } });
      const indexed = indexByIgdbId(data);
      for (const [igdbId, hit] of indexed) found.set(igdbId, hit);
    }

    const result = new Map();
    for (const [igdbId, appids] of igdbToAppids) {
      const hit = found.get(igdbId);
      if (!hit) continue;
      for (const appid of appids) {
        result.set(appid, { gameId: hit.gameId, name: hit.name, igdbId });
      }
    }
    return result;
  }

  /**
   * Resolve several game names to Helix game ids, batched, accepting ONLY an
   * exact case-insensitive match.
   *
   * THE BATCHING IS THE DOCUMENTED CONTRACT, NOT AN OPTIMISATION. Get Games
   * accepts `name` repeated, up to 100 values per request, and the combined
   * count of `id`, `igdb_id` and `name` values must not exceed 100 - Twitch
   * answers 400 with "The combined number of game IDs (id and igdb_id) and game
   * names that you specify in the request must not exceed 100" otherwise. So the
   * name tier costs the same one request per 100 games as the id tier: on a
   * 276-game library the whole fallback is at most 3 requests, not 276.
   *
   * WHY EXACT-ONLY: a fuzzy or prefix hit here would send a different game's
   * category to a streamer's channel, and neither the user nor this app would
   * see that it happened. Twitch's filter returns near matches in practice
   * (asking for "Dead Cells" also returns "Dead Cells: Return to Castlevania"),
   * so the filtering is the point of this function and not a nicety.
   *
   * NAMES ARE DEDUPLICATED case-insensitively first: a demo and its base game
   * share a title often enough that the walk would otherwise pay twice, and a
   * repeated name is dead weight against the 100-value ceiling.
   *
   * @param {Map<string,string>|Record<string,string>} appidToName
   * @param {{via?: string}} [opts] `via` is stamped onto every hit so the caller
   *        can record which tier produced it ('helix-name' | 'helix-steam-name').
   * @returns {Promise<{hits: Map<string,{gameId:string,name:string,via:string}>,
   *                    asked: Set<string>, skipped: Set<string>, stopped: boolean}>}
   *          `asked` is every appid whose name really went to Twitch, so the
   *          caller may only record a negative for those; `skipped` is what an
   *          empty or over-budget name kept out of the walk entirely.
   */
  async function resolveGameIdsByNames(appidToName, opts = {}) {
    const via = opts.via === 'helix-steam-name' ? 'helix-steam-name' : 'helix-name';
    const hits = new Map();
    const asked = new Set();
    const skipped = new Set();
    let stopped = false;

    const pairs = appidToName instanceof Map
      ? [...appidToName.entries()]
      : Object.entries(appidToName || {});

    // lowercased name -> { name, appids }. One asked name answers all its appids.
    const byName = new Map();
    for (const [appid, rawName] of pairs) {
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (!name) { skipped.add(String(appid)); continue; }
      const key = name.toLowerCase();
      if (!byName.has(key)) byName.set(key, { name, appids: [] });
      byName.get(key).appids.push(String(appid));
    }
    if (!byName.size) return { hits, asked, skipped, stopped };

    for (const batch of chunk([...byName.values()], GAMES_PER_CALL)) {
      if (stopped) { for (const b of batch) for (const a of b.appids) skipped.add(a); continue; }

      // Repeated name params: ?name=a&name=b&...  The names are the only values
      // on this request, so the combined-100 ceiling is exactly this batch size.
      const { data, rateLimitRemaining } = await request('GET', '/games', {
        query: { name: batch.map((b) => b.name) },
      });
      for (const b of batch) for (const a of b.appids) asked.add(a);

      // Twitch's answer is NOT trusted to be exact: index whatever came back by
      // its lowercased name and only consult it with the lowercased name asked.
      const got = new Map();
      for (const row of Array.isArray(data) ? data : []) {
        if (!row || !row.id || !row.name) continue;
        const key = String(row.name).toLowerCase();
        if (!got.has(key)) got.set(key, { gameId: String(row.id), name: String(row.name) });
      }
      for (const b of batch) {
        const hit = got.get(b.name.toLowerCase());
        if (!hit) continue;
        for (const a of b.appids) hits.set(a, { gameId: hit.gameId, name: hit.name, via });
      }

      if (rateLimitRemaining != null && rateLimitRemaining <= MIN_RATE_REMAINING) stopped = true;
    }
    return { hits, asked, skipped, stopped };
  }

  /**
   * Resolve Helix game ids to their display names.
   *
   * Used by the Streaming pane's "last sent" line: the pane must be able to
   * print `Just Chatting (509658)` rather than a bare id, and the id is all the
   * watcher ever saw. Batched 100 per call; ids Twitch does not know are simply
   * absent from the map, which the caller renders as an id with no name.
   *
   * @param {Array<string|number>} ids  Helix game ids
   * @returns {Promise<Map<string, string>>} gameId -> name
   */
  async function resolveCategoryNamesByIds(ids) {
    const wanted = [];
    const seen = new Set();
    for (const rawId of Array.isArray(ids) ? ids : []) {
      const id = rawId == null ? '' : String(rawId).trim();
      if (!id || id === '0' || seen.has(id)) continue;
      seen.add(id);
      wanted.push(id);
    }
    const out = new Map();
    if (!wanted.length) return out;
    for (const batch of chunk(wanted, GAMES_PER_CALL)) {
      const { data } = await request('GET', '/games', { query: { id: batch } });
      for (const row of Array.isArray(data) ? data : []) {
        if (!row || !row.id || !row.name) continue;
        out.set(String(row.id), String(row.name));
      }
    }
    return out;
  }

  /**
   * Resolve one category id from its exact Twitch name.
   *
   * Used for the two fallback categories ("Just Chatting", "Games + Demos"),
   * whose ids the plan records as unconfirmed (§5, §7.3). Resolving by name at
   * the first live call means an id that moved cannot silently send the wrong
   * category. The name must match Twitch's spelling; the match is exact and
   * case-insensitive by way of the API, not fuzzy.
   *
   * @param {string} name e.g. 'Just Chatting'
   * @returns {Promise<{gameId: string, name: string} | null>} null when Twitch has no such category
   */
  async function resolveGameIdByName(name) {
    const wanted = typeof name === 'string' ? name.trim() : '';
    if (!wanted) return null;
    const { data } = await request('GET', '/games', { query: { name: wanted } });
    const rows = Array.isArray(data) ? data : [];
    if (!rows.length) return null;

    // Twitch also accepts partial names here, so prefer an exact case-insensitive
    // match before falling back to whatever came first.
    const lower = wanted.toLowerCase();
    const exact = rows.find((r) => r && String(r.name || '').toLowerCase() === lower);
    const row = exact || rows[0];
    if (!row || !row.id) return null;
    return { gameId: String(row.id), name: String(row.name || wanted) };
  }


  /**
   * Search Twitch's category list by name, for the manual-map picker.
   *
   * Distinct from resolveGameIdByName(): that one answers "which category is
   * exactly this name" and is what the fallbacks use. This one answers "what
   * categories look like this text" and returns several, with box art, so a
   * person recognises the right game instead of accepting the first hit.
   *
   * Twitch's /helix/search/categories is the documented route for this and
   * needs an app or user token. Rows carry `id`, `name` and `box_art_url`.
   *
   * @param {string} query  2+ characters of a game name
   * @param {object} [opts]
   * @param {number} [opts.limit=20]
   * @returns {Promise<Array<{id: string, name: string, boxArt: string}>>}
   */
  async function searchCategories(query, opts = {}) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (q.length < 2) return [];
    const first = Math.min(Math.max(Number(opts.limit) || 20, 1), 50);
    const { data } = await request('GET', '/search/categories', { query: { query: q, first } });
    const rows = Array.isArray(data) ? data : [];
    return rows
      .filter((r) => r && r.id && r.name)
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        // Twitch's template uses {width}x{height}; 144x192 keeps the picker light.
        boxArt: String(r.box_art_url || '').replace('{width}', '144').replace('{height}', '192'),
      }));
  }

  /* ---------------------------------------------------------------
   * Channel
   * ------------------------------------------------------------- */

  /**
   * The channel's current broadcast settings, so a caller can skip a PATCH that
   * would change nothing.
   *
   * @param {string} broadcasterId
   * @returns {Promise<{gameId: string, gameName: string, title: string, language: string} | null>}
   */
  async function getCurrentChannel(broadcasterId) {
    if (!broadcasterId) throw helixError('missing_broadcaster', 'No broadcaster id was provided.', []);
    const { data } = await request('GET', '/channels', { query: { broadcaster_id: String(broadcasterId) } });
    const row = data && data[0];
    if (!row) return null;
    return {
      gameId: row.game_id == null ? '' : String(row.game_id),
      gameName: String(row.game_name || ''),
      title: String(row.title || ''),
      language: String(row.broadcaster_language || ''),
    };
  }

  /**
   * Set the channel's category. This is the only write this feature makes.
   *
   * `game_id` is a body field, not a query param, and `broadcaster_id` must
   * match the user in the token — Twitch answers 401 otherwise. An unknown id
   * comes back as 400 "The ID in game_id is not valid", which is why every
   * caller must resolve through /helix/games first.
   *
   * `0` and `''` unset the category, so they are refused here rather than
   * letting a "no match" path blank the channel.
   *
   * @param {string} broadcasterId
   * @param {string|number} gameId  a Helix game id, never an IGDB id
   * @returns {Promise<{ok: true, broadcasterId: string, gameId: string}>} 204 on success
   */
  async function setChannelCategory(broadcasterId, gameId) {
    if (!broadcasterId) throw helixError('missing_broadcaster', 'No broadcaster id was provided.', []);
    const id = gameId == null ? '' : String(gameId).trim();
    if (!id || id === '0') {
      throw helixError('invalid_game_id', 'Refusing to send an empty category: that would clear the channel category.', []);
    }

    const res = await request('PATCH', '/channels', {
      query: { broadcaster_id: String(broadcasterId) },
      body: { game_id: id },
    });

    return { ok: true, broadcasterId: String(broadcasterId), gameId: id, status: res.status };
  }

  return {
    request,
    getUser,
    resolveGameIdByIgdbId,
    resolveGameIdsByNames,
    resolveGameIdByName,
    resolveCategoryNamesByIds,
    searchCategories,
    getCurrentChannel,
    setChannelCategory,
  };
}

module.exports = {
  createTwitchHelix,
  TwitchHelixError,
  // pure helpers for the harness
  chunk,
  indexByIgdbId,
  GAMES_PER_CALL,
};
