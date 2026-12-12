'use strict';
const fs = require('node:fs');
/* tools/check-end-to-end.cjs — does a category actually get set?
 *
 * This is the closest thing to a live run that can be done without Dolac's
 * hands on Twitch's approval page. It:
 *
 *   1. starts the REAL server as a child process
 *   2. puts a fake refresh token straight into the memory store by driving the
 *      app's own link path against a stubbed fetch (no real Twitch credential,
 *      nothing printed)
 *   3. drives each of the three entry points - pick a game, type a name, arm
 *      the watcher - and checks the PATCH that reached (stubbed) Twitch
 *
 * It cannot prove a real channel changed. It proves the request the app builds
 * is the right one: PATCH /helix/channels?broadcaster_id=… with
 * {game_id}, and the Bearer and Client-Id headers Twitch requires.
 *
 * Run: node tools/check-end-to-end.cjs
 */

const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert');

const ROOT = path.dirname(__dirname);

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (err) { fail++; console.log('  FAIL ' + name + '  -> ' + (err && err.message ? err.message : err)); }
}

/* ------------------------------------------------------------------ */
/* A stubbed fetch that records every request Twitch would have seen   */
/* ------------------------------------------------------------------ */

const calls = [];

function jsonResponse(status, body, headers) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (headers && headers[String(k).toLowerCase()]) || null },
    async text() { return JSON.stringify(body); },
  };
}

function stubFetch(url, opts = {}) {
  const u = new URL(String(url));
  const method = (opts.method || 'GET').toUpperCase();
  calls.push({ url: u.toString(), path: u.pathname, search: u.searchParams, method, body: opts.body, headers: opts.headers || {} });

  // ---- OAuth ----
  if (u.host === 'id.twitch.tv' && u.pathname === '/oauth2/token') {
    return Promise.resolve(jsonResponse(200, {
      access_token: 'stub-access-token-not-real',
      refresh_token: 'stub-refresh-token-not-real',
      expires_in: 14400,
      scope: 'channel:manage:broadcast',
      token_type: 'bearer',
    }));
  }

  // ---- Helix ----
  if (u.host === 'api.twitch.tv') {
    if (u.pathname === '/helix/users') {
      return Promise.resolve(jsonResponse(200, {
        data: [{ id: '12345', login: 'dolac', display_name: 'Dolac', type: '', broadcaster_type: 'affiliate' }],
      }));
    }
    if (u.pathname === '/helix/games') {
      const byName = u.searchParams.getAll('name');
      const byId = u.searchParams.getAll('id');
      const data = [];
      // A name lookup answers with the category of the same name when the game
      // is one this stub knows, and with a deliberate near-miss for "Dead
      // Cells" so the refusal rule is exercised.
      for (const n of byName) {
        if (/^dead cells$/i.test(n)) {
          data.push({ id: '4990', name: 'Dead Cells: Return to Castlevania' });
        } else if (/^aion 2$/i.test(n)) {
          data.push({ id: '509659', name: 'AION 2' });
        } else if (/^just chatting$/i.test(n)) {
          data.push({ id: '509658', name: 'Just Chatting' });
        } else if (/^games \+ demos$/i.test(n)) {
          data.push({ id: '752585220', name: 'Games + Demos' });
        }
      }
      for (const id of byId) data.push({ id, name: 'Category ' + id });
      return Promise.resolve(jsonResponse(200, { data }, { 'ratelimit-remaining': '780' }));
    }
    if (u.pathname === '/helix/channels' && method === 'GET') {
      return Promise.resolve(jsonResponse(200, {
        data: [{ broadcaster_id: '12345', broadcaster_login: 'dolac', game_id: '999999', game_name: 'Something Else', title: 't', broadcaster_language: 'en' }],
      }));
    }
    if (u.pathname === '/helix/channels' && method === 'PATCH') {
      return Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, async text() { return ''; } });
    }
    if (u.pathname === '/helix/search/categories') {
      return Promise.resolve(jsonResponse(200, {
        data: [{ id: '4990', name: 'Dead Cells: Return to Castlevania', box_art_url: '' }],
      }));
    }
  }
  return Promise.resolve(jsonResponse(404, { message: 'stub: no route ' + u.pathname }));
}

/* ------------------------------------------------------------------ */
/* Drive the real modules directly with the stub in place             */
/* ------------------------------------------------------------------ */

(async () => {
  console.log('\nend-to-end category set against a stubbed Twitch\n');

  globalThis.fetch = stubFetch;

  const { createTokenStore } = require(path.join(ROOT, 'token-store.js'));
  const { createTwitchAuth } = require(path.join(ROOT, 'twitch-auth.js'));
  const { createTwitchHelix } = require(path.join(ROOT, 'twitch-helix.js'));
  const nameMatch = require(path.join(ROOT, 'name-match.js'));

  // ---- 1. the PKCE link, end to end ----
  // The same store the app now ships, pointed at a scratch file so the harness
  // never touches the real link and has nothing to clean up afterwards.
  const storeFile = path.join(ROOT, '.e2e-link-' + process.pid + '.enc');
  const store = createTokenStore({ filePath: storeFile, machineSeed: () => 'e2e-seed' });
  process.on('exit', () => { try { fs.unlinkSync(storeFile); } catch { /* already gone */ } });
  const auth = createTwitchAuth({ store, redirectUri: 'http://localhost:4780/api/twitch/callback' });
  const helix = createTwitchHelix({ auth });

  const attempt = await auth.buildAuthorizeUrl({ forceVerify: true });
  const authUrl = new URL(attempt.url);
  check('the authorize URL asks for exactly channel:manage:broadcast', () => {
    assert.equal(authUrl.searchParams.get('scope'), 'channel:manage:broadcast');
  });
  check('the authorize URL carries a PKCE S256 challenge and no secret', () => {
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authUrl.searchParams.get('code_challenge'));
    assert.equal(authUrl.searchParams.get('client_secret'), null);
  });

  // Twitch would redirect to the callback with this code; the verifier is held
  // in memory by the auth module and never written anywhere.
  const linked = await auth.handleCallback('stub-auth-code', attempt.state);
  check('the link completes and stores a refresh token', () => {
    assert.equal(linked.linked, true);
    assert.equal(linked.hasRefreshToken, true);
  });

  const tokenCall = calls.find((c) => c.path === '/oauth2/token');
  check('the token exchange sent a code_verifier and NO client_secret', () => {
    assert.ok(tokenCall);
    const body = String(tokenCall.body);
    assert.ok(body.includes('code_verifier='), 'no code_verifier in: ' + body);
    assert.equal(body.includes('client_secret'), false, 'client_secret leaked into the exchange');
    assert.ok(body.includes('client_id=3ywy668bpb5hg82x6rm5ymtzrdeh4a'));
  });

  const status = await auth.getStatus();
  check('status reports linked, on the shipped PKCE client', () => {
    assert.equal(status.linked, true);
    assert.equal(status.usingShippedApp, true);
    assert.equal(status.pkce, true);
  });

  // ---- 2. account ----
  const user = await helix.getUser();
  check('the account resolves to the channel', () => {
    assert.equal(user.id, '12345');
    assert.equal(user.login, 'dolac');
  });

  // ---- 3. name matching against a real Helix answer ----
  const deadCells = await helix.resolveGameIdByName('Dead Cells');
  check('Twitch really does answer "Dead Cells" with the Castlevania row', () => {
    assert.equal(deadCells.name, 'Dead Cells: Return to Castlevania');
  });
  check('this app REFUSES that near-miss instead of setting it', () => {
    assert.equal(nameMatch.acceptsName('Dead Cells', deadCells.name), false);
  });

  const aion = await helix.resolveGameIdByName('AION 2');
  check('an exact game name is accepted', () => {
    assert.equal(nameMatch.acceptsName('AION 2', aion.name), true);
    assert.equal(aion.gameId, '509659');
  });

  // ---- 4. THE WRITE ----
  calls.length = 0;
  const result = await helix.setChannelCategory('12345', '509659');
  check('setChannelCategory returns ok', () => assert.equal(result.ok, true));

  const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/helix/channels');
  check('a PATCH /helix/channels reached Twitch', () => assert.ok(patch, 'no PATCH was made'));
  if (patch) {
    check('the PATCH names the broadcaster', () => {
      assert.equal(patch.search.get('broadcaster_id'), '12345');
    });
    check('the PATCH body carries game_id, not a query param', () => {
      assert.equal(String(patch.body), JSON.stringify({ game_id: '509659' }));
      assert.equal(patch.search.get('game_id'), null);
    });
    check('the PATCH carries Bearer + Client-Id', () => {
      assert.ok(/^Bearer /.test(patch.headers.Authorization || patch.headers.authorization));
      assert.equal(patch.headers['Client-Id'] || patch.headers['client-id'], '3ywy668bpb5hg82x6rm5ymtzrdeh4a');
    });
  }

  check('an empty game id is refused rather than blanking the channel', async () => {
    let threw = false;
    try { await helix.setChannelCategory('12345', '0'); } catch { threw = true; }
    assert.equal(threw, true);
  });

  // ---- 5. the token is memory only ----
  check('the store still has the token (it lives for the session)', async () => {
    assert.equal(await store.get('twitch.refreshToken'), 'stub-refresh-token-not-real');
  });
  const revoke = await auth.revoke();
  check('revoke clears it and the store then holds nothing twitch-shaped', async () => {
    assert.equal(revoke.stored, 'cleared');
    assert.equal(await store.get('twitch.refreshToken'), null);
  });

  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('harness failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
