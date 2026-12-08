//! NativeWebView core for Windows (WebView2) and Linux (WebKitGTK), contract v1 (spec/contract.md).
//! Exports the 11 C functions of native/include/nwv.h; each platform file implements the same set.
#![allow(clippy::missing_safety_doc, non_snake_case)] // the crate is named NativeWebView so the library file is NativeWebView.dll

#[cfg(windows)]
mod windows_webview2;
#[cfg(windows)]
use windows_webview2 as platform;
#[cfg(target_os = "linux")]
mod linux_webkitgtk;
#[cfg(target_os = "linux")]
use linux_webkitgtk as platform;

use std::ffi::{c_char, c_void, CStr};

/// Options JSON (contract §3).
#[derive(Default, Clone)]
pub struct Options {
    pub transparent: bool,
    pub dev_tools: bool,
    pub local_root: Option<String>,
}

impl Options {
    fn parse(json: &str) -> Options {
        let v: serde_json::Value = serde_json::from_str(json).unwrap_or(serde_json::Value::Null);
        Options {
            transparent: v.get("transparent").and_then(|x| x.as_bool()).unwrap_or(false),
            dev_tools: v.get("devTools").and_then(|x| x.as_bool()).unwrap_or(true),
            local_root: v.get("localRoot").and_then(|x| x.as_str()).map(str::to_owned),
        }
    }
}

/// Copies a borrowed C string; NULL becomes "".
unsafe fn string(p: *const c_char) -> String {
    if p.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned()
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_create(parent: *mut c_void, options_json: *const c_char) -> i32 {
    platform::create(parent, Options::parse(&unsafe { string(options_json) }))
}

#[unsafe(no_mangle)]
pub extern "C" fn nwv_destroy(h: i32) {
    platform::destroy(h);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_load_url(h: i32, url: *const c_char) {
    platform::load_url(h, unsafe { string(url) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_load_html(h: i32, html: *const c_char) {
    platform::load_html(h, unsafe { string(html) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_load_local(h: i32, relative_path: *const c_char) {
    platform::load_local(h, unsafe { string(relative_path) });
}

#[unsafe(no_mangle)]
pub extern "C" fn nwv_go_back(h: i32) {
    platform::go_back(h);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_evaluate_js(h: i32, script: *const c_char, request_id: i32) {
    platform::evaluate(h, unsafe { string(script) }, request_id);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_post_message(h: i32, message: *const c_char) {
    platform::post_message(h, unsafe { string(message) });
}

#[unsafe(no_mangle)]
pub extern "C" fn nwv_set_frame(h: i32, x: i32, y: i32, width: i32, height: i32) {
    platform::set_frame(h, x, y, width, height);
}

#[unsafe(no_mangle)]
pub extern "C" fn nwv_set_visible(h: i32, visible: i32) {
    platform::set_visible(h, visible != 0);
}

/// Returns the next event length and dequeues it; 0 = none; negative = buffer too small.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn nwv_poll_event(h: i32, buffer: *mut c_char, capacity: i32) -> i32 {
    platform::poll_event(h, |event| {
        let len = event.len() as i32;
        if buffer.is_null() || capacity < len {
            return (-len, false);
        }
        unsafe { std::ptr::copy_nonoverlapping(event.as_ptr(), buffer as *mut u8, event.len()) };
        (len, true)
    })
}
