# 第三方元件

這個 repo 自己的程式碼採用 MIT 授權（見 `LICENSE`）。建置出來的程式庫另外包含或依賴下列元件，授權都和 MIT 相容。發佈遊戲時，請依各元件的授權附上它們的授權聲明。

## 編進程式庫裡的元件

| 元件 | 用在哪裡 | 授權 | 來源 |
| --- | --- | --- | --- |
| godot-cpp（固定 commit，見 `tools/build.mjs`） | Godot 的 GDExtension，靜態連結 | MIT | https://github.com/godotengine/godot-cpp |
| WebView2 SDK 的 `WebView2LoaderStatic.lib`（隨 `webview2-com-sys` 0.39.1） | Windows 核心，靜態連結 | BSD-3-Clause（Microsoft） | https://www.nuget.org/packages/Microsoft.Web.WebView2 |
| Rust crates：`webview2-com`、`windows`、`windows-core`、`serde_json` 與它們的相依套件 | Windows 核心 | MIT 或 MIT／Apache-2.0 | crates.io |
| Rust crates：`gtk`、`gdk`、`gio`、`glib`、`webkit2gtk`、`javascriptcore-rs`、`serde_json` 與它們的相依套件 | Linux 核心 | MIT 或 MIT／Apache-2.0 | crates.io |
| `unicode-ident`（Rust 相依套件） | Windows、Linux 核心 | (MIT 或 Apache-2.0) 且 Unicode-3.0 | crates.io |
| `memchr`（Rust 相依套件） | Windows、Linux 核心 | Unlicense 或 MIT | crates.io |

完整的 Rust 相依清單與版本可以在 `native/rust` 執行下面的指令列出：

```
cargo tree --target x86_64-pc-windows-msvc -e normal --format "{p} {l}"
cargo tree --target x86_64-unknown-linux-gnu -e normal --format "{p} {l}"
```

## 建置時由 Gradle 加入的元件（Android）

| 元件 | 版本 | 授權 | 來源 |
| --- | --- | --- | --- |
| AndroidX WebKit（`androidx.webkit:webkit`） | 1.18.0 | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/webkit |
| Kotlin 標準函式庫（`org.jetbrains.kotlin:kotlin-stdlib`） | 2.2.10 | Apache-2.0 | https://kotlinlang.org |

## 執行時使用、不隨 repo 發佈的系統元件

| 平台 | 元件 | 說明 |
| --- | --- | --- |
| Windows | Microsoft Edge WebView2 Runtime | Windows 10、11 通常已內建；沒有時要另外安裝 |
| macOS、iOS | WKWebView（WebKit.framework） | 系統內建 |
| Android | Android System WebView | 由 Play 商店更新。需要支援 `WEB_MESSAGE_LISTENER` 與 `DOCUMENT_START_SCRIPT`，不支援時送出 `error_occurred`（`not_supported`） |
| Linux | WebKitGTK 4.1、GTK 3 | 動態連結系統套件（LGPL-2.1），不包含在程式庫裡 |
