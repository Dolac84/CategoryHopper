'use strict';
/* public/app.js — the page. Plain DOM, no framework, no build step.
 *
 * Everything the browser knows comes from /api/state. No token is in this
 * file, none is in the page, and none is in the response: the server holds
 * what it holds and answers with booleans and dates. */

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ */
/* accent colour                                                       */
/* ------------------------------------------------------------------ */

// One property drives the whole app: --accent, plus --on-accent for the text
// that sits on top of it. The value lives in the html element's data-accent
// attribute, which styles.css turns into those two properties, so every
// accent use follows without a single hardcoded colour in this file.
const ACCENTS = [
  'hopper-orange', 'signal-teal', 'cold-cyan', 'plasma-magenta',
  'acid-lime', 'dusk-violet', 'ember-amber', 'burnt-rose',
];
const ACCENT_KEY = 'categoryhopper.accent';

function applyAccent(name) {
  const chosen = ACCENTS.includes(name) ? name : ACCENTS[0];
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
$('accent').addEventListener('change', (e) => applyAccent(e.target.value));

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

async function refresh() {
  try {
    const { body } = await api('/api/state');
    if (!body || !body.ok) return false;
    state = body;
    document.body.classList.remove('offline');
    paint();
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
  if (armed) {
    const last = state.lastSend;
    w.textContent = 'on — watching steam. ' + lastClause(last, state.sends);
    w.className = 'note';
  } else if (state.linked) {
    w.textContent = 'off — nothing happens automatically.';
    w.className = 'note';
  } else {
    w.textContent = 'off — authorize first, then this can turn on.';
    w.className = 'note warn';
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
/* service worker + install                                            */
/* ------------------------------------------------------------------ */

// The service worker is what lets the app open as its own window from the
// installed shortcut, with the shell available when the server is briefly
// restarting. It is registered only over http on localhost, which is exactly
// where this app runs.
if ('serviceWorker' in navigator) {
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
