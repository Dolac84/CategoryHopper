'use strict';

/* =====================================================================
 * token-store.js — the encrypted link on this PC
 * =====================================================================
 *
 * v1.1.0 and earlier kept the Twitch link in memory only, so every restart
 * meant one more Authorize click. Dolac chose the alternative: stay signed in
 * across restarts, with the refresh token encrypted at rest and a Revoke
 * button that kills it both here and at Twitch.
 *
 * WHAT IS STORED
 *   data\twitch-link.enc — one AES-256-GCM ciphertext holding the fields
 *   twitch-auth.js asks a store for: the refresh token, the issued scopes, the
 *   login name, the user id, the link dates. Nothing else. No access token
 *   (that never leaves memory), no client secret (there is not one).
 *
 * HOW IT IS KEYED
 *   A 32-byte key from scrypt over a machine value (hostname, OS user, platform)
 *   plus a random per-install salt stored beside the ciphertext. Built-in
 *   crypto only; nothing to install, nothing to configure.
 *
 * WHAT HAPPENS WHEN IT CANNOT BE READ
 *   If the machine value changed, or the bytes were tampered with, or the file
 *   is truncated, decryption fails. Then this module fails CLOSED: it starts
 *   empty, marks itself `unreadable`, and the app asks for authorization again.
 *   It never crashes and never pretends the link survived.
 *
 * WHAT IS NEVER WRITTEN
 *   The key, the plaintext, and any token value in a log line. The one place a
 *   value is used is inside the decrypt call.
 *
 * The interface is the one twitch-auth.js already takes (get / getMany / set /
 * delete / revoke / fields), so that module stays as RNGesus ships it.
 * ===================================================================== */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE_VERSION = 1;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

/**
 * A stable value for this machine and this install. Deliberately not secret —
 * it only has to be hard for a *different* machine to reproduce, and a file
 * copied to another box must fail to decrypt there.
 * @returns {string}
 */
function machineValue() {
  let user = '';
  try { user = os.userInfo().username || ''; } catch { user = ''; }
  return [
    'categoryhopper-link',
    process.platform,
    process.arch,
    os.hostname() || '',
    user,
  ].join('|');
}

function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

/**
 * @param {object} [opts]
 * @param {string} [opts.filePath]      where the ciphertext lives
 * @param {() => string} [opts.machineSeed] override for tests only
 * @param {{log:(...a:any[])=>void}} [opts.logger] a logger that redacts; default: silent
 */
function createTokenStore(opts = {}) {
  const filePath = opts.filePath || path.join(__dirname, 'data', 'twitch-link.enc');
  const seed = typeof opts.machineSeed === 'function' ? opts.machineSeed : machineValue;
  const log = opts.logger && typeof opts.logger.log === 'function'
    ? opts.logger.log
    : () => {};

  /** @type {Map<string, any>} */
  const fields = new Map();
  let salt = null;
  /** @type {'empty'|'loaded'|'unreadable'} */
  let condition = 'empty';
  let writeQueue = Promise.resolve();

  function keyFor(useSalt) {
    return crypto.scryptSync(seed(), useSalt, KEY_BYTES);
  }

  /** Read and decrypt the file into `fields`. Never throws. */
  function load() {
    fields.clear();
    salt = null;
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      condition = err && err.code === 'ENOENT' ? 'empty' : 'unreadable';
      if (condition === 'unreadable') log('[link] the stored link could not be read; authorizing again is needed');
      return;
    }
    try {
      const doc = JSON.parse(raw);
      if (!doc || doc.v !== FILE_VERSION || !doc.salt || !doc.nonce || !doc.tag || !doc.data) {
        throw new Error('shape');
      }
      salt = unb64(doc.salt);
      const key = keyFor(salt);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(doc.nonce));
      decipher.setAuthTag(unb64(doc.tag));
      const plain = Buffer.concat([decipher.update(unb64(doc.data)), decipher.final()]).toString('utf8');
      const obj = JSON.parse(plain);
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) fields.set(k, v);
        condition = fields.size ? 'loaded' : 'empty';
      } else {
        condition = 'empty';
      }
    } catch {
      // A wrong machine value, a changed file, a truncated write: all the same
      // answer. Clear and ask the user again, rather than run half-linked.
      fields.clear();
      salt = null;
      condition = 'unreadable';
      log('[link] the stored link could not be decrypted on this machine; authorizing again is needed');
    }
  }

  /** Encrypt `fields` to the file. Serialised so two writes cannot interleave. */
  function persist() {
    writeQueue = writeQueue.then(() => {
      try {
        if (!fields.size) {
          try { fs.unlinkSync(filePath); } catch { /* already gone */ }
          condition = 'empty';
          return;
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        if (!salt) salt = crypto.randomBytes(SALT_BYTES);
        const key = keyFor(salt);
        const nonce = crypto.randomBytes(NONCE_BYTES);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
        const plain = Buffer.from(JSON.stringify(Object.fromEntries(fields)), 'utf8');
        const data = Buffer.concat([cipher.update(plain), cipher.final()]);
        const doc = {
          v: FILE_VERSION,
          at: new Date().toISOString(),
          salt: b64(salt),
          nonce: b64(nonce),
          tag: b64(cipher.getAuthTag()),
          data: b64(data),
        };
        const tmp = filePath + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, filePath);
        condition = 'loaded';
      } catch {
        // Writing failed (permissions, a full disk). The session still works in
        // memory; only the "stay signed in" part is lost.
        condition = 'unreadable';
        log('[link] the link could not be saved to disk; it will not survive a restart');
      }
    });
    return writeQueue;
  }

  load();

  async function get(key) {
    return fields.has(key) ? fields.get(key) : null;
  }

  async function getMany(keys) {
    const out = {};
    for (const key of Array.isArray(keys) ? keys : []) out[key] = await get(key);
    return out;
  }

  async function set(key, value) {
    if (typeof key !== 'string' || !key) return { ok: false, error: 'UNKNOWN_KEY' };
    fields.set(key, value);
    await persist();
    return { ok: true, key };
  }

  async function del(key) {
    const existed = fields.delete(key);
    if (existed) await persist();
    return { ok: true, key, existed };
  }

  /** twitch-auth.js calls revoke('twitch') on unlink: drop the whole group. */
  async function revoke(group) {
    const prefix = String(group) + '.';
    const removed = [];
    for (const key of [...fields.keys()]) {
      if (key.startsWith(prefix)) {
        fields.delete(key);
        removed.push(key);
      }
    }
    await persist();
    return { ok: true, service: group, removed };
  }

  function list() {
    return [...fields.keys()];
  }

  return {
    get,
    getMany,
    set,
    delete: del,
    revoke,
    fields: list,
    // ---- extras this app uses for the UI and the startup path ----
    filePath,
    /** 'empty' | 'loaded' | 'unreadable' */
    condition: () => condition,
    /** True when a persisted link exists in memory right now. */
    hasStoredLink: () => fields.has('twitch.refreshToken'),
    /** The whole store is dropped, for a revoke that must leave nothing behind. */
    async clearAll() {
      fields.clear();
      salt = null;
      await persist();
      condition = 'empty';
    },
  };
}

module.exports = { createTokenStore, machineValue };
