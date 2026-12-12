'use strict';

/* =====================================================================
 * name-match.js — how a Steam game name is compared to a Twitch category
 * =====================================================================
 *
 * PORTED FROM RNGesus `server.js` (the "name matching" block at lines
 * 2094-2137 and `looksLikeATitle` around 4152, `origin/master` a6d7d97),
 * THEN WIDENED IN 1.1.0. What changed and why is at the bottom of this comment;
 * the shapes of normalizeName / matchKey / similarity are the original ones.
 *
 *     normalizeName()  — lowercases, drops ™ ® ©, turns " & " into " and ",
 *                        strips apostrophes, collapses everything that is not
 *                        a letter or digit to a space
 *     NOISE            — the edition words Steam tends to append and Twitch
 *                        usually does not carry
 *     matchKey()       — normalizeName() then the publisher prefix and NOISE
 *                        removed
 *     similarity()     — 1 exact, 0.98 on an equal matchKey, 0.9 for a prefix,
 *                        and a word-overlap tier capped BELOW 0.55 so it can
 *                        only ever corroborate, never decide
 *
 * WHY THE CAP MATTERS HERE TOO. In RNGesus the 0.55 floor guards IGDB art. A
 * wrong cover is ugly; a wrong CATEGORY is broadcast to the audience. So this
 * app accepts a name only at the two strongest tiers (exact, or an equal
 * matchKey) and refuses the prefix and word-overlap tiers outright.
 *
 * 1.1.0 — WHAT WAS WIDENED, AND THE LIMIT ON IT
 * ---------------------------------------------
 * Only the NOISE rules got wider. The acceptance rule is still "exact, or equal
 * once noise is gone" — no prefix tier, no word-overlap tier, no trailing-digit
 * stripping. That is deliberate and it is what keeps these cases apart:
 *
 *   Titanfall 2   vs Titanfall          -> kept apart: a sequel number is part
 *                                          of the name, never noise
 *   Rainbow Six Siege vs Six Siege      -> kept apart: only the whole publisher
 *                                          prefix goes, never a word out of
 *                                          the middle of a title
 *   Aion Classic  vs Aion               -> kept apart: "classic" is not noise,
 *                                          it names a different game
 *
 * The additions, all of them suffixes or prefixes, none of them a word that
 * could sit in the middle of a real title:
 *
 *   editions    remaster, final cut, platinum, essential(s), reloaded, redux,
 *               limited, day one / day 1, collector's (already there as
 *               "collectors"), complete edition, goty edition
 *   packs       supporter pack, season pass, expansion pass, soundtrack, bonus,
 *               artbook / art book
 *   demos       demo, trial, playtest, early access, preorder / pre order,
 *               benchmark        <- Steam lists demos, this matters on his library
 *   video       hd, 4k, uhd, vr   <- a re-release tag, not part of the title
 *   prefix      "Tom Clancy's", "Sid Meier's"  <- publisher credit Steam keeps
 *               and Twitch drops ("Tom Clancy's Rainbow Six Siege" is
 *               "Rainbow Six Siege" on Twitch)
 *   shape       a trailing parenthesised year, "Doom (2016)" -> "doom", and
 *               superscript digits, "Ballex²" -> "ballex2"
 * ===================================================================== */

function normalizeName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    // Superscript digits are how a few titles carry their sequel number
    // ("Ballex²: The Hanging Gardens"); dropping them would drop a sequel.
    .replace(/[\u00b9]/g, '1')
    .replace(/[\u00b2]/g, '2')
    .replace(/[\u00b3]/g, '3')
    .replace(/[\u2070]/g, '0')
    .replace(/[\u2074-\u2079]/g, (d) => String(d.charCodeAt(0) - 0x2070))
    .replace(/[\u2122\u00ae\u00a9]/g, '')
    // "Aces & Adventures" and "Aces and Adventures" are the same game.
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[\u2019']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Edition/discard noise Steam appends that Twitch's category name usually does
// not carry. The first group is RNGesus's original list, character for
// character; the second group is what 1.1.0 added.
const NOISE = new RegExp('\\b(?:'
  // --- RNGesus, unchanged ---
  + 'definitive|deluxe|ultimate|premium|gold|complete|enhanced|anniversary|'
  + 'goty|game of the year|remastered|remake|directors cut|special|digital|'
  + 'standard|collectors|legacy|upgrade|starter|bundle|edition|vr|'
  // --- 1.1.0: more edition words ---
  + 'remaster|final cut|platinum|essentials|essential|reloaded|redux|limited|'
  + 'day one|day 1|'
  // --- 1.1.0: packs and extras that are not the game ---
  + 'supporter pack|season pass|expansion pass|soundtrack|bonus|artbook|art book|'
  // --- 1.1.0: demo / test-build words; his library has several ---
  + 'demo|trial|playtest|early access|preorder|pre order|benchmark|'
  // --- 1.1.0: re-release video tags ---
  + 'hd|4k|uhd'
  + ')\\b', 'g');

// Publisher credits Steam keeps in the manifest name and Twitch drops from the
// category name. Anchored to the START of the title on purpose: a word like
// "Clancy" must never be removed from the middle of anything.
const PREFIX_NOISE = /^(?:tom clancys|sid meiers)\s+/;

/**
 * The game's name with everything that is a release tag taken off.
 * Never returns an empty string: a title made entirely of noise ("VR") falls
 * back to its own normalised name, so a lookup can never be asked about "".
 *
 * @param {string} s
 * @returns {string}
 */
function stripTitle(s) {
  // A trailing "(2016)" is a release year, not part of the title.
  const withoutYear = String(s == null ? '' : s).replace(/\(\s*(?:19|20)\d{2}\s*\)\s*$/, '');
  const base = normalizeName(withoutYear);
  const stripped = base
    .replace(PREFIX_NOISE, '')
    .replace(NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || base;
}

/**
 * Letters and digits only, and a leading "the" gone.
 *
 * "InternetCafe98" and "Internet Cafe 98" are the same category with different
 * spacing, and "The Planet Crafter" and "Planet Crafter" are the same category
 * with a different article. Both are still the same words in the same order —
 * this is not a fuzzy comparison, and a sequel number survives it
 * ("helldivers2" is not "helldivers").
 *
 * @param {string} s
 * @returns {string}
 */
function compactKey(s) {
  const k = stripTitle(s).replace(/\s+/g, '');
  return k.startsWith('the') && k.length > 3 ? k.slice(3) : k;
}

function matchKey(s) {
  const k = stripTitle(s);
  const noArticle = k.startsWith('the ') ? k.slice(4) : k;
  return noArticle || k;
}

function similarity(a, b) {
  const A = normalizeName(a);
  const B = normalizeName(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const a2 = matchKey(a);
  const b2 = matchKey(b);
  if (a2 && a2 === b2) return 0.98;
  const a3 = compactKey(a);
  const b3 = compactKey(b);
  if (a3 && a3 === b3) return 0.98;
  if (B.startsWith(A + ' ') || A.startsWith(B + ' ')) return 0.9;
  const setA = new Set(A.split(' '));
  const setB = new Set(B.split(' '));
  let shared = 0;
  for (const w of setA) if (setB.has(w)) shared++;
  const overlap = shared / Math.max(setA.size, setB.size);
  return Math.min(overlap * 0.8, 0.54);
}

/**
 * The only question this app is allowed to ask: is this category really the
 * game? True at 1 (same name) and 0.98 (same name once release tags are gone).
 * False for a prefix hit and false for any word-overlap score.
 *
 * @param {string} gameName   what Steam calls the game
 * @param {string} categoryName  what Twitch calls the category it returned
 * @returns {boolean}
 */
function acceptsName(gameName, categoryName) {
  return similarity(gameName, categoryName) >= 0.98;
}

/**
 * The names worth asking Twitch about for this game, strongest first.
 *
 * First the name as Steam spells it — an exact hit needs no stripping and is
 * the best possible answer. Then, only when stripping actually removed
 * something, the stripped name. Two at most, deduplicated, never empty.
 *
 * This is what "strip and retry" means: the miss on the raw name is retried
 * once with the release tags gone, not with a fuzzier comparison.
 *
 * @param {string} name
 * @returns {Array<string>}
 */
function askVariants(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  const out = [];
  if (raw) out.push(raw);
  const stripped = stripTitle(raw);
  if (stripped && stripped !== normalizeName(raw) && !out.some((x) => normalizeName(x) === stripped)) {
    out.push(stripped);
  }
  return out;
}

/**
 * Which names are worth sending to Twitch at all.
 *
 * Also ported (RNGesus `server.js`, `looksLikeATitle`, around line 4152). A
 * Steam manifest name is normally a title, but a manifest with no localised
 * name falls back to the literal `appid_431960`, and a few library rows are
 * utilities rather than games. Asking Twitch about junk spends a rate-limited
 * request on something that cannot match.
 *
 * @param {string} name
 * @returns {boolean}
 */
const JUNK_NAME = /^(?:appid[_\s-]?\d+|\d+|unknown|game)$/i;
function looksLikeATitle(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n.length < 2) return false;
  if (JUNK_NAME.test(n)) return false;
  if (/^[\W_]+$/.test(n)) return false;
  return true;
}

module.exports = {
  normalizeName,
  matchKey,
  stripTitle,
  askVariants,
  similarity,
  acceptsName,
  looksLikeATitle,
  NOISE,
};
