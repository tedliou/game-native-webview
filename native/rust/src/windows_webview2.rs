//! Windows backend: WebView2 in overlay mode, via the webview2-com crate.
//! Everything runs on the engine main thread (an STA thread that pumps messages),
//! so views live in a thread-local table and callbacks hold weak references.
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::rc::{Rc, Weak};

use serde_json::json;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    take_pwstr, CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, ExecuteScriptWithResultCompletedHandler,
    HistoryChangedEventHandler, NavigationCompletedEventHandler, NavigationStartingEventHandler,
    WebMessageReceivedEventHandler,
};
use windows::core::{Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, RECT, RPC_E_CHANGED_MODE};
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumThreadWindows, GetClientRect, GetWindow, IsWindowVisible, GW_OWNER,
};

use crate::Options;

const LOCAL_HOST: &str = "nwv-app.example";
const BRIDGE_JS: &str = include_str!("../../../spec/bridge.js");
const PLATFORM_JS: &str = "window.__nwvPlatformPost=function(m){window.chrome.webview.postMessage(m);};\
window.chrome.webview.addEventListener('message',function(e){if(window.__nwvDispatch)window.__nwvDispatch(e.data);});\n";

/// COM objects that exist once the controller is created.
#[derive(Clone)]
struct Live {
    controller: ICoreWebView2Controller,
    webview: ICoreWebView2,
}

type Op = Box<dyn FnOnce(&Live)>;

#[derive(Default)]
struct View {
    events: VecDeque<String>,
    pending: Vec<Op>,
    live: Option<Live>,
    closed: bool,
    /// URL of each navigation by id, recorded when it starts. NavigationCompleted of a superseded
    /// navigation can arrive after the next Navigate, when Source already names the new page.
    nav_urls: HashMap<u64, String>,
}

thread_local! {
    static VIEWS: RefCell<HashMap<i32, Rc<RefCell<View>>>> = RefCell::new(HashMap::new());
    static NEXT: RefCell<i32> = const { RefCell::new(1) };
}

fn find(h: i32) -> Option<Rc<RefCell<View>>> {
    VIEWS.with(|v| v.borrow().get(&h).cloned())
}

fn emit(view: &Weak<RefCell<View>>, event: serde_json::Value) {
    if let Some(v) = view.upgrade() {
        v.borrow_mut().events.push_back(event.to_string());
    }
}

fn emit_error(view: &Weak<RefCell<View>>, code: &str, message: &str) {
    emit(view, json!({ "type": "error_occurred", "code": code, "message": message }));
}

/// Runs `op` now if the view is ready, otherwise queues it until `ready` (contract §2).
/// The RefCell borrow is released before calling WebView2, because WebView2 may call
/// back into our handlers while the call is still running.
fn run(h: i32, op: impl FnOnce(&Live) + 'static) {
    let Some(view) = find(h) else { return };
    let live = {
        let mut v = view.borrow_mut();
        if v.closed {
            return;
        }
        match &v.live {
            Some(live) => live.clone(),
            None => {
                v.pending.push(Box::new(op));
                return;
            }
        }
    };
    op(&live);
}

fn pwstr_out(f: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    match f(&mut p) {
        Ok(()) => take_pwstr(p),
        Err(_) => String::new(),
    }
}

fn web_error_code(status: COREWEBVIEW2_WEB_ERROR_STATUS) -> &'static str {
    match status {
        COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => "name_not_resolved",
        COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET
        | COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED
        | COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE
        | COREWEBVIEW2_WEB_ERROR_STATUS_ERROR_HTTP_INVALID_SERVER_RESPONSE => "connection_failed",
        COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CLIENT_CERTIFICATE_CONTAINS_ERRORS
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED
        | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID => "certificate_error",
        COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT => "timeout",
        COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED => "aborted",
        _ => "unknown",
    }
}

fn default_user_data_folder() -> String {
    unsafe {
        let Ok(base) = SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None) else {
            return String::new();
        };
        let base_str = base.to_string().unwrap_or_default();
        CoTaskMemFree(Some(base.0 as *const c_void));
        let mut buf = [0u16; 260];
        let n = GetModuleFileNameW(None, &mut buf) as usize;
        let exe = String::from_utf16_lossy(&buf[..n]);
        let stem = std::path::Path::new(&exe)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "game".into());
        format!("{base_str}\\{stem}\\NativeWebView")
    }
}

/// Largest visible, unowned top-level window created by the calling thread.
fn default_parent_window() -> Option<HWND> {
    struct Best {
        hwnd: Option<HWND>,
        area: i64,
    }
    unsafe extern "system" fn pick(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let best = unsafe { &mut *(lparam.0 as *mut Best) };
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || GetWindow(hwnd, GW_OWNER).is_ok() {
                return true.into();
            }
            let mut r = RECT::default();
            if GetClientRect(hwnd, &mut r).is_ok() {
                let area = (r.right - r.left) as i64 * (r.bottom - r.top) as i64;
                if area > best.area {
                    best.area = area;
                    best.hwnd = Some(hwnd);
                }
            }
        }
        true.into()
    }
    let mut best = Best { hwnd: None, area: -1 };
    unsafe {
        let _ = EnumThreadWindows(
            GetCurrentThreadId(),
            Some(pick),
            LPARAM(&mut best as *mut Best as isize),
        );
    }
    best.hwnd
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

    let co = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if co == RPC_E_CHANGED_MODE {
        emit_error(&weak, "creation_failed", "engine main thread is not STA");
        return h;
    }
    let parent = if parent.is_null() { default_parent_window() } else { Some(HWND(parent)) };
    let Some(parent) = parent else {
        emit_error(&weak, "creation_failed", "no parent window found on this thread");
        return h;
    };
    let mut version = PWSTR::null();
    if unsafe { GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), &mut version) }.is_err()
        || version.is_null()
    {
        emit_error(&weak, "runtime_missing", "WebView2 Runtime is not installed");
        return h;
    }
    let runtime = format!("WebView2 {}", take_pwstr(version));

    let data_folder = default_user_data_folder();
    let env_options: ICoreWebView2EnvironmentOptions = CoreWebView2EnvironmentOptions::default().into();
    let weak_env = weak.clone();
    let env_handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |result, env: Option<ICoreWebView2Environment>| {
            let (Ok(()), Some(env)) = (result, env) else {
                emit_error(&weak_env, "creation_failed", "CreateCoreWebView2Environment failed");
                return Ok(());
            };
            let weak_ctrl = weak_env.clone();
            let ctrl_handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
                move |result, controller: Option<ICoreWebView2Controller>| {
                    match (result, controller) {
                        (Ok(()), Some(c)) => on_controller_created(&weak_ctrl, c, &options, &runtime),
                        _ => emit_error(&weak_ctrl, "creation_failed", "CreateCoreWebView2Controller failed"),
                    }
                    Ok(())
                },
            ));
            unsafe { env.CreateCoreWebView2Controller(parent, &ctrl_handler) }
        },
    ));
    let folder = HSTRING::from(data_folder);
    if unsafe {
        CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &folder, &env_options, &env_handler)
    }
    .is_err()
    {
        emit_error(&weak, "creation_failed", "CreateCoreWebView2EnvironmentWithOptions failed");
    }
    h
}

fn on_controller_created(weak: &Weak<RefCell<View>>, controller: ICoreWebView2Controller, options: &Options, runtime: &str) {
    let Some(view) = weak.upgrade() else { return };
    if view.borrow().closed {
        let _ = unsafe { controller.Close() };
        return;
    }
    let Ok(webview) = (unsafe { controller.CoreWebView2() }) else {
        emit_error(weak, "creation_failed", "CoreWebView2 is not available");
        return;
    };

    unsafe {
        if let Ok(settings) = webview.Settings() {
            let _ = settings.SetAreDevToolsEnabled(options.dev_tools);
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetAreDefaultContextMenusEnabled(options.dev_tools);
        }
        if options.transparent {
            if let Ok(c2) = controller.cast::<ICoreWebView2Controller2>() {
                let _ = c2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 });
            }
        }
        let script = format!("{PLATFORM_JS}{BRIDGE_JS}");
        let _ = webview.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(script), None);
    }

    let mut token = 0i64;
    {
        let w = weak.clone();
        let handler = NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let url = pwstr_out(|p| unsafe { args.Uri(p) });
                let mut id = 0u64;
                if unsafe { args.NavigationId(&mut id) }.is_ok() {
                    if let Some(v) = w.upgrade() {
                        v.borrow_mut().nav_urls.insert(id, url.clone());
                    }
                }
                emit(&w, json!({ "type": "navigation_starting", "url": url }));
            }
            Ok(())
        }));
        let _ = unsafe { webview.add_NavigationStarting(&handler, &mut token) };
        let w = weak.clone();
        let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
            let (Some(sender), Some(args)) = (sender, args) else { return Ok(()) };
            let mut ok = BOOL::default();
            let _ = unsafe { args.IsSuccess(&mut ok) };
            let mut id = 0u64;
            let recorded = match (unsafe { args.NavigationId(&mut id) }, w.upgrade()) {
                (Ok(()), Some(v)) => v.borrow_mut().nav_urls.remove(&id),
                _ => None,
            };
            let url = recorded.unwrap_or_else(|| pwstr_out(|p| unsafe { sender.Source(p) }));
            let mut event = json!({ "type": "navigation_completed", "url": url, "success": ok.as_bool() });
            if !ok.as_bool() {
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                let _ = unsafe { args.WebErrorStatus(&mut status) };
                event["error"] = web_error_code(status).into();
            }
            emit(&w, event);
            Ok(())
        }));
        let _ = unsafe { webview.add_NavigationCompleted(&handler, &mut token) };
        let w = weak.clone();
        let handler = HistoryChangedEventHandler::create(Box::new(move |sender, _| {
            let Some(sender) = sender else { return Ok(()) };
            let mut back = BOOL::default();
            let _ = unsafe { sender.CanGoBack(&mut back) };
            emit(&w, json!({ "type": "history_changed", "canGoBack": back.as_bool() }));
            Ok(())
        }));
        let _ = unsafe { webview.add_HistoryChanged(&handler, &mut token) };
        let w = weak.clone();
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut p = PWSTR::null();
                if unsafe { args.TryGetWebMessageAsString(&mut p) }.is_ok() {
                    emit(&w, json!({ "type": "message_received", "data": take_pwstr(p) }));
                }
            }
            Ok(())
        }));
        let _ = unsafe { webview.add_WebMessageReceived(&handler, &mut token) };
    }

    let live = Live { controller, webview };
    let pending = {
        let mut v = view.borrow_mut();
        v.live = Some(live.clone());
        v.events.push_back(json!({ "type": "ready", "runtime": runtime }).to_string());
        std::mem::take(&mut v.pending)
    };
    if let Some(root) = &options.local_root {
        map_local_root(weak, &live, root);
    }
    for op in pending {
        op(&live);
    }
}

fn map_local_root(weak: &Weak<RefCell<View>>, live: &Live, folder: &str) {
    let mapped = live.webview.cast::<ICoreWebView2_3>().and_then(|w3| unsafe {
        w3.SetVirtualHostNameToFolderMapping(
            &HSTRING::from(LOCAL_HOST),
            &HSTRING::from(folder),
            COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW,
        )
    });
    if mapped.is_err() {
        // A missing folder fails here; later loads would only say name_not_resolved.
        emit_error(weak, "not_found", &format!("local root folder does not exist: {folder}"));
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
        v.pending.clear();
        v.live.take()
    };
    if let Some(live) = live {
        let _ = unsafe { live.controller.Close() };
    }
    view.borrow_mut().events.push_back(json!({ "type": "closed" }).to_string());
}

pub fn load_url(h: i32, url: String) {
    run(h, move |l| unsafe {
        let _ = l.webview.Navigate(&HSTRING::from(url));
    });
}

pub fn load_html(h: i32, html: String) {
    run(h, move |l| unsafe {
        let _ = l.webview.NavigateToString(&HSTRING::from(html));
    });
}

pub fn load_local(h: i32, relative_path: String) {
    load_url(h, format!("https://{LOCAL_HOST}/{relative_path}"));
}

pub fn go_back(h: i32) {
    run(h, |l| unsafe {
        let _ = l.webview.GoBack();
    });
}

pub fn evaluate(h: i32, script: String, request_id: i32) {
    let Some(view) = find(h) else { return };
    if view.borrow().closed {
        return;
    }
    let weak = Rc::downgrade(&view);
    run(h, move |l| {
        let fail = move |w: &Weak<RefCell<View>>, code: &str, message: String| {
            emit(w, json!({ "type": "eval_result", "requestId": request_id, "success": false,
                            "result": null, "error": code, "message": message }));
        };
        let Ok(w21) = l.webview.cast::<ICoreWebView2_21>() else {
            fail(&weak, "invalid_state", "ExecuteScriptWithResult is not supported".into());
            return;
        };
        let w = weak.clone();
        let handler = ExecuteScriptWithResultCompletedHandler::create(Box::new(
            move |hr, result: Option<ICoreWebView2ExecuteScriptResult>| {
                let (Ok(()), Some(result)) = (hr, result) else {
                    fail(&w, "invalid_state", String::new());
                    return Ok(());
                };
                let mut ok = BOOL::default();
                let _ = unsafe { result.Succeeded(&mut ok) };
                if ok.as_bool() {
                    let json_text = pwstr_out(|p| unsafe { result.ResultAsJson(p) });
                    emit(&w, json!({ "type": "eval_result", "requestId": request_id,
                                     "success": true, "result": json_text }));
                } else {
                    let message = unsafe { result.Exception() }
                        .map(|ex| pwstr_out(|p| unsafe { ex.Message(p) }))
                        .unwrap_or_default();
                    fail(&w, "script_error", message);
                }
                Ok(())
            },
        ));
        let _ = unsafe { w21.ExecuteScriptWithResult(&HSTRING::from(script), &handler) };
    });
}

pub fn post_message(h: i32, message: String) {
    run(h, move |l| unsafe {
        let _ = l.webview.PostWebMessageAsString(&HSTRING::from(message));
    });
}

pub fn set_frame(h: i32, x: i32, y: i32, width: i32, height: i32) {
    run(h, move |l| unsafe {
        let _ = l.controller.SetBounds(RECT { left: x, top: y, right: x + width, bottom: y + height });
    });
}

pub fn set_visible(h: i32, visible: bool) {
    run(h, move |l| unsafe {
        let _ = l.controller.SetIsVisible(visible);
    });
}

/// `write` copies the event and reports (return value, dequeue?).
pub fn poll_event(h: i32, write: impl FnOnce(&str) -> (i32, bool)) -> i32 {
    let Some(view) = find(h) else { return 0 };
    let mut v = view.borrow_mut();
    let Some(event) = v.events.front() else { return 0 };
    let (ret, dequeue) = write(event);
    if dequeue {
        v.events.pop_front();
    }
    ret
}
