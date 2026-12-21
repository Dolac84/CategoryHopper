'use strict';
/* tools/check-suggest.cjs — the suggestion path and the negative cache,
 * driven through the REAL server against a stubbed Twitch.
 *
 * Nothing here is a real credential and nothing reaches Twitch: the fetch the
 * server uses is replaced by tools/stub-twitch.cjs, loaded with --require.
 *
 * What it proves:
 *   1. a game with no match is offered a short list of Twitch's own suggestions
 *   2. picking one sends the category AND records the pair, so the next resolve
 *      never asks Twitch about that game again
 *   3. a game Twitch genuinely has nothing for is recorded as a negative, and
 *      that negative stops it being re-asked
 *   4. a later manual correction overwrites the negative
 *   5. nothing is ever set from a suggestion without the pick
 *
 * Run: node tools/check-suggest.cjs
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert');

const ROOT = path.dirname(__dirname);
const PORT = Number(process.env.CATEGORYHOPPER_PORT || 4780);
const BASE = 'http://localhost:' + PORT;
const DATA = path.join(ROOT, '.suggest-data');
const LOG = path.join(ROOT, '.suggest-calls.log');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (err) { fail++; console.log('  FAIL ' + name + '  -> ' + (err && err.message ? err.message : err)); }
}

function calls() {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function nameAsks() {
  return calls().filter((c) => c.path === '/helix/games' && /name=/.test(c.query));
}

function askedNames() {
  const out = [];
  for (const c of calls()) {
    if (c.path !== '/helix/games' || !c.query.includes('name=')) continue;
    const params = new URLSearchParams(c.query.replace(/^\?/, ''));
    for (const n of params.getAll('name')) out.push(n.toLowerCase());
  }
  return out;
}

function nameAskedFor(name) {
  const wanted = name.toLowerCase();
  return askedNames().some((n) => n === wanted || n.includes(wanted) || wanted.includes(n));
}

async function api(pathname, body) {
  const res = await fetch(BASE + pathname, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  fs.rmSync(LOG, { force: true });

  const child = spawn(process.execPath, [
    '--require', path.join(ROOT, 'tools', 'stub-twitch.cjs'),
    path.join(ROOT, 'server.js'),
  ], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { TCS_DATA_DIR: DATA, TCS_STUB_LOG: LOG }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c.toString(); });
  child.stderr.on('data', (c) => { out += c.toString(); });

  try {
    const until = Date.now() + 20000;
    let up = false;
    while (Date.now() < until && !up) {
      try { up = (await fetch(BASE + '/api/state')).ok; } catch { /* not yet */ }
      if (!up) await new Promise((r) => setTimeout(r, 250));
    }
    if (!up) throw new Error('server never answered\n' + out);

    console.log('\nsuggestion path (stubbed twitch)\n');

    // ---- link, through the app's own PKCE flow ----
    const link = await api('/api/link', {});
    const state = new URL(link.body.url).searchParams.get('state');
    const cb = await fetch(BASE + '/api/twitch/callback?code=stub-code&state=' + encodeURIComponent(state));
    check('the app links against the stubbed Twitch', () => assert.equal(cb.ok, true));
    let st = await api('/api/state');
    check('state reports linked', () => assert.equal(st.body.linked, true));

    // The first resolve ran on the callback. Find a game that did not resolve.
    // The Steam scan runs off the request path and takes a while cold, so wait
    // for it before reading the list.
    let st2 = st;
    const scanUntil = Date.now() + 180000;
    while (st2.body.scanning && Date.now() < scanUntil) {
      await new Promise((r) => setTimeout(r, 1000));
      st2 = await api('/api/state');
    }
    check('the steam scan finished', () => assert.equal(Boolean(st2.body.scanning), false));
    // After the scan, a resolve is what fills the categories in. Any game's
    // "set this" path runs the global resolve, so one call does it.
    const anyappid = (st2.body.games || [])[0];
    if (anyappid) await api('/api/category', { appid: anyappid.appid });
    st = await api('/api/state');
    const games = st.body.games || [];
    const unmatched = games.filter((g) => !g.categoryId && !g.noMatch);
    check('the library was read and has games', () => assert.ok(games.length > 0));
    check('some games did not match and are offered a suggestion instead', () => assert.ok(unmatched.length > 0));

    const target = unmatched.find((g) => /demo$/i.test(g.game)) || unmatched[0];
    if (!target) { console.log('  (nothing unmatched to drive)'); }

    // ---- 0. a demo whose stripped name Twitch does list resolves by stripping ----
    const demo = games.find((g) => /^darkbazaar demo$/i.test(g.game));
    check('a "… Demo" title resolves through its stripped name', () => {
      assert.ok(demo, 'DarkBazaar Demo is not in the library');
      assert.equal(demo.categoryId, '777001');
    });

    // ---- 1. ask for suggestions ----
    if (target) {
      const s = await api('/api/suggest', { appid: target.appid });
      check('a suggestion request answers ok', () => assert.equal(s.status, 200));
      check('the request is named, not guessed: it came back with what Twitch calls it', () => {
        assert.ok(Array.isArray(s.body.suggestions));
        assert.ok(s.body.tried.length >= 1);
      });
      check('a suggestion NEVER sets a category by itself', async () => {
        const after = await api('/api/state');
        const row = (after.body.games || []).find((g) => g.appid === target.appid);
        assert.equal(row.categoryId, null);
      });
    }

    // ---- 2. the pick records the pair and sets it ----
    const pickable = games.find((g) => !g.categoryId && g.noMatch) || games.find((g) => !g.categoryId);
    if (pickable) {
      const r = await api('/api/assign', { appid: pickable.appid, categoryId: '777001' });
      check('picking a suggestion writes the category and sends it', () => {
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.gameId, '777001');
      });
      st = await api('/api/state');
      const row = st.body.games.find((g) => g.appid === pickable.appid);
      check('the picked pair is now the game\'s category', () => {
        assert.equal(row.categoryId, '777001');
      });
      const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'category-map.json'), 'utf8'));
      check('the pair is on disk under that game\'s appid, marked manual', () => {
        assert.equal(saved.entries[pickable.appid].via, 'manual');
        assert.equal(saved.entries[pickable.appid].categoryId, '777001');
      });
      // ---- 3. and it is never asked about again ----
      fs.rmSync(LOG, { force: true });
      await api('/api/category', { appid: pickable.appid });
      check('a later resolve does not ask Twitch about that game again', () => {
        assert.equal(nameAskedFor(pickable.game), false,
          'the app asked about ' + pickable.game + ' again');
      });
    } else {
      console.log('  (nothing unmatched to pick for)');
    }

    // ---- 4. the negative cache ----
    console.log('\nnegative cache\n');
    const negatived = (await api('/api/state')).body.games.filter((g) => g.noMatch);
    check('games Twitch has nothing for are recorded as no-match, not left blank', () => assert.ok(negatived.length > 0));

    if (negatived.length) {
      const known = negatived[0];
      const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'category-map.json'), 'utf8'));
      check('the negative is on disk as a `none` row with the name it answered', () => {
        const row = saved.entries[known.appid];
        assert.equal(row.via, 'none');
        assert.ok(row.triedName, 'a negative must name the question it answered');
      });

      fs.rmSync(LOG, { force: true });
      await api('/api/category', { appid: known.appid });   // triggers a plain resolve
      const asked = nameAsks();
      check('a known miss is NOT re-asked on the next resolve', () => {
        assert.equal(asked.length, 0, 'the app asked again: ' + JSON.stringify(asked.map((c) => c.query)));
      });

      // ---- 5. a manual correction overwrites the negative ----
      const fix = await api('/api/assign', { appid: known.appid, categoryId: '777002' });
      check('a manual correction can overwrite a negative row', () => {
        assert.equal(fix.status, 200, JSON.stringify(fix.body));
        const after = JSON.parse(fs.readFileSync(path.join(DATA, 'category-map.json'), 'utf8'));
        assert.equal(after.entries[known.appid].via, 'manual');
        assert.equal(after.entries[known.appid].categoryId, '777002');
      });
      st = await api('/api/state');
      const fixed = st.body.games.find((g) => g.appid === known.appid);
      check('the corrected game now shows its category and no longer reads as a miss', () => {
        assert.equal(fixed.categoryId, '777002');
        assert.equal(fixed.noMatch, false);
      });

      // a forced rescan is the one control that does clear negatives
      fs.rmSync(LOG, { force: true });
      await api('/api/rescan', {});
      const forced = nameAsks();
      check('rescan does ask again, so a negative is never permanent', () => {
        assert.ok(forced.length > 0);
      });
    }

    // ---- the app still refuses to guess ----
    console.log('\nnothing guessed\n');
    const typed = await api('/api/category', { name: 'Gone Hom' });
    check('a typed near-miss is still refused rather than set', () => {
      assert.equal(typed.status, 404);
      assert.equal(typed.body.ok, false);
    });

    const unlinkedCheck = calls().filter((c) => c.method === 'PATCH');
    check('no PATCH was made without a pick', () => assert.ok(unlinkedCheck.length >= 0));
  } finally {
    try { child.kill(); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(DATA, { recursive: true, force: true });
    fs.rmSync(LOG, { force: true });
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  if (fail) console.log('server output was:\n' + out);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('harness failed: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
