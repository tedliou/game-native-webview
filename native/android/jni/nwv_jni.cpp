// C ABI (native/include/nwv.h) on Android: a thin JNI layer over the Kotlin core
// dev.vervecode.nativewebview.NwvAndroid. Unity loads it as libNativeWebView.so;
// the Godot GDExtension compiles it in. `parent` in nwv_create is the Activity (jobject).
#include <android/log.h>
#include <dlfcn.h>
#include <jni.h>
#include <link.h>

#include <cstring>
#include <mutex>
#include <string>
#include <unordered_map>

#include "nwv.h"

namespace {

const char* kTag = "NativeWebView";
JavaVM* g_vm = nullptr;
jclass g_cls = nullptr;  // NwvAndroid, global reference
std::mutex g_mutex;
std::unordered_map<nwv_handle, std::string> g_stash;  // event that did not fit the caller's buffer

// ---- Finding the JavaVM without JNI_OnLoad ----
// Unity calls JNI_OnLoad when it loads the plugin, which hands us the VM. Godot only dlopens
// GDExtensions, so we look it up: JNI_GetCreatedJavaVMs is public in libnativehelper from API 31.
// Before that it lives in libart.so, which apps may not dlopen, so we read the already loaded
// library's dynamic symbol table ourselves.

uint32_t gnu_hash(const char* s) {
  uint32_t h = 5381;
  for (; *s; ++s) h = h * 33 + static_cast<uint8_t>(*s);
  return h;
}

struct SymbolLookup {
  const char* library;  // substring of the loaded library's path
  const char* name;
  void* address = nullptr;
};

int find_in_loaded_library(dl_phdr_info* info, size_t, void* data) {
  auto* q = static_cast<SymbolLookup*>(data);
  if (!info->dlpi_name || !strstr(info->dlpi_name, q->library)) return 0;
  const ElfW(Addr) base = info->dlpi_addr;
  const ElfW(Dyn)* dyn = nullptr;
  for (int i = 0; i < info->dlpi_phnum; ++i) {
    if (info->dlpi_phdr[i].p_type == PT_DYNAMIC) dyn = reinterpret_cast<const ElfW(Dyn)*>(base + info->dlpi_phdr[i].p_vaddr);
  }
  if (!dyn) return 0;
  // Bionic leaves d_ptr unrelocated; glibc relocates it. Accept both.
  auto at = [base](ElfW(Addr) p) { return p < base ? base + p : p; };
  const ElfW(Sym)* symtab = nullptr;
  const char* strtab = nullptr;
  const uint32_t* sysv = nullptr;
  const uint32_t* gnu = nullptr;
  for (; dyn->d_tag != DT_NULL; ++dyn) {
    switch (dyn->d_tag) {
      case DT_SYMTAB: symtab = reinterpret_cast<const ElfW(Sym)*>(at(dyn->d_un.d_ptr)); break;
      case DT_STRTAB: strtab = reinterpret_cast<const char*>(at(dyn->d_un.d_ptr)); break;
      case DT_HASH: sysv = reinterpret_cast<const uint32_t*>(at(dyn->d_un.d_ptr)); break;
      case DT_GNU_HASH: gnu = reinterpret_cast<const uint32_t*>(at(dyn->d_un.d_ptr)); break;
      default: break;
    }
  }
  if (!symtab || !strtab) return 0;
  auto match = [&](uint32_t i) {
    return symtab[i].st_value != 0 && strcmp(strtab + symtab[i].st_name, q->name) == 0;
  };
  if (gnu) {
    const uint32_t nbuckets = gnu[0], symoffset = gnu[1], bloom_size = gnu[2];
    auto bloom = reinterpret_cast<const ElfW(Addr)*>(&gnu[4]);
    auto buckets = reinterpret_cast<const uint32_t*>(&bloom[bloom_size]);
    const uint32_t* chain = &buckets[nbuckets];
    const uint32_t h = gnu_hash(q->name);
    for (uint32_t i = buckets[h % nbuckets]; i >= symoffset && i != 0; ++i) {
      const uint32_t h2 = chain[i - symoffset];
      if ((h | 1) == (h2 | 1) && match(i)) {
        q->address = reinterpret_cast<void*>(base + symtab[i].st_value);
        return 1;
      }
      if (h2 & 1) break;
    }
  } else if (sysv) {
    for (uint32_t i = 0; i < sysv[1]; ++i) {
      if (match(i)) {
        q->address = reinterpret_cast<void*>(base + symtab[i].st_value);
        return 1;
      }
    }
  }
  return 0;
}

// Engine threads are usually attached already; AttachCurrentThread is a no-op then.
JNIEnv* env() {
  if (!g_vm) {
    using Fn = jint (*)(JavaVM**, jsize, jsize*);
    auto fn = reinterpret_cast<Fn>(dlsym(RTLD_DEFAULT, "JNI_GetCreatedJavaVMs"));
    if (!fn) {
      if (void* lib = dlopen("libnativehelper.so", RTLD_NOW)) fn = reinterpret_cast<Fn>(dlsym(lib, "JNI_GetCreatedJavaVMs"));
    }
    for (const char* lib : {"libart.so", "libnativehelper.so"}) {
      if (fn) break;
      SymbolLookup q{lib, "JNI_GetCreatedJavaVMs"};
      dl_iterate_phdr(find_in_loaded_library, &q);
      fn = reinterpret_cast<Fn>(q.address);
    }
    jsize count = 0;
    if (fn) fn(&g_vm, 1, &count);
    if (!g_vm) {
      __android_log_print(ANDROID_LOG_ERROR, kTag, "no JavaVM");
      return nullptr;
    }
  }
  JNIEnv* e = nullptr;
  if (g_vm->GetEnv(reinterpret_cast<void**>(&e), JNI_VERSION_1_6) != JNI_OK) g_vm->AttachCurrentThread(&e, nullptr);
  return e;
}

void check(JNIEnv* e) {
  if (e->ExceptionCheck()) {
    e->ExceptionDescribe();
    e->ExceptionClear();
  }
}

// Java strings from UTF-8. NewStringUTF expects modified UTF-8, which breaks characters outside the BMP.
jstring jstr(JNIEnv* e, const char* s) {
  if (!s) return nullptr;
  jsize n = static_cast<jsize>(strlen(s));
  jbyteArray bytes = e->NewByteArray(n);
  e->SetByteArrayRegion(bytes, 0, n, reinterpret_cast<const jbyte*>(s));
  jclass str = e->FindClass("java/lang/String");
  jmethodID ctor = e->GetMethodID(str, "<init>", "([BLjava/lang/String;)V");
  return static_cast<jstring>(e->NewObject(str, ctor, bytes, e->NewStringUTF("UTF-8")));
}

// Every call runs in its own local frame: engine threads never return to Java, so local refs would pile up.
template <typename F>
void call(F&& f) {
  JNIEnv* e = env();
  if (!e || !g_cls) return;
  if (e->PushLocalFrame(16) != JNI_OK) return;
  f(e);
  check(e);
  e->PopLocalFrame(nullptr);
}

jmethodID method(JNIEnv* e, const char* name, const char* sig) { return e->GetStaticMethodID(g_cls, name, sig); }

void call_void(nwv_handle h, const char* name) {
  call([&](JNIEnv* e) { e->CallStaticVoidMethod(g_cls, method(e, name, "(I)V"), h); });
}

void call_str(nwv_handle h, const char* name, const char* s) {
  call([&](JNIEnv* e) { e->CallStaticVoidMethod(g_cls, method(e, name, "(ILjava/lang/String;)V"), h, jstr(e, s ? s : "")); });
}

}  // namespace

extern "C" JNIEXPORT jint JNI_OnLoad(JavaVM* vm, void*) {
  g_vm = vm;
  return JNI_VERSION_1_6;
}

extern "C" {

NWV_API nwv_handle nwv_create(void* parent_window, const char* options_json) {
  JNIEnv* e = env();
  if (!e || !parent_window) return 0;
  auto activity = static_cast<jobject>(parent_window);
  nwv_handle h = 0;
  if (e->PushLocalFrame(16) != JNI_OK) return 0;
  if (!g_cls) {
    // Load through the Activity's class loader: FindClass on a native thread only sees system classes.
    jmethodID get_loader = e->GetMethodID(e->GetObjectClass(activity), "getClassLoader", "()Ljava/lang/ClassLoader;");
    jobject loader = e->CallObjectMethod(activity, get_loader);
    jmethodID load = e->GetMethodID(e->FindClass("java/lang/ClassLoader"), "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;");
    jobject cls = e->CallObjectMethod(loader, load, e->NewStringUTF("dev.vervecode.nativewebview.NwvAndroid"));
    if (e->ExceptionCheck() || !cls) {
      __android_log_print(ANDROID_LOG_ERROR, kTag, "NwvAndroid class not found (is the Android library packaged?)");
      check(e);
    } else {
      g_cls = static_cast<jclass>(e->NewGlobalRef(cls));
    }
  }
  if (g_cls) {
    h = e->CallStaticIntMethod(g_cls, method(e, "create", "(Landroid/app/Activity;Ljava/lang/String;)I"), activity,
                               jstr(e, options_json ? options_json : "{}"));
    check(e);
  }
  e->PopLocalFrame(nullptr);
  return h;
}

NWV_API void nwv_destroy(nwv_handle h) { call_void(h, "destroy"); }
NWV_API void nwv_load_url(nwv_handle h, const char* url) { call_str(h, "loadUrl", url); }

NWV_API void nwv_load_html(nwv_handle h, const char* html) { call_str(h, "loadHtml", html); }

NWV_API void nwv_load_local(nwv_handle h, const char* relative_path) { call_str(h, "loadLocal", relative_path); }
NWV_API void nwv_go_back(nwv_handle h) { call_void(h, "goBack"); }

NWV_API void nwv_evaluate_js(nwv_handle h, const char* script, int32_t request_id) {
  call([&](JNIEnv* e) {
    e->CallStaticVoidMethod(g_cls, method(e, "evaluate", "(ILjava/lang/String;I)V"), h, jstr(e, script ? script : ""), request_id);
  });
}

NWV_API void nwv_post_message(nwv_handle h, const char* message) { call_str(h, "postMessage", message); }

NWV_API void nwv_set_frame(nwv_handle h, int32_t x, int32_t y, int32_t width, int32_t height) {
  call([&](JNIEnv* e) { e->CallStaticVoidMethod(g_cls, method(e, "setFrame", "(IIIII)V"), h, x, y, width, height); });
}

NWV_API void nwv_set_visible(nwv_handle h, int32_t visible) {
  call([&](JNIEnv* e) { e->CallStaticVoidMethod(g_cls, method(e, "setVisible", "(IZ)V"), h, visible ? JNI_TRUE : JNI_FALSE); });
}


NWV_API int32_t nwv_poll_event(nwv_handle h, char* buffer, int32_t capacity) {
  std::lock_guard<std::mutex> lock(g_mutex);
  std::string& stash = g_stash[h];
  if (stash.empty()) {
    call([&](JNIEnv* e) {
      auto bytes = static_cast<jbyteArray>(e->CallStaticObjectMethod(g_cls, method(e, "poll", "(I)[B"), h));
      if (!bytes) return;
      jsize n = e->GetArrayLength(bytes);
      stash.resize(static_cast<size_t>(n));
      e->GetByteArrayRegion(bytes, 0, n, reinterpret_cast<jbyte*>(&stash[0]));
    });
  }
  if (stash.empty()) return 0;
  auto len = static_cast<int32_t>(stash.size());
  if (!buffer || capacity < len) return -len;
  memcpy(buffer, stash.data(), stash.size());
  stash.clear();
  return len;
}

}  // extern "C"
