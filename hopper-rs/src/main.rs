// ===========================================================================
// CategoryHopper 2.1.0 — the native entry point
// ===========================================================================
//
// This exe replaces `node server.js`. It carries, inside itself:
//
//   * node.xz     a compressed, unmodified Node runtime (the same node.exe
//                 RNGesus bundles). No Node install, no PATH, no npm.
//   * payload.bin the app files: the server modules, the page, the PWA shell.
//
// On first run (and whenever this exe's payload changes) it unpacks both into
//
//     <exe folder>\runtime\node.exe
//     <exe folder>\runtime\app\...
//
// then starts that Node on the app and supervises it. The app keeps its own
// data folder at <exe folder>\data, exactly where 1.2.0 kept it, so an upgrade
// in place finds the learned category map and the encrypted Twitch link
// already there.
//
// What Rust does and what Node does:
//
//   Rust  unpacking, single-instance check, port wait, the WebView2 app window,
//         child supervision, and a kill-on-close job object so the server can
//         never outlive this exe. If WebView2 is unavailable, the old Edge
//         --app window is the fallback.
//   Node  the entire app: routes, Twitch PKCE, Helix, Steam index, watcher,
//         token file, logging. Byte for byte the 1.2.0 code.
//
// Flags:
//   --no-open   start the server but do not open the app window (testing)
//   --check     start, wait for /api/state to answer, exit 0 or 1
//   --version   print the version and exit
//
// Env:
//   CATEGORYHOPPER_PORT       port to serve on (default 4780)
//   TCS_DATA_DIR              data folder (default <exe folder>\data)
//   CATEGORYHOPPER_NO_OPEN=1  same as --no-open
//
// Build: see hopper-rs/README.md. Everything below is plain std plus four
// hand-declared Win32 calls; there is no Win32 crate in the dependency set.

#![windows_subsystem = "windows"]

use std::ffi::c_void;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, WindowBuilder};
use wry::WebViewBuilder;

const APP_NAME: &str = "CategoryHopper";
const WINDOW_TITLE: &str = "CategoryHopper";
const WINDOW_ICON_RGBA: &[u8] = include_bytes!("../icon-256.rgba");
const WINDOW_ICON_SIZE: u32 = 256;

enum UserEvent {
    ServerExited,
}
const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_PORT: u16 = 4780;

// CREATE_NO_WINDOW: the Node child must never raise a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE / JobObjectExtendedLimitInformation.
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;

// The two embedded blobs. Both are build products of `make-payload.mjs` and
// `make-node-runtime.py`; see the README for the exact recipe.
const PAYLOAD: &[u8] = include_bytes!("../payload.bin");
const NODE_XZ: &[u8] = include_bytes!("../node.xz");

// ---------------------------------------------------------------------------
// Win32, declared by hand. Three calls, no crate.
// ---------------------------------------------------------------------------

#[repr(C)]
struct JobBasicLimits {
    per_process_user_time: i64,
    per_job_user_time: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
struct JobIoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JobExtendedLimits {
    basic: JobBasicLimits,
    io: JobIoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
    fn SetInformationJobObject(job: *mut c_void, class: i32, info: *mut c_void, len: u32) -> i32;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(window: *mut c_void, text: *const u16, caption: *const u16, kind: u32) -> i32;
}

/// Put `child` in a job whose close kills it. Returns the job handle, which the
/// caller keeps alive for the life of the process.
fn make_kill_on_close_job(child: &Child) -> *mut c_void {
    use std::os::windows::io::AsRawHandle;

    unsafe {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if job.is_null() {
            return std::ptr::null_mut();
        }
        let mut limits: JobExtendedLimits = std::mem::zeroed();
        limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &mut limits as *mut _ as *mut c_void,
            std::mem::size_of::<JobExtendedLimits>() as u32,
        );
        if ok == 0 {
            return std::ptr::null_mut();
        }
        // A child created with CREATE_NO_WINDOW is already in our job if the
        // launcher itself was started by one; assigning is then a no-op error,
        // which is harmless.
        let _ = AssignProcessToJobObject(job, child.as_raw_handle() as *mut c_void);
        job
    }
}

fn show_error(text: &str) {
    let body: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let title: Vec<u16> = format!("{APP_NAME}").encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), body.as_ptr(), title.as_ptr(), 0x0001_0010);
    }
}

// ---------------------------------------------------------------------------
// Paths and the launcher log
// ---------------------------------------------------------------------------

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn log_line(dir: &Path, msg: &str) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("launcher.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{stamp}] {msg}");
    }
    // stdout is useful when the exe is run from a console that redirects it,
    // and harmless when there is none.
    let _ = writeln!(std::io::stdout(), "{msg}");
}

fn port_from_env() -> u16 {
    std::env::var("CATEGORYHOPPER_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT)
}

// ---------------------------------------------------------------------------
// Unpacking
// ---------------------------------------------------------------------------

/// A one-way hash of the payload, used as the marker file name so a rebuilt
/// exe replaces stale unpacked files and an unchanged one does nothing.
fn payload_fingerprint() -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325; // FNV-1a, 64 bit
    for b in PAYLOAD {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn read_payload() -> Result<Vec<(String, Vec<u8>)>, String> {
    if PAYLOAD.len() < 8 || &PAYLOAD[0..4] != b"CHP1" {
        return Err("payload.bin is not a CategoryHopper payload".to_string());
    }
    let count = u32::from_le_bytes(PAYLOAD[4..8].try_into().unwrap()) as usize;
    let mut at = 8usize;
    let mut files = Vec::with_capacity(count);
    for _ in 0..count {
        if at + 2 > PAYLOAD.len() {
            return Err("payload.bin ends mid-entry".to_string());
        }
        let name_len = u16::from_le_bytes(PAYLOAD[at..at + 2].try_into().unwrap()) as usize;
        at += 2;
        let name = String::from_utf8(PAYLOAD[at..at + name_len].to_vec())
            .map_err(|_| "payload.bin has a non-UTF-8 name".to_string())?;
        at += name_len;
        let len = u32::from_le_bytes(PAYLOAD[at..at + 4].try_into().unwrap()) as usize;
        at += 4;
        let data = PAYLOAD[at..at + len].to_vec();
        at += len;
        files.push((name, data));
    }
    Ok(files)
}

fn unpack_node(runtime: &Path) -> Result<PathBuf, String> {
    let node = runtime.join("node.exe");
    let marker = runtime.join("node.version");
    // 89,953,280 is the only accepted size; anything else means a truncated
    // write from an interrupted run, so it is replaced.
    let ok = std::fs::metadata(&node).map(|m| m.len()).unwrap_or(0) == 89_953_280;
    if ok && marker.exists() {
        return Ok(node);
    }
    std::fs::create_dir_all(runtime).map_err(|e| format!("cannot create {runtime:?}: {e}"))?;
    let mut out: Vec<u8> = Vec::with_capacity(90_000_000);
    lzma_rs::xz_decompress(&mut std::io::Cursor::new(NODE_XZ), &mut out)
        .map_err(|e| format!("cannot expand the bundled Node runtime: {e}"))?;
    // Write beside the target and rename, so a half-written node.exe can never
    // be executed.
    let temp = runtime.join("node.exe.new");
    std::fs::write(&temp, &out).map_err(|e| format!("cannot write {temp:?}: {e}"))?;
    let _ = std::fs::remove_file(&node);
    std::fs::rename(&temp, &node).map_err(|e| format!("cannot place {node:?}: {e}"))?;
    let _ = std::fs::write(&marker, VERSION.as_bytes());
    Ok(node)
}

fn unpack_app(runtime: &Path) -> Result<PathBuf, String> {
    let app = runtime.join("app");
    let marker = app.join(".payload");
    let want = payload_fingerprint();
    if marker.exists() && std::fs::read_to_string(&marker).map(|s| s.trim() == want).unwrap_or(false) {
        return Ok(app);
    }
    let files = read_payload()?;
    std::fs::create_dir_all(&app).map_err(|e| format!("cannot create {app:?}: {e}"))?;
    for (name, data) in files {
        let target = app.join(name.replace('/', "\\"));
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("cannot create {parent:?}: {e}"))?;
        }
        std::fs::write(&target, &data).map_err(|e| format!("cannot write {target:?}: {e}"))?;
    }
    let _ = std::fs::write(&marker, want.as_bytes());
    Ok(app)
}

// ---------------------------------------------------------------------------
// Talking to the server
// ---------------------------------------------------------------------------

fn port_answers(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    if stream
        .write_all(b"GET /api/state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 64];
    match stream.read(&mut buf) {
        Ok(n) => n > 12 && String::from_utf8_lossy(&buf[..n]).contains("200"),
        Err(_) => false,
    }
}

fn wait_for_port(port: u16, limit: Duration) -> bool {
    let until = Instant::now() + limit;
    while Instant::now() < until {
        if port_answers(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    false
}

/// The fallback: open the app as its own Edge window, as 2.0.0 did.
/// Never Chrome. Only used when WebView2 cannot be created on this machine.
fn open_app_window(port: u16) {
    let url = format!("http://localhost:{port}/");
    let spawned = Command::new("msedge.exe")
        .arg(format!("--app={url}"))
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if spawned.is_ok() {
        return;
    }
    let _ = Command::new("cmd.exe")
        .args(["/c", "start", "", &url])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

/// Own the app window with WebView2. No browser toolbar, no tabs, no address
/// bar: the exe owns a native window whose only content is the local UI.
///
/// The event loop also supervises the Node child. Closing the window ends this
/// process and its kill-on-close job ends the server; if the server dies first,
/// the monitor thread posts an event and the window closes with it.
fn run_webview(
    port: u16,
    child: Option<Child>,
    data: &Path,
) -> Result<(), (Option<Child>, String)> {
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let icon = match Icon::from_rgba(WINDOW_ICON_RGBA.to_vec(), WINDOW_ICON_SIZE, WINDOW_ICON_SIZE) {
        Ok(i) => i,
        Err(e) => return Err((child, format!("window icon: {e}"))),
    };
    let window = match WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(1120.0, 860.0))
        .with_min_inner_size(LogicalSize::new(720.0, 520.0))
        .with_window_icon(Some(icon))
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(e) => return Err((child, format!("native window: {e}"))),
    };

    let url = format!("http://localhost:{port}/");
    let _webview = match WebViewBuilder::new()
        .with_url(&url)
        // Twitch's consent page opens as a popup from the page. Allowing a
        // WebView2 child window keeps that flow working without browser chrome.
        .with_new_window_req_handler(|_url, _features| wry::NewWindowResponse::Allow)
        .build(&window)
    {
        Ok(w) => w,
        Err(e) => return Err((child, format!("WebView2: {e}"))),
    };

    log_line(data, &format!("WebView2 window owns {url}"));
    if let Some(mut c) = child {
        std::thread::spawn(move || {
            let _ = c.wait();
            let _ = proxy.send_event(UserEvent::ServerExited);
        });
    }

    // `run` never returns; keeping `window` and `webview` in this scope keeps
    // them alive for the life of the loop.
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::ServerExited) => {
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    })
}

/// Try the owned WebView2 window, then fall back to Edge --app. On success the
/// returned Option is None (the window ran and closed); on fallback it carries
/// the still-running Node child so main can wait for it as before.
fn open_app(port: u16, child: Option<Child>, data: &Path) -> Option<Child> {
    match run_webview(port, child, data) {
        Ok(()) => None,
        Err((child, why)) => {
            log_line(
                data,
                &format!("WebView2 window unavailable ({why}); falling back to Edge --app"),
            );
            open_app_window(port);
            child
        }
    }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let has = |flag: &str| args.iter().any(|a| a == flag);

    if has("--version") {
        println!("{APP_NAME} {VERSION}");
        return;
    }

    let one_shot = has("--check");
    let no_open = has("--no-open") || std::env::var("CATEGORYHOPPER_NO_OPEN").is_ok();
    let port = port_from_env();

    let root = exe_dir();
    let runtime = root.join("runtime");
    let data = std::env::var("TCS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("data"));
    let _ = std::fs::create_dir_all(&data);

    // Already running? Then this launch only wants the window, which is what
    // double-clicking the shortcut twice always meant.
    if port_answers(port) {
        log_line(&data, &format!("{APP_NAME} {VERSION}: already serving on port {port}"));
        if !no_open && !one_shot {
            if let Some(mut c) = open_app(port, None, &data) {
                let _ = c.wait();
            }
        }
        return;
    }

    log_line(&data, &format!("{APP_NAME} {VERSION} starting from {root:?}"));
    let node = match unpack_node(&runtime) {
        Ok(n) => n,
        Err(e) => {
            log_line(&data, &format!("cannot prepare the runtime: {e}"));
            if !no_open && !one_shot {
                show_error(&format!("Could not prepare the bundled runtime.\n\n{e}\n\nThis is written to launcher.log in the data folder."));
            }
            std::process::exit(1);
        }
    };
    let app = match unpack_app(&runtime) {
        Ok(a) => a,
        Err(e) => {
            log_line(&data, &format!("cannot prepare the app: {e}"));
            if !no_open && !one_shot {
                show_error(&format!("Could not prepare the app files.\n\n{e}\n\nThis is written to launcher.log in the data folder."));
            }
            std::process::exit(1);
        }
    };

    // The server's own console output goes to a file: there is no window to
    // print to, and data\server.log is the app's own ring buffer.
    let console_log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data.join("server-console.log"));
    let (out, err) = match console_log {
        Ok(f) => {
            let f2 = f.try_clone();
            match f2 {
                Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
                Err(_) => (Stdio::null(), Stdio::null()),
            }
        }
        Err(_) => (Stdio::null(), Stdio::null()),
    };

    let mut command = Command::new(&node);
    command
        .arg("server.js")
        .current_dir(&app)
        .env("TCS_DATA_DIR", &data)
        .env("CATEGORYHOPPER_LAUNCHER", "1")
        .env("CATEGORYHOPPER_INSTALL_DIR", &root)
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .creation_flags(CREATE_NO_WINDOW);

    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(e) => {
            log_line(&data, &format!("cannot start the bundled Node: {e}"));
            if !no_open && !one_shot {
                show_error(&format!("Could not start the bundled Node runtime.\n\n{e}"));
            }
            std::process::exit(1);
        }
    };

    // Keep the job handle alive: dropping the process would close it and kill
    // the server, which is exactly the behaviour wanted on exit.
    let _job = make_kill_on_close_job(&child);

    let up = wait_for_port(port, Duration::from_secs(40));
    log_line(
        &data,
        &format!(
            "server {} on port {port} (pid {})",
            if up { "answered" } else { "did NOT answer" },
            child.id()
        ),
    );

    if one_shot {
        let _ = child.kill();
        let _ = child.wait();
        std::process::exit(if up { 0 } else { 1 });
    }

    if !up {
        if !no_open {
            show_error(&format!(
                "{APP_NAME} did not come up on port {port}.\n\nThe server's words are in data\\server-console.log. Another program may be holding the port."
            ));
        }
        let _ = child.kill();
        let _ = child.wait();
        std::process::exit(1);
    }

    if !no_open {
        if let Some(mut c) = open_app(port, Some(child), &data) {
            // WebView2 unavailable: Edge --app is showing the UI, so keep
            // supervising the server exactly as before.
            let _ = c.wait();
        }
    } else {
        // --no-open: no window, just supervise the server until it stops.
        let _ = child.wait();
    }
}
