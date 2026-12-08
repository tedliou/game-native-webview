# game-native-webview

正體中文 | [English](README.en.md)

在 Unity 與 Godot 遊戲裡，用作業系統內建的 webview 開一個網頁框，疊在遊戲畫面上。五個平台共用一組 C 函式與一份一致性測試，遊戲腳本在兩個引擎用同一個 C# 介面（Godot 另有 GDScript）。

| 平台 | 系統 webview | 核心的語言 |
| --- | --- | --- |
| Windows | Microsoft Edge WebView2 | Rust |
| macOS | WKWebView | Swift |
| iOS | WKWebView | Swift（和 macOS 同一份） |
| Android | Android System WebView | Kotlin，加一層 JNI |
| Linux（X11） | WebKitGTK 4.1 | Rust |

網頁框是原生視窗，蓋在遊戲畫面的上方，不會被畫進遊戲的貼圖裡，所以沒辦法放進 3D 場景或套用遊戲的後製效果。

## 設計說明

每個平台怎麼借用系統 webview、遇到哪些問題，寫在 VerveCode 的系列文章：

- [跨平台原生 WebView 設計](https://vervecode.dev/gamedev/native-webview/)（總覽）
- [Windows 原生 WebView 設計](https://vervecode.dev/gamedev/native-webview-windows/)
- [Android 原生 WebView 設計](https://vervecode.dev/gamedev/native-webview-android/)
- [macOS 與 iOS 原生 WebView 設計](https://vervecode.dev/gamedev/native-webview-macos-ios/)
- [Linux 原生 WebView 設計](https://vervecode.dev/gamedev/native-webview-linux/)

## 架構

```
遊戲腳本     IWebView（C#，兩個引擎同一個檔案）／NativeWebView（GDScript）
引擎轉接層   Unity：P/Invoke；Godot：C++ GDExtension
C ABI        native/include/nwv.h，11 個函式，事件以 JSON 字串傳出
原生核心     Windows、Linux：Rust；macOS、iOS：Swift；Android：Kotlin＋JNI
網頁端       每個頁面載入前注入的 window.nativeBridge（spec/bridge.js）
```

契約的完整內容在 `spec/contract.md`，一致性測試的 16 個項目在 `spec/conformance.md`。

## 用法

### Unity（C#）

把 `unity/Packages/dev.vervecode.nativewebview` 加進專案（Package Manager 的 Git URL 加上 `?path=unity/Packages/dev.vervecode.nativewebview`）。

```csharp
using NativeWebView;

var web = WebViewFactory.Create();
web.Ready += runtime => Debug.Log($"webview: {runtime}");
web.MessageReceived += message => Debug.Log($"from page: {message}");
web.SetFrame(new PixelRect(40, 40, 1200, 640));
web.LoadLocal("ui/index.html");   // StreamingAssets/ui/index.html
```

### Godot（GDScript）

把 `godot/addons/native_webview` 複製到專案的 `addons/`。

```gdscript
var web := NativeWebView.create({})
web.ready.connect(func(runtime): print("webview: ", runtime))
web.message_received.connect(func(message): print("from page: ", message))
web.set_frame(Rect2i(40, 40, 1200, 640))
web.load_local("ui/index.html")   # res://ui/index.html（匯出後先複製到 user://nwv-local）
```

Godot 的 C# 專案用 `addons/native_webview/cs` 裡的 `WebViewFactory.Create()`，介面和 Unity 相同。

### 網頁端

```js
window.nativeBridge.postMessage("hello");                       // 網頁傳給遊戲
window.nativeBridge.addEventListener("message", (e) => {         // 遊戲傳給網頁
  console.log(e.data);
});
```

## 建置與測試

需要 Node.js 22 以上。先把 `tools/paths.example.json` 複製成 `tools/paths.json`，填入這台電腦的 Unity、Godot 與工具路徑（這個檔案不進版控）。

```
npm run build:windows      # 在 Windows
npm run build:android      # 在 Windows，用 Unity 內附的 NDK
npm run build:linux        # 在 Linux 建核心；兩個遊戲用 build:linux-games 在 Windows 建置
npm run build:macos        # 在 Mac
npm run build:ios          # 在 Mac，模擬器版；實機版用 node tools/build.mjs ios --device
```

每個平台建置完，用對應的 `npm run test:<平台>` 跑一致性測試。測試會分別啟動 Unity、Godot GDScript、Godot C# 三個範例遊戲，結果寫在 `results/<引擎>-<語言>-<平台>[-<裝置>].json`，截圖在 `results/shots/`。

```
node tools/test.mjs android --serial <adb 序號> --device <名稱> --uninstall
node tools/test.mjs ios --device <名稱> --udid <裝置 UDID> --uninstall   # iPhone 實機
node tools/test.mjs windows --engine godot --device 4.8rc2              # 只測一個引擎
```

`node tools/scan-private.mjs` 會掃描所有要進版控的檔案（包括建置好的程式庫），找出絕對路徑、帳號名稱、私人 IP 與 e-mail。

## 測試過的環境

`results/` 每個組合都是 16/16。

| 平台 | 裝置 | 系統 webview |
| --- | --- | --- |
| Windows 11 | 桌機 | WebView2 158 |
| Linux | Ubuntu 22.04 虛擬機（Xorg，沒有 GPU） | WebKitGTK 2.50.4 |
| macOS | Apple Silicon | WKWebView（macOS 27.2.1） |
| iOS | 模擬器 iOS 18.6、27.2；iPhone 14（iOS 27.2.1） | WKWebView |
| Android | Galaxy S8（Android 9）、Zenfone 5Z（Android 15） | Android System WebView 138、158 |

引擎版本：Unity 7000.0.0a23、Godot 4.7.2 mono。Godot 4.8 RC2 另外跑過一輪匯出版（結果檔名結尾是 `-4.8rc2`），iOS 模擬器除外，原因見下一節。

## 已知的限制

- Linux 只支援 X11（Wayland 下要用 XWayland）。Godot 會把 webview 子視窗的大小誤當成自己的視窗大小，Linux 核心在每次 `set_frame` 後補送一次遊戲視窗的真實大小。細節見 [#2](https://github.com/tedliou/game-native-webview/issues/2)。
- Godot 4.8 RC2 的官方 iOS 樣板建置不出能在模擬器執行的 app，和這個擴充無關。細節見 [#3](https://github.com/tedliou/game-native-webview/issues/3)。
- Unity 7000.0.0a23 不再支援內建渲染管線，專案沒有指定 URP 這類 Render Pipeline Asset 時，遊戲畫面是黑的，和 webview 無關。範例專案在建置前會自動設定 URP。
- iPhone 實機用 `--uninstall` 移除同一個開發者的所有 app 後，iOS 會取消對這個開發者的信任。下一輪測試前，要先在 iPhone 的「設定 > 一般 > VPN 與裝置管理」重新信任。

## 目錄

```
spec/          契約、bridge.js、一致性測試與測試網頁（唯一來源）
native/        include/nwv.h、rust/、apple/、android/、godot/（GDExtension）
shared/cs/     IWebView.cs、ConformanceRunner.cs（sync.mjs 複製進兩個引擎）
unity/         Unity 範例專案與套件
godot/         Godot 範例專案與 addon
tools/         build.mjs、test.mjs、sync.mjs、scan-private.mjs
results/       每個組合最新一份測試結果與截圖
```

第三方元件與授權見 `THIRD_PARTY.md`。這個 repo 採用 MIT 授權。
