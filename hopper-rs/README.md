# CategoryHopper 2.0.0 - native launcher with a bundled Node runtime

`CategoryHopper.exe` is the app's entry point. It replaces `node server.js`
without replacing any of the app: the Node code is carried inside the exe and
started by it.

## What is in the exe

| Part | What it is | Size |
|---|---|---|
| Rust launcher | the entry point: unpack, supervise, open the window | 280,576 bytes |
| `node.xz` | the Node runtime, compressed (24.9% of 89,953,280) | 22,356,936 bytes |
| `payload.bin` | the app: 11 modules, the page, the PWA shell, 4 icons | ~293,000 bytes |
| **total** | | **22,932,480 bytes (21.9 MiB)** |

The launcher's own code is under 300 KB. The other 22.6 MB is the Node runtime,
and 86% of that is the V8 engine itself - a floor no Rust rewrite of the app
logic would move, since the app logic is only 293 KB of the total.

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
second launch only opens the window); waiting for the port; opening the app in
Edge with `--app=`; supervising the child; and a kill-on-close job object so
the server cannot outlive the launcher.

**Node** - the entire application: HTTP routes, Twitch PKCE, Helix calls, the
Steam index, the watcher, the encrypted token file, the console ring. That is
the 1.2.0 code, unmodified apart from its version string.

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
lists exactly which files go in (11 modules, 6 page/PWA files, 4 icons); tests,
tools and the readme are not shipped inside the exe.

### Cargo profile

```toml
opt-level = "z"    lto = true    codegen-units = 1
panic = "abort"    strip = true
```

One dependency: `lzma-rs 0.3` (no default features). Every Win32 call the
launcher needs - `CreateJobObjectW`, `SetInformationJobObject`,
`AssignProcessToJobObject`, `MessageBoxW` - is declared by hand in `main.rs`,
so there is no `windows` crate.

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

## Dependencies

`package.json` still has `"dependencies": {}` - no npm packages, same as
1.2.0. The Cargo side has one crate.

## Tests

The 1.2.0 suites are the shipped ones and are not modified in the repo. To run
them against the exe, point their spawn at `CategoryHopper.exe` with
`CATEGORYHOPPER_PORT` set to a free port; `tools/verify.mjs` and
`tools/check-suggest.cjs` accept the port from the environment, and
`check-suggest.cjs` needs `NODE_OPTIONS=--require .../stub-twitch.cjs` when it
targets the exe (because it cannot pass `--require` to it on the command line).
