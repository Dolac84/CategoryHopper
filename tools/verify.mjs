'use strict';
/* tools/verify.mjs — proves the app boots and its logic works, with NO network.
 *
 * Three things are checked, in this order:
 *
 *   1. the ported matching logic, called directly, against the exact cases the
 *      port exists to get right
 *   2. the real server, started as a child process, answering /api/state and
 *      serving the page
 *   3. the link store: the refresh token is encrypted at rest, the plaintext
 *      never reaches the file, and a wrong machine or a corrupt file fails
 *      closed instead of crashing
 *
 * Twitch is never contacted. No real credential is used and none is printed.
 *
 * Run: node tools/verify.mjs
 */

import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.CATEGORYHOPPER_PORT || 4780);
const URL_BASE = `http://localhost:${PORT}`;
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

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
/* 2. the encrypted link store                                         */
/* ------------------------------------------------------------------ */

const storeMod = await import(pathToFileURL(path.join(ROOT, 'token-store.js')).href).then((m) => m.default || m);

console.log('\nencrypted link store (1.2.0)\n');

const storeDir = fs.mkdtempSync(path.join(ROOT, '.verify-store-'));

await okAsync('a field written is a field read', async () => {
  const s = storeMod.createTokenStore({ filePath: path.join(storeDir, 'basic.enc'), machineSeed: () => 'seed-a' });
  await s.set('twitch.refreshToken', 'abcdef123456');
  assert.equal(await s.get('twitch.refreshToken'), 'abcdef123456');
});
await okAsync('revoke("twitch") clears the whole group', async () => {
  const s = storeMod.createTokenStore({ filePath: path.join(storeDir, 'group.enc'), machineSeed: () => 'seed-a' });
  await s.set('twitch.refreshToken', 'x');
  await s.set('twitch.userId', 'y');
  await s.set('other.keep', 'z');
  const r = await s.revoke('twitch');
  assert.equal(r.ok, true);
  assert.equal(await s.get('twitch.refreshToken'), null);
  assert.equal(await s.get('other.keep'), 'z');
});
await okAsync('the file on disk is ciphertext, not the token', async () => {
  const f = path.join(storeDir, 'plain-check.enc');
  const s = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-a' });
  await s.set('twitch.refreshToken', 'PLAINTEXT-TOKEN-MARKER-1234567890');
  const bytes = fs.readFileSync(f);
  assert.equal(bytes.includes(Buffer.from('PLAINTEXT-TOKEN-MARKER')), false, 'the token is readable on disk');
  const doc = JSON.parse(bytes.toString('utf8'));
  assert.ok(doc.salt && doc.nonce && doc.tag && doc.data, 'the file is not the expected envelope');
});
await okAsync('a new process reloads it with the same machine value', async () => {
  const f = path.join(storeDir, 'reload.enc');
  const a = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-a' });
  await a.set('twitch.refreshToken', 'persisted-token');
  const b = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-a' });
  assert.equal(b.condition(), 'loaded');
  assert.equal(await b.get('twitch.refreshToken'), 'persisted-token');
});
await okAsync('a different machine value fails closed, and does not crash', async () => {
  const f = path.join(storeDir, 'other-machine.enc');
  const a = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-a' });
  await a.set('twitch.refreshToken', 'persisted-token');
  const b = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-b' });
  assert.equal(b.condition(), 'unreadable');
  assert.equal(await b.get('twitch.refreshToken'), null);
  assert.equal(b.hasStoredLink(), false);
});
await okAsync('a corrupt file fails closed, and does not crash', async () => {
  const f = path.join(storeDir, 'corrupt.enc');
  fs.writeFileSync(f, '{"v":1,"salt":"AAAA","nonce":"AAAA","tag":"AAAA","data":"AAAA"}');
  const s = storeMod.createTokenStore({ filePath: f, machineSeed: () => 'seed-a' });
  assert.equal(s.condition(), 'unreadable');
  assert.equal(await s.get('twitch.refreshToken'), null);
});
await okAsync('no stored link means nothing to restore, and no error', async () => {
  const s = storeMod.createTokenStore({ filePath: path.join(storeDir, 'absent.enc'), machineSeed: () => 'seed-a' });
  assert.equal(s.condition(), 'empty');
  assert.equal(s.hasStoredLink(), false);
});
fs.rmSync(storeDir, { recursive: true, force: true });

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
    await okAsync(`/api/state reports version ${VERSION} and not linked`, async () => {
      const r = await fetch(URL_BASE + '/api/state');
      const b = await r.json();
      assert.equal(b.ok, true);
      assert.equal(b.app.version, VERSION);
      assert.equal(b.linked, false);
      assert.equal(b.usingShippedApp, true);
      assert.equal(b.pkce, true);
      assert.equal(b.tokenInMemoryOnly, false, 'the link persists, encrypted');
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

    await okAsync('/api/state reports the 2.4.0 window and OBS settings (and never a password)', async () => {
      const b = await (await fetch(URL_BASE + '/api/state')).json();
      assert.equal(b.window.minimizeOnClose, false);
      assert.equal(b.window.launchAtStartup, false);
      assert.equal(typeof b.window.startupAvailable, 'boolean');
      assert.equal(b.obs.follow, false);
      assert.equal(b.obs.host, '127.0.0.1');
      assert.equal(b.obs.port, 4455);
      assert.equal(b.obs.hasPassword, false);
      assert.equal(b.obs.connection, 'off');
      assert.equal(b.obs.live, null);
      assert.equal('password' in b.obs, false);
      assert.ok(/OBS follow is off/.test(b.obs.status), b.obs.status);
    });

    await okAsync('the page carries the 2.4.0 controls and the script talks to their routes', async () => {
      const html = await (await fetch(URL_BASE + '/')).text();
      for (const id of ['startupToggle', 'minimizeToggle', 'obsFollowToggle', 'obsHost', 'obsPort', 'obsPassword', 'obsSave', 'obsStatus', 'watchObs', 'quitBtn']) {
        assert.ok(html.includes('id="' + id + '"'), 'index.html is missing #' + id);
      }
      assert.ok(/launch at windows startup/i.test(html), 'startup label missing');
      assert.ok(/minimize on close/i.test(html), 'minimize-on-close label missing');
      assert.ok(/follow OBS live state|obs live state/i.test(html), 'OBS group missing');
      const js = await (await fetch(URL_BASE + '/app.js')).text();
      assert.ok(js.includes('/api/window-settings'), 'app.js never calls /api/window-settings');
      assert.ok(js.includes('/api/obs'), 'app.js never calls /api/obs');
      assert.ok(js.includes('/api/quit'), 'app.js never calls /api/quit');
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

    await okAsync(`the level lives at ${VERSION} in package.json too`, async () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      assert.equal(pkg.version, VERSION);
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

  await okAsync('/api/console returns the ring, startup lines included', async () => {
    const r = await fetch(URL_BASE + '/api/console');
    const b = await r.json();
    assert.equal(b.ok, true);
    assert.equal(b.cap, 500);
    assert.ok(Array.isArray(b.lines));
    assert.ok(b.lines.some((l) => l.text.includes(VERSION)), 'the startup version line is missing');
    assert.ok(b.lines.some((l) => /listen|localhost/i.test(l.text)), 'the startup listen line is missing');
    const asText = JSON.stringify(b);
    assert.equal(/refresh_token=|access_token=|Bearer [A-Za-z0-9]{10,}/.test(asText), false, 'something token-shaped is in the console');
  });

  await okAsync('/api/console/stream is a real event stream', async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(URL_BASE + '/api/console/stream', { signal: ctrl.signal });
      assert.equal(res.status, 200);
      assert.ok(/text\/event-stream/.test(res.headers.get('content-type') || ''));
      assert.ok(/no-store/.test(res.headers.get('cache-control') || ''));
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  });

  await okAsync('manifest stands alone and every declared icon loads', async () => {
    const r = await fetch(URL_BASE + '/manifest.webmanifest');
    assert.equal(r.status, 200);
    assert.ok(/manifest\+json|application\/json/.test(r.headers.get('content-type') || ''));
    const m = await r.json();
    assert.equal(m.display, 'standalone');
    assert.equal(m.start_url, '/');
    assert.ok(Array.isArray(m.icons) && m.icons.length >= 4);
    assert.ok(m.icons.some((i) => String(i.purpose || '').includes('maskable')), 'no maskable icon');
    for (const icon of m.icons) {
      const res = await fetch(URL_BASE + icon.src);
      assert.equal(res.status, 200, icon.src + ' did not load');
      assert.ok(/image\/png/.test(res.headers.get('content-type') || ''), icon.src + ' is not a png');
    }
  });

  await okAsync('the header logo is served and every icon ships inside the exe payload', async () => {
    const r = await fetch(URL_BASE + '/icons/mark.svg');
    assert.equal(r.status, 200, 'mark.svg did not load');
    assert.ok(/image\/svg\+xml/.test(r.headers.get('content-type') || ''), 'mark.svg is not served as image/svg+xml');
    const svg = await r.text();
    assert.ok(/viewBox="0 0 256 256"/.test(svg), 'mark.svg is not a square 256 viewBox');
    assert.equal(svg.includes('#9146FF'), true, 'mark.svg has no Twitch Violet accent');
    assert.equal(svg.includes('#EBE8E2'), true, 'mark.svg has no cream rabbit fill');
    assert.equal(svg.includes('#FEFEFE'), true, 'mark.svg has no white outer keyline');
    assert.equal(/<image|href="http/.test(svg), false, 'mark.svg pulls in an external image');
    // The rabbit is one traced silhouette path, used once for the white
    // die-cut keyline and once for the cream fill + black outline, drawn from a
    // reference GIF frame (not a hand-written wedge).
    const sil = (svg.match(/<path d="(M[^"]+Z)" fill="#EBE8E2"/) || [])[1];
    assert.ok(sil && sil.length > 800, 'mark.svg has no traced rabbit silhouette path');
    assert.equal(svg.split('d="' + sil + '"').length - 1, 2,
      'the white keyline and the cream/ink rabbit must be the same silhouette path');
    assert.ok((sil.match(/C/g) || []).length >= 40, 'the silhouette is not a smooth traced outline');
    assert.ok(/stroke="#9146FF"/.test(svg), 'mark.svg has no Twitch Violet headset');
    // Headset layering: the headband is drawn after the rabbit silhouette (so
    // it crosses the ears) but clipped to the outside of the head and followed
    // by an opaque head fill + ink outline and the face strokes, so the band
    // goes behind the face instead of over the left eye.
    const iBand = svg.indexOf('id="headband"');
    const iHead = svg.indexOf('id="mascot-head"');
    assert.ok(iBand > 0 && iHead > 0, 'mark.svg has no headband or head-fill layer');
    assert.ok(iBand < iHead, 'the headband must be drawn before the head fill so the face covers it');
    assert.ok(svg.includes('clip-path="url(#behind-head)"'), 'the headband is not clipped at the head edge');
    const headD = (svg.match(/<path d="(M[^"]+)" fill="#EBE8E2" stroke="#000000" stroke-width="4\.7"[^>]*id="mascot-head"\/>/) || [])[1];
    assert.ok(headD && headD.length > 800, 'mark.svg has no opaque head-only fill path');
    const clipLine = svg.match(/<clipPath id="behind-head">\s*<path d="([^"]+)" clip-rule="evenodd"\/>/);
    assert.ok(clipLine && clipLine[1] === 'M0 0H256V256H0Z ' + headD,
      'the headband clip is not the area outside the head-only path');
    const iFace = svg.indexOf('d="M62.4 164.9');
    assert.ok(iFace > iHead, 'the face strokes must be drawn on top of the head fill');
    assert.ok(svg.indexOf('stroke="#9146FF"') > iBand, 'the Twitch Violet band must sit inside the clipped headband group');
    const icon = fs.readFileSync(path.join(ROOT, 'assets', 'CategoryHopper-icon.svg'), 'utf8');
    assert.ok(icon.includes('d="' + sil + '"'), 'the app icon does not embed the traced silhouette from mark.svg');
    assert.ok(/<rect[^>]*rx="205"[^>]*fill="#9146FF"/.test(icon), 'the app icon has no Twitch Violet rounded tile');
    const iIconBand = icon.indexOf('id="headband"');
    const iIconHead = icon.indexOf('id="mascot-head"');
    assert.ok(iIconBand > 0 && iIconHead > iIconBand && icon.includes('clip-path="url(#behind-head)"'),
      'the app icon does not carry the same headband-behind-head layer order');
    const missingOld = await fetch(URL_BASE + '/icons/mark-white.png');
    assert.equal(missingOld.status, 404, 'the old mark-white.png is still being served');
    // The exe carries its own copy of the app: a file the page asks for but
    // make-payload.mjs does not list would 404 only in the installed app.
    const payloadSrc = fs.readFileSync(path.join(ROOT, 'hopper-rs', 'make-payload.mjs'), 'utf8');
    const listed = [...payloadSrc.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    for (const f of fs.readdirSync(path.join(ROOT, 'public', 'icons'))) {
      assert.ok(listed.includes('public/icons/' + f), 'public/icons/' + f + ' is not in the payload list');
    }
  });

  await okAsync('the service worker is served as javascript from the scope root', async () => {
    const r = await fetch(URL_BASE + '/sw.js');
    assert.equal(r.status, 200);
    assert.ok(/javascript/.test(r.headers.get('content-type') || ''));
    const js = await r.text();
    assert.ok(/categoryhopper-shell-/.test(js), 'the cache is not versioned');
    assert.ok(/url\.pathname\.startsWith\('\/api\/'\)/.test(js), 'the worker does not skip the API');
  });

  await okAsync('page and worker are stamped with this exact version so an update never serves the old shell', async () => {
    const html = await (await fetch(URL_BASE + '/')).text();
    assert.ok(html.includes('/app.js?v=' + VERSION), 'index.html does not version app.js');
    assert.ok(html.includes('/styles.css?v=' + VERSION), 'index.html does not version styles.css');
    const js = await (await fetch(URL_BASE + '/sw.js')).text();
    assert.ok(js.includes("const VERSION = 'v" + VERSION + "'"), 'sw.js cache version is not v' + VERSION);
    assert.ok(js.includes("'/app.js?v=' + ASSET_VERSION"), 'sw.js does not cache the versioned app.js');
    assert.ok(js.includes("'/styles.css?v=' + ASSET_VERSION"), 'sw.js does not cache the versioned styles.css');
    assert.ok(/fetch\(req, \{ cache: 'no-store' \}\)/.test(js), 'sw.js is not network-first no-store');
  });

  await okAsync('the page asks for the manifest and the icon set', async () => {
    const html = await (await fetch(URL_BASE + '/')).text();
    assert.ok(/rel="manifest"/.test(html), 'no manifest link');
    assert.ok(/\/icons\/icon-192\.png/.test(html), 'no icon link');
    assert.ok(/id="consoleOut"/.test(html), 'no console tab');
    assert.ok(/id="accent"/.test(html), 'no accent picker');
    assert.ok(/id="revokeBtn"/.test(html), 'no revoke control');
  });

  await okAsync('/api/state carries a Steam art address per game', async () => {
    const b = await (await fetch(URL_BASE + '/api/state')).json();
    const games = b.games || [];
    if (!games.length) {
      console.log('       (no steam library on this machine; art addresses not exercised)');
      return;
    }
    const withArt = games.filter((g) => g.art);
    assert.ok(withArt.length > 0, 'no game carried an art address');
    for (const g of withArt.slice(0, 20)) {
      // Either the portrait the page can compute, or an address the server
      // already worked out (a hashed header is the common alternative).
      assert.ok(/steamstatic\.com/.test(g.art), g.art);
      assert.ok(/\/apps\/\d+\//.test(g.art), g.art);
      assert.ok(g.artFallback.endsWith('/store_item_assets/steam/apps/' + g.appid + '/header.jpg'), g.artFallback);
    }
  });
  }
} finally {
  try { child.kill(); } catch { /* gone */ }
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(testData, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* 3b. console ring, PWA shell, and art addresses                      */
/* ------------------------------------------------------------------ */

const logMod = await import(pathToFileURL(path.join(ROOT, 'logger.js')).href).then((m) => m.default || m);
const artMod = await import(pathToFileURL(path.join(ROOT, 'steam-art.js')).href).then((m) => m.default || m);

console.log('\nconsole ring and redaction\n');

ok('the ring keeps only its cap', () => {
  const ring = logMod.createLogger({ cap: 5 });
  for (let i = 0; i < 20; i++) ring.log('line ' + i);
  assert.equal(ring.lines().length, 5);
  assert.equal(ring.lines()[4].text, 'line 19');
  assert.equal(ring.total(), 20);
});
ok('a bearer token is redacted before it reaches the page', () => {
  const ring = logMod.createLogger({ cap: 5 });
  const e = ring.log('calling with Bearer abcdefghijklmnopqrstuvwxyz012345');
  assert.equal(/abcdefghijklmnopqrstuvwxyz/.test(e.text), false, e.text);
  assert.ok(/\[redacted\]/.test(e.text), e.text);
});
ok('a token-shaped key=value pair is redacted', () => {
  const ring = logMod.createLogger({ cap: 5 });
  const e = ring.log('refresh_token=AbCdEf1234567890&access_token=ZzYy998877');
  assert.equal(/AbCdEf1234567890/.test(e.text), false, e.text);
  assert.equal(/ZzYy998877/.test(e.text), false, e.text);
});
ok('2.4.0: an OBS password (key=value or JSON) is redacted too', () => {
  const ring = logMod.createLogger({ cap: 5 });
  const a = ring.log('obs_password=SuperSecret123&password: hunter2xyz');
  assert.equal(/SuperSecret123/.test(a.text), false, a.text);
  assert.equal(/hunter2xyz/.test(a.text), false, a.text);
  const b = ring.log('{"password":"anotherSecret99"}');
  assert.equal(/anotherSecret99/.test(b.text), false, b.text);
  // A plain sentence that merely uses the word is left alone.
  const c = ring.log('OBS requires a password (Tools -> WebSocket Server Settings)');
  assert.equal(c.text, 'OBS requires a password (Tools -> WebSocket Server Settings)');
});

console.log('\nsteam art addresses\n');

ok('the address is arithmetic from the appid', () => {
  const a = artMod.artFor('730');
  assert.equal(a.portrait, 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/730/library_600x900.jpg');
  assert.equal(a.header, 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/730/header.jpg');
});
ok('a non-numeric appid is not addressable', () => {
  assert.equal(artMod.artFor('abc').portrait, null);
  assert.equal(artMod.artFor('../../etc').portrait, null);
  assert.equal(artMod.artFor(null).portrait, null);
});
ok('only a Steam address is accepted back from a lookup', () => {
  assert.equal(artMod.isSteamArt('https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1/x.jpg'), true);
  assert.equal(artMod.isSteamArt('https://evil.example/x.jpg'), false);
  assert.equal(artMod.isSteamArt('javascript:alert(1)'), false);
  assert.equal(artMod.isSteamArt(null), false);
});
await okAsync('the resolver walks portrait, then header, then the hashed address', async () => {
  const asked = [];
  const HASHED = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/42/abc/header.jpg';
  const stub = (url, init) => {
    const u = String(url);
    asked.push(u + ' ' + ((init && init.method) || 'GET'));
    if (u.includes('appdetails')) {
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => ({ 42: { success: true, data: { header_image: HASHED } } }),
      });
    }
    // The only address that loads is the hashed one: that is the real shape of
    // a newer Steam title, and the reason this tier exists.
    return Promise.resolve({ ok: u === HASHED, status: u === HASHED ? 200 : 404 });
  };
  const r = artMod.createArtResolver({ fetchImpl: stub, gapMs: 0 });
  const got = await r.resolve('42');
  assert.deepEqual(got, { url: HASHED, tier: 'hashed' });
  assert.ok(asked.some((a) => a.includes('appdetails')), 'Steam store was never asked');
  // the second ask is remembered, not looked up again
  const before = asked.length;
  const again = await r.resolve('42');
  assert.deepEqual(again, got);
  assert.equal(asked.length, before, 'an answer was looked up twice');
});
await okAsync('an answer naming a non-Steam host is refused', async () => {
  const stub = (url) => {
    const u = String(url);
    if (u.includes('appdetails')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ 42: { success: true, data: { header_image: 'https://evil.example/a.jpg' } } }) });
    }
    return Promise.resolve({ ok: false, status: 404 });
  };
  const r = artMod.createArtResolver({ fetchImpl: stub, gapMs: 0 });
  const got = await r.resolve('42');
  assert.equal(got.url, null);
  assert.equal(got.tier, 'none');
});

/* ------------------------------------------------------------------ */
/* 4. summary                                                          */
/* ------------------------------------------------------------------ */

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
if (fail) {
  console.log('server output was:\n' + out);
  process.exit(1);
}
process.exit(0);
