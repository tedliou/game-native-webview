# game-native-webview

[正體中文](README.md) | English

Open a web view on top of a Unity or Godot game using the webview built into the operating system. Five platforms share one set of C functions and one conformance test suite, and game scripts use the same C# interface in both engines (Godot also has GDScript).

| Platform | System webview | Core language |
| --- | --- | --- |
| Windows | Microsoft Edge WebView2 | Rust |
| macOS | WKWebView | Swift |
| iOS | WKWebView | Swift (shared with macOS) |
| Android | Android System WebView | Kotlin, plus a JNI layer |
| Linux (X11) | WebKitGTK 4.1 | Rust |

The web view is a native window placed above the game screen. It is not drawn into a game texture, so it cannot go into a 3D scene or receive the game's post-processing.

## Design write-ups

How each platform borrows its system webview, and the problems along the way, are covered in a series on VerveCode:

- [Cross-platform WebView for Unity and Godot games](https://vervecode.dev/en/gamedev/native-webview/) (overview)
- [Native WebView in Unity and Godot: Windows](https://vervecode.dev/en/gamedev/native-webview-windows/)
- [Native WebView in Unity and Godot: Android](https://vervecode.dev/en/gamedev/native-webview-android/)
- [Native WebView in Unity and Godot: macOS and iOS](https://vervecode.dev/en/gamedev/native-webview-macos-ios/)
- [Native WebView in Unity and Godot: Linux](https://vervecode.dev/en/gamedev/native-webview-linux/)

## Architecture

```
Game script      IWebView (C#, one file for both engines) / NativeWebView (GDScript)
Engine adapter   Unity: P/Invoke; Godot: C++ GDExtension
C ABI            native/include/nwv.h, 11 functions, events delivered as JSON strings
Native core      Windows, Linux: Rust; macOS, iOS: Swift; Android: Kotlin + JNI
Web page         window.nativeBridge, injected before every page loads (spec/bridge.js)
```

The full contract is in `spec/contract.md`, and the 16 conformance test items are in `spec/conformance.md`. Both are written in Traditional Chinese.

## Usage

### Unity (C#)

Add `unity/Packages/dev.vervecode.nativewebview` to your project (in Package Manager, append `?path=unity/Packages/dev.vervecode.nativewebview` to the Git URL).

```csharp
using NativeWebView;

var web = WebViewFactory.Create();
web.Ready += runtime => Debug.Log($"webview: {runtime}");
web.MessageReceived += message => Debug.Log($"from page: {message}");
web.SetFrame(new PixelRect(40, 40, 1200, 640));
web.LoadLocal("ui/index.html");   // StreamingAssets/ui/index.html
```

### Godot (GDScript)

Copy `godot/addons/native_webview` into your project's `addons/`.

```gdscript
var web := NativeWebView.create({})
web.ready.connect(func(runtime): print("webview: ", runtime))
web.message_received.connect(func(message): print("from page: ", message))
web.set_frame(Rect2i(40, 40, 1200, 640))
web.load_local("ui/index.html")   # res://ui/index.html (copied to user://nwv-local after export)
```

Godot C# projects use `WebViewFactory.Create()` from `addons/native_webview/cs`, with the same interface as Unity.

### Web page

```js
window.nativeBridge.postMessage("hello");                       // page to game
window.nativeBridge.addEventListener("message", (e) => {         // game to page
  console.log(e.data);
});
```

## Build and test

Requires Node.js 22 or later. Copy `tools/paths.example.json` to `tools/paths.json` and fill in the Unity, Godot, and tool paths for your machine (this file is not version-controlled).

```
npm run build:windows      # on Windows
npm run build:android      # on Windows, with the NDK bundled with Unity
npm run build:linux        # core on Linux; build the two games on Windows with build:linux-games
npm run build:macos        # on a Mac
npm run build:ios          # on a Mac, simulator build; for devices use node tools/build.mjs ios --device
```

After each platform builds, run the conformance tests with the matching `npm run test:<platform>`. The tests launch three sample games (Unity, Godot GDScript, Godot C#), write results to `results/<engine>-<language>-<platform>[-<device>].json`, and save screenshots in `results/shots/`.

```
node tools/test.mjs android --serial <adb serial> --device <name> --uninstall
node tools/test.mjs ios --device <name> --udid <device UDID> --uninstall   # physical iPhone
node tools/test.mjs windows --engine godot --device 4.8rc2               # one engine only
```

`node tools/scan-private.mjs` scans every file headed for version control (built libraries included) for absolute paths, account names, private IP addresses, and e-mail addresses.

## Tested environments

Every combination in `results/` passes 16/16.

| Platform | Device | System webview |
| --- | --- | --- |
| Windows 11 | Desktop | WebView2 158 |
| Linux | Ubuntu 22.04 VM (Xorg, no GPU) | WebKitGTK 2.50.4 |
| macOS | Apple Silicon | WKWebView (macOS 27.2.1) |
| iOS | Simulator iOS 18.6, 27.2; iPhone 14 (iOS 27.2.1) | WKWebView |
| Android | Galaxy S8 (Android 9), Zenfone 5Z (Android 15) | Android System WebView 138, 158 |

Engine versions: Unity 7000.0.0a23, Godot 4.7.2 mono. An extra round of exported builds ran on Godot 4.8 RC2 (result files end in `-4.8rc2`), except the iOS simulator; see the next section.

## Known limitations

- Linux supports X11 only (use XWayland under Wayland). Godot mistakes the size of the webview child window for its own window size, so the Linux core sends the game window's real size again after every `set_frame`. See [#2](https://github.com/tedliou/game-native-webview/issues/2).
- The official Godot 4.8 RC2 iOS template does not build an app that runs on the simulator. This is unrelated to this extension. See [#3](https://github.com/tedliou/game-native-webview/issues/3).
- Unity 7000.0.0a23 no longer supports the built-in render pipeline. Without a Render Pipeline Asset such as URP, the game screen is black, which is unrelated to the webview. The sample project sets up URP automatically before building.
- After `--uninstall` removes all apps from the same developer on a physical iPhone, iOS revokes trust for that developer. Before the next test run, trust it again in Settings > General > VPN & Device Management on the iPhone.

## Layout

```
spec/          contract, bridge.js, conformance tests and test pages (single source of truth)
native/        include/nwv.h, rust/, apple/, android/, godot/ (GDExtension)
shared/cs/     IWebView.cs, ConformanceRunner.cs (copied into both engines by sync.mjs)
unity/         Unity sample project and package
godot/         Godot sample project and addon
tools/         build.mjs, test.mjs, sync.mjs, scan-private.mjs
results/       latest test result and screenshots for each combination
```

Third-party components and licenses are listed in `THIRD_PARTY.md`. This repository is licensed under MIT.
