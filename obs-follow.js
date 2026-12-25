'use strict';

/* =====================================================================
 * obs-follow.js — the rule that ties OBS's live state to the watcher
 * =====================================================================
 *
 * Pure state machine, no I/O, so every transition can be tested on its own.
 *
 *   follow    the "follow OBS live state" setting
 *   live      what OBS last said: true, false, or null (never heard yet)
 *   override  the user's manual choice during the CURRENT live session:
 *             'on' | 'off' | null
 *
 * THE RULES, in one place:
 *   1. OBS goes live (an off -> on edge, or the first thing heard is "live")
 *      and follow is on  ->  the watcher is started. Any earlier manual
 *      override is forgotten: this is a new live session.
 *   2. While live, the user's manual toggle always wins. Turning the watcher
 *      off by hand while live sets override = 'off'; OBS saying "still live"
 *      is not an edge and does NOT start it again. Turning it on by hand does
 *      the same in reverse. Nothing fights the user until the next live edge.
 *   3. OBS stops streaming  ->  the watcher is stopped, whoever started it.
 *      The next time OBS goes live, rule 1 runs again.
 *   4. Follow off  ->  nothing here touches the watcher; manual control stands.
 *      live is cleared so turning follow on later starts from a clean slate.
 *   5. OBS disconnects mid-stream: the caller does not report a live change,
 *      so the remembered live state and override survive a reconnect and a
 *      manual stop is not undone by OBS saying "live" again.
 * ===================================================================== */

function createFollowState() {
  return { follow: false, live: null, override: null };
}

/**
 * The follow switch moved.
 * @returns {{state:object, action:'none'|'arm'}}
 */
function setFollow(state, on) {
  const next = { ...state, follow: Boolean(on) };
  if (!on) {
    next.live = null;
    next.override = null;
    return { state: next, action: 'none' };
  }
  next.override = null;
  // A fresh connection is about to tell us the live state; if OBS is already
  // live the first status() call is the live edge.
  next.live = null;
  return { state: next, action: 'none' };
}

/**
 * OBS reported its live state (from StreamStateChanged or GetStreamStatus).
 * @returns {{state:object, action:'none'|'arm'|'disarm', edge:boolean}}
 */
function status(state, live) {
  if (!state.follow || live === null || live === undefined) {
    return { state: { ...state }, action: 'none', edge: false };
  }
  const next = { ...state, live: Boolean(live) };
  if (live) {
    if (state.live === true) return { state: next, action: 'none', edge: false };
    // off -> on (or first heard): a new live session.
    next.override = null;
    return { state: next, action: 'arm', edge: true };
  }
  if (state.live === true) {
    next.override = null;
    return { state: next, action: 'disarm', edge: true };
  }
  return { state: next, action: 'none', edge: false };
}

/** The user flipped the watcher switch by hand. Only a live session records it. */
function manual(state, enabled) {
  const next = { ...state };
  if (next.follow && next.live === true) next.override = enabled ? 'on' : 'off';
  return next;
}

module.exports = { createFollowState, setFollow, status, manual };
