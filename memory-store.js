'use strict';

/* =====================================================================
 * memory-store.js — the only place a Twitch token ever lives in this app
 * =====================================================================
 *
 * RNGesus keeps its refresh token in a DPAPI vault so a link survives a
 * restart. This app deliberately does the opposite: the whole point of the
 * standalone tool is that it holds nothing.
 *
 * Everything written here is a plain field in a JavaScript object on the
 * heap. There is no file, no registry key, no cookie and no localStorage on
 * the other side of it. When this process exits, the object goes with it and
 * the tokens are gone — there is nothing left on disk to read.
 *
 * Consequences, stated plainly so nobody is surprised later:
 *   - Closing the app signs you out. The next launch needs one "Authorize
 *     with Twitch" click and one approval on Twitch's own page.
 *   - A refresh token is held for the life of the process so a long stream
 *     does not need re-linking after the access token expires (about four
 *     hours). It is still memory only, and it is still dropped on exit.
 *
 * The interface is the vault's own (get / getMany / set / delete / revoke),
 * so twitch-auth.js is used byte for byte as RNGesus ships it: the module
 * takes an injected store and neither knows nor cares that this one is a
 * heap object instead of a sealed file.
 * ===================================================================== */

/**
 * Create the in-memory store twitch-auth.js expects.
 *
 * @returns {{
 *   get: (key: string) => Promise<any>,
 *   getMany: (keys: string[]) => Promise<Record<string, any>>,
 *   set: (key: string, value: any) => Promise<{ok: boolean}>,
 *   delete: (key: string) => Promise<{ok: boolean, existed: boolean}>,
 *   revoke: (group: string) => Promise<{ok: boolean, removed: string[]}>,
 *   fields: () => string[]
 * }}
 */
function createMemoryStore() {
  /** @type {Map<string, any>} */
  const fields = new Map();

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
    return { ok: true, key };
  }

  async function del(key) {
    const existed = fields.delete(key);
    return { ok: true, key, existed };
  }

  /**
   * Clear every field whose name starts with `<group>.`. twitch-auth.js calls
   * revoke('twitch') on unlink, and expects the client pair to go with it.
   */
  async function revoke(group) {
    const prefix = String(group) + '.';
    const removed = [];
    for (const key of [...fields.keys()]) {
      if (key.startsWith(prefix)) {
        fields.delete(key);
        removed.push(key);
      }
    }
    return { ok: true, service: group, removed };
  }

  /**
   * Which field NAMES are held. Never the values - this exists so the page can
   * say "linked" honestly without a value ever crossing the wire.
   */
  function list() {
    return [...fields.keys()];
  }

  return { get, getMany, set, delete: del, revoke, fields: list };
}

module.exports = { createMemoryStore };
