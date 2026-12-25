// ===========================================================================
// CategoryHopper 2.4.0 — the notification-area tray icon
// ===========================================================================
//
// One small Shell_NotifyIconW icon while the app runs, with a menu:
//
//     Open CategoryHopper
//     Stop watcher (running)  /  Start watcher (off)   (reads /api/state)
//     Exit CategoryHopper
//
// Left click opens the window too. "Exit" is the way to really quit when
// "minimize on close" has hidden the window to the tray.
//
// No crate was added for this: the few Win32 calls live in windows-sys, which
// tao and wry already pull in. The tray lives on its own thread with its own
// small message loop (GetMessageW), so it does not depend on tao's message
// pump and the tao event loop is only woken through EventLoopProxy.
//
// The window this creates is never shown (WS_OVERLAPPED, no WS_VISIBLE): it
// exists only to receive the tray callback and the popup-menu result.
// ===========================================================================

#![cfg(windows)]

use std::cell::RefCell;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::net::TcpStream;
use std::ptr;
use std::sync::mpsc::Sender;
use std::thread::JoinHandle;
use std::time::Duration;

use windows_sys::Win32::Foundation::{HWND, HINSTANCE, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu,
    DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW, GetSystemMetrics, LoadIconW,
    LoadImageW, PostMessageW, RegisterClassW, SetForegroundWindow, TrackPopupMenu,
    TranslateMessage, UnregisterClassW, HICON, IMAGE_ICON, LR_DEFAULTCOLOR, MF_SEPARATOR,
    MF_STRING, MSG, SM_CXSMICON, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_CONTEXTMENU, WM_LBUTTONUP,
    WM_NULL, WM_QUIT, WM_RBUTTONUP, WM_USER, WNDCLASSW, WS_OVERLAPPED,
};

/// What the tray asks the main event loop to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayCommand {
    Open,
    Exit,
}

const WM_TRAY: u32 = WM_USER + 1;
const ID_OPEN: u32 = 1;
const ID_WATCH: u32 = 2;
const ID_EXIT: u32 = 3;
const TIP: &str = "CategoryHopper";

struct Ctx {
    port: u16,
    tx: Sender<TrayCommand>,
    hwnd: HWND,
    nid: NOTIFYICONDATAW,
}

thread_local! {
    static CTX: RefCell<Option<Ctx>> = const { RefCell::new(None) };
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// One loopback HTTP exchange with the app's own server. Best effort, short
/// timeouts: the tray must never hang on a server that is going away.
pub fn http_request(port: u16, method: &str, path: &str, body: Option<&str>) -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(600)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let body = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut out = Vec::new();
    let _ = stream.read_to_end(&mut out);
    Some(String::from_utf8_lossy(&out).into_owned())
}

fn state_is_armed(port: u16) -> bool {
    match http_request(port, "GET", "/api/state", None) {
        Some(res) => {
            // GET /api/state: {"ok":true,...,"watching":true,...}. A tiny scan,
            // same spirit as json_string/json_number in main.rs.
            let at = match res.find("\"watching\"") {
                Some(i) => i + "\"watching\"".len(),
                None => return false,
            };
            let rest = res[at..].trim_start();
            let rest = rest.strip_prefix(':').unwrap_or("").trim_start();
            rest.starts_with("true")
        }
        None => false,
    }
}

fn post_json(port: u16, path: &str, body: &str) -> bool {
    matches!(http_request(port, "POST", path, Some(body)), Some(r) if r.contains(" 200 "))
}

/// Tell the server the window went into (or came out of) the tray, so the
/// presence watchdog does not take a hidden window for a closed app.
pub fn tell_server_tray(port: u16, hidden: bool) {
    post_json(port, "/api/tray", if hidden { "{\"hidden\":true}" } else { "{\"hidden\":false}" });
}

/// The menu labels, kept pure so the tests can check them.
pub fn watch_menu_label(armed: bool) -> &'static str {
    if armed {
        "Stop watcher (running)"
    } else {
        "Start watcher (off)"
    }
}

fn show_menu() {
    CTX.with(|cell| {
        let borrow = cell.borrow();
        let ctx = match borrow.as_ref() {
            Some(c) => c,
            None => return,
        };
        let armed = state_is_armed(ctx.port);
        unsafe {
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return;
            }
            for (id, label) in [
                (ID_OPEN, "Open CategoryHopper".to_string()),
                (ID_WATCH, watch_menu_label(armed).to_string()),
                (ID_EXIT, "Exit CategoryHopper".to_string()),
            ] {
                let w = wide(&label);
                if id == ID_WATCH {
                    AppendMenuW(menu, MF_SEPARATOR, 0, ptr::null());
                }
                AppendMenuW(menu, MF_STRING, id as usize, w.as_ptr());
                if id == ID_WATCH {
                    AppendMenuW(menu, MF_SEPARATOR, 0, ptr::null());
                }
            }
            let mut pt = POINT { x: 0, y: 0 };
            GetCursorPos(&mut pt);
            // The usual dance so the menu closes when the user clicks away.
            SetForegroundWindow(ctx.hwnd);
            let cmd = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                0,
                ctx.hwnd,
                ptr::null(),
            );
            PostMessageW(ctx.hwnd, WM_NULL, 0, 0);
            DestroyMenu(menu);
            match cmd {
                c if c == ID_OPEN as i32 => {
                    let _ = ctx.tx.send(TrayCommand::Open);
                }
                c if c == ID_WATCH as i32 => {
                    // Plain HTTP to the app's own watcher toggle; the watcher
                    // route records a manual flip while OBS is live.
                    let body = if armed { "{\"enabled\":false}" } else { "{\"enabled\":true}" };
                    post_json(ctx.port, "/api/watch", body);
                }
                c if c == ID_EXIT as i32 => {
                    let _ = ctx.tx.send(TrayCommand::Exit);
                }
                _ => {}
            }
        }
    });
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_TRAY => {
            let event = (lparam & 0xFFFF) as u32;
            if event == WM_LBUTTONUP {
                let _ = CTX.with(|cell| {
                    if let Some(c) = cell.borrow().as_ref() {
                        let _ = c.tx.send(TrayCommand::Open);
                    }
                });
            } else if event == WM_RBUTTONUP || event == WM_CONTEXTMENU {
                show_menu();
            }
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn load_app_icon(hinst: HINSTANCE) -> HICON {
    unsafe {
        let cx = GetSystemMetrics(SM_CXSMICON);
        let cy = GetSystemMetrics(SM_CXSMICON);
        // Resource id 1 is the .ico winres embedded (build.rs set_icon).
        let icon = LoadImageW(hinst, 1 as *const u16, IMAGE_ICON, cx, cy, LR_DEFAULTCOLOR);
        if !icon.is_null() {
            return icon;
        }
        let fallback = LoadIconW(ptr::null_mut(), 32512 as *const u16); // IDI_APPLICATION
        if fallback.is_null() {
            ptr::null_mut()
        } else {
            fallback
        }
    }
}

/// Put the icon in the notification area. Returns the tray thread's handle, or
/// a plain reason (with the Win32 error code) when the icon could not be added.
pub fn start(port: u16, tx: Sender<TrayCommand>) -> Result<TrayHandle, String> {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<u32, String>>();
    let join = std::thread::Builder::new()
        .name("categoryhopper-tray".to_string())
        .spawn(move || {
            let tid = unsafe {
                use windows_sys::Win32::System::Threading::GetCurrentThreadId;
                GetCurrentThreadId()
            };
            match unsafe { create_tray(port, tx) } {
                Ok(()) => { let _ = ready_tx.send(Ok(tid)); }
                Err(why) => { let _ = ready_tx.send(Err(why)); return; }
            }
            // Pump messages until WM_QUIT (posted by shutdown()).
            let mut msg: MSG = unsafe { std::mem::zeroed() };
            loop {
                let got = unsafe { GetMessageW(&mut msg, ptr::null_mut(), 0, 0) };
                if got <= 0 {
                    break;
                }
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            unsafe { cleanup() };
        })
        .map_err(|e| format!("could not spawn the tray thread: {e}"))?;

    match ready_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(tid)) => Ok(TrayHandle { thread: Some(join), thread_id: tid }),
        Ok(Err(why)) => {
            let _ = join.join();
            Err(why)
        }
        Err(_) => Err("the tray thread did not answer in time".to_string()),
    }
}

unsafe fn last_error_text() -> String {
    use windows_sys::Win32::Foundation::GetLastError;
    format!("Win32 error {}", GetLastError())
}

unsafe fn create_tray(port: u16, tx: Sender<TrayCommand>) -> Result<(), String> {
    let hinst: HINSTANCE = GetModuleHandleW(ptr::null());
    let class = wide("CategoryHopperTrayWindow");
    let wc = WNDCLASSW {
        style: 0,
        lpfnWndProc: Some(wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinst,
        hIcon: ptr::null_mut(),
        hCursor: ptr::null_mut(),
        hbrBackground: ptr::null_mut(),
        lpszMenuName: ptr::null(),
        lpszClassName: class.as_ptr(),
    };
    RegisterClassW(&wc);
    let title = wide("CategoryHopper tray");
    let hwnd = CreateWindowExW(
        0,
        class.as_ptr(),
        title.as_ptr(),
        WS_OVERLAPPED,
        0,
        0,
        0,
        0,
        ptr::null_mut(),
        ptr::null_mut(),
        hinst,
        ptr::null_mut(),
    );
    if hwnd.is_null() {
        return Err(format!("CreateWindowExW failed ({})", last_error_text()));
    }
    let icon = load_app_icon(hinst);
    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY;
    nid.hIcon = icon;
    let tip = wide(TIP);
    for (i, c) in tip.iter().take(127).enumerate() {
        nid.szTip[i] = *c;
    }
    if Shell_NotifyIconW(NIM_ADD, &nid) == 0 {
        // Typically "no shell tray on this desktop": a private CreateDesktop
        // desktop has no Explorer taskbar, so Shell_TrayWnd does not exist.
        let err = last_error_text();
        DestroyIcon(icon);
        DestroyWindow(hwnd);
        UnregisterClassW(class.as_ptr(), hinst);
        return Err(format!("Shell_NotifyIconW(NIM_ADD) failed ({err})"));
    }
    CTX.with(|cell| *cell.borrow_mut() = Some(Ctx { port, tx, hwnd, nid }));
    Ok(())
}

unsafe fn cleanup() {
    CTX.with(|cell| {
        if let Some(ctx) = cell.borrow_mut().take() {
            Shell_NotifyIconW(NIM_DELETE, &ctx.nid);
            DestroyWindow(ctx.hwnd);
        }
    });
    let hinst: HINSTANCE = GetModuleHandleW(ptr::null());
    let class = wide("CategoryHopperTrayWindow");
    UnregisterClassW(class.as_ptr(), hinst);
}

pub struct TrayHandle {
    thread: Option<JoinHandle<()>>,
    thread_id: u32,
}

impl TrayHandle {
    /// Remove the icon and end the tray thread.
    pub fn shutdown(&mut self) {
        if let Some(join) = self.thread.take() {
            unsafe {
                use windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
                PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0);
            }
            let _ = join.join();
        }
    }
}

impl Drop for TrayHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_menu_says_what_the_watcher_is_doing() {
        assert_eq!(watch_menu_label(true), "Stop watcher (running)");
        assert_eq!(watch_menu_label(false), "Start watcher (off)");
    }
}
