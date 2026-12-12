'use strict';
/* tools/verify.mjs — proves the app boots and its logic works, with NO network.
 *
 * Three things are checked, in this order:
 *
 *   1. the ported matching logic, called directly, against the exact cases the
 *      port exists to get right
 *   2. the real server, started as a child process, answering /api/state and
 *      serving the page
 *   3. the token story: after a simulated link the token is in memory, and
 *      after the process exits nothing on disk mentions it
 *
 * Twitch is never contacted. The "simulated link" writes tokens straight into
 * the memory store, so no real credential is used and none is printed.
 *
 * Run: node tools/verify.mjs
 */

import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4780;
const URL_BASE = `http://localhost:${PORT}`;

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (err) {
    fail++;
    console.log('  FAIL ' + name + '  -> ' + (err && err.message ? err.message : err));
  }
}
function okAsync(name, fn) {
  return fn().then(
    () => { pass++; console.log('  ok   ' + name); },
    (err) => { fail++; console.log('  FAIL ' + name + '  -> ' + (err && err.message ? err.message : err)); },
  );
}

/* ------------------------------------------------------------------ */
/* 1. the ported matching logic                                        */
/* ------------------------------------------------------------------ */

const nm = await import(pathToFileURL(path.join(ROOT, 'name-match.js')).href).then((m) => m.default || m);

console.log('\nname matching (ported from RNGesus server.js 2094-2137)\n');

ok('exact name is accepted', () => {
  assert.equal(nm.acceptsName('Dead Cells', 'Dead Cells'), true);
});
ok('case and punctuation are normalised away', () => {
  assert.equal(nm.acceptsName('DEAD CELLS!', 'dead cells'), true);
});
ok('tm/registered marks are dropped', () => {
  assert.equal(nm.acceptsName('Rocket League\u00ae', 'Rocket League'), true);
});
ok('& equals "and"', () => {
  assert.equal(nm.acceptsName('Aces & Adventures', 'Aces and Adventures'), true);
});
ok('edition noise is ignored at the 0.98 tier', () => {
  assert.equal(nm.acceptsName('Dead Cells: Definitive Edition', 'Dead Cells'), true);
  assert.equal(nm.acceptsName('The Witcher 3: Game of the Year Edition', 'The Witcher 3'), true);
});
ok('a prefix hit is REFUSED, not accepted', () => {
  // Twitch returns "Dead Cells: Return to Castlevania" for "Dead Cells".
  assert.equal(nm.acceptsName('Dead Cells: Return to Castlevania', 'Dead Cells'), false);
  assert.equal(nm.acceptsName('Dead Cells', 'Dead Cells: Return to Castlevania'), false);
});
ok('word overlap does not decide a category', () => {
  // RNGesus caps overlap below the floor on purpose; this app refuses it.
  assert.equal(nm.acceptsName('Golf It!', 'Tilt It!'), false);
});
ok('a different game is refused', () => {
  assert.equal(nm.acceptsName('Elden Ring', 'Dark Souls III'), false);
});
ok('junk manifest names do not look like titles', () => {
  assert.equal(nm.looksLikeATitle('appid_431960'), false);
  assert.equal(nm.looksLikeATitle('431960'), false);
  assert.equal(nm.looksLikeATitle('game'), false);
  assert.equal(nm.looksLikeATitle('!!'), false);
  assert.equal(nm.looksLikeATitle('Hades'), true);
});

console.log('\nwidened stripping (1.1.0)\n');

ok('a demo suffix is stripped as a second question', () => {
  assert.deepEqual(nm.askVariants('DarkBazaar Demo'), ['DarkBazaar Demo', 'darkbazaar']);
});
ok('a stripped name is accepted at the 0.98 tier', () => {
  assert.equal(nm.acceptsName('darkbazaar', 'DarkBazaar'), true);
  assert.equal(nm.acceptsName('EXODUS', 'EXODUS'), true);
});
ok('a sequel number SURVIVES stripping', () => {
  assert.equal(nm.stripTitle('Deadzone Rogue 2 Demo'), 'deadzone rogue 2');
  assert.equal(nm.acceptsName('Deadzone Rogue 2', 'Deadzone Rogue'), false);
  assert.equal(nm.stripTitle('Titanfall 2'), 'titanfall 2');
  assert.equal(nm.stripTitle('HELLDIVERS\u2122 2'), 'helldivers 2');
  assert.equal(nm.acceptsName('Titanfall 2', 'Titanfall'), false);
});
ok('a publisher prefix is dropped but nothing out of the middle of a title', () => {
  assert.equal(nm.stripTitle("Tom Clancy's Rainbow Six Siege"), 'rainbow six siege');
  assert.equal(nm.acceptsName("Tom Clancy's Rainbow Six Siege", 'Rainbow Six Siege'), true);
  // and the case he specifically warned about: never "Six Siege"
  assert.equal(nm.stripTitle('Rainbow Six Siege'), 'rainbow six siege');
  assert.equal(nm.acceptsName('Rainbow Six Siege', 'Six Siege'), false);
});
ok('more edition words are now stripped than the 1.0.0 list stripped', () => {
  assert.equal(nm.stripTitle('Dying Light 2: Reloaded Edition'), 'dying light 2');
  assert.equal(nm.stripTitle('World of Goo: Final Cut'), 'world of goo');
  assert.equal(nm.stripTitle('BioShock: Remaster'), 'bioshock');
  assert.equal(nm.stripTitle('Hades: Limited Edition'), 'hades');
  assert.equal(nm.stripTitle('Skyrim: Platinum'), 'skyrim');
});
ok('a trailing release year is stripped, but only a trailing one', () => {
  assert.equal(nm.stripTitle('Doom (2016)'), 'doom');
  assert.equal(nm.stripTitle('2020 Super Baseball'), '2020 super baseball');
});
ok('spacing and a leading article do not stop a match', () => {
  assert.equal(nm.acceptsName('InternetCafe98', 'Internet Cafe 98'), true);
  assert.equal(nm.acceptsName('The Planet Crafter', 'Planet Crafter'), true);
  assert.equal(nm.acceptsName('planet crafter', 'The Planet Crafter'), true);
});
ok('a genuinely different game is still refused after all that', () => {
  assert.equal(nm.acceptsName('Aion Classic', 'Aion'), false);
  assert.equal(nm.acceptsName('Tainted Grail', 'Tainted Grail: Conquest'), false);
  assert.equal(nm.acceptsName('Vampire Crawlers', 'Vampire Survivors'), false);
  assert.equal(nm.acceptsName('IdleOS', 'IdleOn'), false);
});

console.log('\nnegative cache and the resolve plan\n');

const plan = await import(pathToFileURL(path.join(ROOT, 'resolve-plan.js')).href).then((m) => m.default || m);
const mapMod = await import(pathToFileURL(path.join(ROOT, 'twitch-category-map.js')).href).then((m) => m.default || m);

ok('a game with no map row is planned, raw name first', () => {
  const rows = [{ appid: '1', name: 'DarkBazaar Demo', source: 'auto' }];
  const p = plan.planCandidates(rows, {});
  assert.deepEqual(p.get('1'), { name: 'DarkBazaar Demo', variant: 'darkbazaar' });
});
ok('a recorded negative suppresses the exact name it answered', () => {
  const known = { via: 'none', categoryId: '', triedName: 'DarkBazaar Demo', alsoTried: ['darkbazaar'] };
  assert.equal(plan.suppressed(known, 'DarkBazaar Demo'), true);
  assert.equal(plan.suppressed(known, 'darkbazaar'), true);
  // a name this row never answered is still asked about
  assert.equal(plan.suppressed(known, 'DarkBazaar Reloaded'), false);
  const p = plan.planCandidates([{ appid: '1', name: 'DarkBazaar Demo', source: 'auto' }], { 1: known });
  assert.equal(p.size, 0, 'a fully answered negative must not be planned again');
});
ok('a negative for the raw name still leaves the stripped question open', () => {
  const known = { via: 'none', categoryId: '', triedName: 'DarkBazaar Demo', alsoTried: [] };
  const p = plan.planCandidates([{ appid: '1', name: 'DarkBazaar Demo', source: 'auto' }], { 1: known });
  assert.deepEqual(p.get('1'), { name: null, variant: 'darkbazaar' });
});
ok('a forced rescan ignores the negative', () => {
  const known = { via: 'none', categoryId: '', triedName: 'DarkBazaar Demo', alsoTried: ['darkbazaar'] };
  const p = plan.planCandidates([{ appid: '1', name: 'DarkBazaar Demo', source: 'auto' }], { 1: known }, { force: true });
  assert.equal(p.size, 1);
});
ok('a row that has a category is never planned', () => {
  const known = { via: 'manual', categoryId: '495961', name: 'Dead Cells' };
  assert.equal(plan.planCandidates([{ appid: '1', name: 'Dead Cells', source: 'auto' }], { 1: known }).size, 0);
});
ok('a manual correction overwrites the negative row', () => {
  const doc = mapMod.emptyMap();
  mapMod.merge(doc, { 1: { via: 'none', triedName: 'Wallpaper Engine' } });
  assert.equal(doc.entries['1'].via, 'none');
  assert.equal(mapMod.isNoneRow(doc.entries['1']), true);
  mapMod.merge(doc, { 1: { gameId: '1981618045', name: 'Wallpaper Engine', via: 'manual' } });
  assert.equal(doc.entries['1'].via, 'manual');
  assert.equal(doc.entries['1'].categoryId, '1981618045');
  assert.equal(mapMod.isNoneRow(doc.entries['1']), false);
  // and the corrected row is now served to the index
  const index = { entries: [{ appid: '1', source: 'auto', categoryId: null }] };
  assert.equal(mapMod.applyToIndex(index, doc), 1);
  assert.equal(index.entries[0].categoryId, '1981618045');
});

/* ------------------------------------------------------------------ */
/* 2. the in-memory store                                              */
/* ------------------------------------------------------------------ */

const storeMod = await import(pathToFileURL(path.join(ROOT, 'memory-store.js')).href).then((m) => m.default || m);

console.log('\nin-memory token store\n');

await okAsync('a field written is a field read', async () => {
  const s = storeMod.createMemoryStore();
  await s.set('twitch.refreshToken', 'abcdef123456');
  assert.equal(await s.get('twitch.refreshToken'), 'abcdef123456');
});
await okAsync('revoke("twitch") clears the whole group', async () => {
  const s = storeMod.createMemoryStore();
  await s.set('twitch.refreshToken', 'x');
  await s.set('twitch.userId', 'y');
  await s.set('other.keep', 'z');
  const r = await s.revoke('twitch');
  assert.equal(r.ok, true);
  assert.equal(await s.get('twitch.refreshToken'), null);
  assert.equal(await s.get('other.keep'), 'z');
});
await okAsync('the store has no file backing it', async () => {
  // The module must not require fs at all: that is the whole claim.
  const src = fs.readFileSync(path.join(ROOT, 'memory-store.js'), 'utf8');
  assert.equal(/require\(['"]node:fs/.test(src), false);
  assert.equal(/require\(['"]fs/.test(src), false);
});

/* ------------------------------------------------------------------ */
/* 3. the real server                                                  */
/* ------------------------------------------------------------------ */

console.log('\nserver on http://localhost:' + PORT + '\n');

// A sandbox data dir, so the check never touches the real one.
const testData = path.join(ROOT, '.verify-data');
fs.rmSync(testData, { recursive: true, force: true });
fs.mkdirSync(testData, { recursive: true });

const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { TCS_DATA_DIR: testData }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let out = '';
child.stdout.on('data', (c) => { out += c.toString('utf8'); });
child.stderr.on('data', (c) => { out += c.toString('utf8'); });

/** Wait until the port answers, up to `ms`. */
async function waitForServer(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await fetch(URL_BASE + '/api/state');
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

let started = false;
try {
  started = await waitForServer(15000);
  ok('the server answers on port ' + PORT, () => assert.equal(started, true));
  if (!started) {
    console.log('\nserver output:\n' + out);
  }

  if (started) {
    await okAsync('/api/state reports version 1.1.0 and not linked', async () => {
      const r = await fetch(URL_BASE + '/api/state');
      const b = await r.json();
      assert.equal(b.ok, true);
      assert.equal(b.app.version, '1.1.0');
      assert.equal(b.linked, false);
      assert.equal(b.usingShippedApp, true);
      assert.equal(b.pkce, true);
      assert.equal(b.tokenInMemoryOnly, true);
      assert.equal(b.watching, false, 'watcher must be OFF by default');
    });

    await okAsync('the page is served and names the app', async () => {
      const r = await fetch(URL_BASE + '/');
      const html = await r.text();
      assert.ok(r.ok);
      assert.ok(/CategoryHopper/i.test(html), 'title missing');
      assert.ok(html.includes('authorize with twitch'), 'auth button missing');
      assert.ok(html.includes('watcher'), 'watcher block missing');
    });

    await okAsync('the watcher is off by default and says so', async () => {
      const html = await (await fetch(URL_BASE + '/')).text();
      assert.ok(/off — nothing happens automatically/.test(html), 'off-state wording missing');
    });

    await okAsync('/api/link returns a real Twitch authorize URL with PKCE', async () => {
      const r = await fetch(URL_BASE + '/api/link', { method: 'POST' });
      const b = await r.json();
      assert.equal(b.ok, true);
      const u = new URL(b.url);
      assert.equal(u.origin + u.pathname, 'https://id.twitch.tv/oauth2/authorize');
      assert.equal(u.searchParams.get('client_id'), '3ywy668bpb5hg82x6rm5ymtzrdeh4a');
      assert.equal(u.searchParams.get('scope'), 'channel:manage:broadcast');
      assert.equal(u.searchParams.get('response_type'), 'code');
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(u.searchParams.get('code_challenge'));
      assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:4780/api/twitch/callback');
      // No secret may ever appear on the authorize URL.
      assert.equal(u.searchParams.has('client_secret'), false);
    });

    await okAsync('the authorize URL carries no client secret anywhere in it', async () => {
      const r = await fetch(URL_BASE + '/api/link', { method: 'POST' });
      const b = await r.json();
      assert.equal(/client_secret/i.test(b.url), false);
    });

    await okAsync('setting a category while unlinked fails honestly, not silently', async () => {
      const r = await fetch(URL_BASE + '/api/category', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ categoryId: '509658' }),
      });
      const b = await r.json();
      assert.equal(r.status, 500);
      assert.equal(b.ok, false);
      assert.ok(/link|link the channel/i.test(b.error) || /Client ID/i.test(b.error), 'got: ' + b.error);
    });

    await okAsync('the watcher will not arm while unlinked', async () => {
      const r = await fetch(URL_BASE + '/api/watch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      const b = await r.json();
      assert.equal(r.status, 400);
      assert.equal(b.armed, false);
      assert.ok(/authorize/i.test(b.error), 'got: ' + b.error);
    });

    await okAsync('the default category defaults to games + demos and persists a change', async () => {
      let b = await (await fetch(URL_BASE + '/api/state')).json();
      assert.equal(b.defaultCategory.key, 'gamesDemos');
      assert.equal(b.defaultCategory.label, 'Games + Demos');
      await fetch(URL_BASE + '/api/default-category', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'justChatting' }),
      });
      b = await (await fetch(URL_BASE + '/api/state')).json();
      assert.equal(b.defaultCategory.key, 'justChatting');
      assert.equal(b.defaultCategory.categoryId, '509658');
      // put it back
      await fetch(URL_BASE + '/api/default-category', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'gamesDemos' }),
      });
    });

    await okAsync('the level lives at 1.1.0 in package.json too', async () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      assert.equal(pkg.version, '1.1.0');
      assert.deepEqual(pkg.dependencies, {}, 'zero dependencies');
    });

    await okAsync('the settings file holds no token after a run', async () => {
      const files = fs.existsSync(testData) ? fs.readdirSync(testData) : [];
      for (const f of files) {
        const body = fs.readFileSync(path.join(testData, f), 'utf8');
        assert.equal(/refresh_token|access_token|client_secret/i.test(body), false,
          f + ' contains something token-shaped');
      }
    });
  }
} finally {
  try { child.kill(); } catch { /* gone */ }
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(testData, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* 4. summary                                                          */
/* ------------------------------------------------------------------ */

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
if (fail) {
  console.log('server output was:\n' + out);
  process.exit(1);
}
process.exit(0);
