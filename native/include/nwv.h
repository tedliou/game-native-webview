// NativeWebView C ABI, contract v1 (spec/contract.md). 11 functions.
// Call every function on the engine main thread. Strings are UTF-8 and copied before the call returns.
// Results and notifications come back as event JSON through nwv_poll_event.
#pragma once
#include <stdint.h>

#if defined(NWV_STATIC)
#  define NWV_API
#elif defined(_WIN32)
#  define NWV_API __declspec(dllexport)
#else
#  define NWV_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef int32_t nwv_handle;  // 0 = invalid

// parent: the game window (HWND, X11 Window, NSWindow, UIView, Android Activity) or NULL to let the
// core find it (not allowed on Android). options_json: {"transparent","devTools","localRoot"}.
NWV_API nwv_handle nwv_create(void* parent, const char* options_json);
NWV_API void nwv_destroy(nwv_handle h);

NWV_API void nwv_load_url(nwv_handle h, const char* url);
NWV_API void nwv_load_html(nwv_handle h, const char* html);
NWV_API void nwv_load_local(nwv_handle h, const char* relative_path);
NWV_API void nwv_go_back(nwv_handle h);

// The result arrives as an eval_result event carrying request_id.
NWV_API void nwv_evaluate_js(nwv_handle h, const char* script, int32_t request_id);
NWV_API void nwv_post_message(nwv_handle h, const char* message);

// Physical pixels in the game window's content area, origin at the top left.
NWV_API void nwv_set_frame(nwv_handle h, int32_t x, int32_t y, int32_t width, int32_t height);
NWV_API void nwv_set_visible(nwv_handle h, int32_t visible);

// Returns the length of the next event JSON (no NUL) and dequeues it.
// 0 = no event. Negative = buffer too small, -required_length, not dequeued.
NWV_API int32_t nwv_poll_event(nwv_handle h, char* buffer, int32_t capacity);

#ifdef __cplusplus
}
#endif
