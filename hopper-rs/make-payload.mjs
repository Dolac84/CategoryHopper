'use strict';
/*
 * make-payload.mjs - pack the CategoryHopper app into the blob the Rust
 * launcher embeds.
 *
 * The launcher (CategoryHopper.exe) is one file: it carries a compressed
 * node.exe and this payload. On first run it unpacks both next to itself
 * (runtime\node.exe and runtime\app\*) and then runs the app exactly as
 * `node server.js` always did.
 *
 * Run from the repo root or from hopper-rs:
 *
 *   node hopper-rs/make-payload.mjs
 *
 * It writes:
 *   hopper-rs/payload.bin   the app files, one blob
 *
 * Format (little-endian, no compression - the payload is ~150 KB and the
 * installer compresses it anyway):
 *
 *   "CHP1"            4 bytes  magic
 *   u32               number of entries
 *   per entry:
 *     u16             path length in bytes
 *     bytes           path, UTF-8, forward slashes, relative to the app root
 *     u32             file length in bytes
 *     bytes           file contents
 *
 * Only files node actually needs at runtime are packed: the server modules,
 * the page, the PWA shell and its icons. Tests, tools, the README and the
 * license are not part of the running app and are not shipped in the exe.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

// Everything the running app reads. Order does not matter; the launcher makes
// directories as it writes.
const FILES = [
  // The version the app reports on disk. The updater reads it back after an
  // update to tell "the tree was actually replaced" from "the installer exited
  // 0 and wrote nothing"; without it the bundled tree had no version file.
  'package.json',
  'server.js',
  'logger.js',
  'obs-client.js',
  'obs-follow.js',
  'startup.js',
  'name-match.js',
  'resolve-plan.js',
  'steam-art.js',
  'steam-library.js',
  'token-store.js',
  'twitch-auth.js',
  'twitch-category-map.js',
  'twitch-helix.js',
  'watcher.js',
  'update-check.js',
  'updater.js',
  'updater-run.js',
  'public/index.html',
  'public/app.js',
  'public/styles.css',
  'public/sw.js',
  'public/manifest.webmanifest',
  'public/offline.html',
  'public/icons/icon.ico',
  'public/icons/icon-48.png',
  'public/icons/icon-192.png',
  'public/icons/icon-512.png',
  'public/icons/maskable-192.png',
  'public/icons/maskable-512.png',
  'public/icons/mark.svg',
];

const chunks = [];
let count = 0;
let total = 0;

const head = Buffer.alloc(8);
head.write('CHP1', 0, 'ascii');

const body = [];

for (const rel of FILES) {
  const abs = path.join(ROOT, rel);
  const data = fs.readFileSync(abs);
  const name = Buffer.from(rel.replace(/\\/g, '/'), 'utf8');
  const rec = Buffer.alloc(2 + name.length + 4);
  rec.writeUInt16LE(name.length, 0);
  name.copy(rec, 2);
  rec.writeUInt32LE(data.length, 2 + name.length);
  body.push(rec, data);
  count += 1;
  total += data.length;
}

head.writeUInt32LE(count, 4);
chunks.push(head, ...body);

const out = path.join(HERE, 'payload.bin');
fs.writeFileSync(out, Buffer.concat(chunks));

console.log('packed ' + count + ' files, ' + total + ' bytes of app data');
console.log('written: ' + out);
