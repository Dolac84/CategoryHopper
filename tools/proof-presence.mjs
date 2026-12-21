'use strict';
/*
 * tools/proof-presence.mjs
 *
 * Proves the 2.1.1 backstop: a launcher-owned server stops itself when the
 * page that was showing it goes away. Three cases on test ports only:
 *
 *   A  real page in headless Edge: page opens the launcher-owned server, the
 *      Edge process is killed -> server exits within the grace period
 *   B  an open /api/presence stream keeps the server up; closing it lets the
 *      server exit
 *   C  a hand-run `node server.js` (no launcher) is never stopped by this
 *
 * Run: node tools/proof-presence.mjs
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXE = path.join(ROOT, 'dist', 'CategoryHopper.exe');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = Number(process.env.CATEGORYHOPPER_PROOF_PORT || 4796);
const GRACE_MS = 1500;
const WORK = path.join(path.dirname(ROOT), 'proof211', 'presence');

let pass = 0;
let fail = 0;
function ok(name) { pass++; console.log('  ok   ' + name); }
function bad(name, why) { fail++; console.log('  FAIL ' + name + ' -> ' + why); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}
async function portUp(port) {
  try { const r = await get(port, '/api/state'); return r.status === 200; } catch { return false; }
}
async function waitUp(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await portUp(port)) return true; await sleep(250); }
  return false;
}
async function waitDown(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (!(await portUp(port))) return true; await sleep(250); }
  return false;
}
function alive(proc) { return proc.exitCode === null && !proc.killed; }
function openPresence(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/presence' }, (res) => {
      if (res.statusCode !== 200) { reject(new Error('status ' + res.statusCode)); return; }
      resolve({ req, res });
    });
    req.on('error', reject);
  });
}
function killTree(proc) {
  return new Promise((resolve) => {
    if (!alive(proc)) { resolve(); return; }
    proc.once('exit', () => resolve());
    try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { resolve(); }
    setTimeout(resolve, 3000);
  });
}

function freshDir(name) {
  const d = path.join(WORK, name);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function main() {
  if (!fs.existsSync(EXE)) { console.log('missing exe: ' + EXE); process.exit(1); }
  fs.mkdirSync(WORK, { recursive: true });

  /* ---- A: real page in headless Edge -------------------------------- */
  {
    const dir = freshDir('edge-page');
    const exeCopy = path.join(dir, 'CategoryHopper.exe');
    fs.copyFileSync(EXE, exeCopy);
    const port = BASE;
    const server = spawn(exeCopy, ['--no-open'], {
      cwd: dir,
      env: { ...process.env, CATEGORYHOPPER_PORT: String(port), TCS_DATA_DIR: path.join(dir, 'data'), CATEGORYHOPPER_UI_GONE_MS: String(GRACE_MS) },
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      if (!(await waitUp(port, 40000))) { bad('A boot', 'no /api/state'); return; }
      const browser = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--user-data-dir=' + path.join(dir, 'edge-profile'), '--remote-debugging-port=0', 'http://127.0.0.1:' + port + '/'],
        { stdio: 'ignore', windowsHide: true });
      await sleep(4000);
      if (!alive(browser)) { bad('A page', 'headless Edge exited before it could hold the page'); await killTree(server); return; }
      if (!(await portUp(port))) { bad('A stay', 'server stopped while the page was still open'); await killTree(browser); await killTree(server); return; }
      await killTree(browser);
      const gone = await waitDown(port, GRACE_MS + 6000);
      await sleep(500);
      if (!gone) { bad('A close', 'server still answering after the page went away'); await killTree(server); return; }
      if (alive(server)) { bad('A exit', 'server process still alive'); await killTree(server); return; }
      ok('A: page in headless Edge held the server up; killing the page ended the server');
    } finally {
      await killTree(server);
    }
  }

  /* ---- B: an open /api/presence stream ------------------------------- */
  {
    const dir = freshDir('stream');
    const exeCopy = path.join(dir, 'CategoryHopper.exe');
    fs.copyFileSync(EXE, exeCopy);
    const port = BASE + 1;
    const server = spawn(exeCopy, ['--no-open'], {
      cwd: dir,
      env: { ...process.env, CATEGORYHOPPER_PORT: String(port), TCS_DATA_DIR: path.join(dir, 'data'), CATEGORYHOPPER_UI_GONE_MS: String(GRACE_MS) },
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      if (!(await waitUp(port, 40000))) { bad('B boot', 'no /api/state'); return; }
      const s = await openPresence(port);
      await sleep(GRACE_MS + 2500);
      if (!(await portUp(port))) { bad('B hold', 'server stopped while the presence stream was open'); s.req.destroy(); return; }
      s.req.destroy();
      const gone = await waitDown(port, GRACE_MS + 6000);
      await sleep(400);
      if (!gone || alive(server)) { bad('B close', 'server did not stop after the stream closed'); await killTree(server); return; }
      ok('B: open presence stream held the server; closing it stopped the server');
    } finally {
      await killTree(server);
    }
  }

  /* ---- C: hand-run node server.js is untouched ------------------------ */
  {
    const dir = freshDir('handrun');
    const port = BASE + 2;
    const server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, CATEGORYHOPPER_PORT: String(port), TCS_DATA_DIR: path.join(dir, 'data'), CATEGORYHOPPER_UI_GONE_MS: String(GRACE_MS), CATEGORYHOPPER_LAUNCHER: '' },
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      if (!(await waitUp(port, 20000))) { bad('C boot', 'no /api/state'); return; }
      const s = await openPresence(port);
      s.req.destroy();
      await sleep(GRACE_MS + 2500);
      if (!(await portUp(port))) { bad('C untouched', 'hand-run server stopped when its presence stream closed'); return; }
      ok('C: a hand-run server (no launcher) is not stopped by the presence watchdog');
    } finally {
      await killTree(server);
    }
  }

  await sleep(300);
  console.log('\n' + pass + '/' + (pass + fail) + ' presence checks passed');
  process.exitCode = fail ? 1 : 0;
}

main().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
