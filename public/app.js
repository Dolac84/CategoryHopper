'use strict';
/* public/app.js — the page. Plain DOM, no framework, no build step.
 *
 * Everything the browser knows comes from /api/state. There is no token in
 * this file, none in the page, and none in the response: the server holds
 * what it holds and answers with booleans and dates. */

const $ = (id) => document.getElementById(id);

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
});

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
  const { body } = await api('/api/state');
  if (!body || !body.ok) return;
  state = body;
  paint();
}

/* ------------------------------------------------------------------ */
/* paint                                                               */
/* ------------------------------------------------------------------ */

function paint() {
  if (!state) return;

  $('ver').textContent = state.app.version;
  $('foot').textContent = state.app.name + ' ' + state.app.version
    + ' — twitch tokens are held in memory only and discarded when this window closes';

  // ---- authorize
  const linkBtn = $('linkBtn');
  const authLine = $('authLine');
  const authNote = $('authNote');
  if (state.linked) {
    authLine.innerHTML = 'authorized as <b>' + esc(state.login || 'your channel') + '</b>.';
    linkBtn.textContent = 're-authorize';
    authNote.textContent = state.pkce ? 'public client, pkce, no secret' : '';
    authNote.className = 'note';
  } else {
    authLine.textContent = 'not authorized yet. nothing can be set on your channel until you are.';
    linkBtn.textContent = 'authorize with twitch';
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

  const filter = $('gameFilter').value.trim().toLowerCase();  const list = $('gameList');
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
/* go                                                                  */
/* ------------------------------------------------------------------ */

refresh();
// The page polls so the "last set" line stays true while a game starts or
// stops without anybody clicking. 2 s, only while this window is visible.
pollTimer = setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, 2000);
