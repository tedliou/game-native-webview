# Builds the NativeWebView GDExtension for Godot: the adapter (src/) linked with each platform's core.
#   Windows: Rust core, static library (native/rust, cargo build --release first)
#   Linux:   Rust core, static library, WebKitGTK from the system
#   macOS, iOS: Swift core (native/apple/build/<sdk>/libNwvCore.a)
#   Android: Kotlin core through the JNI layer (native/android/jni), the same source as Unity's libNativeWebView.so
# tools/build.mjs runs this once per Godot target (template_debug, template_release).
cmake_minimum_required(VERSION 3.24)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded" CACHE STRING "static CRT")
project(native_webview CXX)
set(CMAKE_CXX_STANDARD 17)

set(NWV_ROOT "${CMAKE_CURRENT_LIST_DIR}/../..")
set(GODOT_CPP_DIR "${CMAKE_CURRENT_LIST_DIR}/godot-cpp" CACHE PATH "godot-cpp checkout (tools/build.mjs clones it)")
add_subdirectory("${GODOT_CPP_DIR}" godot-cpp)

add_library(native_webview SHARED src/register_types.cpp src/native_web_view.cpp)

# __FILE__ in godot-cpp's error macros would keep the build machine's absolute paths, user name
# included, in the shipped library. Record them relative to the repository instead (the build folders
# are inside it too). MSVC has no documented equivalent; /d1trimfile trims the prefix from __FILE__.
get_filename_component(NWV_ROOT_ABS "${NWV_ROOT}" ABSOLUTE)
if(MSVC)
  file(TO_NATIVE_PATH "${NWV_ROOT_ABS}/" NWV_ROOT_NATIVE)
  target_compile_options(godot-cpp PRIVATE "/d1trimfile:${NWV_ROOT_NATIVE}")
  target_compile_options(native_webview PRIVATE "/d1trimfile:${NWV_ROOT_NATIVE}")
else()
  target_compile_options(godot-cpp PRIVATE "-ffile-prefix-map=${NWV_ROOT_ABS}/=")
  target_compile_options(native_webview PRIVATE "-ffile-prefix-map=${NWV_ROOT_ABS}/=")
endif()

if(ANDROID)
  target_sources(native_webview PRIVATE "${NWV_ROOT}/native/android/jni/nwv_jni.cpp")
  target_link_libraries(native_webview PRIVATE godot-cpp log dl)
  target_link_options(native_webview PRIVATE "-Wl,-z,max-page-size=16384")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  find_package(PkgConfig REQUIRED)
  pkg_check_modules(WEBKIT REQUIRED IMPORTED_TARGET webkit2gtk-4.1 x11)
  target_link_libraries(native_webview PRIVATE godot-cpp
    "${NWV_ROOT}/native/rust/target/release/libNativeWebView.a" PkgConfig::WEBKIT pthread dl m)
  # Keep the Rust archive's symbols private so --gc-sections can drop what the adapter does not call.
  target_link_options(native_webview PRIVATE "-Wl,--exclude-libs,ALL" "-Wl,--gc-sections" "-s")
elseif(APPLE)
  if(CMAKE_SYSTEM_NAME STREQUAL "iOS")
    if(CMAKE_OSX_SYSROOT MATCHES "[Ss]imulator")
      set(NWV_APPLE_SDK iphonesimulator)
    else()
      set(NWV_APPLE_SDK iphoneos)
    endif()
    set(NWV_UI_FRAMEWORK UIKit)
  else()
    set(NWV_APPLE_SDK macosx)
    set(NWV_UI_FRAMEWORK AppKit)
  endif()
  # The Swift objects carry autolink entries for the Swift runtime; give the linker its folders.
  # NWV_SWIFT_LIB_DIR: <toolchain>/usr/lib/swift (tools/build.mjs passes it).
  target_link_directories(native_webview PRIVATE /usr/lib/swift "${NWV_SWIFT_LIB_DIR}/${NWV_APPLE_SDK}")
  target_link_libraries(native_webview PRIVATE godot-cpp "${NWV_ROOT}/native/apple/build/${NWV_APPLE_SDK}/libNwvCore.a"
    "-framework WebKit" "-framework ${NWV_UI_FRAMEWORK}" "-framework Foundation")
  target_link_options(native_webview PRIVATE "-Wl,-dead_strip")
  # Godot loads the library from the addon folder, so no absolute build-tree rpath.
  set_target_properties(native_webview PROPERTIES SKIP_BUILD_RPATH TRUE)
elseif(WIN32)
  target_link_libraries(native_webview PRIVATE godot-cpp
    "${NWV_ROOT}/native/rust/target/release/NativeWebView.lib"
    # from: cargo rustc --release --crate-type staticlib -- --print native-static-libs
    advapi32 kernel32 ntdll userenv ws2_32 dbghelp synchronization)
endif()
target_compile_definitions(native_webview PRIVATE NWV_STATIC UNICODE _UNICODE)
target_include_directories(native_webview PRIVATE src "${NWV_ROOT}/native/include")

# A generator expression, evaluated at build time. For a single-architecture iOS build the arch comes
# from CMAKE_SYSTEM_PROCESSOR, which tools/build.mjs sets (arm64); otherwise the name ends in "..dylib".
get_target_property(GODOTCPP_SUFFIX godot-cpp GODOTCPP_SUFFIX)
set(NWV_OUTPUT_DIR "${NWV_ROOT}/godot/addons/native_webview/bin/" CACHE PATH "where the library goes")
set_target_properties(native_webview PROPERTIES
  LIBRARY_OUTPUT_DIRECTORY "$<1:${NWV_OUTPUT_DIR}>"
  RUNTIME_OUTPUT_DIRECTORY "$<1:${NWV_OUTPUT_DIR}>"
  PDB_OUTPUT_DIRECTORY "$<1:${NWV_OUTPUT_DIR}>"
  OUTPUT_NAME "native_webview${GODOTCPP_SUFFIX}")
