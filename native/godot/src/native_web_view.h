#pragma once
#include <godot_cpp/classes/ref_counted.hpp>
#include <godot_cpp/templates/hash_map.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/rect2i.hpp>
#include <godot_cpp/variant/string.hpp>

#include "nwv.h"

namespace godot {

// Result of evaluate_javascript. GDScript: await web.evaluate_javascript("1+2").completed
class NativeWebViewJsResult : public RefCounted {
  GDCLASS(NativeWebViewJsResult, RefCounted)

 public:
  bool done = false;
  bool success = false;
  String result;
  String error;

  bool is_done() const { return done; }
  bool is_success() const { return success; }
  String get_result() const { return result; }
  String get_error() const { return error; }

 protected:
  static void _bind_methods();
};

// Godot adapter, contract v1 (spec/contract.md): calls the C functions of nwv.h and
// turns the polled event JSON into signals once per frame.
class NativeWebView : public RefCounted {
  GDCLASS(NativeWebView, RefCounted)

 public:
  ~NativeWebView() override;

  static Ref<NativeWebView> create(const Dictionary& options);

  void load_url(const String& url);
  void load_html(const String& html);
  void load_local(const String& relative_path);
  void go_back();
  bool can_go_back() const { return can_go_back_; }
  Ref<NativeWebViewJsResult> evaluate_javascript(const String& script);
  void post_message(const String& message);
  void set_frame(const Rect2i& rect);
  void set_visible(bool visible);
  bool is_visible() const { return visible_; }
  void close();

 protected:
  static void _bind_methods();

 private:
  void open(const Dictionary& options);
  void poll();
  void handle(const Dictionary& event);
  bool alive() const { return handle_ != 0 && !closed_; }

  nwv_handle handle_ = 0;
  bool closed_ = false;
  bool visible_ = true;
  bool can_go_back_ = false;
  int32_t next_request_ = 1;
  HashMap<int32_t, Ref<NativeWebViewJsResult>> pending_;
};

}  // namespace godot
