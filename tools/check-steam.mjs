'use strict';
/* tools/check-steam.mjs — one offline check: does the real Steam scan produce
 * a game list on this machine? No Twitch token, no network.
 *
 * Run: node tools/check-steam.mjs
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.CATEGORYHOPPER_PORT || 4780);
const BASE = `http://localhost:${PORT}`;

const testData = path.join(ROOT, '.steam-check-data');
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

async function state() {
  try {
    const r = await fetch(BASE + '/api/state');
    return await r.json();
  } catch { return null; }
}

(async () => {
  try {
    // wait for the port
    const until = Date.now() + 15000;
    let first = null;
    while (Date.now() < until) {
      first = await state();
      if (first && first.ok) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!first || !first.ok) {
      console.log('server never answered');
      console.log(out);
      process.exit(1);
    }

    console.log('steam root : ' + (first.steam ? first.steam.steamRoot : '(none)'));
    console.log('libraries  : ' + (first.steam ? first.steam.libraries : 0));

    // wait for the scan to finish (it runs off the request path)
    const scanUntil = Date.now() + 180000;
    let s = first;
    while (s && s.scanning && Date.now() < scanUntil) {
      await new Promise((r) => setTimeout(r, 1000));
      s = await state();
    }

    console.log('scanning   : ' + (s && s.scanning ? 'still running after 3 min' : 'finished'));
    console.log('indexError : ' + (s && s.indexError ? s.indexError : '(none)'));

    const games = (s && s.games) || [];
    console.log('games      : ' + games.length);
    console.log('');
    for (const g of games.slice(0, 12)) {
      console.log('  ' + g.game + '   [' + g.appid + ']  ->  '
        + (g.categoryId ? (g.categoryName || '?') + ' (' + g.categoryId + ')' : 'no category yet (needs a Twitch token)'));
    }
    if (games.length > 12) console.log('  ... and ' + (games.length - 12) + ' more');

    // The exe means the watcher has something to match a running process on.
    const withExe = games.filter((g) => g.exe).length;
    console.log('');
    console.log('games with an exe to watch: ' + withExe + ' of ' + games.length);
    process.exit(games.length && withExe ? 0 : 1);
  } finally {
    try { child.kill(); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(testData, { recursive: true, force: true });
  }
})();
