'use strict';
/* public/app.js — the page. Plain DOM, no framework, no build step.
 *
 * Everything the browser knows comes from /api/state. No token is in this
 * file, none is in the page, and none is in the response: the server holds
 * what it holds and answers with booleans and dates. */

const $ = (id) => document.getElementById(id);

// Which build this script is: index.html stamps the version into its own
// script URL (?v=2.4.0), so a page that somehow got an older or newer app.js
// can compare itself with the server and reload once.
const PAGE_BUILD = (() => {
  const src = (document.currentScript && document.currentScript.src) || '';
  try { return new URL(src, location.href).searchParams.get('v') || ''; } catch { return ''; }
})();
document.documentElement.dataset.build = PAGE_BUILD;

/* ------------------------------------------------------------------ */
/* accent colour                                                       */
/* ------------------------------------------------------------------ */

// One property drives the whole app: --accent, plus --on-accent for the text
// that sits on top of it. The value lives in the html element's data-accent
// attribute, which styles.css turns into those two properties, so every
// accent use follows without a single hardcoded colour in this file.
const ACCENTS = [
  'hopper-orange', 'signal-teal', 'cold-cyan', 'plasma-magenta',
  'acid-lime', 'twitch-violet', 'carcosan-blood', 'burnt-rose',
];
// 2.1.1 and older saved the same two colours under the old names. Reading an
// old saved id as its new name and writing the new one back is the whole
// migration: nobody's accent resets on upgrade.
const ACCENT_RENAMES = {
  'dusk-violet': 'twitch-violet',
  'ember-amber': 'carcosan-blood',
};
const ACCENT_KEY = 'categoryhopper.accent';

function canonAccent(name) {
  const renamed = ACCENT_RENAMES[name] || name;
  return ACCENTS.includes(renamed) ? renamed : ACCENTS[0];
}

function applyAccent(name) {
  const chosen = canonAccent(name);
  document.documentElement.dataset.accent = chosen;
  $('accent').value = chosen;
  try { localStorage.setItem(ACCENT_KEY, chosen); } catch { /* private mode: this session only */ }
  // The installed app's title bar is themed from the same value.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && document.documentElement.dataset.theme === 'dark') {
    const css = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    if (css) meta.setAttribute('content', css);
  }
  return chosen;
}

let storedAccent = null;
try { storedAccent = localStorage.getItem(ACCENT_KEY); } catch { storedAccent = null; }
applyAccent(storedAccent || ACCENTS[0]);
$('accent').addEventListener('change', (e) => {
  // Read the picked value first: stopping rainbow puts the previous accent
  // back, which resets the select, and the pick must still win.
  const chosen = e.target.value;
  stopRainbow();
  applyAccent(chosen);
});

/* ------------------------------------------------------------------ */
/* bunny easter egg                                                    */
/* ------------------------------------------------------------------ */

// 17 clicks on the bunny logo turn every coloured part of the interface into
// a slow RGB rainbow with a neon glow. Once it is on, 3 clicks put it away
// again -- and so does picking a theme, because the theme being chosen is the
// colour the user wants to see. Off restores the accent that was selected
// before (data-accent is never changed by rainbow mode). The click count lives
// in this page only -- a reload starts clean, and nothing is saved.
const RAINBOW_ON_CLICKS = 17;
const RAINBOW_OFF_CLICKS = 3;
let markClicks = 0;

function rainbowOn() {
  return document.documentElement.classList.contains('rainbow');
}

function stopRainbow() {
  if (!rainbowOn()) return false;
  document.documentElement.classList.remove('rainbow');
  markClicks = 0;
  applyAccent(document.documentElement.dataset.accent);
  return true;
}

$('mark').addEventListener('click', () => {
  markClicks += 1;
  if (rainbowOn()) {
    if (markClicks < RAINBOW_OFF_CLICKS) return;
    markClicks = 0;
    document.documentElement.classList.remove('rainbow');
    applyAccent(document.documentElement.dataset.accent);
    return;
  }
  if (markClicks < RAINBOW_ON_CLICKS) return;
  markClicks = 0;
  document.documentElement.classList.add('rainbow');
});

/* ------------------------------------------------------------------ */
/* theme                                                               */
/* ------------------------------------------------------------------ */

let theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
document.documentElement.dataset.theme = theme;
$('theme').textContent = theme === 'dark' ? '☀' : '☾';
$('theme').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  $('theme').textContent = theme === 'dark' ? '☀' : '☾';
  applyAccent(document.documentElement.dataset.accent);
});

/* ------------------------------------------------------------------ */
/* tabs                                                                */
/* ------------------------------------------------------------------ */

function showTab(name) {
  const wanted = name === 'console' ? 'console' : 'app';
  for (const b of document.querySelectorAll('.tabs .tab')) {
    b.setAttribute('aria-selected', b.dataset.tab === wanted ? 'true' : 'false');
  }
  $('panel-app').hidden = wanted !== 'app';
  $('panel-console').hidden = wanted !== 'console';
  try { localStorage.setItem('categoryhopper.tab', wanted); } catch { /* fine */ }
  if (wanted === 'console') startConsole();
}

for (const b of document.querySelectorAll('.tabs .tab')) {
  b.addEventListener('click', () => showTab(b.dataset.tab));
}

/* ------------------------------------------------------------------ */
/* state                                                               */
/* ------------------------------------------------------------------ */

let state = null;
let pollTimer = null;
let listSignature = null;

async function api(path, opts) {
  const res = await fetch(path, Object.assign({ cache: 'no-store' }, opts || {}));
  let body = null;
  try { body = await res.json(); } catch { body = { ok: false, error: 'unreadable answer from the app' }; }
  return { status: res.status, body };
}

// Reload once per build when this page's script is not the server's build.
// The sessionStorage guard stops a reload loop if the mismatch cannot clear.
function reloadOnceFor(build) {
  const key = 'categoryhopper.reloaded-for-build';
  let tried = '';
  try { tried = sessionStorage.getItem(key) || ''; } catch { tried = ''; }
  if (tried === build) return false;
  try { sessionStorage.setItem(key, build); } catch { /* reload anyway */ }
  location.reload();
  return true;
}

async function refresh() {
  try {
    const { body } = await api('/api/state');
    if (!body || !body.ok) return false;
    // The page is running a script other than the one the server ships (a
    // stale cache answer from an earlier version): reload once to line up.
    if (PAGE_BUILD && body.app && body.app.version && body.app.version !== PAGE_BUILD) {
      if (!reloadOnceFor(body.app.version)) return false;
    }
    state = body;
    document.body.classList.remove('offline');
    if (body.update && typeof body.update === 'object') {
      if (typeof body.update.checkOnLaunch === 'boolean') updatePrefs.checkOnLaunch = body.update.checkOnLaunch;
      if (typeof body.update.checkDaily === 'boolean') updatePrefs.checkDaily = body.update.checkDaily;
      paintUpdateSwitches();
    }
    paint();
    consumeUpdateTimer();
    return true;
  } catch {
    // The server is not answering. Say it, rather than showing a stale screen
    // as if it were live.
    document.body.classList.add('offline');
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* paint                                                               */
/* ------------------------------------------------------------------ */

function paint() {
  if (!state) return;

  $('ver').textContent = state.app.version;
  $('foot').textContent = state.app.name + ' ' + state.app.version
    + ' — refresh token encrypted on this PC, access token in memory only';

  // ---- authorize
  const linkBtn = $('linkBtn');
  const revokeBtn = $('revokeBtn');
  const authLine = $('authLine');
  const authNote = $('authNote');
  if (state.linked) {
    const who = esc(state.login || 'your channel');
    authLine.innerHTML = (state.link && state.link.restored)
      ? 'signed in as <b>' + who + '</b> — restored from this PC, no approval needed.'
      : 'authorized as <b>' + who + '</b>.';
    linkBtn.textContent = 're-authorize';
    revokeBtn.hidden = false;
    authNote.textContent = state.pkce ? 'public client, pkce, no secret' : '';
    authNote.className = 'note';
  } else {
    authLine.textContent = (state.link && state.link.condition === 'unreadable')
      ? 'the saved authorization on this PC could not be opened, so there is nothing to restore.'
      : 'not authorized yet. nothing can be set on your channel until you are.';
    linkBtn.textContent = 'authorize with twitch';
    revokeBtn.hidden = true;
    authNote.textContent = state.usingShippedApp ? 'public client id, pkce — no key for you to paste' : '';
    authNote.className = 'note';
  }

  // ---- watcher switch
  const armed = Boolean(state.watching);
  const sw = $('watchToggle');
  sw.setAttribute('aria-checked', armed ? 'true' : 'false');
  $('watchWord').textContent = armed ? 'on' : 'off';

  const w = $('watchState');
  const obsNow = state.obs || {};
  const obsSuffix = obsNow.follow && obsNow.live === true ? ' (OBS live)' : '';
  if (armed) {
    const last = state.lastSend;
    w.textContent = 'on — watching steam' + obsSuffix + '. ' + lastClause(last, state.sends);
    w.className = 'note';
  } else if (state.linked) {
    w.textContent = (obsNow.follow && obsNow.live === true && obsNow.override === 'off')
      ? 'off — you turned it off while live; it comes back on at your next live start.'
      : 'off — nothing happens automatically.';
    w.className = 'note';
  } else {
    w.textContent = 'off — authorize first, then this can turn on.';
    w.className = 'note warn';
  }

  // ---- 2.4.0: OBS follow controls and status
  const obsBtn = $('obsFollowToggle');
  if (obsBtn) {
    obsBtn.setAttribute('aria-checked', obsNow.follow ? 'true' : 'false');
    $('obsFollowWord').textContent = obsNow.follow ? 'on' : 'off';
  }
  const obsSt = $('obsStatus');
  if (obsSt) {
    obsSt.textContent = obsNow.status || (obsNow.follow ? 'OBS: not connected' : 'OBS follow is off — the watcher stays under your control.');
    obsSt.className = 'note' + (obsNow.follow && (obsNow.connection === 'auth-failed' || obsNow.connection === 'unsupported') ? ' warn' : '');
  }
  const obsHostEl = $('obsHost');
  if (obsHostEl && document.activeElement !== obsHostEl) obsHostEl.value = obsNow.host || '127.0.0.1';
  const obsPortEl = $('obsPort');
  if (obsPortEl && document.activeElement !== obsPortEl) obsPortEl.value = String(obsNow.port || 4455);
  const obsPwEl = $('obsPassword');
  if (obsPwEl) obsPwEl.placeholder = obsNow.hasPassword ? 'saved — leave blank to keep' : 'password (if OBS has one)';
  const watchObsEl = $('watchObs');
  if (watchObsEl) {
    watchObsEl.textContent = obsNow.follow
      ? 'OBS: ' + (obsNow.live === true ? 'live' : obsNow.live === false ? 'offline' : 'waiting for OBS') + ' — ' + (obsNow.status || '')
      : '';
  }

  // ---- 2.4.0: launch at startup and minimize on close
  const win = state.window || {};
  const startupBtn = $('startupToggle');
  if (startupBtn) {
    startupBtn.setAttribute('aria-checked', win.launchAtStartup ? 'true' : 'false');
    $('startupWord').textContent = win.launchAtStartup ? 'on' : 'off';
    startupBtn.title = win.startupAvailable ? '' : 'needs the packaged CategoryHopper.exe';
  }
  const minBtn = $('minimizeToggle');
  if (minBtn) {
    minBtn.setAttribute('aria-checked', win.minimizeOnClose ? 'true' : 'false');
    $('minimizeWord').textContent = win.minimizeOnClose ? 'on' : 'off';
  }
  const winFine = $('windowFine');
  if (winFine && state.window && win.startupAvailable === false) {
    winFine.textContent = 'this copy is running from source, so launch at startup has no exe to register — '
      + 'use the installed or portable CategoryHopper.exe for that toggle. minimize on close is read by the launcher '
      + 'from data\\settings.json; it takes effect on the next close of the native window.';
  }

  // ---- default category
  const d = state.defaultCategory;
  document.querySelectorAll('#defaultRow .chip').forEach((chip) => {
    chip.setAttribute('aria-pressed', chip.dataset.key === d.key ? 'true' : 'false');
  });
  $('defaultNote').textContent = d.label + ' (' + d.categoryId + ')';

  // ---- games
  const games = state.games || [];
  $('gamesLede').textContent = state.scanning
    ? 'reading steam… the list fills in when the scan lands.'
    : (games.length
    ? games.length + ' installed steam game' + (games.length === 1 ? '' : 's') + ' found' +
      (state.steam && state.steam.libraries ? ' across ' + state.steam.libraries + ' librar' + (state.steam.libraries === 1 ? 'y' : 'ies') : '') + '.'
    : (state.indexError ? 'could not read steam: ' + state.indexError : 'no installed steam games found.'));

  const filter = $('gameFilter').value.trim().toLowerCase();
  const list = $('gameList');
  // The page polls every 2 s. Rebuilding the list on every poll would close an
  // open suggestion list under the user's cursor, so the list is only rebuilt
  // when something it shows actually changed.
  const signature = JSON.stringify(games.map((g) => [g.appid, g.categoryId, g.noMatch, g.game])) + '|' + filter;
  if (signature !== listSignature) {
    listSignature = signature;
    suggestOpen.clear();
    list.innerHTML = '';
    let shown = 0;
    for (const g of games) {
      const hay = (g.game + ' ' + (g.categoryName || '')).toLowerCase();
      if (filter && !hay.includes(filter)) continue;
      shown++;
      const li = document.createElement('li');

      li.appendChild(artNode(g));

      const name = document.createElement('span');
      name.className = 'gname';
      name.innerHTML = esc(g.game) + ' ' + (g.categoryId
        ? '<span class="cat">' + esc(g.categoryName || '') + ' (' + esc(g.categoryId) + ')</span>'
        : '<span class="none">— no twitch category matched</span>');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = g.categoryId ? 'set this' : 'find category';
      btn.addEventListener('click', () => (g.categoryId ? setGame(g, btn) : suggestFor(g, li, btn)));
      li.appendChild(name);
      li.appendChild(btn);
      list.appendChild(li);
    }
    $('gamesFine').textContent = games.length && !shown && filter ? 'no game matches “' + filter + '”' : '';
  }

  // ---- last set
  $('lastLine').innerHTML = state.lastSend
    ? '<b>' + esc(categoryLabel(state.lastSend)) + '</b>'
      + (state.lastSend.gameName ? ' from ' + esc(state.lastSend.gameName) : '')
      + ' at ' + esc(when(state.lastSend.at)) + '.'
    : 'nothing set yet this session.';

  const err = $('errLine');
  err.textContent = state.lastError || '';
  err.className = state.lastError ? 'note warn' : 'note';
}

/* ------------------------------------------------------------------ */
/* game art                                                            */
/* ------------------------------------------------------------------ */

// One picture per game. The row always holds a tile with the game's initials;
// the picture is laid over it and fades in only once it has actually decoded.
// That is what guarantees a broken or pending image never reaches the screen:
// until there is a picture, the tile is what you see, and it never shifts.
//
// loading="lazy" keeps a row 200 entries down from being fetched until it is
// scrolled near, and the address used is the one the server already worked out
// (portrait, header, or Steam's content-hashed header — see steam-art.js).
const artCache = new Map(); // appid -> a URL that loaded

function initials(name) {
  const clean = String(name || '').replace(/[\u00ae\u2122\u00a9]/g, '');
  const words = clean.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return '??';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function artNode(g) {
  const box = document.createElement('span');
  box.className = 'artwrap';

  const tile = document.createElement('span');
  tile.className = 'art placeholder';
  tile.setAttribute('aria-hidden', 'true');
  tile.textContent = initials(g.game);
  box.appendChild(tile);

  const known = artCache.get(g.appid);
  const src = known || g.art;
  if (!src) return box;

  const img = document.createElement('img');
  img.className = 'art';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.alt = g.game || '';
  img.addEventListener('load', () => {
    if (img.naturalWidth < 2) return; // a soft-deleted asset answers with nothing
    artCache.set(g.appid, img.src);
    img.classList.add('loaded');
    tile.setAttribute('aria-hidden', 'false');
  });
  img.addEventListener('error', () => {
    // The server's address did not load. Ask once whether it knows another
    // (a brand-new game, or art added since the cache was written), then stop
    // and leave the tile showing.
    if (img.dataset.asked) return;
    img.dataset.asked = '1';
    refreshArt(g, img);
  });
  img.src = src;
  box.appendChild(img);
  return box;
}

/** One request, only for a row on screen whose picture did not load. */
function refreshArt(g, img) {
  fetch('/api/art/' + encodeURIComponent(g.appid), { cache: 'no-store' })
    .then((r) => r.json())
    .then((b) => {
      const url = b && b.ok ? b.url : null;
      if (!url || url === img.src) return;
      img.src = url; // the load/error handlers above take it from here
    })
    .catch(() => { /* no server, no network: the tile stands */ });
}

function categoryLabel(last) {
  const id = last.categoryId || null;
  const name = last.name ? String(last.name).trim() : null;
  if (name && id) return name + ' (' + id + ')';
  if (name) return name;
  if (id) return String(id);
  return 'unknown';
}

function lastClause(last, sends) {
  if (last) {
    return 'last set ' + categoryLabel(last)
      + (last.gameName ? ' from ' + last.gameName : '')
      + ' at ' + when(last.at) + '.';
  }
  if (Number(sends) > 0) return 'it has sent ' + sends + ' update(s) but could not report the last one.';
  return 'nothing sent yet this session.';
}

function when(at) {
  if (at == null) return 'an unknown time';
  const d = new Date(Number(at));
  if (Number.isNaN(d.getTime())) return 'an unknown time';
  return d.toLocaleString();
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

// authorize: open Twitch's own approval page in a SEPARATE window, then poll
// until the server says linked. The main window never navigates — navigating it
// would carry the app away to twitch.tv and leave the user on a dead page.
$('linkBtn').addEventListener('click', async () => {
  const btn = $('linkBtn');
  btn.disabled = true;
  $('authNote').textContent = 'opening twitch…';
  $('authNote').className = 'note';
  try {
    const { status, body } = await api('/api/link', { method: 'POST' });
    if (status !== 200 || !body.ok) {
      $('authNote').textContent = (body && body.error) || 'could not start the link';
      $('authNote').className = 'note warn';
      btn.disabled = false;
      return;
    }
    const win = window.open(body.url, 'twitchAuthorize', 'width=620,height=780,menubar=no,toolbar=no');
    if (!win) {
      $('authNote').innerHTML = 'the popup was blocked. '
        + '<a href="' + esc(body.url) + '" target="_blank" rel="noopener noreferrer">open twitch’s approval page</a>.';
      $('authNote').className = 'note warn';
    } else {
      $('authNote').textContent = 'finish the approval in the window that just opened.';
    }
    startLinkPoll();
  } finally {
    btn.disabled = false;
  }
});

// revoke: says exactly what it does before it does it, because half of it
// happens on Twitch's side and cannot be undone from here.
$('revokeBtn').addEventListener('click', async () => {
  const sure = confirm(
    'Revoke authorization?\n\n'
    + 'This deletes the saved token on this PC and asks Twitch to kill the grant, '
    + 'so the app is signed out until you authorize again.'
  );
  if (!sure) return;
  const btn = $('revokeBtn');
  btn.disabled = true;
  $('authNote').textContent = 'revoking…';
  $('authNote').className = 'note';
  try {
    const { body } = await api('/api/revoke', { method: 'POST' });
    if (!body || !body.ok) {
      $('authNote').textContent = (body && body.error) || 'revoke failed';
      $('authNote').className = 'note warn';
      return;
    }
    if (body.remote === 'ok') {
      $('authNote').textContent = 'revoked here and at Twitch.';
      $('authNote').className = 'note';
    } else {
      // Honest: the local half is done, the Twitch half may not be.
      $('authNote').textContent = 'cleared on this PC, but Twitch did not confirm the revoke ('
        + (body.remote === 'unreachable' ? 'no connection' : String(body.remote))
        + '). Remove the app in Twitch settings if you want it gone there.';
      $('authNote').className = 'note warn';
    }
    await refresh();
  } finally {
    btn.disabled = false;
  }
});

let linkPoll = null;
function startLinkPoll() {
  stopLinkPoll();
  let tries = 0;
  linkPoll = setInterval(async () => {
    tries++;
    if (tries > 120) { stopLinkPoll(); return; }
    const { body } = await api('/api/state');
    if (body && body.ok && body.linked) {
      stopLinkPoll();
      state = body;
      paint();
      $('authNote').textContent = 'authorized.';
      $('authNote').className = 'note';
      $('authStorage').textContent = 'saved on this PC, encrypted — the next launch stays signed in.';
    }
  }, 1500);
}
function stopLinkPoll() { if (linkPoll) { clearInterval(linkPoll); linkPoll = null; } }

// watcher toggle
$('watchToggle').addEventListener('click', async () => {
  if (!state) return;
  const want = !state.watching;
  const sw = $('watchToggle');
  sw.disabled = true;
  $('watchState').textContent = want ? 'turning on…' : 'turning off…';
  $('watchState').className = 'note';
  try {
    const { body } = await api('/api/watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: want }),
    });
    if (body && body.error) {
      $('watchState').textContent = body.error;
      $('watchState').className = 'note warn';
    }
    await refresh();
  } finally {
    sw.disabled = false;
  }
});

// 2.4.0 — launch at windows startup / minimize on close
async function saveWindowPref(patch, noteEl) {
  if (noteEl) { noteEl.textContent = 'saving…'; noteEl.className = 'note'; }
  try {
    const { body } = await api('/api/window-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!body || body.ok !== true) {
      if (noteEl) { noteEl.textContent = (body && body.error) || 'could not save that setting.'; noteEl.className = 'note warn'; }
      await refresh();
      return;
    }
    if (noteEl) { noteEl.textContent = ''; noteEl.className = 'note'; }
    await refresh();
  } catch {
    if (noteEl) { noteEl.textContent = 'the server did not answer.'; noteEl.className = 'note warn'; }
  }
}
$('startupToggle')?.addEventListener('click', async () => {
  const want = !(state && state.window && state.window.launchAtStartup);
  await saveWindowPref({ launchAtStartup: want }, $('windowFine'));
});
$('minimizeToggle')?.addEventListener('click', async () => {
  const want = !(state && state.window && state.window.minimizeOnClose);
  await saveWindowPref({ minimizeOnClose: want }, null);
});

// 2.4.0 — OBS live state
$('obsFollowToggle')?.addEventListener('click', async () => {
  const want = !(state && state.obs && state.obs.follow);
  const { body } = await api('/api/obs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ follow: want }),
  });
  if (body && body.ok === false && $('obsNote')) {
    $('obsNote').textContent = body.error || 'could not save';
    $('obsNote').className = 'note warn';
  }
  await refresh();
});
$('obsSave')?.addEventListener('click', async () => {
  const host = $('obsHost').value.trim();
  const port = Number($('obsPort').value.trim());
  const pw = $('obsPassword').value;
  if (!host) { $('obsNote').textContent = 'give the OBS host (usually 127.0.0.1).'; $('obsNote').className = 'note warn'; return; }
  if (!Number.isInteger(port) || port < 1 || port > 65535) { $('obsNote').textContent = 'the OBS port must be a whole number 1–65535 (4455 unless you changed it).'; $('obsNote').className = 'note warn'; return; }
  const patch = { host, port };
  if (pw) patch.password = pw;
  $('obsNote').textContent = 'saving and reconnecting…';
  $('obsNote').className = 'note';
  const { status, body } = await api('/api/obs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (status !== 200 || !body || body.ok !== true) {
    $('obsNote').textContent = (body && body.error) || 'could not save the OBS settings.';
    $('obsNote').className = 'note warn';
    return;
  }
  $('obsPassword').value = '';
  $('obsNote').textContent = 'saved.' + (pw ? ' password stored encrypted.' : '');
  $('obsNote').className = 'note';
  await refresh();
});
$('obsPassword')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('obsSave').click(); });

// 2.4.0 — quit for real (the server stops; the launcher exits with it)
$('quitBtn')?.addEventListener('click', async () => {
  $('quitNote').textContent = 'quitting…';
  $('quitNote').className = 'note';
  try {
    await api('/api/quit', { method: 'POST' });
    $('quitNote').textContent = 'quit sent. this window will close with the server.';
  } catch {
    $('quitNote').textContent = 'the server did not answer.';
    $('quitNote').className = 'note warn';
  }
});

// default category chips
document.querySelectorAll('#defaultRow .chip').forEach((chip) => {
  chip.addEventListener('click', async () => {
    const { body } = await api('/api/default-category', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: chip.dataset.key }),
    });
    if (body && !body.ok) {
      $('defaultNote').textContent = body.error || 'could not save';
      $('defaultNote').className = 'note warn';
      return;
    }
    await refresh();
  });
});

// filter
$('gameFilter').addEventListener('input', () => paint());

// rescan: rebuild the library and re-ask Twitch about everything
$('rescan').addEventListener('click', async () => {
  const btn = $('rescan');
  btn.disabled = true;
  $('rescanNote').textContent = 'rescanning…';
  $('rescanNote').className = 'note';
  try {
    const { body } = await api('/api/rescan', { method: 'POST' });
    if (body && body.ok === false) {
      $('rescanNote').textContent = body.error || 'could not rescan';
      $('rescanNote').className = 'note warn';
      return;
    }
    await refresh();
    $('rescanNote').textContent = body && body.bySteamName != null
      ? 'asked twitch about ' + (body.asked || 0) + ', matched ' + (body.bySteamName || 0) + '.'
      : 'rescanned.';
  } finally {
    btn.disabled = false;
  }
});

// set a game
async function setGame(g, btn) {
  btn.disabled = true;
  const was = btn.textContent;
  btn.textContent = 'setting…';
  try {
    const payload = g.categoryId ? { categoryId: g.categoryId, gameName: g.game } : { appid: g.appid };
    const { status, body } = await api('/api/category', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (status !== 200 || !body.ok) {
      btn.textContent = 'failed';
      err(body && body.error ? body.error : 'could not set it');
      setTimeout(() => { btn.textContent = was; btn.disabled = false; }, 4000);
      return;
    }
    await refresh();
  } finally {
    if (btn.textContent === 'setting…') { btn.textContent = was; btn.disabled = false; }
  }
}

/* ------------------------------------------------------------------ */
/* suggestions for a game that did not match                           */
/* ------------------------------------------------------------------ */

// One request asks Twitch what it calls this game. The answer is a short list
// of chips; nothing is set until one is clicked, and the click both sends the
// category and records the pair, so the game is never asked about again.
const suggestOpen = new Map(); // appid -> the <li> holding the open choices

async function suggestFor(g, li, btn) {
  const prev = suggestOpen.get(g.appid);
  if (prev) { prev.remove(); suggestOpen.delete(g.appid); }

  btn.disabled = true;
  const was = btn.textContent;
  btn.textContent = 'asking twitch…';
  try {
    const { status, body } = await api('/api/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appid: g.appid }),
    });
    if (status !== 200 || !body.ok) {
      err(body && body.error ? body.error : 'could not ask twitch');
      return;
    }
    const box = document.createElement('li');
    box.className = 'suggestRow';

    if (!body.suggestions.length) {
      const p = document.createElement('span');
      p.className = 'note warn';
      p.textContent = 'twitch has no category under “' + (body.tried && body.tried.length ? body.tried[0] : g.game)
        + '”. it will not be asked again — use “type a category” below, or rescan later.';
      box.appendChild(p);
    } else {
      const head = document.createElement('span');
      head.className = 'note';
      head.textContent = 'twitch calls it one of these — pick the right one:';
      box.appendChild(head);
      for (const s of body.suggestions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = s.name + ' (' + s.id + ')';
        b.addEventListener('click', () => assign(g, s, box));
        box.appendChild(b);
      }
    }
    li.insertAdjacentElement('afterend', box);
    suggestOpen.set(g.appid, box);
  } finally {
    btn.textContent = was;
    btn.disabled = false;
  }
}

async function assign(g, s, box) {
  const buttons = box.querySelectorAll('button');
  for (const b of buttons) b.disabled = true;
  const { status, body } = await api('/api/assign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appid: g.appid, categoryId: s.id }),
  });
  if (status !== 200 || !body.ok) {
    err(body && body.error ? body.error : 'could not set it');
    for (const b of buttons) b.disabled = false;
    return;
  }
  box.remove();
  suggestOpen.delete(g.appid);
  await refresh();
}

// typed category
$('setNameBtn').addEventListener('click', setName);
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') setName(); });

async function setName() {
  const input = $('nameInput');
  const btn = $('setNameBtn');
  const wanted = input.value.trim();
  const note = $('nameNote');
  $('suggestList').innerHTML = '';
  if (!wanted) { note.textContent = 'type a category name first.'; note.className = 'note warn'; return; }
  btn.disabled = true;
  note.textContent = 'asking twitch…';
  note.className = 'note';
  try {
    const { status, body } = await api('/api/category', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: wanted }),
    });
    if (status === 200 && body.ok) {
      note.textContent = 'set: ' + categoryLabel({ categoryId: body.gameId, name: body.name });
      note.className = 'note';
      input.value = '';
      await refresh();
      return;
    }
    note.textContent = (body && body.error) || 'could not set it.';
    note.className = 'note warn';
    if (body && Array.isArray(body.suggestions) && body.suggestions.length) {
      const list = $('suggestList');
      for (const s of body.suggestions) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = s.name + ' (' + s.id + ')';
        b.addEventListener('click', async () => {
          b.disabled = true;
          const r = await api('/api/category', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ categoryId: s.id, gameName: s.name }),
          });
          if (r.status === 200 && r.body.ok) {
            note.textContent = 'set: ' + s.name + ' (' + s.id + ')';
            note.className = 'note';
            $('suggestList').innerHTML = '';
            await refresh();
          } else {
            b.disabled = false;
          }
        });
        li.appendChild(b);
        list.appendChild(li);
      }
    }
  } finally {
    btn.disabled = false;
  }
}

function err(msg) {
  const e = $('errLine');
  e.textContent = msg;
  e.className = 'note warn';
}

/* ------------------------------------------------------------------ */
/* console tab                                                         */
/* ------------------------------------------------------------------ */

// The server prints nothing to a terminal window; this is where its output
// lives. A snapshot on open, then a stream of new lines. The buffer is the
// server's own ring (500 lines), and this page trims to the same bound, so a
// long session cannot grow without limit on either end.
const CONSOLE_CAP = 500;
let consoleStarted = false;
let consoleSource = null;

function consoleLine(entry) {
  const out = $('consoleOut');
  const empty = out.querySelector('.empty');
  if (empty) empty.remove();
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  const row = document.createElement('span');
  row.className = 'ln' + (entry.level === 'warn' || entry.level === 'error' ? ' lv-' + entry.level : '');
  const ts = new Date(Number(entry.at) || Date.now()).toLocaleTimeString();
  row.innerHTML = '<span class="ts">' + esc(ts) + '</span>  ' + esc(entry.text || '');
  out.appendChild(row);
  while (out.children.length > CONSOLE_CAP) out.removeChild(out.firstChild);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function consoleEmpty(text) {
  const out = $('consoleOut');
  out.innerHTML = '';
  const span = document.createElement('span');
  span.className = 'empty';
  span.textContent = text;
  out.appendChild(span);
}

async function startConsole() {
  if (consoleStarted) return;
  consoleStarted = true;
  try {
    const { body } = await api('/api/console');
    if (body && body.ok) {
      $('consoleOut').innerHTML = '';
      for (const l of body.lines) consoleLine(l);
      if (!body.lines.length) consoleEmpty('no output yet.');
      $('conState').textContent = 'showing the last ' + body.lines.length
        + ' line' + (body.lines.length === 1 ? '' : 's') + ' of ' + body.cap + ' kept'
        + (body.dropped ? ' (' + body.dropped + ' older dropped)' : '') + '.';
      $('consoleOut').scrollTop = $('consoleOut').scrollHeight;
    } else {
      consoleEmpty('the server did not answer; start.bat may not be running.');
    }
  } catch {
    consoleEmpty('the server is not answering. start.bat on the PC that runs it, then try again.');
    $('conState').textContent = 'offline';
    consoleStarted = false;
    return;
  }
  if (consoleSource) consoleSource.close();
  consoleSource = new EventSource('/api/console/stream');
  consoleSource.onmessage = (ev) => {
    try { consoleLine(JSON.parse(ev.data)); } catch { /* one unreadable line is not fatal */ }
  };
  consoleSource.onerror = () => {
    // EventSource reconnects by itself; the note tells the user why it paused.
    $('conState').textContent = 'stream paused — retrying…';
  };
}

$('conClear').addEventListener('click', () => {
  consoleEmpty('cleared here. the server keeps its own copy; open another tab and it is back.');
  $('conState').textContent = 'cleared';
});

$('conPing').addEventListener('click', async () => {
  // Proves the stream is live without touching anything that matters.
  await api('/api/state');
  $('conState').textContent = 'asked the server for a fresh state; any answer appears here.';
});

/* ------------------------------------------------------------------ */
/* updates: switches, manual check, notice, apply                      */
/* ------------------------------------------------------------------ */

// Same rule as RNGesus: a failed check is never rendered as "up to date".
// A result with a `reason` is its own state and says what stopped it.
const UPDATE_REASON_TEXT = {
  'github-unreachable': 'GitHub could not be reached at all, so this machine has no route to it right now.',
  'github-timeout': 'GitHub did not answer in time, which usually means a slow or flaky connection.',
  'rate-limited': 'GitHub is rate-limiting this machine. It allows 60 unauthenticated checks an hour; wait a few minutes.',
  'no-release': 'the repository has no published release to compare against.',
  'github-error': 'GitHub answered, but with an error rather than a release.',
  'bad-response': 'GitHub answered with something that is not a release.',
  'version-unparseable': 'this build\'s own version number could not be read, so there is nothing to compare a release against.',
};

const updatePrefs = { checkOnLaunch: true, checkDaily: true };
const updateState = {
  status: 'idle',
  current: null,
  latest: null,
  reason: null,
  reused: false,
  reusedAgoMs: null,
  at: null,
  answer: null,
};
let shownTimerAt = 0;
const UPDATE_DISMISS_KEY = 'categoryhopper.updateDismissed';
const UPDATE_TOLD_KEY = 'categoryhopper.updateOutcomeTold';

function runningVersion() {
  return state && state.app && state.app.version ? String(state.app.version) : null;
}

function isHttpUrl(v) {
  return typeof v === 'string' && /^https?:\/\//i.test(v);
}

function ageText(ms) {
  const secs = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  return secs < 90 ? secs + ' s' : Math.round(secs / 60) + ' min';
}

function paintUpdateSwitches() {
  const rows = [
    ['updateLaunch', 'updateLaunchWord', 'checkOnLaunch'],
    ['updateDaily', 'updateDailyWord', 'checkDaily'],
  ];
  for (const [id, wordId, key] of rows) {
    const el = $(id);
    if (el) el.setAttribute('aria-checked', updatePrefs[key] ? 'true' : 'false');
    const word = $(wordId);
    if (word) word.textContent = updatePrefs[key] ? 'on' : 'off';
  }
  const note = $('updateSwitchNote');
  if (!note) return;
  const l = updatePrefs.checkOnLaunch;
  const d = updatePrefs.checkDaily;
  note.textContent = l && d
    ? 'checks when the app opens, and again 24 hours after the last check while it is left open.'
    : l ? 'checks when the app opens. no timer check while it stays open.'
      : d ? 'no check on launch. an app left open checks 24 hours after the last check.'
        : 'no automatic checks. "check for update" is the only route.';
}

async function loadUpdatePrefs() {
  try {
    const res = await fetch('/api/settings', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.update && typeof data.update === 'object') {
        if (typeof data.update.checkOnLaunch === 'boolean') updatePrefs.checkOnLaunch = data.update.checkOnLaunch;
        if (typeof data.update.checkDaily === 'boolean') updatePrefs.checkDaily = data.update.checkDaily;
      }
    }
  } catch { /* server gone: defaults describe a normal install */ }
  paintUpdateSwitches();
  return updatePrefs;
}

async function saveUpdatePrefs(patch) {
  const before = { ...updatePrefs };
  Object.assign(updatePrefs, patch);
  paintUpdateSwitches();
  let ok = false;
  let data = null;
  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update: patch }),
    });
    data = await res.json().catch(() => null);
    ok = res.ok && data && data.ok === true;
  } catch { ok = false; }
  if (!ok) {
    updatePrefs.checkOnLaunch = before.checkOnLaunch;
    updatePrefs.checkDaily = before.checkDaily;
    paintUpdateSwitches();
    const st = $('updateStatus');
    if (st) {
      st.textContent = 'that setting could not be saved. it is still '
        + (before.checkOnLaunch ? 'checking on launch' : 'not checking on launch')
        + ' and ' + (before.checkDaily ? 'checking daily' : 'not checking daily') + '.';
      st.className = 'note warn';
    }
    return false;
  }
  if (data && data.update) {
    updatePrefs.checkOnLaunch = Boolean(data.update.checkOnLaunch);
    updatePrefs.checkDaily = Boolean(data.update.checkDaily);
    paintUpdateSwitches();
  }
  if (patch.checkOnLaunch === true && before.checkOnLaunch === false) {
    void checkForUpdate({ trigger: 'launch' });
  }
  return true;
}

function paintUpdateState() {
  const el = $('updateStatus');
  if (!el) return;
  const s = updateState;
  const reuse = s.reused ? ' (reuses the check from ' + ageText(s.reusedAgoMs) + ' ago.)' : '';
  el.className = 'note';
  if (s.status === 'checking') {
    el.textContent = 'checking for an update…';
  } else if (s.status === 'uptodate') {
    el.className = 'note';
    el.textContent = 'up to date: you are running ' + (s.current || 'this build')
      + ', and ' + (s.latest || s.current || 'that release') + ' is the newest release.' + reuse;
  } else if (s.status === 'available') {
    el.className = 'note';
    el.textContent = 'update available: ' + (s.current || 'this build') + ' → ' + s.latest
      + '. use "update now" on the notice, or open the release page.' + reuse;
  } else if (s.status === 'failed') {
    el.className = 'note warn';
    const why = UPDATE_REASON_TEXT[s.reason] || ('(' + (s.reason || 'unknown reason') + ')');
    el.textContent = 'could not complete the update check. ' + why
      + ' you are running ' + (s.current || 'this build')
      + '. this check did not confirm whether a newer release exists, so it says nothing either way about being current.';
  } else {
    el.className = 'note';
    el.textContent = 'automatic update checks are off. "check for update" asks GitHub now.';
  }
}

/** Turn a server answer into the page's state. A reason always wins. */
function resultFromAnswer(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    return { status: 'failed', reason: 'bad-response', current: runningVersion() };
  }
  const current = answer.current || runningVersion() || null;
  if (answer.reason) return { status: 'failed', reason: String(answer.reason), current, answer };
  if (typeof answer.latest !== 'string' || !answer.latest) {
    return { status: 'failed', reason: 'bad-response', current, answer };
  }
  return {
    status: answer.available ? 'available' : 'uptodate',
    current,
    latest: answer.latest,
    reason: null,
    reused: Boolean(answer.reused),
    reusedAgoMs: Number.isFinite(answer.reusedAgoMs) ? answer.reusedAgoMs : null,
    answer,
  };
}

async function fetchUpdateState({ force = false, fresh = false } = {}) {
  const query = force ? '?force=1' : (fresh ? '?fresh=1' : '');
  try {
    const res = await fetch('/api/update/check' + query, { cache: 'no-store' });
    if (!res.ok) return { status: 'failed', reason: 'github-error', current: runningVersion() };
    return resultFromAnswer(await res.json());
  } catch {
    return { status: 'failed', reason: 'github-unreachable', current: runningVersion() };
  }
}

function applyUpdateResult(result) {
  updateState.status = result.status;
  updateState.current = result.current || runningVersion() || null;
  updateState.latest = result.latest || null;
  updateState.reason = result.reason || null;
  updateState.reused = Boolean(result.reused);
  updateState.reusedAgoMs = result.reusedAgoMs || null;
  updateState.at = Date.now();
  updateState.answer = result.answer || null;
  if (result.status === 'available') showUpdateNotice(result.answer);
  paintUpdateState();
}

async function checkForUpdate({ trigger = 'launch' } = {}) {
  if (typeof fetch !== 'function' || updateState.status === 'checking') return updateState;
  if (trigger !== 'manual' && !updatePrefs.checkOnLaunch) {
    updateState.status = 'idle';
    paintUpdateState();
    return updateState;
  }
  const force = trigger === 'manual';
  if (force) {
    try { sessionStorage.removeItem(UPDATE_DISMISS_KEY); } catch { /* private mode */ }
  }
  updateState.status = 'checking';
  paintUpdateState();
  const result = await fetchUpdateState({ force, fresh: !force });
  applyUpdateResult(result);
  return updateState;
}

async function runManualUpdateCheck() {
  const btn = $('btnUpdateCheck');
  if (!btn || btn.disabled) return;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'checking…';
  try {
    await checkForUpdate({ trigger: 'manual' });
  } finally {
    btn.textContent = original;
    btn.disabled = false;
  }
}

function setUpdateNoticeMode() {
  // Kept simple: the card's own fields and buttons say the mode.
}

function hideUpdateNoticeFields() {
  const text = $('updatePopText');
  if (text) { text.hidden = true; text.textContent = ''; }
  const note = $('updatePopNote');
  if (note) { note.hidden = true; note.textContent = ''; }
  const log = $('updatePopLog');
  if (log) { log.hidden = true; log.textContent = ''; }
  const versionLine = $('updatePopVersionLine');
  if (versionLine) versionLine.hidden = false;
  const apply = $('btnUpdateApply');
  if (apply) { apply.hidden = true; apply.disabled = false; apply.textContent = 'update now'; }
  const link = $('updatePopLink');
  if (link) link.hidden = false;
}

function showUpdateNotice(answer) {
  const pop = $('updatePop');
  if (!pop || !answer || !answer.available) return;
  try { if (sessionStorage.getItem(UPDATE_DISMISS_KEY) === '1') return; } catch { /* private mode */ }
  const assetOk = isHttpUrl(answer.assetUrl);
  const pageOk = isHttpUrl(answer.url);
  if (!assetOk && !pageOk) return;
  hideUpdateNoticeFields();

  const link = $('updatePopLink');
  if (link) {
    link.href = assetOk ? answer.assetUrl : answer.url;
    link.textContent = assetOk ? 'download the installer' : 'open the release page';
  }
  const apply = $('btnUpdateApply');
  if (apply) {
    apply.hidden = !assetOk;
    apply.disabled = false;
    apply.textContent = 'update now';
    if (assetOk) {
      apply.dataset.version = answer.latest || '';
      apply.title = 'download and install version ' + (answer.latest || 'the new build') + ', then restart the app';
    } else {
      delete apply.dataset.version;
      apply.removeAttribute('title');
    }
  }
  $('updatePopTitle').textContent = 'a newer CategoryHopper exists';
  $('updatePopVersion').textContent = answer.latest || '–';
  $('updatePopCurrent').textContent = answer.current || runningVersion() || '–';
  pop.hidden = false;
}

function updateOutcomeTold(outcome) {
  const key = outcome && outcome.at ? String(outcome.at) : '';
  if (!key) return false;
  try { return sessionStorage.getItem(UPDATE_TOLD_KEY) === key; } catch { return false; }
}

function markUpdateOutcomeTold(outcome) {
  const key = outcome && outcome.at ? String(outcome.at) : '';
  if (!key) return;
  try { sessionStorage.setItem(UPDATE_TOLD_KEY, key); } catch { /* private mode */ }
}

function showUpdateOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') return;
  const pop = $('updatePop');
  if (!pop) return;
  const applied = outcome.status === 'applied';
  const partial = outcome.status === 'partial';
  const wrongTree = outcome.status === 'wrong-tree';
  if (!applied && !partial && !wrongTree && outcome.status !== 'failed' && outcome.status !== 'unreadable') return;

  hideUpdateNoticeFields();
  const versionLine = $('updatePopVersionLine');
  if (versionLine) versionLine.hidden = true;
  const link = $('updatePopLink');
  if (link) link.hidden = true;
  const apply = $('btnUpdateApply');
  if (apply) { apply.hidden = true; apply.disabled = false; }

  $('updatePopTitle').textContent = applied
    ? 'CategoryHopper updated'
    : (partial ? 'the update did not finish'
      : (wrongTree ? 'that update was for another copy' : 'the update did not apply'));

  const text = $('updatePopText');
  if (text) {
    text.hidden = false;
    if (applied) {
      text.textContent = 'the new version finished installing and the app restarted on ' + outcome.running + '.';
    } else if (wrongTree) {
      text.textContent = 'an update was started from a different folder of this app and this copy is not the one it installed into. nothing here has changed.';
    } else if (partial) {
      text.textContent = 'the installer stopped before it finished. the app reports ' + outcome.running
        + (outcome.target ? ' and was being updated to ' + outcome.target : '') + ', so the files may be mixed.';
    } else {
      text.textContent = (outcome.running ? 'you are still running ' + outcome.running : 'the app did not change')
        + (outcome.target ? ', not ' + outcome.target : '') + '.';
    }
  }

  const note = $('updatePopNote');
  if (note) {
    note.hidden = false;
    if (applied) {
      note.textContent = 'your settings, category map and twitch link were not touched.'
        + (outcome.installDir ? ' installed in ' + outcome.installDir : '');
    } else if (wrongTree) {
      note.textContent = 'two copies of CategoryHopper are sharing one data folder. close the other one and update the copy you actually use.';
    } else if (partial) {
      note.textContent = 'your data folder was not touched. reinstall from the release page to be sure of a clean copy.';
    } else if (outcome.failure === 'tree-not-replaced') {
      note.textContent = 'the installer reported success but the files in this folder did not change. reinstall from the release page.';
    } else if (outcome.stage) {
      note.textContent = 'it stopped at: ' + String(outcome.stage).replace(/-/g, ' ') + '.';
    } else {
      note.textContent = 'the installer did not finish.';
    }
  }

  const log = $('updatePopLog');
  if (log && !applied && outcome.logPath) {
    log.hidden = false;
    log.textContent = 'log: ' + outcome.logPath;
  }
  pop.hidden = false;
}

async function checkPendingOutcome() {
  let outcome = null;
  try {
    const res = await fetch('/api/update/pending', { cache: 'no-store' });
    if (res.ok) outcome = (await res.json()).outcome;
  } catch { return; }
  if (!outcome) return;
  if (outcome.status !== 'applied' && outcome.status !== 'failed'
    && outcome.status !== 'partial' && outcome.status !== 'unreadable'
    && outcome.status !== 'wrong-tree') return;
  if (outcomeTold(outcome)) return;
  showUpdateOutcome(outcome);
  markUpdateOutcomeTold(outcome);
}

function outcomeTold(outcome) { return updateOutcomeTold(outcome); }

function applyFailureText(body, status) {
  const reason = body && body.reason ? String(body.reason) : '';
  if (reason === 'size-mismatch') {
    const exp = body.expected == null ? 'the size the release lists' : body.expected + ' bytes';
    const act = body.actual == null ? 'a different size' : body.actual + ' bytes';
    return 'the download did not match the release: ' + act + ' arrived, ' + exp + ' was expected. nothing was installed.';
  }
  if (reason === 'sha256-mismatch') {
    return 'the download failed its checksum, so it was deleted. nothing was installed.';
  }
  if (reason === 'no-update-available') {
    return 'that update is no longer offered. check for update again before trying.';
  }
  if (reason === 'no-installer-asset' || status === 409) {
    return 'this release has no installer to download automatically. use the link to get it from the release page.';
  }
  if (reason === 'updater-not-started') {
    return 'the installer could not be started. nothing was installed.';
  }
  if (reason === 'download-failed') {
    const detail = body && body.detail ? ' (' + body.detail + ')' : '';
    return 'the download did not complete' + detail + '. nothing was installed.';
  }
  return 'the update could not be prepared. nothing was installed.';
}

async function applyUpdate() {
  const apply = $('btnUpdateApply');
  const note = $('updatePopNote');
  const version = apply && apply.dataset.version ? apply.dataset.version : 'the new version';
  if (apply) { apply.disabled = true; apply.textContent = 'downloading…'; }
  if (note) {
    note.hidden = false;
    note.textContent = 'downloading version ' + version + ' and checking the file… the app restarts when it is ready.';
  }
  let res;
  let body = null;
  try {
    res = await fetch('/api/update/apply', { method: 'POST', cache: 'no-store' });
    body = await res.json().catch(() => null);
  } catch {
    if (note) note.textContent = 'the app is restarting to finish the update.';
    return;
  }
  if (res.ok && body && body.ok) {
    if (note) note.textContent = 'installing… the app will reopen by itself.';
    if (apply) apply.textContent = 'restarting…';
    return;
  }
  if (apply) { apply.disabled = false; apply.textContent = 'try again'; }
  if (note) note.textContent = applyFailureText(body, res.status);
  const log = $('updatePopLog');
  if (log) { log.hidden = true; log.textContent = ''; }
}

/** The server's 24 h timer writes its answer into /api/state. Consume each once. */
function consumeUpdateTimer() {
  const timer = state && state.update && state.update.timer;
  if (!timer || !timer.at || timer.at === shownTimerAt) return;
  shownTimerAt = timer.at;
  if (updateState.status === 'checking') return;
  const result = resultFromAnswer(timer.answer);
  if (result.status !== 'failed') {
    updateState.status = result.status;
    updateState.current = result.current || runningVersion() || null;
    updateState.latest = result.latest || null;
    updateState.reason = null;
    updateState.reused = false;
    updateState.reusedAgoMs = null;
    updateState.at = Date.now();
    updateState.answer = result.answer || null;
    if (result.status === 'available') showUpdateNotice(result.answer);
  } else {
    updateState.status = 'failed';
    updateState.reason = result.reason;
    updateState.current = result.current || runningVersion() || null;
    updateState.latest = null;
    updateState.reused = false;
    updateState.at = Date.now();
  }
  paintUpdateState();
}

for (const [id, key] of [['updateLaunch', 'checkOnLaunch'], ['updateDaily', 'checkDaily']]) {
  const el = $(id);
  if (el) el.addEventListener('click', () => {
    const patch = {};
    patch[key] = !updatePrefs[key];
    void saveUpdatePrefs(patch);
  });
}
$('btnUpdateCheck').addEventListener('click', () => { void runManualUpdateCheck(); });

if ($('updateDismiss')) {
  $('updateDismiss').addEventListener('click', () => {
    const pop = $('updatePop');
    if (pop) pop.hidden = true;
    try { sessionStorage.setItem(UPDATE_DISMISS_KEY, '1'); } catch { /* private mode */ }
  });
}
if ($('btnUpdateApply')) {
  $('btnUpdateApply').addEventListener('click', () => { void applyUpdate(); });
}

/* ------------------------------------------------------------------ */
/* service worker + install                                            */
/* ------------------------------------------------------------------ */

// The service worker is what lets the app open as its own window from the
// installed shortcut, with the shell available when the server is briefly
// restarting. It is registered only over http on localhost, which is exactly
// where this app runs.
if ('serviceWorker' in navigator) {
  // The new worker announces its shell version when it takes over; a page
  // still running another build reloads once, so the window never mixes
  // two versions (e.g. old app.js with new index.html).
  navigator.serviceWorker.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.type !== 'categoryhopper-shell' || !d.version) return;
    const build = String(d.version).replace(/^v/, '');
    if (PAGE_BUILD && build && build !== PAGE_BUILD) reloadOnceFor(build);
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      /* no worker: the app still works, it just opens as a normal tab */
    });
  });
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  $('installBtn').hidden = false;
});
window.addEventListener('appinstalled', () => {
  deferredInstall = null;
  $('installBtn').hidden = true;
});
$('installBtn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  try { await deferredInstall.userChoice; } catch { /* dismissed */ }
  deferredInstall = null;
  $('installBtn').hidden = true;
});
if (matchMedia('(display-mode: standalone)').matches) $('installBtn').hidden = true;

/* ------------------------------------------------------------------ */
/* go                                                                  */
/* ------------------------------------------------------------------ */

const startTab = (() => { try { return localStorage.getItem('categoryhopper.tab'); } catch { return null; } })();showTab(startTab === 'console' ? 'console' : 'app');

refresh();
// The page polls so the "last set" line stays true while a game starts or
// stops without anybody clicking. 2 s, only while this window is visible.
pollTimer = setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, 2000);

// Tell the launcher-owned server this window is still open. The stream stays
// up while the page is alive (also minimized); closing the window ends it and
// the server stops itself shortly after. EventSource reconnects on its own,
// so a reload never looks like a closed window.
const presenceSource = new EventSource('/api/presence');

// Update housekeeping: report a just-finished install first, then run the
// launch check only when the user's own switch is on.
(async () => {
  await loadUpdatePrefs();
  await checkPendingOutcome();
  if (updatePrefs.checkOnLaunch) await checkForUpdate({ trigger: 'launch' });
  else { updateState.status = 'idle'; paintUpdateState(); }
})();
