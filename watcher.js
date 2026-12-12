'use strict';
/**
 * watcher.js — the process poll and the category decision.
 *
 * Two separate things live here, on purpose:
 *
 *   1. `decide(input)` — a pure function. Running exes + current category +
 *      the user's default + the last send + a clock in → one category to send,
 *      or none. No I/O, no timers, no Twitch. Every rule in the plan's §7.3
 *      table is expressible through it, so the whole spec is testable without
 *      spawning anything.
 *
 *   2. `createWatcher(...)` — the loop around it. Polls `tasklist` every 5 s,
 *      tracks how long each matched exe has been continuously running (the
 *      8 s settle), tells `decide` what happened, and hands the answer to a
 *      `sendCategory` callback. This module never talks to Twitch itself.
 *
 * Only an exe basename present in the library index or the manual map is ever
 * looked at; launchers are invisible by construction (plan §1, Layer 1).
 */

const { execFile } = require('node:child_process');
const path = require('node:path');

/* ------------------------------------------------------------------ */
/* Defaults                                                             */
/* ------------------------------------------------------------------ */

const DEFAULTS = {
  // 5000, not 2000: the poll spawns tasklist, which is 94% of the armed
  // watcher's CPU, and this job only has to notice a game starting. Twelve
  // spawns a minute instead of thirty; see docs/resource-footprint.md.
  pollMs: 5000,        // one process snapshot every 5 s
  settleMs: 8000,      // a candidate must still be running 8 s later
  debounceMs: 60000,   // same category is not re-sent inside 60 s
  // A game exit does not fire the default category inside this window, so a
  // quit-and-relaunch goes straight back to the game with no intermediate
  // Twitch call. Six seconds is longer than an alt-F4-and-restart of the same
  // game and short enough that a real exit still flips the channel. At a 5 s
  // cadence the exit is first seen by the next tick, so the default lands 6-10 s
  // after the game actually closed, and a relaunch noticed by the following
  // tick cancels it outright.
  exitGraceMs: 6000,
  // How long a remembered 'current category' may be trusted before it is read
  // from Twitch again. A category changed by hand in Twitch's own dashboard is
  // invisible here, so the cache expires instead of being assumed right.
  categoryRefreshMs: 60000,
  // How long between asks for a game the index still cannot categorise.
  // By then its IGDB answer is already on disk, so the ask is a local read
  // plus one small batched Helix call - and the pacing keeps a long session
  // from re-reading it on every 5 s tick.
  resolveAskMs: 30000,
};

// The two selectable fallbacks. Ids are the publicly documented ones; the plan
// requires resolving both by name at first live call and caching the answer,
// so these are only the defaults the caller may override.
const FALLBACKS = {
  gamesDemos: { key: 'gamesDemos', categoryId: '752585220', label: 'Games + Demos' },
  justChatting: { key: 'justChatting', categoryId: '509658', label: 'Just Chatting' },
};

/* ------------------------------------------------------------------ */
/* 1. The decision function (pure)                                      */
/* ------------------------------------------------------------------ */

function toMs(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Normalise the caller's `running` list into matched games.
 * An item may be a basename ("UNO.exe"), an entry already resolved by the
 * index, or anything else — unmatched items are dropped, which is exactly the
 * "unknown exe is invisible" rule.
 */
function matchedGames(running, resolve) {
  const out = [];
  if (!Array.isArray(running)) return out;
  for (const item of running) {
    let entry = null;
    if (typeof item === 'string') {
      // A resolve that throws (unreadable index, bad path) must not take the
      // decision down; an unresolvable basename is simply not a match.
      try { entry = typeof resolve === 'function' ? resolve(item) : null; } catch { entry = null; }
    } else if (item && typeof item === 'object') {
      // Already-resolved entry. Needs a category to be actionable.
      entry = item;
      if (!entry.exe && typeof item.exeName === 'string') entry = { ...item, exe: item.exeName };
    }
    if (!entry || !entry.categoryId) continue;
    out.push(entry);
  }
  return out;
}

/**
 * THE decision function. Pure: same input always gives the same output.
 *
 * @param {object} input
 * @param {'poll'|'stream-connect'|'game-exit'|'unknown-launch'|'arm'} [input.event='poll']
 *        What the poll just observed. Default 'poll' = nothing changed.
 *        'arm' is the user's own press of the switch: it reconciles the channel
 *        with reality once, and is the only event allowed past the debounce.
 * @param {Array<string|object>} [input.running=[]]
 *        Exe basenames (or resolved entries) currently running.
 * @param {(exe:string)=>object|null} [input.resolve]
 *        Basename → index entry. Required when `running` holds basenames.
 * @param {string|null} [input.currentCategory=null]
 *        The channel's category id right now.
 * @param {string|{categoryId?:string,key?:string}} [input.defaultCategory]
 *        The user's fallback choice. Accepts an id, or a FALLBACKS key
 *        ('gamesDemos' | 'justChatting'), or a FALLBACKS entry.
 * @param {{key?:string, categoryId?:string, at:number}|null} [input.lastSend=null]
 *        The last thing actually sent, for debounce.
 * @param {number} [input.now=Date.now()]
 * @param {number|null} [input.exitAgeMs=null]
 *        How long ago the last matched game was seen to exit, in ms. Only read
 *        on a 'game-exit' event: below `timers.exitGraceMs` the default is held
 *        back, because a relaunch of the same game is far more likely than a
 *        real stop. Omitted or null means "no clock: treat as a real exit".
 * @param {number|Map<string,number>} [input.runningSince]
 *        How long the matched exe(s) have been continuously running, in ms.
 *        A number applies to every matched game; a Map keys it per basename.
 *        Omitted or Infinity means "already settled".
 * @param {number} [input.runningUnresolved=0]
 *        How many library games are running whose category is still unknown.
 *        Only read on 'arm': with one of those on screen the channel must be
 *        left alone rather than defaulted, or arming would stomp a game the
 *        watcher simply has not identified yet.
 * @param {object} [input.timers]  { settleMs, debounceMs, exitGraceMs }
 * @returns {{action:'send'|'none', categoryId:?string, reason:string, exe?:string}}
 */
function decide(input = {}) {
  const s = input || {};
  const timers = { ...DEFAULTS, ...(s.timers || {}) };
  const now = s.now == null ? Date.now() : toMs(s.now);

  const games = matchedGames(s.running, s.resolve);

  /**
   * The equality + debounce gate every send passes through.
   *
   * `opts.bypassDebounce` exists for exactly one caller: the arm-time
   * reconcile. The 60 s debounce exists to stop the *poll* re-sending the
   * category it just sent; it was never meant to veto the user's own press of
   * the switch. Arming is an explicit "make it right now" action, so it skips
   * the debounce - never the equality gate, because sending the category the
   * channel already holds is a no-op that costs a Twitch call.
   */
  const gate = (categoryId, reason, exe, gameName, opts = {}) => {
    if (!categoryId) return { action: 'none', categoryId: null, reason: 'no target category' };
    if (s.currentCategory != null && String(categoryId) === String(s.currentCategory)) {
      return { action: 'none', categoryId: null, reason: 'target equals current category' };
    }
    const last = s.lastSend;
    if (!opts.bypassDebounce && last && now - toMs(last.at) < timers.debounceMs) {
      const lastKey = last.key != null ? String(last.key) : (last.categoryId != null ? String(last.categoryId) : null);
      if (lastKey === String(categoryId)) {
        return { action: 'none', categoryId: null, reason: 'debounced (same category within ' + Math.round(timers.debounceMs / 1000) + ' s)' };
      }
    }
    return { action: 'send', categoryId: String(categoryId), reason, exe, gameName: gameName || null };
  };

  const resolveDefault = () => {
    const d = s.defaultCategory;
    if (d == null || d === '') return FALLBACKS.gamesDemos.categoryId;
    if (typeof d === 'object') {
      if (d.categoryId) return String(d.categoryId);
      if (d.key && FALLBACKS[d.key]) return FALLBACKS[d.key].categoryId;
      return null;
    }
    if (FALLBACKS[d]) return FALLBACKS[d].categoryId;
    return String(d);
  };

  // A matched game outranks every event: it is the thing being streamed.
  if (games.length) {
    // Most recently launched wins. The caller appends in launch order.
    const pick = games[games.length - 1];
    const since = s.runningSince;
    let age;
    if (since instanceof Map) age = since.has(pick.exe) ? toMs(since.get(pick.exe)) : Infinity;
    else if (since !== undefined && since !== null) age = toMs(since);
    else if (pick && pick.age !== undefined && pick.age !== null) age = toMs(pick.age);
    else age = Infinity;

    // Settle: a candidate has to survive, and the current snapshot already
    // re-confirms it is running, so age is the whole of the 8 s rule.
    if (age < timers.settleMs) {
      return { action: 'none', categoryId: null, reason: 'settling (' + age + ' ms < ' + timers.settleMs + ' ms)', exe: pick.exe };
    }
    return gate(pick.categoryId, 'known game running: ' + (pick.name || pick.exe), pick.exe, pick.name || null);
  }

  switch (s.event) {
    case 'game-exit': {
      // The last game left. Back to the user's selected default - but not
      // instantly. A quit-and-relaunch arrives as an exit followed by the same
      // game a few seconds later; sending the default in between is one Twitch
      // call nobody asked for and a visible flicker on the channel. Inside the
      // grace window the default is held, and the relaunched game's category
      // then arrives by the ordinary path (or not at all, because it is
      // already the current one).
      const age = s.exitAgeMs == null ? Infinity : toMs(s.exitAgeMs);
      if (age < timers.exitGraceMs) {
        return {
          action: 'none',
          categoryId: null,
          reason: 'exit grace (' + age + ' ms < ' + timers.exitGraceMs + ' ms): holding the default in case the game relaunches',
        };
      }
      return gate(resolveDefault(), 'game exit, nothing else running');
    }

    case 'stream-connect':
      // A (re)connect with no game running: the stream needs a sane category.
      return gate(resolveDefault(), 'stream connect with no game');

    case 'arm':
      /*
       * THE ARM RECONCILE. Pressing the switch on is a statement about now:
       * "make the channel match reality". Nothing running therefore means the
       * selected default, whatever the last thing on the channel was.
       *
       * The hole this closes: the default used to fire only on a 'game-exit'
       * event, and that event is minted by a poll OBSERVING the exit. Quit the
       * game while the watcher is off and no poll is running, so the exit is
       * never seen - the channel then keeps the dead game's category across
       * every later re-arm, which is exactly what Dolac hit live with Func Key.
       *
       * Two deliberate differences from the other events:
       *   - the debounce is bypassed (arming is a user action, not a poll);
       *   - it runs on a fresh watcher instance, so the saved category map is
       *     the only thing consulted before the one Helix equality read.
       * The equality gate still applies: already on the default is a no-op,
       * never a redundant write.
       *
       * One thing outranks it: a library game is running and the watcher cannot
       * name its category yet. Defaulting then would switch the channel away
       * from a game that is actually on screen, and flip it back seconds later
       * once the resolve lands. "Nothing running" means nothing identifiable,
       * so this holds instead - the tick's own re-resolve is already in flight.
       */
      if (toMs(s.runningUnresolved) > 0) {
        return {
          action: 'none',
          categoryId: null,
          reason: 'armed with a library game running whose category is not known yet: holding the channel until it resolves',
        };
      }
      return gate(resolveDefault(), 'armed with nothing running', null, null, { bypassDebounce: true });

    case 'unknown-launch':
      // Deliberately inert. A non-library exe must never stomp a hand-set
      // category — this is the structural answer to the Just Chatting case.
      return { action: 'none', categoryId: null, reason: 'unknown exe: no action (protects a hand-set category)' };

    case 'poll':
    default:
      return { action: 'none', categoryId: null, reason: 'idle poll: no action' };
  }
}

/* ------------------------------------------------------------------ */
/* 2. Process enumeration (no WMI, no wmic — absent on this box)        */
/* ------------------------------------------------------------------ */

/**
 * One snapshot of running exe basenames, lowercased.
 * `tasklist /fo csv /nh` is one cheap local call; measured ~510 ms cold.
 *
 * @returns {Promise<Array<string>>}
 */
function listProcesses() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const names = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)","/);
        if (m) names.push(m[1].toLowerCase());
      }
      resolve(names);
    });
  });
}

/* ------------------------------------------------------------------ */
/* 3. The loop                                                          */
/* ------------------------------------------------------------------ */

/**
 * Create the watcher. Nothing runs until `start()`.
 *
 * @param {object} cfg
 * @param {{byBase:Map, byFull:Map}} cfg.index     from steam-library.loadIndex()
 * @param {(categoryId:string, meta:object)=>Promise<any>} cfg.sendCategory
 *        Called only when `decide` says send. Must not throw for the loop to
 *        survive failures; the watcher catches and logs regardless.
 * @param {()=>Promise<string|null>} [cfg.getCurrentCategory]
 *        Reads the channel's current category id. Default: always null.
 *        Not called on every tick: its answer is reused while the target
 *        category is unchanged and the read is younger than categoryRefreshMs.
 * @param {()=>string} [cfg.getDefaultCategory]
 *        The user's live fallback choice. Default: Games + Demos.
 * @param {()=>Array<string>} [cfg.listProcesses]   injectable for tests
 * @param {number} [cfg.pollMs] [cfg.settleMs] [cfg.debounceMs]
 * @param {()=>number} [cfg.now]
 * @param {(msg:string)=>void} [cfg.log]
 */
function createWatcher(cfg = {}) {
  const index = cfg.index || { byBase: new Map(), byFull: new Map() };
  const pollMs = cfg.pollMs || DEFAULTS.pollMs;
  const settleMs = cfg.settleMs || DEFAULTS.settleMs;
  const debounceMs = cfg.debounceMs || DEFAULTS.debounceMs;
  // 0 is a legitimate value ("no grace"), so this one tests for absence.
  const exitGraceMs = cfg.exitGraceMs == null ? DEFAULTS.exitGraceMs : Number(cfg.exitGraceMs);
  const now = cfg.now || (() => Date.now());
  const log = cfg.log || (() => {});
  const list = cfg.listProcesses || listProcesses;
  const sendCategory = cfg.sendCategory;
  const getCurrentCategory = cfg.getCurrentCategory || (async () => null);
  const getDefaultCategory = cfg.getDefaultCategory || (() => FALLBACKS.gamesDemos.categoryId);
  // Called when a LIBRARY game is running but its index row still has no
  // Twitch category. That is the "resolved before its answer existed, and
  // never asked again" case: the boot resolve snapshots igdb-cache.json
  // while the IGDB prefill is still writing it, so a game matched later in
  // that same sweep stays uncategorised for the life of the process. Asking
  // again here, while the game is actually running, closes that hole without
  // waiting for the next restart.
  const onUncategorised = typeof cfg.onUncategorised === 'function' ? cfg.onUncategorised : null;
  const resolveAskMs = cfg.resolveAskMs == null ? DEFAULTS.resolveAskMs : Number(cfg.resolveAskMs);
  const categoryRefreshMs = cfg.categoryRefreshMs == null ? DEFAULTS.categoryRefreshMs : Number(cfg.categoryRefreshMs);

  let armed = false;
  let timer = null;
  let ticking = false;
  let lastSend = null;
  let sends = 0;               // successful sends by this watcher instance
  let lastMatchedExe = null;   // what was running at the previous poll
  // When the last matched game was seen to exit, and the default became due
  // once the grace window ran out. Null = nothing pending.
  let pendingDefaultSince = null;
  const firstSeen = new Map(); // lowercased basename -> ms first observed continuously
  // Lowercased basename -> ms we last asked the caller to re-resolve its
  // category. Separate from firstSeen: an ask does not restart the settle
  // window, and a game that stays open must not be asked about every tick.
  const lastUnresolvedAsk = new Map();

  /*
   * The last-known channel category, so an idle stream does not ask Twitch on
   * every tick. It is trusted only while BOTH of these hold:
   *   - the target category is the same one that read was made for, and
   *   - the read is younger than categoryRefreshMs.
   * Otherwise the tick re-reads. `valid:false` means "no trustworthy answer",
   * and the tick then asks Twitch exactly as it did before the cache existed.
   */
  let categoryCache = { valid: false, value: null, at: 0, targetKey: null };
  let categoryReads = 0;        // harness-visible count of real Helix reads
  /*
   * When this watcher last did something a switched-on-but-idle watcher cannot
   * claim: saw a known game running, answered a stream-connect, or wrote a
   * category. The server's idle-killer reads it through keepsAlive(), so "armed
   * and working" is what holds the process open - never "armed" alone, which
   * used to hold it open forever with nothing running.
   */
  let lastWorkAt = 0;

  const resolve = (exe) => {
    try {
      const base = String(exe).toLowerCase();
      if (index.byFull && index.byFull.has(base)) return index.byFull.get(base);
      return (index.byBase && index.byBase.get(path.win32.basename(base))) || null;
    } catch {
      return null;
    }
  };

  /**
   * One pass. Exposed so a test can drive a tick by hand.
   * @param {'poll'|'stream-connect'} [event='poll']
   */
  async function tick(event = 'poll') {
    if (ticking) return null; // a slow tasklist must not stack up
    ticking = true;
    try {
      const t = now();
      const running = await list();
      const seen = new Set(running.map((n) => String(n).toLowerCase()));

      // Track continuous presence for the settle window.
      const matched = [];
      // Library games seen running whose category is still unknown. Collected
      // first so one ask covers every such game in this tick.
      const unresolved = [];
      for (const exe of seen) {
        const entry = resolve(exe);
        if (!entry) continue;                       // not a game we track
        if (!entry.categoryId) {
          if (entry.source === 'auto') unresolved.push(exe);
          continue;
        }
        if (!firstSeen.has(exe)) firstSeen.set(exe, t);
        matched.push({ ...entry, exe: entry.exe || exe, age: t - firstSeen.get(exe) });
      }

      // A library game is running and we cannot name its category yet. Ask the
      // caller to look it up now - the answer may have landed on disk after this
      // process last resolved. Bounded to one ask per exe per resolveAskMs, and
      // a no-op when the caller passed no hook (the pure decision tests do).
      if (onUncategorised && unresolved.length) {
        const due = unresolved.filter((exe) => {
          const last = lastUnresolvedAsk.get(exe);
          return last == null || t - last >= resolveAskMs;
        });
        for (const exe of unresolved) {
          if (due.includes(exe)) lastUnresolvedAsk.set(exe, t);
        }
        if (due.length) {
          try {
            const gained = await onUncategorised(due);
            if (gained) {
              // Re-resolve the same snapshot: rows may have gained a category.
              for (const exe of due) {
                const entry = resolve(exe);
                if (!entry || !entry.categoryId) continue;
                if (!firstSeen.has(exe)) firstSeen.set(exe, t);
                matched.push({ ...entry, exe: entry.exe || exe, age: t - firstSeen.get(exe) });
              }
            }
          } catch (err) {
            log('[watcher] category re-resolve failed: ' + (err && err.message ? err.message : err));
          }
        }
      }
      for (const exe of [...lastUnresolvedAsk.keys()]) {
        if (!seen.has(exe)) lastUnresolvedAsk.delete(exe);
      }
      for (const exe of [...firstSeen.keys()]) {
        if (!seen.has(exe)) firstSeen.delete(exe);
      }

      // A matched game that was running last poll and is gone now is an exit.
      // The exit starts the grace clock; while it runs, the default is held. If
      // the window passes with nothing running, that becomes the real exit and
      // the default is sent once.
      let effectiveEvent = event;
      let exitAgeMs = null;
      if (matched.length) {
        // Anything running cancels a pending default: that is the relaunch.
        pendingDefaultSince = null;
      } else if (lastMatchedExe) {
        effectiveEvent = 'game-exit';
        pendingDefaultSince = t;
        exitAgeMs = 0;
      } else if (pendingDefaultSince != null) {
        exitAgeMs = t - pendingDefaultSince;
        if (exitAgeMs >= exitGraceMs) {
          effectiveEvent = 'game-exit';
          pendingDefaultSince = null;   // a real exit: the default is due now
        }
      }
      lastMatchedExe = matched.length ? matched[matched.length - 1].exe : null;
      // A game from the user's library is running: that is what "mid-stream"
      // means here, because the watcher learns about a stream from the game
      // executable, not from a Twitch live event. Stamped so the server has a
      // live reason to stay up while Dolac is actually streaming.
      if (matched.length) lastWorkAt = t;

      const timersNow = { settleMs, debounceMs, exitGraceMs };
      const defaultCategory = getDefaultCategory();

      /*
       * Pass one: decide as if the channel's category were unknown. A null
       * currentCategory can never satisfy the equality gate, so this is the
       * decision with the "already showing that" rule held back. If it says
       * 'none', the channel's category cannot change this tick's answer - so
       * neither Twitch nor the cache is touched. That is the idle stream:
       * no game, nothing pending, no call.
       */
      const provisional = decide({
        event: effectiveEvent,
        running: matched,
        currentCategory: null,
        defaultCategory,
        lastSend,
        now: t,
        exitAgeMs,
        // Only the arm reconcile reads this: see decide()'s 'arm' case.
        runningUnresolved: unresolved.length,
        timers: timersNow,
      });

      let decision = provisional;
      if (provisional.action === 'send') {
        // Only here can the real channel category turn a send into nothing,
        // so only here is it worth asking - or worth reading the cache.
        const candidateKey = String(provisional.categoryId);
        /*
         * The reconcile looks at reality, so it never trusts the cache. The
         * cache is written by a successful send and lives 60 s, which is fine
         * for the poll (it is what keeps an idle stream off Helix) but wrong
         * for an arm: the whole claim of the reconcile is that the channel may
         * have moved while this app was not looking, and a cache entry from
         * this same session is precisely what would hide that. One read on arm
         * is not a resolve storm; it is the check.
         */
        const fresh = effectiveEvent !== 'arm'
          && categoryCache.valid
          && categoryCache.targetKey === candidateKey
          && (t - categoryCache.at) < categoryRefreshMs;
        let currentCategory;
        if (fresh) {
          currentCategory = categoryCache.value;
        } else {
          currentCategory = await getCurrentCategory();
          categoryReads++;
          // A read that failed (null) is not a fact worth remembering.
          categoryCache = { valid: currentCategory != null, value: currentCategory, at: t, targetKey: candidateKey };
        }
        decision = decide({
          event: effectiveEvent,
          running: matched,
          currentCategory,
          defaultCategory,
          lastSend,
          now: t,
          exitAgeMs,
          runningUnresolved: unresolved.length,
          timers: timersNow,
        });
      }

      if (decision.action === 'send' && typeof sendCategory === 'function') {
        // Stamped before the call on purpose: even a refused send must hold the
        // 60 s debounce back, or a broken Twitch would be hammered.
        lastSend = {
          key: decision.categoryId,
          categoryId: decision.categoryId,
          at: t,
          // The category's display name is not something this module can know
          // (it never talks to Twitch), so the caller hands it back and it is
          // kept beside the id for the pane to print. `gameName` is the Steam
          // game that caused the send, when there was one.
          name: null,
          gameName: decision.gameName || null,
          ok: null,
        };
        const sentKey = String(decision.categoryId);
        try {
          const result = await sendCategory(decision.categoryId, {
            reason: decision.reason,
            exe: decision.exe || null,
            gameName: decision.gameName || null,
          });
          if (result && result.name) lastSend.name = String(result.name);
          lastSend.ok = true;
          sends++;
          lastWorkAt = t;
          // Twitch acknowledged the write, so the channel now holds exactly
          // that id: the freshest and cheapest possible answer, no read needed.
          categoryCache = { valid: true, value: sentKey, at: t, targetKey: sentKey };
        } catch (err) {
          lastSend.ok = false;
          // The write did not land, so whatever is on the channel is unknown.
          categoryCache = { valid: false, value: null, at: 0, targetKey: null };
          log('[watcher] send failed: ' + (err && err.message ? err.message : err));
        }
      } else if (decision.action === 'none' && decision.reason && !/idle poll/.test(decision.reason)) {
        log('[watcher] no action — ' + decision.reason);
      }
      return decision;
    } finally {
      ticking = false;
    }
  }

  /**
   * @param {'poll'|'stream-connect'|'arm'} [event='poll']
   *        The first tick's event. Arming the feature passes 'arm': that tick is
   *        the reconcile - nothing running means the selected default category,
   *        bypassing the debounce because the user pressed the switch.
   */
  function start(event = 'poll') {
    if (armed) return false;
    armed = true;
    // The first tick carries the caller's event, e.g. 'stream-connect'.
    tick(event).catch((e) => log('[watcher] tick error: ' + (e && e.message ? e.message : e)));
    timer = setInterval(() => {
      tick('poll').catch((e) => log('[watcher] tick error: ' + (e && e.message ? e.message : e)));
    }, pollMs);
    if (timer.unref) timer.unref();
    log('[watcher] armed (poll ' + pollMs + ' ms, settle ' + settleMs + ' ms, debounce ' + debounceMs + ' ms, exit grace ' + exitGraceMs + ' ms)');
    return true;
  }

  function stop() {
    armed = false;
    if (timer) { clearInterval(timer); timer = null; }
    firstSeen.clear();
    lastUnresolvedAsk.clear();
    lastMatchedExe = null;
    pendingDefaultSince = null;
    categoryCache = { valid: false, value: null, at: 0, targetKey: null };
    log('[watcher] disarmed');
    return true;
  }

  /**
   * S5 hooks this into RNGesus's idle-killer: a live watch must not be reaped.
   *
   * `armed` alone is what made a ghost process possible - the switch persists
   * across restarts, so an armed watcher with nothing running held the server
   * open indefinitely. The caller pairs this with lastWorkAt and decides.
   */
  function keepsAlive() {
    return armed === true;
  }

  /** Notify the watcher that the stream just connected (fires the fallback). */
  function onStreamConnect() {
    return tick('stream-connect');
  }

  return {
    start,
    stop,
    tick,
    keepsAlive,
    onStreamConnect,
    get lastSend() { return lastSend; },
    /** How many sends this watcher instance completed successfully. */
    get sends() { return sends; },
    get armed() { return armed; },
    /** Milliseconds timestamp of the last real work; 0 if none yet. */
    get lastWorkAt() { return lastWorkAt; },
    _reset() { lastSend = null; sends = 0; firstSeen.clear(); lastUnresolvedAsk.clear(); lastMatchedExe = null; pendingDefaultSince = null; categoryCache = { valid: false, value: null, at: 0, targetKey: null }; lastWorkAt = 0; },
    /** How many times this watcher actually asked Twitch for the category. */
    get categoryReads() { return categoryReads; },
    /** The cache as it stands, for the harness. Never written by a caller. */
    get categoryCache() { return { ...categoryCache }; },
  };
}

module.exports = {
  decide,
  createWatcher,
  listProcesses,
  matchedGames,
  FALLBACKS,
  DEFAULTS,
};
