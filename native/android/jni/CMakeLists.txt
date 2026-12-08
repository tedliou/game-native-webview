# libNativeWebView.so for Unity on Android: the C ABI over the Kotlin core.
cmake_minimum_required(VERSION 3.22)
project(NativeWebViewAndroid CXX)
set(CMAKE_CXX_STANDARD 17)
add_library(NativeWebView SHARED nwv_jni.cpp)
target_include_directories(NativeWebView PRIVATE ${CMAKE_CURRENT_LIST_DIR}/../../include)
target_link_libraries(NativeWebView PRIVATE log dl)
# Lambda names keep the source path; record it relative to the repository, not the build machine's.
get_filename_component(NWV_ROOT_ABS "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
target_compile_options(NativeWebView PRIVATE "-ffile-prefix-map=${NWV_ROOT_ABS}/=")
# The NDK path has spaces, so CMake calls clang++ by its 8.3 short name and clang falls back to C mode.
target_link_options(NativeWebView PRIVATE --driver-mode=g++ -Wl,-z,max-page-size=16384)
