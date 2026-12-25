# CategoryHopper 2.4.0 - native launcher, WebView2 window, bundled Node runtime

`CategoryHopper.exe` is the app's entry point. It replaces `node server.js`
without replacing any of the app: the Node code is carried inside the exe and
started by it.

## What is in the exe

| Part | What it is | Size |
|---|---|---|
| Rust launcher | unpack, supervise, WebView2 window, tray icon, icon resource | 948,486 bytes |
| `node.xz` | the Node runtime, compressed (24.9% of 89,953,280) | 22,356,936 bytes |
| `payload.bin` | the app: 17 modules, page/PWA shell, 7 icons | 698,162 bytes |
| **total** | | **24,003,584 bytes (22.9 MiB)** |

The other 22.9 MB is the Node runtime, and 86% of that is the V8 engine itself -
a floor no Rust rewrite of the app logic would move, since the app logic is
only about three quarters of a megabyte of the total. The launcher grew from
280 KB to ~880 KB when it gained WebView2 (`wry` + `tao`) and the window icon
resource, and from ~880 KB to ~948 KB in 2.4.0 for the notification-area tray
icon and the hidden-window calls (all Win32 through `windows-sys`, which was
already in the tree). The 2.4.0 exe is 278,528 bytes larger than 2.3.2's
23,725,056: ~68 KB of launcher code, ~210 KB of extra app modules and page.

## First run vs later runs

On first run the launcher expands both blobs to `runtime\` next to the exe:
`runtime\node.exe` and `runtime\app\*`. Measured on this box:

| Run | Time to an answer on the port |
|---|---|
| first run, nothing unpacked (writes 90.2 MB) | 5.3 s |
| every later run, runtime present | 2.1 s |

The unpack is keyed on a fingerprint of the payload and a size check on
`node.exe`, so a rebuilt exe replaces stale files and an unchanged one does
nothing.

## What Rust does, what Node does

**Rust** - unpacking the runtime and the app; the already-running check (a
second launch only opens the window); waiting for the port; owning a native
WebView2 window titled CategoryHopper (no address bar or tabs); supervising
the child; and a kill-on-close job object so the server cannot outlive the
launcher. If WebView2 cannot be created, it logs why and falls back to Edge
`--app=`. The .ico is embedded as the exe resource and loaded for the window.
2.4.0: the notification-area tray icon (`src/tray.rs`, its own thread and
message loop, `Shell_NotifyIconW` + a popup menu, talking to the server over
loopback HTTP for the watcher toggle and the tray-hidden flag); and
"minimize on close" — every `CloseRequested` re-reads `minimizeOnClose` from
`data\settings.json`: on hides the window (`ShowWindow SW_HIDE`) and posts
`/api/tray {"hidden":true}` so the presence watchdog leaves the server up;
off ends the job exactly as 2.1.1 did. The tray menu's Exit ends the job too.

**Node** - the entire application: HTTP routes, Twitch PKCE, Helix calls, the
Steam index, the watcher, the encrypted token file, the console ring, and the
update check/updater. The app modules otherwise remain the 1.2.0 code.

The reason is risk, not size: the fiddly parts of this app (name matching, the
negative cache, the token file format) were copied byte for byte from RNGesus
so they cannot drift. Re-writing those in Rust would put that at risk for a
saving of about 290 KB.

## How to build it

Cargo is not on PATH on this box; it lives in `%USERPROFILE%\.cargo\bin`.

```
REM from the repo root
python hopper-rs\make-node-runtime.py     REM node.exe -> hopper-rs\node.xz
node   hopper-rs\make-payload.mjs         REM app files -> hopper-rs\payload.bin
hopper-rs\build.cmd                       REM both of the above, then cargo build
```

`build.cmd` does all three steps and copies the result to `dist\CategoryHopper.exe`.

### The two embedded blobs

**`node.xz`** - an unmodified official `node.exe` (v24.13.0, win-x64), LZMA2
preset 9+extreme. This is the same binary RNGesus ships as
`RNGesus Server.exe`, just compressed. The launcher decodes it with `lzma-rs`,
which is pure Rust, so nothing external is needed to unpack it.

**`payload.bin`** - the app files, no compression, in a trivial format:
`"CHP1"`, a `u32` entry count, then per entry a `u16` path length, the UTF-8
path with forward slashes, a `u32` length, and the bytes. `make-payload.mjs`
lists exactly which files go in (14 modules, 6 page/PWA files, 6 icons); tests,
tools and the readme are not shipped inside the exe.

### Cargo profile

```toml
opt-level = "z"    lto = true    codegen-units = 1
panic = "abort"    strip = true
```

Dependencies: `lzma-rs 0.3`, `wry 0.58` (WebView2 on Windows, feature
`os-webview`) and `tao 0.38` for the window/event loop. `winres 0.1` is a
build-dependency for the exe icon and version resource. 2.4.0 adds
`windows-sys 0.61` (Windows target only) with the Foundation / Gdi / Shell /
WindowsAndMessaging / LibraryLoader / Threading features for the tray icon and
`ShowWindow`; `windows-sys 0.61.2` was already in the lock through `tao`/`wry`,
so no new crate is compiled. The job-object and message-box calls the launcher
still makes itself (`CreateJobObjectW`, `SetInformationJobObject`,
`AssignProcessToJobObject`, `TerminateJobObject`, `OpenProcess`, `CloseHandle`,
`MessageBoxW`) stay declared by hand in `main.rs`.

## Runtime layout

```
CategoryHopper.exe          what the user runs
start.bat                   compatibility shim: runs the exe
runtime\node.exe            unpacked on first run
runtime\node.version        marker
runtime\app\...             the app, unpacked
data\                       the user's data: settings, learned map,
                            encrypted Twitch link, logs, art cache
```

`data\` is in the same place, with the same file names and formats, as 1.2.0,
so an in-place upgrade finds everything the old build wrote.

## Environment and flags

| | |
|---|---|
| `--no-open` | start the server, do not open the app window |
| `--check` | start, wait for `/api/state`, exit 0 or 1 |
| `--version` | print the version |
| `CATEGORYHOPPER_PORT` | port, default 4780 |
| `TCS_DATA_DIR` | data folder, default `<exe folder>\data` |
| `CATEGORYHOPPER_NO_OPEN=1` | same as `--no-open` |
| `CATEGORYHOPPER_FORCE_FALLBACK=1` | skip WebView2 and use the Edge window (testing the fallback) |
| `CATEGORYHOPPER_UI_GONE_MS` | server: ms after the page's presence stream closes before the server stops (default 15000) |

## Dependencies

`package.json` still has `"dependencies": {}` - no npm packages, same as
1.2.0. The Cargo side has `lzma-rs`, `wry` and `tao` (plus `winres` at build
time).

## Tests

The 1.2.0 suites are the shipped ones and are not modified in the repo. To run
them against the exe, point their spawn at `CategoryHopper.exe` with
`CATEGORYHOPPER_PORT` set to a free port; `tools/verify.mjs` and
`tools/check-suggest.cjs` accept the port from the environment, and
`check-suggest.cjs` needs `NODE_OPTIONS=--require .../stub-twitch.cjs` when it
targets the exe (because it cannot pass `--require` to it on the command line).

The 2.1.0 additions:

- `node tools/verify-update-check.mjs` - parser, asset/digest/companion checks,
  every failure reason, memo/floor/window, and one real public-repo check
- `node tools/verify-updater.mjs` - download verification, pending.json,
  staging, reconcile outcomes, and the real `/api/update/apply` handoff
- `node tools/proof-update-toggles.mjs` - server timer/switches plus a headless
  Edge page harness for the Maintenance button and update notice
- `powershell -File tools/proof-upgrade-keep-data.ps1` - real Inno stand-in
  upgrade over the same folder, and a different-folder install left alone

The 2.4.0 additions:

- `cargo test` in `hopper-rs` - `minimize_on_close_reads_the_setting_robustly`
  (the launcher's settings.json read) and the tray menu labels
- `node tools/check-startup.cjs` - startup.js against a fake reg.exe (exact
  command line, idempotent enable, disable, read parser, refusal with no exe,
  non-Windows), the server's window settings and settings.json, launch at
  startup refused from source, tray-hold presence guard, /api/quit
- `node tools/check-obs-follow.mjs` - the follow rule, the obs-websocket
  SHA-256 authentication steps, and the real server against a mock
  obs-websocket 5.x server (Hello/Identify/Identified, StreamStateChanged,
  GetStreamStatus): live -> watcher on, end -> off, manual override while live,
  disconnect/reconnect, follow off, auth-failed; password never in
  settings.json / obs.enc plaintext / API / console / server.log
- `node tools/check-ui.mjs` - the 2.4.0 controls in headless Edge, minimize on
  close saved through the API, startup refusal from source, OBS not-connected
  status; `--shots` adds `11-obs-live-state-settings.png` and
  `12-launch-at-startup-minimize-on-close.png`
- `powershell -File tools/proof-tray.ps1` - the built exe on a private desktop
  with `minimizeOnClose:true`: X hides the window, launcher/node/port stay 5+ s,
  relaunching the exe brings a window back, /api/quit ends it; with the setting
  off the X ends launcher, node and port (2.1.1 rule). A private desktop has no
  Explorer taskbar, so Shell_NotifyIconW refuses there (logged with its Win32
  error); the tray icon itself is not verifiable headless.

The 2.3.2 additions:

- the headset headband is layered behind the rabbit's head: the ear + head
  silhouette first, then the band (over the ears), then an opaque head-only
  cream fill and ink outline with the face strokes on top, so the band no
  longer covers the left eye. The app icon SVG embeds the same reordered
  layers.

The 2.3.1 additions:

- the rabbit mascot in `public/icons/mark.svg` and `assets/CategoryHopper-icon.svg`
  is traced from a reference sticker GIF frame instead of being drawn from a
  written style guide: the ink centreline of the 109x142 px sticker box is
  resampled and smoothed into one silhouette path (0.98 IoU against the traced
  reference outline), with the face marks and the Twitch Violet headset placed
  on the same coordinates. `tools/make-icon.py` is unchanged: it still renders
  the icon SVG and downsamples it.

The 2.3.0 additions:

- new rabbit-tech mascot artwork as vector SVG: `public/icons/mark.svg` for the
  header mark and `assets/CategoryHopper-icon.svg` for the app icon (Twitch
  Violet `#9146FF` accent, cream fill, black line, white keyline, no new deps)
- `tools/make-icon.py` now renders the icon from `assets/CategoryHopper-icon.svg`
  with headless Edge and samples it down with Pillow; `mark-white.png` is gone
  and `/icons/mark.svg` is served as `image/svg+xml`
- `tools/check-ui.mjs` and `tools/verify.mjs` check the new mark

The 2.2.2 additions:

- `tools/check-shell-update.mjs` - serves the v2.2.1 shell in a persistent
  headless Edge profile so its service worker caches it, then swaps the same
  server to the current build and checks the FIRST load after the update: the
  new `app.js` (dataset.build), versioned asset URLs requested, CategoryHopper
  title, 40 px outlined mark, and 17-on / 3-off / theme-pick-off on the DOM
  that actually loaded; the old cache is replaced and a reload stays new

The 2.2.1 additions:

- `tools/proof-self-update.ps1` - installs the built 2.2.1 exe with a throwaway
  AppId, boots it headless, points its update check at a local release server
  serving a stand-in newer build, lets the app's own `/api/update/apply` run
  the handoff, and checks the launcher let the staged updater finish, the
  installer ran, the version on disk changed, the relaunched app booted, the
  stale `%TEMP%` copy was removed by the app (no PowerShell helper), and the
  updater log contains no `0x800700e8`
- `tools/verify-updater.mjs` also covers the version read from `server.js` when
  a tree has no `package.json`, the `superseded` stale-record verdict, and
  `cleanupStagedDirs`

The 2.2.0 additions:

- `tools/proof-window-size.ps1` - boots the built exe on its own desktop and
  checks the first launch opens at 1120x860, a resize is remembered in
  `data\window.json` and wins on the next launch, and a nonsense file falls
  back to the default
- `tools/check-ui.mjs` - the page harness in headless Edge: theme list names
  and colours (Twitch Violet `#9146FF`, Carcosan Blood), old saved accent ids,
  the white header logo, the header title case, the themed 12 px scrollbar
  (thumb = accent, track = line colour, follows theme and rainbow), and the
  17-click rainbow easter egg (16 = nothing, 17 = on, 2 more = still on,
  3 more = off with the chosen accent back, picking a theme also stops it,
  reduced motion holds still). `--shots DIR` also writes the screenshots
- `tools/make-icon.py` also renders `public/icons/mark-white.png`, the header
  logo: the same rabbit + Twitch mark in white with a transparent background

The 2.1.1 additions:

- `tools/proof-window-close.ps1` - boots the built exe on a test port on its own
  desktop (nothing appears on Dolac's screen), closes the window, and checks the
  launcher, the Node child and the port are gone; repeats for the Edge fallback
  and for killing the launcher directly
- `tools/proof-stale-upgrade.ps1` - plants a running CategoryHopper.exe +
  node.exe in a stand-in install folder and installs over it with a stand-in
  AppId; checks both are ended and the install completes
- `tools/proof-presence.mjs` - launcher-owned server stops after the page's
  presence stream goes away, and a hand-run server is never touched
