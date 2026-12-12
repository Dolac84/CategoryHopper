'use strict';

/* =====================================================================
 * resolve-plan.js — which games to ask Twitch about, and what to ask
 * =====================================================================
 *
 * server.js owns the requests; this file owns the DECISION, so the decision can
 * be tested without a network and without a token. Three questions, all pure:
 *
 *   planCandidates()  which installed games still need asking, and under which
 *                     names. A game gets at most two: the name Steam spells,
 *                     then — only if stripping changed it — the stripped name.
 *   suppressed()      has a recorded negative already answered "no" to this
 *                     exact name? That is the negative cache, and it is what
 *                     stops a known miss from being re-asked on every resolve.
 *   negativeFor()     the row to write when a pair really was asked and could
 *                     not be answered, carrying every name it was asked under.
 *
 * WHY THE VARIANT IS A SECOND QUESTION AND NOT A REWRITE. Asking Twitch for
 * "DarkBazaar" when Steam says "DarkBazaar Demo" is a different question, and
 * Twitch may well have no such category — so the raw name is always asked
 * first. Only its misses fall through to the stripped name.
 * ===================================================================== */

const nameMatch = require('./name-match');
const categoryMap = require('./twitch-category-map');

/**
 * Every name a `none` row has already answered "no" to, lowercased.
 * @param {object|null} known  a persisted map row
 * @returns {Array<string>}
 */
function answeredNames(known) {
  if (!known) return [];
  const out = [];
  for (const t of categoryMap.triedList(known)) {
    const n = nameMatch.normalizeName(t);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Has a recorded negative already answered "no" to this exact question?
 *
 * Only a `none` row can suppress anything, and only for a name it was actually
 * asked under. A row that holds a real category never suppresses: the map is
 * read for its answer before this is reached, and a stale answer is a different
 * problem (re-validation), not a reason to stop asking.
 *
 * @param {object|null} known  a persisted map row
 * @param {string} name        the name that would be sent
 * @returns {boolean}
 */
function suppressed(known, name) {
  if (!known || known.via !== 'none') return false;
  const asked = answeredNames(known);
  const n = nameMatch.normalizeName(name);
  return Boolean(n) && asked.includes(n);
}

/**
 * Which installed games still need asking, and under which names.
 *
 * The raw name is asked unless a negative already answered "no" to it. The
 * stripped name is asked independently, with the same test: a row that answered
 * "no" to "darkbazaar demo" but never got as far as "darkbazaar" (the rate
 * guard can stop a walk) still has its one remaining question worth asking.
 *
 * @param {Array<{appid:string, name:string, source?:string}>} rows  the index
 * @param {Record<string,object>} entries            the persisted map
 * @param {{force?:boolean}} [opts]                  `force` ignores negatives,
 *        which is what the rescan button does
 * @returns {Map<string, {name: string|null, variant: string|null}>}
 *          at least one of the two is non-null; `variant` is the stripped name.
 */
function planCandidates(rows, entries, opts = {}) {
  const force = Boolean(opts.force);
  const map = entries || {};
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.source !== 'auto' || !row.appid) continue;
    const appid = String(row.appid);
    const raw = String(row.name || '').trim();
    if (!nameMatch.looksLikeATitle(raw)) continue;

    const known = map[appid] || null;
    if (!force && known && known.categoryId) continue;

    const variants = nameMatch.askVariants(raw);
    const name = !force && suppressed(known, raw) ? null : (variants[0] || raw);
    const variant = variants.length > 1 && (force || !suppressed(known, variants[1])) ? variants[1] : null;
    if (!name && !variant) continue;
    out.set(appid, { name, variant });
  }
  return out;
}

/**
 * Should the stripped name be asked for this game?
 *
 * Only when stripping changed the name AND that exact question has not already
 * been answered "no" by a recorded negative.
 *
 * @param {object|null} known
 * @param {{name:string|null, variant:string|null}} plan
 * @returns {boolean}
 */
function shouldAskVariant(known, plan) {
  if (!plan || !plan.variant) return false;
  return !suppressed(known, plan.variant);
}

/**
 * The row to record when a game was asked and nothing was accepted.
 *
 * `triedName` is the raw Steam name and `alsoTried` every other name it was
 * asked under, so the negative binds exactly the questions that were asked and
 * nothing else. A game whose Steam name later changes arrives as a question the
 * row does not cover, and it is asked again — which is how a negative stays a
 * memory rather than a veto.
 *
 * @param {{name:string, variant:string|null}} plan
 * @param {{askedVariant?:boolean}} [info]
 * @returns {{via:'none', triedName:string|null, alsoTried:Array<string>}}
 */
function negativeFor(plan, info = {}) {
  const raw = plan && plan.name ? String(plan.name).trim() : null;
  const variant = plan && plan.variant ? String(plan.variant).trim() : null;
  const alsoTried = [];
  const askedVariant = Boolean(info.askedVariant) && variant && variant !== raw;
  if (askedVariant) alsoTried.push(variant);
  // A game whose raw name was already answered "no" by an earlier row is only
  // asked about its stripped name; the row must still name that question.
  const triedName = raw || (askedVariant ? variant : null);
  return { via: 'none', triedName, alsoTried };
}

module.exports = { planCandidates, suppressed, answeredNames, shouldAskVariant, negativeFor };
