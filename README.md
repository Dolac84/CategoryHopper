# CategoryHopper

Sets your Twitch category to whatever Steam game you are playing. That is the
whole app: no roulette, no library browser, no stats.

Version 2.4.0. One exe carries the app and its Node runtime, and owns a real
window with no browser toolbar.

New in 2.4.0:

- **launch at windows startup** (a switch under **this PC**). On writes one
  per-user value, `CategoryHopper` under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, pointing at the quoted
  `CategoryHopper.exe` — no admin, no shortcut, idempotent. Off deletes it.
  A portable copy re-points the value every time it starts from its new folder
  and refuses to register a path with no exe behind it. Saved in
  `data\settings.json` as `launchAtStartup`.
- **minimize on close** (same block). On: the window's X hides the window and
  leaves the app, its Node server and the watcher running; the tray icon is
  the way back. Off: closing behaves exactly as in 2.1.1 (launcher, server and
  port all end). Saved as `minimizeOnClose`; the launcher re-reads
  `settings.json` on every close, so the toggle applies without a restart.
  **quit CategoryHopper** in the same block is a real exit (and the tray menu
  has **Exit**).
- **a notification-area tray icon** while the app runs: the app icon, tooltip
  CategoryHopper, left click opens the window, right click gives **Open
  CategoryHopper / Start watcher (off) or Stop watcher (running) / Exit
  CategoryHopper**. The watcher entry reads the live state each time the menu
  opens. Written directly against Win32 (`Shell_NotifyIconW` + a popup menu)
  through `windows-sys`, which was already in the tree — no new crate and no
  new npm package.
- **OBS live state drives the watcher** (new **obs live state** block). With
  **follow OBS live state** on, CategoryHopper connects to OBS Studio's
  obs-websocket 5.x server (default `127.0.0.1:4455`, password from OBS →
  Tools → WebSocket Server Settings): OBS going live turns the watcher on,
  the stream ending turns it off. While live, the watcher switch is still
  yours: turning it off by hand keeps it off until the *next* live start
  (OBS saying "still live" never re-arms it); turning it on by hand stays on
  until the stream ends. The password is stored encrypted in `data\obs.enc`
  with the same machine-keyed AES-256-GCM scheme as the Twitch link — never
  in `settings.json`, never in `/api/state`, never in the console. With
  follow off, or OBS not reachable, or a rejected password, the status line
  says which ("OBS: not connected", "OBS: password rejected") and the manual
  toggle keeps working. No new npm dependency: the client is built on Node's
  own global `WebSocket` and `crypto`.
- the presence watchdog that stops a launcher-owned server 15 s after the
  page's stream closes no longer stops an app hidden in the tray
  (`POST /api/tray` tells the server the window is hidden).

New in 2.3.2:

- **the headband now sits behind the face.** On the viewer-left side the
  Twitch-violet band was drawn over the rabbit's cheek and eye. It is now
  drawn over the ears and behind the opaque cream head, so the face's ink
  outline and the slash / X eye stay on top, while the band still crosses the
  left ear and tucks behind the head edge. The white die-cut keyline is still
  one envelope around rabbit + headset, and the app icon is regenerated from
  the same SVG.

New in 2.3.1:

- **the rabbit mascot, redrawn from the reference.** 2.3.0's rabbit was drawn
  from written measurements and did not look like the stickers. Both the header
  mark (`public/icons/mark.svg`) and the app icon
  (`assets/CategoryHopper-icon.svg`) are now traced from a reference GIF frame:
  the real ear blades, the V notch between them, the head and chin corners, and
  the slash / X / arc face at their reference positions. The rabbit silhouette
  matches the reference outline at 0.98 IoU. The Twitch-violet (`#9146FF`)
  headset is redrawn to the same reference proportions: band across the crest,
  one ear cup on the viewer-right at eye-band height, boom mic with a capsule.
  Still vector, still one sticker, still unofficial rabbit-tech-styled work
  after rabbit inc.'s sticker pack.

New in 2.3.0:

- **a new rabbit-tech mascot.** The old white running rabbit and Twitch glyph
  are replaced by a head-only rabbit sticker in the rabbit-tech style: cream
  fill, black line, thick white keyline, two blade ears and the canonical
  slash / X / arc face, wearing a Twitch-violet (`#9146FF`) headset with one
  ear cup and a boom mic. The header mark is now vector SVG
  (`public/icons/mark.svg`), so it stays crisp at the 40 px bar size and at any
  zoom, and still reads on every accent colour and on the light theme. The app
  icon is redrawn from the same mascot on the Twitch-violet tile
  (`assets/CategoryHopper-icon.svg`), and the icons are rendered from it.
- The style is referenced from rabbit inc.'s sticker pack; it is unofficial
  artwork, not rabbit's and not endorsed by them.

New in 2.2.2:

- **the first page after an update is the new page.** The old service worker
  stayed in charge of the first load after an update and answered `app.js` and
  `styles.css` from its old cache, so a freshly installed 2.2.1 could still
  show the previous version (lowercase title, old 17-click rainbow). The page
  now asks for versioned files (`/app.js?v=2.2.2`, `/styles.css?v=2.2.2`),
  the worker is network-first with `no-store` and uses the cache only when the
  server is unreachable, and a page running a different build than the server
  reloads itself once.
- **bigger outlined header mark.** The rabbit + Twitch logo is 40 px (was 32)
  inside the same 50 px top bar, with a thin black outline so it stands out on
  the bright accents and the light theme.
- **the top bar reads CategoryHopper** literally, not only through a CSS rule.

New in 2.2.1:

- **the in-app update actually applies.** 2.1.1 and 2.2.0 killed the update
  stub as the app exited: the launcher ends the job holding its server when
  the window closes or the server exits, and the staged updater was in that
  job, so the installer never ran. The launcher now sees the pending handoff
  and leaves the updater running. The stub also no longer spawns a hidden
  PowerShell helper to delete its `%TEMP%` copy (that spawn was what printed
  `error 2147942632 (0x800700e8) when launching powershell.exe`); the app
  deletes the folder itself on its next start.
- **the update result is honest.** The bundled app now ships `package.json`
  (and older trees without it are read from `server.js`), so a clean install
  is no longer called "the files may be mixed". A pending record for a
  version older than the one running is cleared quietly.
- **stopping the rainbow.** After the 17-click easter egg is on, 3 clicks on
  the bunny turn it off and give the theme back; picking any theme from the
  list also stops it.
- **the title bar says CategoryHopper.** The body rule lowercases the page, so
  the header title had been showing "categoryhopper"; the header title is now
  left in its own case (the window title and page title already were).
- **theme scrollbars.** The default grey OS scrollbar is replaced by one drawn
  from the theme: a thin track in the line colour and a rounded accent-coloured
  thumb that brightens on hover and darkens while dragged. It follows the
  accent picker, light/dark, and the rainbow easter egg (the thumb reads the
  same animated accent).

New in 2.2.0:

- **Twitch Violet and Carcosan Blood.** The "dusk violet" accent is now
  **Twitch Violet** in Twitch's own purple, `#9146FF` (the same purple the
  icon uses), with white text on the header like Twitch's own; "ember amber"
  is renamed **Carcosan Blood** and keeps its colour. A saved old setting
  still works: the old name is read as the new one and saved back under it.
- **the window remembers its size.** The first launch opens at 1120x860, the
  size the 2.1.1 window opened at. Closing the window saves its size to
  `data\window.json`, and the next launch opens at that; the window stays
  freely resizable (minimum 720x520).
- **the white header logo.** The rabbit and Twitch mark from the app icon,
  in white with no purple tile, so the header colour runs behind it.
- **17 clicks on the bunny.** A hidden one: click the logo 17 times and every
  coloured part of the interface slowly cycles through an RGB rainbow with a
  neon glow; 3 more clicks (or picking a theme) turn it off. The count and the
  state are not saved -- a reload starts clean. With `prefers-reduced-motion`
  the rainbow still comes on but holds one colour instead of cycling.

New in 2.1.1:

- **the server stops when the window closes.** Closing the WebView2 window now
  ends the Node server at once; the Edge fallback window gets its own Edge
  profile so the launcher can wait for that window and stop the server with it;
  and the server itself now stops when the page that was showing it goes away.
  2.0.0 opened an Edge `--app=` window and then waited on the server, so
  closing the window left both the launcher and the server running.
- **the installer gets past a leftover process.** An upgrade no longer stops at
  "Setup was unable to automatically close all applications": it ends any
  `CategoryHopper.exe` / `node.exe` running from the folder it is installing
  into (other folders are left alone), and names the process and path if it
  could not.

New in 2.1.0:

- **update system**, same design as RNGesus: an unauthenticated GitHub release
  check, `check on launch` and `check daily` switches (both on by default), a
  server-side 24 h timer with a shared 90 s rate-limit floor, a manual
  **check for update** button in **maintenance**, and **update now** on the
  notice. An update downloads the installer to `data\updates\`, verifies its
  size and sha256, hands off to a detached stub, installs silently, relaunches
  and reconciles the result on the next boot. Nothing installs on its own.
- **an app icon**: a white rabbit hopping across Twitch purple (`#9146FF`) with
  the Twitch glitch mark. It is the exe icon, installer icon, taskbar/window
  icon, favicon and PWA icon set.
- **no browser navigation bar**: the window is now a native window owned by
  `CategoryHopper.exe` and filled by WebView2. If WebView2 is unavailable, the
  launcher falls back to the old Edge `--app=` window and says so in
  `launcher.log`.

New in 2.0.0 — the app became a single exe:

- **`CategoryHopper.exe`** is the entry point. It carries its own Node runtime
  and the app inside it, so **Node.js no longer has to be installed** and there
  is nothing to keep on PATH. Double-click it; it unpacks once, starts the
  server and opens the window.

New in 1.2.0:

- **game art** in the installed-games list, from Steam's own CDN, no key
- **accent colours** — eight choices from the dropdown in the header, remembered
- **an in-app console tab** — the server runs with no window and its output
  lives there
- **stays signed in** — the refresh token is kept on this PC, encrypted, with a
  **revoke authorization** button that kills it here and at Twitch

It is lifted out of RNGesus, so the fiddly part — matching a Steam game name to
a Twitch category — is RNGesus's own code, widened. Everything it learns, it
learns on your machine, from your own Twitch login. There is no data file to
refresh, no snapshot to download, and no key to keep alive.

---

## how to run it

Nothing to install first. Double-click **`CategoryHopper.exe`**.

It unpacks its own runtime once (a few seconds the first time, ~2 s after
that), starts the server with no window, then opens a native WebView2 window
titled CategoryHopper — no address bar, no tabs. A second double-click just
opens the window again. If WebView2 is missing, it falls back to the old Edge
`--app=` window and logs that in `data\launcher.log`. `start.bat` is kept only
so a shortcut pointing at it still works.

From a terminal, in this folder:

```
CategoryHopper.exe --no-open
```

then open <http://localhost:4780> yourself. Run with `--no-open` it prints to
that terminal, which is the point: the silence is for the double-click path.

**The server is silent.** Started from the exe it writes nothing to a console
window. Everything it would have printed goes to the app's **console** tab and to
`data/server.log` (capped, rotated). If it fails before the app can be reached,
the exe shows a message box naming `data\server-console.log` and
`data\launcher.log`, so a startup failure is still visible.
`CATEGORYHOPPER_ECHO=1` in the environment puts it back on stdout for a
debugging run.

Close the app window to stop it (or Ctrl-C the server, in the terminal path).
Closing the window that started the server also stops the server: the Rust
launcher holds a kill-on-close job object around its Node child. If you end
`CategoryHopper.exe` in Task Manager, the server it started ends too. A second
window opened against an already-running server does not own it, so closing
that second window leaves the first instance running.

### installing it as an app

With the app open, the **install app** button appears in the tab bar once the
browser offers it. Install, then launch it from the Start menu or the shortcut
it creates: it opens as its own window, no address bar. If the server is not
running, the installed window says **server not running** and how to start it
rather than hanging on a blank page.

`CategoryHopper.exe` is what starts the server. The PWA is only the window in
front of it.


---

## the one button that matters

**authorize with twitch**, at the top of the page.

One click opens Twitch's own "an application would like to connect to your
account" page in a separate window. Approve it, and that window tells you it
worked; the app's own page switches to "authorized as *your name*".

There is no developer console, no client ID to paste and no secret to keep,
because this app ships a **public** Twitch client ID and signs in with **PKCE** —
the flow Twitch requires for an app that cannot hold a secret.

The only permission it asks for is `channel:manage:broadcast`. That is the
narrowest scope that can change a category, and it is the only one requested.

### where the token lives

As of 1.2.0 the app **stays signed in across restarts**, at Dolac's instruction;
1.1.0 and earlier dropped the token on exit.

- The **refresh token** is written to `data/twitch-link.enc` — one AES-256-GCM
  ciphertext. The key comes from scrypt over this machine's values plus a random
  salt stored beside the ciphertext, using Node's own `crypto`. Built-in only,
  nothing to install.
- The **access token** is never written anywhere; it lives in memory and is
  refreshed silently when it expires.
- Nothing is written in plaintext, and the app never logs a token. The console
  tab scrubs token-shaped text before anything reaches the page.
- If the file cannot be decrypted — copied to another machine, edited, corrupted,
  or written by an older version — the app **fails closed**: it starts
  un-authorized and asks for one approval click. It does not crash and does not
  half-link.
- **revoke authorization**, in the authorize block, deletes the local file and
  asks Twitch to revoke the grant. If Twitch cannot be reached, it says so
  plainly, clears the local half anyway, and tells you to remove the app in
  Twitch settings if you want it gone there too.

What else the app keeps in `data/`: which Steam game maps to which Twitch
category, your default-category choice, the server log, and the art-address
cache. All of it rebuilds itself; delete the folder at any time and you lose the
learned map and nothing else.


---

## the ways to set a category

### 1. the watcher — automatic, and **off** by default

The toggle sits under **watcher** and reads **off** on a fresh install. Off means
nothing is watched and nothing is sent automatically. Flipping it on is the only
thing that makes the app act on its own.

When it is **on**, it:

- checks every **5 seconds** which Steam game is running
- waits for a game to stay up **8 seconds** before counting it, so a crash-on-
  launch or a brief launcher window does not flip your channel
- will not re-send the same category within **60 seconds**
- leaves the channel alone entirely for a program that is not one of your
  installed Steam games — that is how a hand-set category survives
- when the game closes, falls back to your **default category** after a **6
  second** grace, so quitting and relaunching the same game does not make the
  channel flicker

Turning the toggle on reconciles once immediately: whatever is running right now
becomes the category, or the default does if nothing is.

The toggle's setting is remembered. If it was on when you closed the app, it
comes back on — but only after you authorize, since nothing can be sent while
unlinked.

### 2. pick a game from the list

**installed steam games** reads Steam's own library files on this machine — no
Steam API key, no web request, read-only. On this machine it found **254 games
across 4 libraries**.

Each row shows a small portrait of the game, the name, and in grey the Twitch
category it resolved to with the id in parentheses — the same `name (id)` form
RNGesus uses. Click **set this** to send it.

**The art** comes from Steam's public image CDN, which needs no key: the address
is arithmetic from the appid that is already in the library. Three tiers, first
one that answers:

1. portrait `.../apps/<appid>/library_600x900.jpg`
2. header `.../apps/<appid>/header.jpg`
3. Steam's *content-hashed* header, which newer games are the only ones to have
   — it cannot be computed, so Steam's keyless store endpoint is asked once per
   game and the answer is cached in `data/art-cache.json`. That file is written
   by the app and rebuilt by it; there is nothing to maintain.

If none answers, the row draws an initials tile in the app's own style. There is
never a broken-image icon. Images load lazily — `loading="lazy"`, so a row far
down the list is not fetched until it is scrolled near — and a game's looked-up
address is remembered for the session. Offline, the list still works with tiles.

On his library: **254 of 254** have art — 147 portrait, 1 header, 106 from the
hashed header. None needs the initials tile.


### 3. a game that did not match — **find category**

A row Twitch has no close name for shows *"no twitch category matched"* and its
button reads **find category**.

Click it and the app asks Twitch what it calls that game — under the stripped
title, which is usually the name Twitch uses — and offers up to six chips like
*Dying Light 2: Stay Human (…)*.

**Nothing is set by the suggestion itself.** Click the right chip and it:

- sets your channel to that category, and
- writes the game → category pair into the same map name matching writes to, so
  that game never has to be asked about again.

If Twitch has nothing under either name, the app says so and records that as a
miss. It is not asked about again until you press **rescan**.

**rescan** re-reads Steam and re-asks Twitch about everything, including games
recorded as a miss. Press it after installing something new, or when a game
looks at a Twitch category that has since been renamed.

### 4. type a category

For anything Steam cannot identify. Type the category name exactly as Twitch
spells it and press **set it**.

This is deliberately strict. If you type `Dead Cells` and Twitch's nearest answer
is `Dead Cells: Return to Castlevania`, the app **refuses** and offers that as a
suggestion instead of setting it — a wrong category goes out to everyone
watching. Click a suggestion to set that one.

### the default category

**games + demos** or **just chatting**. This is what the watcher falls back to
when no game is running. Both ids are confirmed against Twitch by name before
first use, so a category Twitch has moved cannot silently send the wrong thing.

---

## how a name becomes a category (1.1.0)

Two questions per game, both batched: the name Steam spells, and — only when
stripping changes it — the stripped name. A hit is accepted at exactly one
standard: the names are the same, or the same once the release tags are gone.

### what is stripped

**editions** — definitive, deluxe, ultimate, premium, gold, complete, enhanced,
anniversary, goty, game of the year, remastered, remake, director's cut, special,
digital, standard, collector's, legacy, upgrade, starter, bundle, edition, vr
*(all from RNGesus)*, plus **remaster, final cut, platinum, essentials,
reloaded, redux, limited, day one, day 1**.

**packs and extras** — supporter pack, season pass, expansion pass, soundtrack,
bonus, artbook, art book.

**demo and test builds** — demo, trial, playtest, early access, preorder, pre
order, benchmark. His library lists several demos, and Twitch lists the game
without the word.

**re-release tags** — hd, 4k, uhd, and a trailing release year (`Doom (2016)`).

**publisher credits** — a leading `Tom Clancy's` or `Sid Meier's`, which Steam
keeps and Twitch drops.

### what is deliberately not stripped

- **a sequel number.** `Titanfall 2` stays `titanfall 2`; it is not `Titanfall`.
  Superscript digits are kept as digits, so `Ballex²` stays `ballex2`.
- **a word out of the middle of a title.** `Rainbow Six Siege` stays
  `rainbow six siege`. Only the whole publisher prefix is removed.
- **a name that changes the game.** `Classic`, `Conquest`, `Survivor` and the
  like are part of the name, so `Aion Classic` is not `Aion`.

### the one softer comparison, and why it is safe

Spacing and a leading "the" are ignored: `InternetCafe98` matches `Internet Cafe
98`, and `The Planet Crafter` matches `Planet Crafter`. Both are the same words
in the same order — it is not a fuzzy score, and a sequel number survives it.
Everything else still has to be an exact match. Word-overlap and prefix tiers
are refused outright, because a wrong category is broadcast, not just ugly.

---

## accent colours

The dropdown in the header offers eight: hopper orange (the default), signal
teal, cold cyan, plasma magenta, acid lime, twitch violet, carcosan blood, burnt
rose. Twitch Violet is Twitch's own `#9146FF` and puts white text on the header,
as Twitch does; the other seven are light, saturated colours with black text on
top. Carcosan Blood is the colour that used to be called ember amber, and Twitch
Violet was dusk violet -- a saved old name is read as its new one, so the accent
survives the upgrade.
The choice is saved in the browser's localStorage, so it survives a reload, and
it drives one CSS property — the header, focus rings, the on-switch, pressed
chips and warning text all follow it.

---

## the console tab

The server prints nothing to a window. Its own output — including the startup
lines that name the version and the port — is kept in a ring buffer of the last
**500 lines** and shown in the **console** tab, newest at the bottom,
auto-scrolling. New lines arrive live over a server-sent event stream. **clear**
empties the view, not the server's copy. The same lines are appended to
`data/server.log`, rotated past 256 KB, which is what you read if the server dies
before the app can open.

---

## what it does not do

- It does not tell whether you are actually live. It changes the category of
  your channel; a category set while offline is simply there when you go live.
- It only detects **Steam** games. A game launched from Epic, GOG or a bare
  `.exe` is invisible to the watcher — use the typed-name box for those.
- It does not start with Windows unless you turn on **launch at windows
  startup** (a fresh install is off). Once started, **minimize on close** can
  leave it running in the notification area; otherwise closing the window
  stops it, as before.
- It does not tell Twitch you are live; OBS's own live state only steers the
  watcher (with **follow OBS live state** on, and only when OBS's WebSocket
  server is enabled).
- It does not use **IGDB**. IGDB needs your own Twitch application and a client
  secret, which would mean a developer console, and that is the thing this app
  exists to avoid. What that costs: a game whose Steam title differs from
  Twitch's category name in a way stripping cannot fix gets **find category**
  instead of resolving by itself.

---

## where the code came from

The matching machinery is RNGesus's, then widened; the rest is this app's own.
README of 1.0.0 named the port sources at RNGesus `Dolac84/RNGesus`,
`origin/master` `a6d7d97` ("1.15.0").

| file | what it is | source |
| --- | --- | --- |
| `twitch-auth.js` | OAuth 2.0, PKCE, the shipped public client id, token refresh | RNGesus, unchanged |
| `twitch-helix.js` | the Helix calls: 401→refresh→retry, games by name/id, category search, channels PATCH | RNGesus, unchanged |
| `twitch-category-map.js` | the persisted Steam appid → category answer, with negative memory | RNGesus, unchanged |
| `watcher.js` | the process poll and the pure `decide()` rules | RNGesus, unchanged |
| `steam-library.js` | VDF parsing, library discovery, exe picking, noise filters | RNGesus, unchanged |
| `name-match.js` | `normalizeName` / `matchKey` / `similarity` / `looksLikeATitle`, **widened in 1.1.0** | RNGesus, then this app |
| `resolve-plan.js` | which games to ask about, under which name, and what a miss records — **new in 1.1.0** | this app |
| `token-store.js` | the encrypted on-disk link **new in 1.2.0** — replaces `memory-store.js` | this app |
| `logger.js` | the ring buffer, the redaction and the log file **new in 1.2.0** | this app |
| `steam-art.js` | Steam CDN addresses and the hashed-address lookup **new in 1.2.0** | this app |
| `server.js` | HTTP routes and the glue | this app |
| `public/*` | the one page, the manifest, the service worker, the icons | this app |

The one place this app now differs from RNGesus's shape: RNGesus hands
`twitch-auth.js` a DPAPI vault; 1.1.0 handed it a heap object; 1.2.0 hands it
`token-store.js`, an AES-256-GCM file keyed to this machine. The auth module is
still identical — only the store behind it changes.

---

## checking it yourself

Offline harnesses, no Twitch credential, no network:

```
node tools/verify.mjs           # matching, the negative cache, the link store, the console ring, the PWA shell
node tools/check-watcher.cjs    # the real Steam index + watcher decisions
node tools/check-end-to-end.cjs # the full set, against a stubbed Twitch
node tools/check-suggest.cjs    # the suggestion path + negative cache, stubbed Twitch
node tools/check-startup.cjs    # launch-at-startup (fake reg.exe), window settings, tray-hold presence, quit
node tools/check-obs-follow.mjs # OBS live state -> watcher, against a mock obs-websocket 5.x server
node tools/check-ui.mjs         # the page in headless Edge: themes, mark, scrollbar, rainbow, 2.4.0 controls
```

`verify.mjs` and `check-suggest.cjs` take the port from `CATEGORYHOPPER_PORT`
(use a 479x test port — never 4780).

`tools/proof.cmd` starts the app, screenshots the page headless in Edge, and stops
it again.

---

## if something is wrong

**"Could not listen on 127.0.0.1 or ::1 port 4780"** — something else is on
port 4780 (RNGesus uses it too). Close that, then start this again. The port is
not a choice: Twitch matches the redirect URI byte for byte and the shipped
client is registered on `http://localhost:4780/api/twitch/callback`.

**The authorize window opened but the app still says "not authorized"** — finish
the approval in that window. If Twitch said something, it said it there.

**"Twitch refused the token request"** — the app is being told no by Twitch
before anything reaches your channel. Nothing was changed.

**A game shows "no twitch category matched"** — click **find category** and pick
from the list. If Twitch has nothing for it at all, type the category name.

**The app says "server not running"** — the installed window is open but
`CategoryHopper.exe` is not. Start it, then reload the window.

**"the saved authorization on this PC could not be opened"** — the stored link
could not be decrypted (another machine, an edited file, an old version). Click
**authorize with twitch** once and it is back. Nothing was lost but the sign-in.

**The list has no pictures** — art comes from Steam's CDN, so it needs a network
connection the first time each game is seen. The initials tiles are the honest
fallback, and the pictures appear once the CDN answers.
