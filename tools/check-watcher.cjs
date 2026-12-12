'use strict';
/* tools/check-watcher.mjs — proves the watcher's decision path with fakes.
 *
 * No Twitch, no token, no network. It builds the real Steam index from this
 * machine, then feeds watcher.js a fake process table and a fake sendCategory
 * and checks what it decides. That is the part a real game launch exercises,
 * minus the actual PATCH to Twitch, which needs the user's own approval on
 * Twitch's page and therefore cannot be automated here.
 *
 * Run: node tools/check-watcher.mjs
 */

const path = require('node:path');
const fs = require('node:fs/promises');

const ROOT = path.dirname(__dirname);
const steamLibrary = require(path.join(ROOT, 'steam-library.js'));
const watcherModule = require(path.join(ROOT, 'watcher.js'));
const categoryMap = require(path.join(ROOT, 'twitch-category-map.js'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (err) {
    fail++;
    console.log('  FAIL ' + name + '  -> ' + (err && err.message ? err.message : err));
  }
}
const assert = require('node:assert');

(async () => {
  const dataDir = path.join(ROOT, '.watcher-check-data');
  await fs.rm(dataDir, { recursive: true, force: true });
  await fs.mkdir(dataDir, { recursive: true });

  console.log('\nbuilding the steam index (real files, read-only)\n');
  const index = await steamLibrary.loadIndex({ dataDir });
  const rows = index.entries.filter((e) => e && e.source === 'auto');
  console.log('  ' + rows.length + ' installed games indexed\n');

  // Give every row a category id, as a resolve would, so the watcher has
  // something to send. Ids are fake on purpose: nothing here talks to Twitch.
  for (const row of rows) {
    if (!row.categoryId) row.categoryId = '1000' + (row.appid % 900);
    row.name = row.name || row.exe;
  }
  const mapping = steamLibrary.buildMapping({ auto: rows });

  console.log('watcher decisions\n');

  // ---- a known game running -------------------------------------
  const sample = rows.find((r) => r.exe && r.name && r.name.length > 2);
  check('a known game running is sent after the settle window', () => {
    const d = watcherModule.decide({
      event: 'poll',
      running: [{ ...sample, exe: sample.exe, age: 9000 }],
      currentCategory: null,
      defaultCategory: 'gamesDemos',
      now: 100000,
    });
    assert.equal(d.action, 'send');
    assert.equal(String(d.categoryId), String(sample.categoryId));
  });

  check('the same game inside the settle window is not sent yet', () => {
    const d = watcherModule.decide({
      event: 'poll',
      running: [{ ...sample, exe: sample.exe, age: 3000 }],
      currentCategory: null,
      defaultCategory: 'gamesDemos',
      now: 100000,
    });
    assert.equal(d.action, 'none');
    assert.ok(/settling/.test(d.reason));
  });

  check('already on that category means no call at all', () => {
    const d = watcherModule.decide({
      event: 'poll',
      running: [{ ...sample, exe: sample.exe, age: 9000 }],
      currentCategory: String(sample.categoryId),
      defaultCategory: 'gamesDemos',
      now: 100000,
    });
    assert.equal(d.action, 'none');
    assert.ok(/equals current/.test(d.reason));
  });

  check('a game exit inside the grace window holds the default', () => {
    const d = watcherModule.decide({
      event: 'game-exit',
      running: [],
      currentCategory: '999',
      defaultCategory: 'justChatting',
      exitAgeMs: 1000,
      now: 100000,
    });
    assert.equal(d.action, 'none');
    assert.ok(/grace/.test(d.reason));
  });

  check('a real exit sends the chosen default', () => {
    const d = watcherModule.decide({
      event: 'game-exit',
      running: [],
      currentCategory: '999',
      defaultCategory: 'justChatting',
      exitAgeMs: 30000,
      now: 100000,
    });
    assert.equal(d.action, 'send');
    assert.equal(d.categoryId, watcherModule.FALLBACKS.justChatting.categoryId);
  });

  check('an unknown exe changes nothing on the channel', () => {
    const d = watcherModule.decide({
      event: 'unknown-launch',
      running: ['somenonexistentgame.exe'],
      currentCategory: '509658',
      defaultCategory: 'gamesDemos',
      now: 100000,
    });
    assert.equal(d.action, 'none');
  });

  // ---- the loop, with a fake process table ----------------------
  await new Promise((resolve) => {
    let sent = [];
    const w = watcherModule.createWatcher({
      index: mapping,
      listProcesses: async () => [sample.exe.toLowerCase()],
      sendCategory: async (id, meta) => { sent.push({ id: String(id), meta }); return { name: 'Fake Category' }; },
      getCurrentCategory: async () => '1', // something else, so a send is due
      getDefaultCategory: () => 'gamesDemos',
      now: () => Date.now(),
      log: () => {},
    });
    // Drive two ticks by hand: the settle window needs the exe seen twice,
    // 9 s apart, with a clock we control.
    let clock = 1000;
    const w2 = watcherModule.createWatcher({
      index: mapping,
      listProcesses: async () => [sample.exe.toLowerCase()],
      sendCategory: async (id, meta) => { sent.push({ id: String(id), meta }); return { name: 'Fake Category' }; },
      getCurrentCategory: async () => '1',
      getDefaultCategory: () => 'gamesDemos',
      now: () => clock,
      log: () => {},
    });
    (async () => {
      await w2.tick('poll');       // first sighting, age 0
      clock += 9000;               // still running, now past the 8 s settle
      await w2.tick('poll');
      check('the loop sends the running game\'s category once settled', () => {
        assert.equal(sent.length, 1, 'expected exactly one send, got ' + sent.length);
        assert.equal(sent[0].id, String(sample.categoryId));
        assert.ok(/known game running/.test(sent[0].meta.reason));
      });
      check('a third tick does not re-send inside the debounce', () => {
        clock += 5000;
        return w2.tick('poll');
      });
      await new Promise((r) => setTimeout(r, 50));
      check('still exactly one send after the extra tick', () => {
        assert.equal(sent.length, 1, 'got ' + sent.length);
      });
      void w;
      resolve();
    })().catch((e) => { fail++; console.log('  FAIL loop -> ' + e.message); resolve(); });
  });

  await fs.rm(dataDir, { recursive: true, force: true });

  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  process.exit(fail ? 1 : 0);
})();
