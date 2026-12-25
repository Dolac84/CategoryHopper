// ===========================================================================
// CategoryHopper 2.4.0 — the native entry point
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
// 2.1.1: the server now stops when the window closes, on both window paths.
//   Closing the WebView2 window terminates the job (the Node child dies) before
//   the event loop exits. The Edge fallback owns a dedicated profile under
//   data\edge-fallback-profile so the Edge process it starts lives exactly as
//   long as the window; that process is in the same job, and the launcher waits
//   for it and then terminates the job. Killing the launcher still kills the
//   whole job. The server also has its own backstop: data\..\server.js shuts
//   down a launcher-owned server once the page's presence stream has gone.
//
// 2.2.0: the window remembers its size. The first launch opens at
//   DEFAULT_WINDOW; closing the window writes the last size to
//   data\window.json (logical pixels) and the next launch opens at that. The
//   window stays freely resizable (minimum MIN_WINDOW). The Edge fallback
//   window takes the same size on its command line.
//
// 2.4.0: a notification-area tray icon (src/tray.rs) and "minimize on close".
//   Every close re-reads data\settings.json: with minimizeOnClose on, the X
//   hides the window (ShowWindow SW_HIDE) and tells the server /api/tray
//   {"hidden":true} so the presence watchdog does not stop the server; the app
//   and its Node server keep running. The tray menu's Open shows the window
//   again and the tray's Exit ends the job for real. With the setting off the
//   close behaves exactly as in 2.1.1 (job ended, server and port gone).
//   The tray lives on its own thread and only talks to the event loop through
//   EventLoopProxy (UserEvent::Tray). The Edge fallback window has no tray:
//   minimize-on-close applies to the native WebView2 window.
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
//   CATEGORYHOPPER_FORCE_FALLBACK=1  skip WebView2 and use the Edge window
//                                    (lets a headless test exercise the fallback)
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
use tao::platform::windows::WindowExtWindows;
use tao::window::{Icon, WindowBuilder};
use wry::WebViewBuilder;

mod tray;

const APP_NAME: &str = "CategoryHopper";
const WINDOW_TITLE: &str = "CategoryHopper";
const WINDOW_ICON_RGBA: &[u8] = include_bytes!("../icon-256.rgba");
const WINDOW_ICON_SIZE: u32 = 256;

enum UserEvent {
    ServerExited,
    Tray(tray::TrayCommand),
}
const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_PORT: u16 = 4780;

// The window's size, in logical pixels. On the first launch the window opens
// at DEFAULT_WINDOW and stays freely resizable; on every later launch it
// reopens at whatever size it was closed at, kept in data\window.json.
//
// 2.1.1 always opened at 1120x860 and never recorded the size. Dolac asked
// for the default to be the size of the window he had open; the answer is
// 1120x860 unless he had dragged it bigger, because nothing on disk recorded
// a resize. Change these two numbers if the window he had open differed.
const DEFAULT_WINDOW: (f64, f64) = (1120.0, 860.0);
const MIN_WINDOW: (f64, f64) = (720.0, 520.0);
const MAX_WINDOW: f64 = 10000.0;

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
    fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn CloseHandle(handle: *mut c_void) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(window: *mut c_void, text: *const u16, caption: *const u16, kind: u32) -> i32;
}

/// A job whose close kills every process in it. Returns the job handle, which
/// the caller keeps alive for the life of the process.
fn make_kill_on_close_job() -> *mut c_void {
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
        job
    }
}

/// Put one more process (the Node child, or the fallback Edge window) in the
/// job. A child already in another job cannot be added; the error is harmless
/// and the kill-on-close behaviour still holds for the job we did create.
fn add_to_job(job: *mut c_void, child: &Child) {
    use std::os::windows::io::AsRawHandle;
    if job.is_null() {
        return;
    }
    unsafe {
        let _ = AssignProcessToJobObject(job, child.as_raw_handle() as *mut c_void);
    }
}

/// Kill everything in the job now, before this process exits. The job's
/// kill-on-close flag is the backstop; this makes it immediate and explicit
/// when the window closes or the Edge fallback window is gone.
fn end_job(job: *mut c_void) {
    if job.is_null() {
        return;
    }
    unsafe {
        let _ = TerminateJobObject(job, 0);
    }
}

/// Drop the job's kill-on-close flag without touching the processes in it.
///
/// The staged updater is a child of the Node server, so it inherits the job.
/// With the flag still set, this process exiting is enough to kill the updater
/// mid-handoff - which is what stopped 2.1.1 applying 2.2.0. Clearing the flag
/// lets the job's processes outlive the launcher, and an empty job with no
/// kill-on-close flag leaves them running when it is destroyed.
fn clear_kill_on_close(job: *mut c_void) {
    if job.is_null() {
        return;
    }
    unsafe {
        let mut limits: JobExtendedLimits = std::mem::zeroed();
        limits.basic.limit_flags = 0;
        let _ = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &mut limits as *mut _ as *mut c_void,
            std::mem::size_of::<JobExtendedLimits>() as u32,
        );
    }
}

/// Existence check only: SYNCHRONIZE is the least right that answers "is this
/// PID still there", and the handle is closed at once.
fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let h = OpenProcess(0x0010_0000 /* SYNCHRONIZE */, 0, pid);
        if h.is_null() {
            return false;
        }
        CloseHandle(h);
        true
    }
}

/// Pull `"key": "text"` out of a tiny flat JSON object (no JSON crate here).
fn json_string(text: &str, key: &str) -> Option<String> {
    let at = text.find(&format!("\"{key}\""))? + key.len() + 2;
    let rest = text[at..].trim_start().strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Pull `"key": true|false` out of a tiny flat JSON object. 2.4.0: the
/// launcher reads "minimizeOnClose" from data\settings.json on every close.
fn json_bool(text: &str, key: &str) -> Option<bool> {
    let at = text.find(&format!("\"{key}\""))? + key.len() + 2;
    let rest = text[at..].trim_start().strip_prefix(':')?.trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

/// True when the user asked for closing the window to hide it to the tray.
/// A missing file or key means off, which is exactly the 2.1.1 behaviour.
fn minimize_on_close(data: &Path) -> bool {
    std::fs::read_to_string(data.join("settings.json"))
        .ok()
        .and_then(|t| json_bool(&t, "minimizeOnClose"))
        .unwrap_or(false)
}

/// True while the app has handed this exit to a staged updater that is still
/// running (data\updates\pending.json names its pid and a stage before "done").
///
/// The updater must survive the launcher: it waits for the server's PID to go,
/// runs the installer, then relaunches this exe. If the record is stale (the
/// updater pid is gone) or names a finished/failed attempt, this is an ordinary
/// exit and the job is ended as usual.
fn updater_takeover(data: &Path) -> bool {
    let file = data.join("updates").join("pending.json");
    let Ok(text) = std::fs::read_to_string(file) else {
        return false;
    };
    let stage = json_string(&text, "stage").unwrap_or_default();
    let pid = json_number(&text, "updaterPid").unwrap_or(0.0) as u32;
    let in_flight = matches!(
        stage.as_str(),
        "handing-off" | "waiting-for-exit" | "app-exited" | "installing"
    );
    in_flight && pid_alive(pid)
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

/// Where the window's last size is kept: data\window.json, written on close.
/// Plain logical pixels, e.g. {"width":1280,"height":900}.
fn window_size_file(data: &Path) -> PathBuf {
    data.join("window.json")
}

/// Pull `"key": <number>` out of a tiny flat JSON object (no JSON crate here).
fn json_number(text: &str, key: &str) -> Option<f64> {
    let at = text.find(&format!("\"{key}\""))? + key.len() + 2;
    let rest = text[at..].trim_start().strip_prefix(':')?.trim_start();
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .unwrap_or(rest.len());
    rest[..end].parse::<f64>().ok()
}

/// The size the window should open at: the last closed size when there is a
/// sensible one on disk, otherwise DEFAULT_WINDOW.
fn read_window_size(data: &Path) -> (f64, f64) {
    let Ok(text) = std::fs::read_to_string(window_size_file(data)) else {
        return DEFAULT_WINDOW;
    };
    match (json_number(&text, "width"), json_number(&text, "height")) {
        (Some(w), Some(h))
            if w >= MIN_WINDOW.0
                && h >= MIN_WINDOW.1
                && w <= MAX_WINDOW
                && h <= MAX_WINDOW =>
        {
            (w, h)
        }
        _ => DEFAULT_WINDOW,
    }
}

/// Remember the window's size for the next launch. Logical pixels, the same
/// units the window builder takes, so a change of display scaling does not
/// shrink the window.
fn save_window_size(data: &Path, w: f64, h: f64) {
    let w = w.round().max(MIN_WINDOW.0);
    let h = h.round().max(MIN_WINDOW.1);
    let json = format!("{{\"width\":{w},\"height\":{h}}}\n");
    let _ = std::fs::write(window_size_file(data), json);
}

/// Find msedge.exe. Edge is not on PATH, so the launcher looks where Edge
/// installs itself. Returns None when Edge is not installed.
fn find_msedge() -> Option<PathBuf> {
    for var in ["ProgramFiles(x86)", "ProgramFiles", "LocalAppData"] {
        if let Ok(base) = std::env::var(var) {
            let p = PathBuf::from(base)
                .join("Microsoft")
                .join("Edge")
                .join("Application")
                .join("msedge.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// The fallback: open the app in its own Edge window. Never Chrome.
///
/// The window is given a profile of its own under data\edge-fallback-profile,
/// so the Edge process started here is the browser process for that window and
/// stays alive exactly as long as the window does. (With the user's normal
/// profile the started process would hand the URL to an already-running Edge
/// and exit at once, which is why 2.0.0 could not tell when the window closed.)
/// Returns the Edge process so the caller can wait on it and put it in the job.
fn open_edge_window(port: u16, data: &Path) -> Option<Child> {
    let edge = find_msedge()?;
    let profile = data.join("edge-fallback-profile");
    let _ = std::fs::create_dir_all(&profile);
    let url = format!("http://localhost:{port}/");
    let (w, h) = read_window_size(data);
    let size_arg = format!("--window-size={},{}", w.round() as u32, h.round() as u32);
    Command::new(&edge)
        .arg(format!("--app={url}"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .args(["--no-first-run", "--no-default-browser-check", &size_arg])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

/// Last resort when there is no WebView2 and no Edge: the default browser.
/// The server's presence watchdog stops the server when that page goes away.
fn open_default_browser(port: u16) {
    let url = format!("http://localhost:{port}/");
    let _ = Command::new("cmd.exe")
        .args(["/c", "start", "", &url])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

/// Own the app window with WebView2. No browser toolbar, no tabs, no address
/// bar: the exe owns a native window whose only content is the local UI.
///
/// The event loop also supervises the Node child. Closing the window terminates
/// the job (the server dies at once) and then ends this process; if the server
/// dies first, the monitor thread posts an event and the window closes with it.
fn run_webview(
    port: u16,
    child: Option<Child>,
    data: &Path,
    job: usize,
) -> Result<(), (Option<Child>, String)> {
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let icon = match Icon::from_rgba(WINDOW_ICON_RGBA.to_vec(), WINDOW_ICON_SIZE, WINDOW_ICON_SIZE) {
        Ok(i) => i,
        Err(e) => return Err((child, format!("window icon: {e}"))),
    };
    let (open_w, open_h) = read_window_size(data);
    let window = match WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(open_w, open_h))
        .with_min_inner_size(LogicalSize::new(MIN_WINDOW.0, MIN_WINDOW.1))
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

    // 2.4.0: the tray icon, on its own thread; its commands come back to this
    // loop through the proxy. The window handle is just an isize, so the loop
    // closure can show and hide the window without borrowing `window`.
    let hwnd_raw = window.hwnd() as isize;
    let (tray_cmd_tx, tray_cmd_rx) = std::sync::mpsc::channel::<tray::TrayCommand>();
    let tray_proxy = proxy.clone();
    std::thread::spawn(move || {
        while let Ok(cmd) = tray_cmd_rx.recv() {
            if tray_proxy.send_event(UserEvent::Tray(cmd)).is_err() {
                break;
            }
        }
    });
    let mut tray = match tray::start(port, tray_cmd_tx) {
        Ok(h) => {
            log_line(data, "tray icon added (menu: open, start/stop watcher, exit)");
            Some(h)
        }
        Err(why) => {
            // A private desktop (CreateDesktop) has no Explorer taskbar, so
            // Shell_NotifyIconW fails there; on the normal desktop it succeeds.
            log_line(data, &format!("could not add the tray icon ({why}); minimising to the tray has no icon to return by"));
            None
        }
    };

    if let Some(mut c) = child {
        std::thread::spawn(move || {
            let _ = c.wait();
            let _ = proxy.send_event(UserEvent::ServerExited);
        });
    }

    // Keeping `window` and `webview` in this scope keeps them alive for the
    // life of the loop.
    //
    // The last size seen in a Resized event is kept in logical pixels (the
    // event is physical, so it is divided by the current scale factor) and
    // written on close, so the next launch opens the window at that size.
    let mut scale = window.scale_factor().max(0.25);
    let mut last_size = (open_w, open_h);
    // Owned copy: the event loop closure must be 'static.
    let data_dir: PathBuf = data.to_path_buf();
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::Resized(size),
                ..
            } => {
                last_size = (size.width as f64 / scale, size.height as f64 / scale);
            }
            Event::WindowEvent {
                event: WindowEvent::ScaleFactorChanged { scale_factor, .. },
                ..
            } => {
                scale = scale_factor.max(0.25);
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                save_window_size(&data_dir, last_size.0, last_size.1);
                // 2.4.0: the X hides the window to the tray while the setting is
                // on; the job, the server and the port stay. Off = 2.1.1: stop
                // the server now, not eventually - unless an update is running.
                if minimize_on_close(&data_dir) {
                    hide_main_window(hwnd_raw, port);
                    log_line(&data_dir, "window closed to the tray (minimize on close is on)");
                } else {
                    if updater_takeover(&data_dir) {
                        clear_kill_on_close(job as *mut c_void);
                    } else {
                        end_job(job as *mut c_void);
                    }
                    if let Some(mut t) = tray.take() {
                        t.shutdown();
                    }
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(UserEvent::Tray(cmd)) => match cmd {
                tray::TrayCommand::Open => {
                    show_main_window(hwnd_raw, port);
                    log_line(&data_dir, "window shown from the tray");
                }
                tray::TrayCommand::Exit => {
                    save_window_size(&data_dir, last_size.0, last_size.1);
                    log_line(&data_dir, "exit from the tray menu");
                    if updater_takeover(&data_dir) {
                        clear_kill_on_close(job as *mut c_void);
                    } else {
                        end_job(job as *mut c_void);
                    }
                    if let Some(mut t) = tray.take() {
                        t.shutdown();
                    }
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::UserEvent(UserEvent::ServerExited) => {
                // The server exits 400 ms after answering the update request, so
                // by now pending.json names the staged updater. Killing the job
                // here would kill that updater too: let it finish instead.
                if updater_takeover(&data_dir) {
                    clear_kill_on_close(job as *mut c_void);
                } else {
                    end_job(job as *mut c_void);
                }
                if let Some(mut t) = tray.take() {
                    t.shutdown();
                }
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
    })
}

/// Show the native window again (tray "Open"). SW_RESTORE brings it back from
/// minimized; SW_SHOW covers hidden. Best effort.
fn show_main_window(hwnd: isize, port: u16) {
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW};
        let h = hwnd as *mut c_void;
        ShowWindow(h, SW_SHOW);
        ShowWindow(h, SW_RESTORE);
        SetForegroundWindow(h);
    }
    tray::tell_server_tray(port, false);
}

/// Hide the native window to the tray and tell the server so its presence
/// watchdog does not take the hidden window for a closed app.
fn hide_main_window(hwnd: isize, port: u16) {
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
        ShowWindow(hwnd as *mut c_void, SW_HIDE);
    }
    tray::tell_server_tray(port, true);
}

/// End the job on the way out, unless the exit is an update handoff: the staged
/// updater is a child of the server and therefore lives in this job, so ending
/// it would kill the very process that is about to run the installer.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimize_on_close_reads_the_setting_robustly() {
        assert_eq!(json_bool("{\"minimizeOnClose\":true}", "minimizeOnClose"), Some(true));
        assert_eq!(json_bool("{\"minimizeOnClose\": false}", "minimizeOnClose"), Some(false));
        assert_eq!(json_bool("{\n  \"defaultCategory\": \"gamesDemos\",\n  \"minimizeOnClose\": true,\n  \"watchOn\": false\n}", "minimizeOnClose"), Some(true));
        assert_eq!(json_bool("{\"launchAtStartup\":true}", "minimizeOnClose"), None);
        // A missing file or key means off: the 2.1.1 close behaviour.
        let dir = std::env::temp_dir().join(format!("ch-prefs-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::remove_file(dir.join("settings.json"));
        assert_eq!(minimize_on_close(&dir), false);
        std::fs::write(dir.join("settings.json"), "{\"minimizeOnClose\":true}").unwrap();
        assert_eq!(minimize_on_close(&dir), true);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

fn finish_with_job(job: *mut c_void, data: &Path) {
    if updater_takeover(data) {
        log_line(
            data,
            "update handoff in progress: leaving the staged updater to finish",
        );
        clear_kill_on_close(job);
    } else {
        end_job(job);
    }
}

/// Try the owned WebView2 window, then the Edge --app window, then the default
/// browser. Returns None when the WebView2 window ran and closed (that path
/// never returns); otherwise returns the process whose exit means "the window
/// is closed" - the Edge browser process in the fallback, or the Node child
/// when only the default browser was available.
fn open_app(
    port: u16,
    mut child: Option<Child>,
    data: &Path,
    job: *mut c_void,
) -> Option<Child> {
    let forced = std::env::var("CATEGORYHOPPER_FORCE_FALLBACK").as_deref() == Ok("1");
    if !forced {
        match run_webview(port, child.take(), data, job as usize) {
            Ok(()) => return None,
            Err((returned, why)) => {
                child = returned;
                log_line(
                    data,
                    &format!("WebView2 window unavailable ({why}); falling back to Edge --app"),
                );
            }
        }
    }
    if let Some(c) = open_edge_window(port, data) {
        add_to_job(job, &c);
        log_line(data, "Edge --app window owns the app; the server ends with that window");
        return Some(c);
    }
    log_line(
        data,
        "Edge was not found; opening the app in the default browser (the server stops when its page closes)",
    );
    open_default_browser(port);
    child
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
            let job = make_kill_on_close_job();
            if let Some(mut c) = open_app(port, None, &data, job) {
                let _ = c.wait();
            }
            end_job(job);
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

    // Keep the job handle alive: closing it (including when this process dies)
    // kills everything in it, which is exactly the behaviour wanted on exit.
    let job = make_kill_on_close_job();
    add_to_job(job, &child);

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
        if let Some(mut c) = open_app(port, Some(child), &data, job) {
            // No WebView2: the returned process is the Edge window (or the Node
            // child when only the default browser was available). Its exit is
            // the user closing the window: stop the server with it.
            let _ = c.wait();
        }
        finish_with_job(job, &data);
    } else {
        // --no-open: no window, just supervise the server until it stops.
        let _ = child.wait();
        finish_with_job(job, &data);
    }
}
