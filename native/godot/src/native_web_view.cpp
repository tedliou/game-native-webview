#include "native_web_view.h"

#include <godot_cpp/classes/dir_access.hpp>
#include <godot_cpp/classes/display_server.hpp>
#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/json.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/classes/scene_tree.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

namespace godot {

namespace {

// Local web root for load_local. In the editor res:// is a real folder; in an exported
// game it lives inside the .pck, so the requested folder is extracted to user:// first.
const char* kExtractRoot = "user://nwv-local";

void copy_dir(const String& from, const String& to) {
  DirAccess::make_dir_recursive_absolute(to);
  Ref<DirAccess> dir = DirAccess::open(from);
  if (dir.is_null()) return;
  for (const String& f : dir->get_files()) {
    String name = f.trim_suffix(".remap");  // exported text resources may be remapped
    PackedByteArray bytes = FileAccess::get_file_as_bytes(from.path_join(name));
    Ref<FileAccess> out = FileAccess::open(to.path_join(name), FileAccess::WRITE);
    if (out.is_valid()) out->store_buffer(bytes);
  }
  for (const String& d : dir->get_directories()) copy_dir(from.path_join(d), to.path_join(d));
}

bool running_exported() { return !OS::get_singleton()->has_feature("editor"); }

}  // namespace

// ---------- NativeWebViewJsResult ----------
void NativeWebViewJsResult::_bind_methods() {
  ClassDB::bind_method(D_METHOD("is_done"), &NativeWebViewJsResult::is_done);
  ClassDB::bind_method(D_METHOD("is_success"), &NativeWebViewJsResult::is_success);
  ClassDB::bind_method(D_METHOD("get_result"), &NativeWebViewJsResult::get_result);
  ClassDB::bind_method(D_METHOD("get_error"), &NativeWebViewJsResult::get_error);
  ADD_PROPERTY(PropertyInfo(Variant::BOOL, "done"), "", "is_done");
  ADD_PROPERTY(PropertyInfo(Variant::BOOL, "success"), "", "is_success");
  ADD_PROPERTY(PropertyInfo(Variant::STRING, "result"), "", "get_result");
  ADD_PROPERTY(PropertyInfo(Variant::STRING, "error"), "", "get_error");
  ADD_SIGNAL(MethodInfo("completed"));
}

// ---------- NativeWebView ----------
NativeWebView::~NativeWebView() {
  if (alive()) nwv_destroy(handle_);
}

Ref<NativeWebView> NativeWebView::create(const Dictionary& options) {
  Ref<NativeWebView> view;
  view.instantiate();
  view->open(options);
  return view;
}

void NativeWebView::open(const Dictionary& options) {
  Dictionary native = options.duplicate();
  if (!native.has("localRoot")) {
    if (running_exported()) {
      // WebView2 only maps a folder that already exists, so create it before nwv_create.
      DirAccess::make_dir_recursive_absolute(kExtractRoot);
      native["localRoot"] = ProjectSettings::get_singleton()->globalize_path(kExtractRoot);
    } else {
      native["localRoot"] = ProjectSettings::get_singleton()->globalize_path("res://");
    }
  }
  DisplayServer* ds = DisplayServer::get_singleton();
  int64_t hwnd = ds->window_get_native_handle(DisplayServer::WINDOW_HANDLE, 0);
  handle_ = nwv_create(reinterpret_cast<void*>(hwnd), JSON::stringify(native).utf8().get_data());

  SceneTree* tree = Object::cast_to<SceneTree>(Engine::get_singleton()->get_main_loop());
  if (tree) tree->connect("process_frame", callable_mp(this, &NativeWebView::poll));
}

void NativeWebView::load_url(const String& url) {
  if (alive()) nwv_load_url(handle_, url.utf8().get_data());
}

void NativeWebView::load_html(const String& html) {
  if (alive()) nwv_load_html(handle_, html.utf8().get_data());
}

void NativeWebView::load_local(const String& relative_path) {
  if (!alive()) return;
  if (running_exported()) {
    String folder = relative_path.get_base_dir();
    copy_dir(String("res://").path_join(folder), String(kExtractRoot).path_join(folder));
  }
  nwv_load_local(handle_, relative_path.utf8().get_data());
}

void NativeWebView::go_back() { if (alive()) nwv_go_back(handle_); }

Ref<NativeWebViewJsResult> NativeWebView::evaluate_javascript(const String& script) {
  Ref<NativeWebViewJsResult> r;
  r.instantiate();
  if (!alive()) {
    r->done = true;
    r->error = "invalid_state";
    return r;
  }
  int32_t id = next_request_++;
  pending_[id] = r;
  nwv_evaluate_js(handle_, script.utf8().get_data(), id);
  return r;
}

void NativeWebView::post_message(const String& message) {
  if (alive()) nwv_post_message(handle_, message.utf8().get_data());
}

void NativeWebView::set_frame(const Rect2i& rect) {
  if (alive()) nwv_set_frame(handle_, rect.position.x, rect.position.y, rect.size.x, rect.size.y);
}

void NativeWebView::set_visible(bool visible) {
  visible_ = visible;
  if (alive()) nwv_set_visible(handle_, visible ? 1 : 0);
}

void NativeWebView::close() {
  if (!alive()) return;
  nwv_destroy(handle_);
  poll();  // deliver "closed" right away
}

void NativeWebView::poll() {
  if (handle_ == 0) return;
  Ref<NativeWebView> keep(this);  // signal handlers may drop the last reference
  char stack[4096];
  while (!closed_) {
    int32_t n = nwv_poll_event(handle_, stack, sizeof(stack));
    if (n == 0) break;
    String json;
    if (n < 0) {
      PackedByteArray big;
      big.resize(-n);
      n = nwv_poll_event(handle_, reinterpret_cast<char*>(big.ptrw()), -n);
      json = big.get_string_from_utf8();
    } else {
      json = String::utf8(stack, n);
    }
    Variant parsed = JSON::parse_string(json);
    if (parsed.get_type() == Variant::DICTIONARY) handle(parsed);
  }
}

void NativeWebView::handle(const Dictionary& e) {
  String type = e.get("type", "");
  if (type == "ready") {
    emit_signal("ready", e.get("runtime", ""));
  } else if (type == "navigation_starting") {
    emit_signal("navigation_starting", e.get("url", ""));
  } else if (type == "navigation_completed") {
    emit_signal("navigation_completed", e.get("url", ""), e.get("success", false), e.get("error", ""));
  } else if (type == "history_changed") {
    can_go_back_ = e.get("canGoBack", false);
  } else if (type == "message_received") {
    emit_signal("message_received", e.get("data", ""));
  } else if (type == "eval_result") {
    int32_t id = static_cast<int32_t>(static_cast<double>(e.get("requestId", 0)));
    if (pending_.has(id)) {
      Ref<NativeWebViewJsResult> r = pending_[id];
      pending_.erase(id);
      r->done = true;
      r->success = e.get("success", false);
      Variant result = e.get("result", Variant());
      r->result = result.get_type() == Variant::NIL ? String() : String(result);
      Variant error = e.get("error", Variant());
      r->error = error.get_type() == Variant::NIL ? String() : String(error);
      r->emit_signal("completed");
    }
  } else if (type == "error_occurred") {
    emit_signal("error_occurred", e.get("code", ""), e.get("message", ""));
  } else if (type == "closed") {
    closed_ = true;
    for (KeyValue<int32_t, Ref<NativeWebViewJsResult>>& kv : pending_) {
      kv.value->done = true;
      kv.value->error = "invalid_state";
      kv.value->emit_signal("completed");
    }
    pending_.clear();
    SceneTree* tree = Object::cast_to<SceneTree>(Engine::get_singleton()->get_main_loop());
    Callable cb = callable_mp(this, &NativeWebView::poll);
    if (tree && tree->is_connected("process_frame", cb)) tree->disconnect("process_frame", cb);
    emit_signal("closed");
  }
}

void NativeWebView::_bind_methods() {
  ClassDB::bind_static_method("NativeWebView", D_METHOD("create", "options"), &NativeWebView::create, DEFVAL(Dictionary()));
  ClassDB::bind_method(D_METHOD("load_url", "url"), &NativeWebView::load_url);
  ClassDB::bind_method(D_METHOD("load_html", "html"), &NativeWebView::load_html);
  ClassDB::bind_method(D_METHOD("load_local", "relative_path"), &NativeWebView::load_local);
  ClassDB::bind_method(D_METHOD("go_back"), &NativeWebView::go_back);
  ClassDB::bind_method(D_METHOD("can_go_back"), &NativeWebView::can_go_back);
  ClassDB::bind_method(D_METHOD("evaluate_javascript", "script"), &NativeWebView::evaluate_javascript);
  ClassDB::bind_method(D_METHOD("post_message", "message"), &NativeWebView::post_message);
  ClassDB::bind_method(D_METHOD("set_frame", "rect"), &NativeWebView::set_frame);
  ClassDB::bind_method(D_METHOD("set_visible", "visible"), &NativeWebView::set_visible);
  ClassDB::bind_method(D_METHOD("is_visible"), &NativeWebView::is_visible);
  ClassDB::bind_method(D_METHOD("close"), &NativeWebView::close);
  ADD_PROPERTY(PropertyInfo(Variant::BOOL, "visible"), "set_visible", "is_visible");

  ADD_SIGNAL(MethodInfo("ready", PropertyInfo(Variant::STRING, "runtime")));
  ADD_SIGNAL(MethodInfo("navigation_starting", PropertyInfo(Variant::STRING, "url")));
  ADD_SIGNAL(MethodInfo("navigation_completed", PropertyInfo(Variant::STRING, "url"),
                        PropertyInfo(Variant::BOOL, "success"), PropertyInfo(Variant::STRING, "error")));
  ADD_SIGNAL(MethodInfo("message_received", PropertyInfo(Variant::STRING, "message")));
  ADD_SIGNAL(MethodInfo("error_occurred", PropertyInfo(Variant::STRING, "code"), PropertyInfo(Variant::STRING, "message")));
  ADD_SIGNAL(MethodInfo("closed"));
}

}  // namespace godot
