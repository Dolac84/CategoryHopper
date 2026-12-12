# CategoryHopper native rewrite — Rust, phase 1 (plan + skeleton)

This directory is the skeleton of the native Rust rewrite of CategoryHopper
1.2.0 (the Node app on `main`). It is **additive**: the Node app is untouched,
nothing is migrated, and this does not replace anything yet.

Phase 1 delivers a plan and a building skeleton. It does not implement the app.

## What is here

```
hopper-rs/
  Cargo.toml        the dependency set, with the reason for each crate
  src/main.rs       skeleton: two loopback listeners, embedded assets, 3 routes
```

Build (cargo is not on PATH on the dev box):

```
"C:\Users\nonmi\.cargo\bin\cargo.exe" build --release
```

Run:

```
categoryhopper.exe                          # serve 127.0.0.1:4780 until killed
categoryhopper.exe --check                  # answer one request, exit 0
set CATEGORYHOPPER_PORT=4799 && ...         # serve on another port
```

Measured by hand on Windows 11 / rustc 1.98.1, `opt-level=z`, fat LTO,
`codegen-units=1`, `panic=abort`, `strip=true`:

| Build | Bytes |
|---|---|
| No dependencies at all (Rust's floor) | 108,544 |
| Skeleton as committed (assets embedded, TLS not yet reachable) | 322,048 |
| Whole crate set with the HTTPS path live, assets embedded | 1,446,400 |

For reference, the same page and behaviour as a bundled Node app is ~50 MB.

**The honest size claim: expect ~1.5-1.8 MB, not 2-5 MB.** The upper half of the
number quoted before this run came from assuming a bundled TLS stack. On Windows
the TLS is SChannel, already in the OS, so the binary stops just above a
megabyte. The ceiling is not the dependency set: it is about 6,000 lines of
ported logic (roughly 150-300 KB of code), so a finished phase-2 build lands
around 1.6-1.8 MB. That is smaller than promised, which is the good direction.

## Decisions

**UI shape: (a) the Rust binary serves the existing web UI.** The three files
that make the page (`index.html`, `app.js`, `styles.css`) plus the PWA files
total about 54 KB, and `include_str!`/`include_bytes!` put them inside the exe
with no proc-macro crate. A native window (egui/iced/wry) would mean rewriting
every screen, losing the PWA and the console tab, and gaining nothing a user
can see except a chrome-less window the existing `start.bat` already gives them
via `msedge.exe --app=`.

**TLS through Windows itself.** `ureq` with `native-tls` uses SChannel, so
there is no ring/aws-lc assembly blob and no OpenSSL in the binary. Verified
from a stripped build: an https:// call to `id.twitch.tv` completes its
handshake and returns a real HTTP status.

**The token file format is portable.** `aes-gcm` + `scrypt` reproduce
`token-store.js` byte for byte (scrypt N=16384 r=8 p=1, 32-byte key, 16-byte
salt, 12-byte nonce, tag kept beside the ciphertext). Proven in both
directions against the real Node module on a throwaway file: Rust read a
Node-written `twitch-link.enc` and got the exact fields back; Node read a
Rust-written file (`condition: loaded`, both fields intact); a wrong machine
seed fails closed on both sides. **No real token file was read, copied or
decrypted.**

## Dependency set

Each cost below was measured on this box, not estimated: build a probe with only
that crate (plus Rust's own floor of 108,544 bytes) and take the difference.
Probes were built with the same release profile and any TLS path made live, so
nothing is dead-code-eliminated out of the number.

| Crate | Purpose | Measured cost |
|---|---|---|
| `tiny_http` + `serde` + `serde_json` | loopback HTTP server (blocking; can stream an SSE body from a `Read`, so no async runtime) and all JSON | ~130 KB |
| `ureq` + `native-tls`/`tls` | HTTPS to Twitch and Steam, via Windows SChannel | ~1.20 MB |
| `aes-gcm` + `scrypt` + `getrandom` | refresh token at rest, key derivation, random salt/nonce | ~15 KB |
| `sha2` + `base64` | PKCE challenge, base64url fields | ~10 KB |
| embedded web assets | `index.html`, `app.js`, `styles.css`, `sw.js`, manifest, offline page, 4 icons | ~63 KB |

TLS is ~83% of the whole dependency cost, and it is Windows' own SChannel being
linked in rather than a bundled crypto library.

Deliberately **not** taken: `tokio` (an async runtime for two listeners is
megabytes of nothing), `ring`/`rustls` (duplicates the TLS Windows already
has, and pulls the IDNA/ICU chain: a default-features `ureq` measured
1,354,752 bytes against 1,309,696 for the same client trimmed down),
`rust-embed`/`include_dir` (a proc-macro crate to do what `include_str!`
already does for ten files), any Steam-library or VDF crate (the port is ~70
lines we control, and the noise filters are the part that must not drift).

## Phase-2 module map

Each line is a port of a named 1.2.0 file, so behaviour can be diffed rather
than re-derived.

| Module | From |
|---|---|
| `vdf.rs` | `steam-library.js` — the VDF tokenizer/parser |
| `steam.rs` | `steam-library.js` — registry + `libraryfolders.vdf` + `.acf` walk, noise filters |
| `art.rs` | `steam-art.js` — three-tier art, `data/art-cache.json` |
| `auth.rs` | `twitch-auth.js` — PKCE, refresh, access token in memory |
| `store.rs` | `token-store.js` — AES-256-GCM at rest, fail-closed |
| `helix.rs` | `twitch-helix.js` — the only writing calls |
| `map.rs` | `twitch-category-map.js` — learned map, negatives, re-validation |
| `match.rs` | `name-match.js` — the 0.98 acceptance rule |
| `watcher.rs` | `watcher.js` — process poll, settle, debounce, exit grace |
| `logs.rs` | `logger.js` — 500-line ring, token redaction, SSE fan-out |
| `http.rs` | `server.js` — routes and nothing else |

## Open questions for phase 2

- **Data carry-over.** The learned map (`data/category-map.json`) and settings
  are plain JSON and port trivially. The token file is *format*-compatible
  (proven above), but the encryption key is derived from hostname + OS user, so
  a copy only decrypts under the same identity — which is the intended
  behaviour, not a bug.
- **Process listing.** `tasklist /fo csv /nh` works and is what 1.2.0 uses. Rust
  could call the Win32 process snapshot directly to skip the spawn; that is a
  phase-2 choice, not a risk.
- **The `--app=` window.** Keeping `start.bat` as the launcher keeps the
  "installed app" feel without a WebView. A native window remains a later
  option, not a requirement.
