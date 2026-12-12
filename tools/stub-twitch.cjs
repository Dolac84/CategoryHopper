'use strict';
/* tools/stub-twitch.cjs — a stubbed fetch, loaded into the REAL server as a
 * --require preload so the whole HTTP surface can be driven without Twitch.
 *
 * It answers only the routes the app calls, with fixed data, and appends every
 * request it saw to the file named in TCS_STUB_LOG. Nothing here is a
 * credential: the tokens it hands out are the literal string "stub-…" and the
 * harness deletes its own log afterwards.
 *
 * Used by tools/check-suggest.cjs. Not loaded by the app itself.
 */

const fs = require('node:fs');

const LOG = process.env.TCS_STUB_LOG || '';

// What "Twitch" has, for the games the harness asks about. The keys are what
// Twitch's /helix/games?name= filter and /helix/search/categories return.
const GAMES_BY_NAME = {
  'darkbazaar': { id: '777001', name: 'DarkBazaar' },
  'gone home': { id: '777002', name: 'Gone Home' },
  'just chatting': { id: '509658', name: 'Just Chatting' },
  'games + demos': { id: '752585220', name: 'Games + Demos' },
};

const SEARCH = {
  darkbazaar: [
    { id: '777001', name: 'DarkBazaar' },
    { id: '777003', name: 'Dark Bazaar Tycoon' },
  ],
  'wallpaper engine': [
    { id: '1981618045', name: 'Wallpaper Engine' },
  ],
};

function jsonResponse(status, body, headers) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (headers && headers[String(k).toLowerCase()]) || null },
    async text() { return JSON.stringify(body); },
  };
}

function record(entry) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, JSON.stringify(entry) + '\n', 'utf8'); } catch { /* best effort */ }
}

globalThis.fetch = function stubFetch(url, opts = {}) {
  const u = new URL(String(url));
  const method = (opts.method || 'GET').toUpperCase();
  record({ method, path: u.pathname, query: u.search, body: opts.body ? String(opts.body) : null });

  if (u.host === 'id.twitch.tv' && u.pathname === '/oauth2/token') {
    return Promise.resolve(jsonResponse(200, {
      access_token: 'stub-access-token', refresh_token: 'stub-refresh-token',
      expires_in: 14400, scope: 'channel:manage:broadcast', token_type: 'bearer',
    }));
  }

  if (u.host === 'api.twitch.tv') {
    if (u.pathname === '/helix/users') {
      return Promise.resolve(jsonResponse(200, {
        data: [{ id: '12345', login: 'dolac', display_name: 'Dolac', type: '', broadcaster_type: 'affiliate' }],
      }));
    }
    if (u.pathname === '/helix/games') {
      const data = [];
      for (const n of u.searchParams.getAll('name')) {
        const hit = GAMES_BY_NAME[String(n).toLowerCase()];
        if (hit) data.push({ id: hit.id, name: hit.name });
      }
      for (const id of u.searchParams.getAll('id')) data.push({ id, name: 'Category ' + id });
      return Promise.resolve(jsonResponse(200, { data }, { 'ratelimit-remaining': '780' }));
    }
    if (u.pathname === '/helix/search/categories') {
      const q = String(u.searchParams.get('query') || '').toLowerCase();
      const rows = SEARCH[q] || [];
      return Promise.resolve(jsonResponse(200, {
        data: rows.map((r) => ({ id: r.id, name: r.name, box_art_url: '' })),
      }));
    }
    if (u.pathname === '/helix/channels' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, {
        data: [{ broadcaster_id: '12345', broadcaster_login: 'dolac', game_id: '999999', game_name: 'Something Else', title: 't', broadcaster_language: 'en' }],
      }));
    }
    if (u.pathname === '/helix/channels' && method === 'PATCH') {
      return Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, async text() { return ''; } });
    }
  }
  return Promise.resolve(jsonResponse(404, { message: 'stub: no route ' + u.pathname }));
};
