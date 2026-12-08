//! Linux backend: WebKitGTK (GTK 3, webkit2gtk-4.1) in overlay mode on X11 / XWayland.
//! The engine does not run a GTK main loop, so every C ABI call pumps pending GLib events
//! (`pump`), and the engine polls once per frame. The WebView lives in an undecorated GTK
//! window whose X11 window is reparented into the game window.
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_char, c_int, c_long, c_uchar, c_uint, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::rc::{Rc, Weak};

use gtk::prelude::*;
use javascriptcore::ValueExt;
use serde_json::json;
use webkit2gtk::{
    LoadEvent, SecurityManagerExt, SettingsExt, URISchemeRequest, URISchemeRequestExt, URISchemeResponse,
    URISchemeResponseExt, UserContentInjectedFrames, UserContentManager, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebContext, WebContextExt, WebView, WebViewExt,
};

use crate::Options;

const SCHEME: &str = "nwv-app";
const LOCAL_ORIGIN: &str = "nwv-app://local/";
const BRIDGE_JS: &str = include_str!("../../../spec/bridge.js");
const PLATFORM_JS: &str =
    "window.__nwvPlatformPost=function(m){window.webkit.messageHandlers.nwv.postMessage(String(m));};\n";

// ---------------------------------------------------------------- X11 (only what we need)

type Display = c_void;
type XWindow = c_ulong;
type Atom = c_ulong;

#[link(name = "X11")]
unsafe extern "C" {
    fn XOpenDisplay(name: *const c_char) -> *mut Display;
    fn XDefaultRootWindow(d: *mut Display) -> XWindow;
    fn XInternAtom(d: *mut Display, name: *const c_char, only_if_exists: c_int) -> Atom;
    fn XGetWindowProperty(
        d: *mut Display, w: XWindow, property: Atom, offset: c_long, length: c_long, delete: c_int,
        req_type: Atom, actual_type: *mut Atom, actual_format: *mut c_int, nitems: *mut c_ulong,
        bytes_after: *mut c_ulong, prop: *mut *mut c_uchar,
    ) -> c_int;
    fn XQueryTree(
        d: *mut Display, w: XWindow, root: *mut XWindow, parent: *mut XWindow, children: *mut *mut XWindow,
        n: *mut c_uint,
    ) -> c_int;
    fn XFree(data: *mut c_void) -> c_int;
    fn XReparentWindow(d: *mut Display, w: XWindow, parent: XWindow, x: c_int, y: c_int) -> c_int;
    fn XFlush(d: *mut Display) -> c_int;
    fn XCloseDisplay(d: *mut Display) -> c_int;
    fn XGetWindowAttributes(d: *mut Display, w: XWindow, attr: *mut XWindowAttributes) -> c_int;
    fn XSendEvent(d: *mut Display, w: XWindow, propagate: c_int, event_mask: c_long, event: *mut XEvent) -> c_int;
}

/// Xlib's XConfigureEvent (LP64 layout).
#[repr(C)]
#[derive(Clone, Copy)]
struct XConfigureEvent {
    kind: c_int, serial: c_ulong, send_event: c_int, display: *mut Display,
    event: XWindow, window: XWindow, x: c_int, y: c_int, width: c_int, height: c_int,
    border_width: c_int, above: XWindow, override_redirect: c_int,
}

/// Xlib's XEvent: a union padded to 24 longs.
#[repr(C)]
union XEvent {
    configure: XConfigureEvent,
    pad: [c_long; 24],
}

const CONFIGURE_NOTIFY: c_int = 22;
const STRUCTURE_NOTIFY_MASK: c_long = 1 << 17;

/// Xlib's XWindowAttributes (LP64 layout).
#[repr(C)]
struct XWindowAttributes {
    x: c_int, y: c_int, width: c_int, height: c_int, border_width: c_int, depth: c_int,
    visual: *mut c_void, root: XWindow,
    class: c_int, bit_gravity: c_int, win_gravity: c_int, backing_store: c_int,
    backing_planes: c_ulong, backing_pixel: c_ulong, save_under: c_int, colormap: c_ulong,
    map_installed: c_int, map_state: c_int, all_event_masks: c_long, your_event_mask: c_long,
    do_not_propagate_mask: c_long, override_redirect: c_int, screen: *mut c_void,
}

const INPUT_OUTPUT: c_int = 1;
const IS_VIEWABLE: c_int = 2;

/// Opens the default display for one query and closes it when dropped.
struct XConn(*mut Display);

impl XConn {
    fn open() -> Option<Self> {
        let d = unsafe { XOpenDisplay(std::ptr::null()) };
        (!d.is_null()).then_some(Self(d))
    }

    fn attributes(&self, w: XWindow) -> Option<XWindowAttributes> {
        let mut a: XWindowAttributes = unsafe { std::mem::zeroed() };
        (unsafe { XGetWindowAttributes(self.0, w, &mut a) } != 0).then_some(a)
    }
}

impl Drop for XConn {
    fn drop(&mut self) {
        unsafe { XCloseDisplay(self.0) };
    }
}

#[link(name = "gdk-3")]
unsafe extern "C" {
    fn gdk_x11_window_get_xid(window: *mut gdk::ffi::GdkWindow) -> XWindow;
    fn gdk_x11_display_get_xdisplay(display: *mut gdk::ffi::GdkDisplay) -> *mut Display;
    fn gdk_x11_display_error_trap_push(display: *mut gdk::ffi::GdkDisplay);
    fn gdk_x11_window_set_frame_sync_enabled(window: *mut gdk::ffi::GdkWindow, enabled: c_int);
    fn gdk_x11_display_error_trap_pop(display: *mut gdk::ffi::GdkDisplay) -> c_int;
}

/// The game window: the largest visible InputOutput window whose _NET_WM_PID is this process.
/// Engines may own more than one window (Unity has helper windows), so the first match is not enough.
fn find_game_window() -> Option<XWindow> {
    let x = XConn::open()?;
    let d = x.0;
    unsafe {
        let pid_atom = XInternAtom(d, c"_NET_WM_PID".as_ptr(), 1);
        if pid_atom == 0 {
            return None;
        }
        let pid = std::process::id() as c_ulong;
        let mut best: Option<(XWindow, i64)> = None;
        let mut stack = vec![XDefaultRootWindow(d)];
        // Window managers put client windows under frame windows, so look a few levels down.
        for _ in 0..3 {
            let mut next = Vec::new();
            for w in stack {
                let (mut root, mut parent, mut children, mut n) = (0, 0, std::ptr::null_mut(), 0);
                if XQueryTree(d, w, &mut root, &mut parent, &mut children, &mut n) == 0 || children.is_null() {
                    continue;
                }
                for &c in std::slice::from_raw_parts(children, n as usize) {
                    let (mut ty, mut fmt, mut items, mut after, mut prop) = (0, 0, 0, 0, std::ptr::null_mut());
                    if XGetWindowProperty(d, c, pid_atom, 0, 1, 0, 0, &mut ty, &mut fmt, &mut items, &mut after, &mut prop) == 0
                        && !prop.is_null()
                    {
                        let ours = items == 1 && *(prop as *const c_ulong) == pid;
                        XFree(prop as *mut c_void);
                        if let Some(at) = ours.then(|| x.attributes(c)).flatten() {
                            let area = at.width as i64 * at.height as i64;
                            if at.class == INPUT_OUTPUT && at.map_state == IS_VIEWABLE && best.is_none_or(|(_, b)| area > b) {
                                best = Some((c, area));
                            }
                        }
                    }
                    next.push(c);
                }
                XFree(children as *mut c_void);
            }
            stack = next;
        }
        best.map(|(w, _)| w)
    }
}

// ---------------------------------------------------------------- views

struct Live {
    window: gtk::Window,
    webview: WebView,
    parent: XWindow,
}

#[derive(Default)]
struct View {
    events: VecDeque<String>,
    live: Option<Rc<Live>>,
    local_root: Option<PathBuf>,
    nav_error: Option<&'static str>,
    /// URL of the current load, recorded at Started. WebKitGTK runs one load at a time, but when a new
    /// load replaces it, uri() already names the new page by the time the old load reports Finished.
    nav_url: String,
    can_back: bool,
    closed: bool,
}

thread_local! {
    static VIEWS: RefCell<HashMap<i32, Rc<RefCell<View>>>> = RefCell::new(HashMap::new());
    static NEXT: RefCell<i32> = const { RefCell::new(1) };
    static CONTEXT: RefCell<Option<WebContext>> = const { RefCell::new(None) };
}

fn find(h: i32) -> Option<Rc<RefCell<View>>> {
    VIEWS.with(|v| v.borrow().get(&h).cloned())
}

fn emit(view: &Weak<RefCell<View>>, event: serde_json::Value) {
    if let Some(v) = view.upgrade() {
        v.borrow_mut().events.push_back(event.to_string());
    }
}

/// Runs pending GLib/GTK work. Called on every entry from the engine (main thread).
fn pump() {
    if gtk::is_initialized_main_thread() {
        while gtk::events_pending() {
            gtk::main_iteration_do(false);
        }
    }
}

/// Runs `op` with the live view. The borrow is released first: WebKit may emit signals
/// synchronously, and those handlers borrow the view again.
fn run(h: i32, op: impl FnOnce(&Live)) {
    let Some(view) = find(h) else { return };
    let live = {
        let v = view.borrow();
        if v.closed {
            return;
        }
        v.live.clone()
    };
    if let Some(live) = live {
        op(&live);
    }
    pump();
}

/// One WebContext per process, with the nwv-app:// scheme serving each view's local root.
fn context() -> WebContext {
    CONTEXT.with(|c| {
        c.borrow_mut()
            .get_or_insert_with(|| {
                let ctx = WebContext::default().expect("default WebContext");
                ctx.register_uri_scheme(SCHEME, serve_local);
                if let Some(sm) = ctx.security_manager() {
                    sm.register_uri_scheme_as_secure(SCHEME);
                    sm.register_uri_scheme_as_cors_enabled(SCHEME);
                }
                ctx
            })
            .clone()
    })
}

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn serve_local(request: &URISchemeRequest) {
    // Find the view that asked, and its local root.
    let root = request.web_view().and_then(|wv| {
        VIEWS.with(|views| {
            views.borrow().values().find_map(|v| {
                let v = v.borrow();
                let same = v.live.as_ref().is_some_and(|l| l.webview == wv);
                if same { v.local_root.clone() } else { None }
            })
        })
    });
    let rel = request.path().map(|p| p.trim_start_matches('/').to_string()).unwrap_or_default();
    let file = root.as_ref().map(|r| r.join(if rel.is_empty() { "index.html" } else { &rel }));
    let bytes = match (&root, &file) {
        (Some(r), Some(f)) => f
            .canonicalize()
            .ok()
            .filter(|f| r.canonicalize().is_ok_and(|r| f.starts_with(r)))
            .and_then(|f| std::fs::read(f).ok()),
        _ => None,
    };
    let (status, body, mime) = match bytes {
        Some(b) => (200, b, mime_for(file.as_ref().unwrap())),
        None => (404, b"Not Found".to_vec(), "text/plain"),
    };
    let len = body.len() as i64;
    let stream = gio::MemoryInputStream::from_bytes(&glib::Bytes::from_owned(body));
    let response = URISchemeResponse::new(&stream, len);
    response.set_status(status, None);
    response.set_content_type(mime);
    request.finish_with_response(&response);
}

fn error_code(error: &glib::Error) -> &'static str {
    use webkit2gtk::NetworkError;
    if let Some(e) = error.kind::<NetworkError>() {
        return match e {
            NetworkError::Cancelled => "aborted",
            NetworkError::FileDoesNotExist => "not_found",
            _ => "connection_failed",
        };
    }
    if error.kind::<gio::ResolverError>().is_some() {
        return "name_not_resolved";
    }
    if error.kind::<gio::TlsError>().is_some() {
        return "certificate_error";
    }
    if let Some(e) = error.kind::<gio::IOErrorEnum>() {
        return match e {
            gio::IOErrorEnum::TimedOut => "timeout",
            gio::IOErrorEnum::Cancelled => "aborted",
            gio::IOErrorEnum::NotFound => "not_found",
            _ => "connection_failed",
        };
    }
    let msg = error.message();
    if msg.contains("resolv") || msg.contains("Name or service not known") {
        "name_not_resolved"
    } else {
        "unknown"
    }
}

// ---------------------------------------------------------------- create

pub fn create(parent: *mut c_void, options: Options) -> i32 {
    let h = NEXT.with(|n| {
        let mut n = n.borrow_mut();
        let h = *n;
        *n += 1;
        h
    });
    let view = Rc::new(RefCell::new(View::default()));
    VIEWS.with(|v| v.borrow_mut().insert(h, view.clone()));
    let weak = Rc::downgrade(&view);

    let fail = |code: &str, message: &str| {
        emit(&weak, json!({ "type": "error_occurred", "code": code, "message": message }));
    };
    if gtk::init().is_err() {
        fail("creation_failed", "gtk_init failed (no X11 display?)");
        return h;
    }
    let parent_xid = if parent.is_null() { find_game_window() } else { Some(parent as XWindow) };
    let Some(parent_xid) = parent_xid else {
        fail("creation_failed", "game window not found");
        return h;
    };

    let ucm = UserContentManager::new();
    ucm.add_script(&UserScript::new(
        &format!("{PLATFORM_JS}{BRIDGE_JS}"),
        UserContentInjectedFrames::AllFrames,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
    ucm.register_script_message_handler("nwv");
    let w = weak.clone();
    ucm.connect_script_message_received(Some("nwv"), move |_, result| {
        let data = result.js_value().map(|v| v.to_str().to_string()).unwrap_or_default();
        emit(&w, json!({ "type": "message_received", "data": data }));
    });

    let webview: WebView = glib::Object::builder()
        .property("web-context", context())
        .property("user-content-manager", &ucm)
        .build();
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_enable_developer_extras(options.dev_tools);
        // The back-forward cache would restore pages without running their scripts again; other platforms reload.
        settings.set_enable_page_cache(false);
    }
    if options.transparent {
        webview.set_background_color(&gdk::RGBA::new(0.0, 0.0, 0.0, 0.0));
    }

    let w = weak.clone();
    webview.connect_load_changed(move |wv, event| {
        let Some(view) = w.upgrade() else { return };
        let url = wv.uri().map(|u| u.to_string()).unwrap_or_default();
        match event {
            LoadEvent::Started => {
                view.borrow_mut().nav_error = None;
                view.borrow_mut().nav_url = url.clone();
                emit(&w, json!({ "type": "navigation_starting", "url": url }));
            }
            LoadEvent::Finished => {
                let error = view.borrow_mut().nav_error.take();
                let url = std::mem::take(&mut view.borrow_mut().nav_url);
                emit(&w, json!({ "type": "navigation_completed", "url": url,
                                 "success": error.is_none(), "error": error }));
            }
            _ => {}
        }
        let back = wv.can_go_back();
        let changed = std::mem::replace(&mut view.borrow_mut().can_back, back) != back;
        if changed {
            emit(&w, json!({ "type": "history_changed", "canGoBack": back }));
        }
    });
    let w = weak.clone();
    webview.connect_load_failed(move |_, _, _, error| {
        if let Some(view) = w.upgrade() {
            view.borrow_mut().nav_error = Some(error_code(error));
        }
        // Handled: WebKit's stock error page is a second load that would report a
        // successful navigation_completed for the failed URL. load-changed(Finished) still follows.
        true
    });
    let w = weak.clone();
    webview.connect_load_failed_with_tls_errors(move |_, _, _, _| {
        if let Some(view) = w.upgrade() {
            view.borrow_mut().nav_error = Some("certificate_error");
        }
        true
    });

    // An undecorated window that we reparent into the game window.
    let window = gtk::Window::new(gtk::WindowType::Popup);
    window.add(&webview);
    let (pw, ph) = parent_size(parent_xid).unwrap_or((800, 600));
    window.set_default_size(pw, ph);
    window.realize();
    let Some(gdk_window) = window.window() else {
        fail("creation_failed", "GTK window has no GdkWindow");
        return h;
    };
    // GDK's default X error handler aborts the process, so trap errors and report them as an event.
    let x_error = unsafe {
        use glib::translate::ToGlibPtr;
        // GTK paints the next frame only after the compositor reports the last one drawn
        // (_NET_WM_FRAME_DRAWN). Once the window is a child of the game window the compositor
        // stops reporting, and the web content would freeze on the first (blank) frame.
        gdk_x11_window_set_frame_sync_enabled(gdk_window.to_glib_none().0, 0);
        let gdk_display = gdk_window.display();
        let gd: *mut gdk::ffi::GdkDisplay = gdk_display.to_glib_none().0;
        gdk_x11_display_error_trap_push(gd);
        let xdisplay = gdk_x11_display_get_xdisplay(gd);
        let xid = gdk_x11_window_get_xid(gdk_window.to_glib_none().0);
        XReparentWindow(xdisplay, xid, parent_xid, 0, 0);
        XFlush(xdisplay);
        gdk_x11_display_error_trap_pop(gd)
    };
    if x_error != 0 {
        window.close();
        fail("creation_failed", &format!("XReparentWindow into 0x{parent_xid:x} failed (X error {x_error})"));
        return h;
    }
    window.show_all();
    window.move_(0, 0);

    {
        let mut v = view.borrow_mut();
        v.live = Some(Rc::new(Live { window, webview, parent: parent_xid }));
    }
    if let Some(root) = &options.local_root {
        set_root(&weak, root);
    }
    // The webkit2gtk crate does not wrap these three; libwebkit2gtk is linked anyway.
    unsafe extern "C" {
        fn webkit_get_major_version() -> u32;
        fn webkit_get_minor_version() -> u32;
        fn webkit_get_micro_version() -> u32;
    }
    let runtime = unsafe { format!("WebKitGTK {}.{}.{}", webkit_get_major_version(), webkit_get_minor_version(), webkit_get_micro_version()) };
    emit(&weak, json!({ "type": "ready", "runtime": runtime }));
    pump();
    h
}

fn parent_size(xid: XWindow) -> Option<(i32, i32)> {
    let x = XConn::open()?;
    x.attributes(xid).map(|a| (a.width, a.height))
}

fn set_root(weak: &Weak<RefCell<View>>, folder: &str) {
    let path = PathBuf::from(folder);
    if !path.is_dir() {
        emit(weak, json!({ "type": "error_occurred", "code": "not_found",
                           "message": format!("local root folder does not exist: {folder}") }));
        return;
    }
    if let Some(v) = weak.upgrade() {
        v.borrow_mut().local_root = Some(path);
    }
}

// ---------------------------------------------------------------- operations

pub fn destroy(h: i32) {
    let Some(view) = find(h) else { return };
    let live = {
        let mut v = view.borrow_mut();
        if v.closed {
            return;
        }
        v.closed = true;
        v.live.take()
    };
    if let Some(live) = live {
        unsafe { live.window.destroy() };
    }
    view.borrow_mut().events.push_back(json!({ "type": "closed" }).to_string());
    pump();
}

pub fn load_url(h: i32, url: String) {
    run(h, |l| l.webview.load_uri(&url));
}

pub fn load_html(h: i32, html: String) {
    run(h, |l| l.webview.load_html(&html, Some(LOCAL_ORIGIN)));
}

pub fn load_local(h: i32, relative_path: String) {
    load_url(h, format!("{LOCAL_ORIGIN}{}", relative_path.trim_start_matches('/')));
}

pub fn go_back(h: i32) {
    run(h, |l| l.webview.go_back());
}

pub fn evaluate(h: i32, script: String, request_id: i32) {
    let Some(view) = find(h) else { return };
    if view.borrow().closed {
        return;
    }
    let weak = Rc::downgrade(&view);
    run(h, move |l| {
        l.webview.evaluate_javascript(&script, None, None, None::<&gio::Cancellable>, move |result| {
            let event = match result {
                Ok(value) => {
                    let text = if value.is_undefined() {
                        "null".to_string()
                    } else {
                        value.to_json(0).map(|s| s.to_string()).unwrap_or_else(|| "null".into())
                    };
                    json!({ "type": "eval_result", "requestId": request_id, "success": true, "result": text })
                }
                Err(e) => json!({ "type": "eval_result", "requestId": request_id, "success": false,
                                  "result": null, "error": "script_error", "message": e.message() }),
            };
            emit(&weak, event);
        });
    });
}

pub fn post_message(h: i32, message: String) {
    let script = format!("window.__nwvDispatch&&window.__nwvDispatch({})", serde_json::Value::String(message));
    run(h, |l| {
        l.webview.evaluate_javascript(&script, None, None, None::<&gio::Cancellable>, |_| {});
    });
}

pub fn set_frame(h: i32, x: i32, y: i32, width: i32, height: i32) {
    run(h, |l| {
        // After reparenting, GTK's own resize reaches neither the X window nor the child's allocation
        // (GTK waits for a configure event it never gets), so resize both directly.
        // The contract passes physical pixels; GTK sizes and positions are in its own units, which are
        // physical pixels divided by the window scale (GDK_SCALE, or GNOME's 200% scaling on X11).
        let scale = l.window.scale_factor().max(1);
        let to_gtk = |v: i32| (v + scale / 2).div_euclid(scale);
        let (x, y) = (to_gtk(x), to_gtk(y));
        let (w, hgt) = (to_gtk(width).max(1), to_gtk(height).max(1));
        l.window.set_size_request(w, hgt);
        l.window.resize(w, hgt);
        l.window.move_(x, y);
        if let Some(gdk_window) = l.window.window() {
            gdk_window.move_resize(x, y, w, hgt);
        }
        l.webview.size_allocate(&gtk::Allocation::new(0, 0, w, hgt));
        restore_parent_size(&l.window, l.parent);
        // GTK may apply the resize on a later frame, which reports the child size again.
        let (window, parent) = (l.window.clone(), l.parent);
        glib::timeout_add_local_once(std::time::Duration::from_millis(100), move || {
            restore_parent_size(&window, parent);
        });
    });
}

/// Godot's X11 display server listens for SubstructureNotify on its window and reads every
/// ConfigureNotify there as its own size, including the one our child window generates, so
/// after set_frame it renders only into the web view's rectangle. Send the game window its real
/// size again so the engine undoes that. Other engines ignore an unchanged size.
fn restore_parent_size(window: &gtk::Window, parent: XWindow) {
    let Some(gdk_window) = window.window() else { return };
    unsafe {
        use glib::translate::ToGlibPtr;
        let gdk_display = gdk_window.display();
        let gd: *mut gdk::ffi::GdkDisplay = gdk_display.to_glib_none().0;
        gdk_x11_display_error_trap_push(gd);
        let xdisplay = gdk_x11_display_get_xdisplay(gd);
        let mut a: XWindowAttributes = std::mem::zeroed();
        if XGetWindowAttributes(xdisplay, parent, &mut a) != 0 {
            let mut ev = XEvent { pad: [0; 24] };
            ev.configure = XConfigureEvent {
                kind: CONFIGURE_NOTIFY, serial: 0, send_event: 1, display: xdisplay,
                event: parent, window: parent, x: a.x, y: a.y, width: a.width, height: a.height,
                border_width: a.border_width, above: 0, override_redirect: a.override_redirect,
            };
            XSendEvent(xdisplay, parent, 0, STRUCTURE_NOTIFY_MASK, &mut ev);
            XFlush(xdisplay);
        }
        gdk_x11_display_error_trap_pop(gd);
    }
}

pub fn set_visible(h: i32, visible: bool) {
    run(h, |l| if visible { l.window.show() } else { l.window.hide() });
}

/// `write` copies the event and reports (return value, dequeue?).
pub fn poll_event(h: i32, write: impl FnOnce(&str) -> (i32, bool)) -> i32 {
    pump();
    let Some(view) = find(h) else { return 0 };
    let mut v = view.borrow_mut();
    let Some(event) = v.events.front() else { return 0 };
    let (ret, dequeue) = write(event);
    if dequeue {
        v.events.pop_front();
    }
    ret
}
