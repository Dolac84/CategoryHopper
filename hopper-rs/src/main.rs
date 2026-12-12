// ===========================================================================
// CategoryHopper (Rust) — skeleton
// ===========================================================================
//
// This is the skeleton of the native rewrite of CategoryHopper 1.2.0. It is
// deliberately small: it stands the real dependency set up, embeds the real
// web assets in the binary, serves one HTML route and one JSON route on
// loopback, and exits cleanly. Nothing here talks to Twitch, reads Steam or
// writes a token — those are the phase-2 modules listed at the bottom.
//
// Run:
//   categoryhopper.exe                 serve on 127.0.0.1:4780 until Ctrl-C
//   categoryhopper.exe --check         serve, answer one request, exit 0
//   CATEGORYHOPPER_PORT=4791 ...       serve on another port
//
// Phase-2 module map (each one is a port of a named 1.2.0 file):
//   steam.rs    <- steam-library.js   registry + libraryfolders.vdf + .acf walk
//   vdf.rs      <- steam-library.js   the ~70-line VDF tokenizer/parser
//   art.rs      <- steam-art.js       three-tier capsule art, data/art-cache.json
//   auth.rs     <- twitch-auth.js     PKCE + refresh; access token in memory
//   store.rs    <- token-store.js     AES-256-GCM at rest, fail-closed
//   helix.rs    <- twitch-helix.js    the only writing calls (/helix/channels)
//   map.rs      <- twitch-category-map.js  learned appid -> category, negatives
//   match.rs    <- name-match.js      the 0.98 acceptance rule
//   watcher.rs  <- watcher.js         process poll, settle, debounce, grace
//   logs.rs     <- logger.js          500-line ring, token redaction, SSE fan-out
//   http.rs     <- server.js          routes and nothing else
// ===========================================================================

use std::io::{Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tiny_http::{Header, Response, Server, StatusCode};

const APP_NAME: &str = "CategoryHopper";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_PORT: u16 = 4780;

// The registered Twitch redirect lives on this port and no other, so the port
// is not a preference — the shipped client ID is registered against
// http://localhost:4780/api/twitch/callback .
const REDIRECT_URI: &str = "http://localhost:4780/api/twitch/callback";

// The public client ID. No secret exists, in this build or anywhere.
const SHIPPED_CLIENT_ID: &str = "3ywy668bpb5hg82x6rm5ymtzrdeh4a";

// ---------------------------------------------------------------------------
// Embedded web assets. include_str!/include_bytes! rather than a proc-macro
// crate: ten files, zero dependencies, and the exe is genuinely one file.
// ---------------------------------------------------------------------------
const INDEX_HTML: &str = include_str!("../../public/index.html");
const APP_JS: &str = include_str!("../../public/app.js");
const STYLES_CSS: &str = include_str!("../../public/styles.css");
const SW_JS: &str = include_str!("../../public/sw.js");
const MANIFEST: &str = include_str!("../../public/manifest.webmanifest");
const OFFLINE_HTML: &str = include_str!("../../public/offline.html");

struct App {
    served: AtomicUsize,
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("header")
}

fn reply_string(status: u16, body: &str, ctype: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut res = Response::from_string(body.to_owned());
    res = res.with_status_code(StatusCode(status));
    res = res.with_header(header("Content-Type", ctype));
    res = res.with_header(header("Cache-Control", "no-store"));
    res
}

fn reply_json(status: u16, body: serde_json::Value) -> Response<std::io::Cursor<Vec<u8>>> {
    reply_string(status, &body.to_string(), "application/json; charset=utf-8")
}

/// Serve one request. Returns true when the process should stop (--check).
fn handle(request: tiny_http::Request, app: &App, one_shot: bool) -> bool {
    let url = request.url().to_owned();
    let path = url.split('?').next().unwrap_or("/").to_owned();
    let method = request.method().clone();

    let res: Response<std::io::Cursor<Vec<u8>>> = match (&method, path.as_str()) {
        (tiny_http::Method::Get, "/") | (tiny_http::Method::Get, "/index.html") => {
            reply_string(200, INDEX_HTML, "text/html; charset=utf-8")
        }
        (tiny_http::Method::Get, "/app.js") => {
            reply_string(200, APP_JS, "application/javascript; charset=utf-8")
        }
        (tiny_http::Method::Get, "/styles.css") => {
            reply_string(200, STYLES_CSS, "text/css; charset=utf-8")
        }
        (tiny_http::Method::Get, "/sw.js") => {
            reply_string(200, SW_JS, "application/javascript; charset=utf-8")
        }
        (tiny_http::Method::Get, "/manifest.webmanifest") => {
            reply_string(200, MANIFEST, "application/manifest+json; charset=utf-8")
        }
        (tiny_http::Method::Get, "/offline.html") => {
            reply_string(200, OFFLINE_HTML, "text/html; charset=utf-8")
        }
        (tiny_http::Method::Get, "/api/state") => reply_json(
            200,
            serde_json::json!({
                "ok": true,
                "app": { "name": APP_NAME, "version": VERSION },
                "skeleton": true,
                "linked": false,
                "watching": false,
                "redirectUri": REDIRECT_URI,
                "shippedClientIdPresent": !SHIPPED_CLIENT_ID.is_empty(),
            }),
        ),
        _ => reply_json(404, serde_json::json!({ "ok": false, "error": "not found" })),
    };

    let _ = request.respond(res);
    let n = app.served.fetch_add(1, Ordering::SeqCst) + 1;
    if one_shot && n >= 1 {
        return true;
    }
    false
}

fn port() -> u16 {
    std::env::var("CATEGORYHOPPER_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT)
}

fn main() {
    let one_shot = std::env::args().any(|a| a == "--check");
    let port = port();

    let app = Arc::new(App {
        served: AtomicUsize::new(0),
    });

    // Loopback only, both families: Windows resolves `localhost` to ::1 first,
    // so an IPv4-only bind sends Twitch's redirect to a dead socket. Binding
    // 0.0.0.0 would expose a port that changes a broadcast, so it never does.
    let v4 = match Server::http((Ipv4Addr::LOCALHOST, port)) {
        Ok(s) => Some(s),
        Err(e) => {
            eprintln!("[listen] 127.0.0.1:{port} refused ({e})");
            None
        }
    };
    let v6 = match Server::http((Ipv6Addr::LOCALHOST, port)) {
        Ok(s) => Some(s),
        Err(e) => {
            eprintln!("[listen] [::1]:{port} refused ({e})");
            None
        }
    };

    if v4.is_none() && v6.is_none() {
        eprintln!("Could not listen on 127.0.0.1 or ::1 port {port}.");
        eprintln!("Another program is probably using it, so close that and start again.");
        std::process::exit(1);
    }

    let mut bound = Vec::new();
    if v4.is_some() {
        bound.push("127.0.0.1");
    }
    if v6.is_some() {
        bound.push("::1");
    }

    // The server has no console of its own; in phase 2 every one of these lines
    // goes to the 500-line ring the app's console tab reads.
    eprintln!("  {APP_NAME} {VERSION} (skeleton)");
    eprintln!("  http://localhost:{port}  (loopback only: {})", bound.join(", "));
    eprintln!("  Twitch tokens: refresh token encrypted on this PC; access token memory only.");

    // One thread per listener. tiny_http's blocking accept loop is exactly the
    // right shape here: two listeners, a handful of request types.
    let mut workers = Vec::new();
    for srv in [v4, v6].into_iter().flatten() {
        let app = Arc::clone(&app);
        let srv = Arc::new(srv);
        let s = Arc::clone(&srv);
        let h = std::thread::spawn(move || {
            for request in s.incoming_requests() {
                if handle(request, &app, one_shot) {
                    // --check: answer once, then tear both listeners down.
                    std::process::exit(0);
                }
            }
        });
        workers.push((srv, h));
    }

    if one_shot {
        // A --check run must not hang if no request ever arrives.
        std::thread::sleep(Duration::from_secs(5));
        eprintln!("[check] no request arrived; exiting");
        std::process::exit(2);
    }

    // Block until killed. Ctrl-C on a console build ends the process; the
    // windowed launcher simply has no console to close.
    for (_, h) in workers {
        let _ = h.join();
    }

    // Nothing to flush: the tokens are heap objects and they die with us.
    let mut out = std::io::stderr();
    let _ = writeln!(out, "[exit] tokens discarded");

    // Touch the reader trait so the streaming-SSE shape is part of this
    // skeleton's dependency surface rather than a phase-2 surprise.
    fn _sse_body(_: &mut dyn Read) {}
}
