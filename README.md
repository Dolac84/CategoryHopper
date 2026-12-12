# CategoryHopper

Sets your Twitch category to whatever Steam game you are playing. That is the
whole app: no roulette, no library browser, no art, no stats.

Version 1.1.0.

It is lifted out of RNGesus, so the fiddly part — matching a Steam game name to
a Twitch category — is RNGesus's own code, widened. Everything it learns, it
learns on your machine, from your own Twitch login. There is no data file to
refresh, no snapshot to download, and no key to keep alive.

---

## how to run it

Node 20 or newer. No install step, no dependencies, nothing to build.

Double-click **`start.bat`**. It starts the app and opens the page in Edge.

Or from a terminal, in this folder:

```
node server.js
```

then open <http://localhost:4780> yourself.

Close the window (or Ctrl-C the server) to stop it.

`start.bat` uses Edge because that is what is on this machine. Any browser works
— the page is a plain local page.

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

### the token is not kept

Your Twitch token is held in **memory only**. It is never written to a file, the
registry, a cookie or browser storage — there is no vault, no `secrets.bin`, and
nothing to find on disk afterwards. When the app's window closes the token goes
with it, so **closing the app signs you out** and the next launch asks for one
approval click again.

What the app does keep, in `data/`, is the list of which Steam game maps to which
Twitch category, plus your default-category choice. Those are just names and
public category ids — no credential, and you can delete the folder at any time.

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

Each row shows the game and, in grey, the Twitch category it resolved to, with
the category id in parentheses — the same `name (id)` form RNGesus uses. Click
**set this** to send it.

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

## what it does not do

- It does not tell whether you are actually live. It changes the category of
  your channel; a category set while offline is simply there when you go live.
- It only detects **Steam** games. A game launched from Epic, GOG or a bare
  `.exe` is invisible to the watcher — use the typed-name box for those.
- It does not run in the background or at startup. Close the window and it is
  gone, tokens included.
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
| `memory-store.js` | the store `twitch-auth.js` writes to — replaces `secrets.js` | this app |
| `server.js` | HTTP routes and the glue | this app |
| `public/*` | the one page | this app |

The important difference from RNGesus: RNGesus passes `twitch-auth.js` a DPAPI
vault so a link survives a restart. This app passes it `memory-store.js`, which
is a plain object on the heap with no file behind it. The auth module is
identical; only the destination of the token differs.

---

## checking it yourself

Offline harnesses, no Twitch credential, no network:

```
node tools/verify.mjs           # matching, the negative cache, the server, the token story
node tools/check-watcher.cjs    # the real Steam index + watcher decisions
node tools/check-end-to-end.cjs # the full set, against a stubbed Twitch
node tools/check-suggest.cjs    # the suggestion path + negative cache, stubbed Twitch
```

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
