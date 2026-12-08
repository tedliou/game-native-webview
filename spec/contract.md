# 原生 WebView 契約 v1

這份契約定義原生核心提供給引擎轉接層的東西：一組 C 函式（`native/include/nwv.h`）、事件 JSON，以及網頁端的 `window.nativeBridge`。五個平台的核心都照這份實作，Unity 與 Godot 的轉接層只依賴這份契約，不依賴平台細節。

## 1. 分層

```
遊戲腳本     IWebView（C#，Unity 與 Godot 同一個檔案）／NativeWebView（GDScript）
引擎轉接層   Unity：P/Invoke，每幀取事件；Godot：C++ GDExtension，每幀取事件
C ABI        nwv.h：11 個函式，事件以 JSON 字串傳出
原生核心     Windows、Linux：Rust；macOS、iOS：Swift；Android：Kotlin 加一層 JNI
網頁端       每個頁面載入前注入的 window.nativeBridge（spec/bridge.js）
```

## 2. 函式、C#、GDScript 對照

C 函式的第一個參數都是 handle，表裡省略。

| 用途 | C ABI | C# | GDScript |
| --- | --- | --- | --- |
| 建立 | `nwv_create(parent, options_json)` | `WebViewFactory.Create(options)` | `NativeWebView.create(options)` |
| 關閉 | `nwv_destroy()` | `Dispose()` | `close()` |
| 開網址 | `nwv_load_url(url)` | `LoadUrl(url)` | `load_url(url)` |
| 開一段 HTML | `nwv_load_html(html)` | `LoadHtml(html)` | `load_html(html)` |
| 開遊戲內附的網頁 | `nwv_load_local(path)` | `LoadLocal(path)` | `load_local(path)` |
| 上一頁 | `nwv_go_back()` | `GoBack()`、`CanGoBack` | `go_back()`、`can_go_back()` |
| 執行 JavaScript | `nwv_evaluate_js(script, request_id)`，結果是 `eval_result` 事件 | `await EvaluateJavaScriptAsync(script)` | `await web.evaluate_javascript(script).completed` |
| 遊戲傳訊息給網頁 | `nwv_post_message(text)` | `PostMessage(text)` | `post_message(text)` |
| 位置與大小 | `nwv_set_frame(x, y, w, h)` | `SetFrame(PixelRect)` | `set_frame(Rect2i)` |
| 顯示或隱藏 | `nwv_set_visible(0 或 1)` | `Visible` | `visible` |
| 取出事件 | `nwv_poll_event(buffer, capacity)` | 轉接層每幀呼叫，遊戲看不到 | 同左 |

函式的細節：

| 函式 | 說明 |
| --- | --- |
| `nwv_create` | 回傳 handle，0 代表立即失敗。建立需要一段時間，完成時送出 `ready`，失敗時送出 `error_occurred`。`parent` 見第 4 節 |
| `nwv_destroy` | 關閉並釋放，送出 `closed`。之後這個 handle 不能再用，但輪詢還能取到最後的 `closed` |
| `nwv_load_url` | 開網址 |
| `nwv_load_html` | 開一段 HTML 字串。頁面的 origin 依平台不同，不保證能用相對路徑讀本機檔案；要讀遊戲內附的檔案用 `nwv_load_local` |
| `nwv_load_local` | 從本機根資料夾（選項的 `localRoot`）開檔案，例如 `nwv-test/index.html`。網頁有一個能用 `fetch` 與相對路徑的 origin（第 7 節） |
| `nwv_go_back` | 回上一頁 |
| `nwv_evaluate_js` | 執行 JavaScript，結果用 `eval_result` 事件送回，`request_id` 由轉接層配發 |
| `nwv_post_message` | 遊戲傳字串給網頁，網頁的 `nativeBridge` 收到 `message` 事件 |
| `nwv_set_frame` | 位置與大小。單位是遊戲視窗內容區的實體像素，原點在左上 |
| `nwv_set_visible` | 隱藏時網頁仍在執行 |
| `nwv_poll_event` | 取出下一個事件 JSON（UTF-8，不含結尾 NUL），回傳長度。0 代表沒有事件；緩衝區太小時回傳負的所需長度，事件留在佇列 |

規則：

- 所有函式只能從引擎主執行緒呼叫。字串一律 UTF-8，核心在函式返回前複製。
- `ready` 之前的呼叫由核心排隊，`ready` 後依序執行，所以轉接層建立後可以立刻載入網頁。
- 傳入已關閉或不存在的 handle 時什麼都不做，不可以當掉。

## 3. 選項 JSON

```json
{ "transparent": false, "devTools": true, "localRoot": "轉接層填入的絕對路徑" }
```

| 欄位 | 說明 |
| --- | --- |
| `transparent` | 網頁背景透明，看得到底下的遊戲畫面 |
| `devTools` | 允許開發者工具（Windows 的 F12、Safari 的網頁檢閱器、Chrome 的遠端偵錯） |
| `localRoot` | 本機根資料夾。Unity 是 StreamingAssets（Android 是安裝檔裡的 assets），Godot 是 `user://nwv-local`（轉接層先從 `res://` 複製過去）。資料夾不存在時送出 `error_occurred`（`not_found`） |

cookie 與快取放在核心選的使用者資料夾，不寫在遊戲安裝資料夾。Windows 是 `%LOCALAPPDATA%\<執行檔名>\NativeWebView`，其他平台用系統 webview 的預設位置。

## 4. parent

`parent` 是遊戲視窗。引擎拿得到就傳，拿不到傳 NULL 由核心自己找；Android 一定要傳。

| 平台 | Unity 傳 | Godot 傳 | 傳 NULL 時核心怎麼找 |
| --- | --- | --- | --- |
| Windows | NULL | HWND | 呼叫執行緒上面積最大的頂層視窗 |
| Linux | NULL | X11 Window | 本行程（`_NET_WM_PID`）可見、InputOutput、面積最大的視窗 |
| macOS | NULL | NSWindow | mainWindow、keyWindow，再來是最大的可見視窗 |
| iOS | NULL | `WINDOW_HANDLE` 的值（UIView、UIWindow 或 UIViewController 都接受） | key window 的 root view |
| Android | Activity | `WINDOW_HANDLE` 的值（就是 Activity） | 不接受 NULL，回傳 0 |

## 5. 事件 JSON

每個事件都有 `type`，名稱和 GDScript 的 signal 相同。

| type | 欄位 | 何時送出 | C# | GDScript |
| --- | --- | --- | --- | --- |
| `ready` | `runtime`（系統 webview 的名稱與版本） | 建立完成 | `Ready(string runtime)` | `ready(runtime)` |
| `navigation_starting` | `url` | 開始導覽 | `NavigationStarting(string)` | `navigation_starting(url)` |
| `navigation_completed` | `url`、`success`、`error`（失敗時的錯誤碼） | 導覽結束 | `NavigationCompleted(NavigationInfo)` | `navigation_completed(url, success, error)` |
| `history_changed` | `canGoBack` | 上一頁的可用狀態改變 | 更新 `CanGoBack` | 更新 `can_go_back()` |
| `message_received` | `data`（字串） | 網頁呼叫 `nativeBridge.postMessage` | `MessageReceived(string)` | `message_received(message)` |
| `eval_result` | `requestId`、`success`、`result`、`error` | `nwv_evaluate_js` 完成。`result` 是執行結果的 JSON 文字，例如 `3`、`"標題"`、`null` | 完成 `Task` | 發出 `completed` |
| `error_occurred` | `code`、`message` | 和導覽無關的錯誤 | `ErrorOccurred(WebViewError)` | `error_occurred(code, message)` |
| `closed` | | 已關閉 | `Closed` | `closed` |

## 6. 錯誤碼

| 組 | code | 什麼時候出現 | 哪些平台會送 |
| --- | --- | --- | --- |
| 建立失敗 | `runtime_missing` | 系統 webview 元件不存在，例如沒裝 WebView2 執行環境 | Windows、Android |
| 建立失敗 | `creation_failed` | 建立失敗的其他原因，例如找不到遊戲視窗 | Windows、Linux、macOS、iOS |
| 建立失敗 | `not_supported` | 執行環境不支援：Unity 編輯器裡的佔位物件（Godot 從編輯器執行遊戲時是獨立的行程，會開出真的 webview），或 Android 的 WebView 沒有 `WEB_MESSAGE_LISTENER` 與 `DOCUMENT_START_SCRIPT` | Unity 編輯器、Android |
| 載入失敗 | `name_not_resolved`、`connection_failed`、`certificate_error`、`timeout`、`not_found`、`unknown` | `navigation_completed` 的 `success` 為 false，之後可以再載入 | 五個平台 |
| 載入失敗 | `aborted` | 導覽被新的導覽取代或被取消 | Windows、Linux、macOS、iOS |
| JavaScript 失敗 | `script_error` | 執行時丟出例外；C# 丟出 `JavaScriptException` | 五個平台 |
| 呼叫時機不對 | `invalid_state` | 在不允許的狀態呼叫 | Windows、macOS、iOS |

建立失敗時送 `error_occurred`，之後這個 webview 不能用，要關閉再建立。

Linux 沒有 `runtime_missing`：原生核心在建置時就連結 WebKitGTK，玩家沒裝 WebKitGTK 時，載入原生核心的程式庫就會失敗，核心來不及送出任何事件。遊戲要自己處理程式庫載入失敗，例如 Unity 的 `DllNotFoundException`、Godot 的 GDExtension 載入錯誤。macOS 與 iOS 的 WKWebView 是系統的一部分，不會缺少。

## 7. 網頁端與本機網頁的 origin

核心在每個頁面載入前注入 `spec/bridge.js`。網頁只用：

```js
window.nativeBridge.postMessage("字串");                       // 網頁傳給遊戲
window.nativeBridge.addEventListener("message", e => e.data);  // 遊戲傳給網頁
```

訊息通道對任何載入的頁面開放，v1 不限制來源。

回上一頁時，網頁的腳本要重新執行，網頁一載入就送給遊戲的訊息要再送一次（一致性測試 T12）。WebKit 通常會從頁面快取還原前一頁，腳本不會再執行，所以 macOS、iOS 的核心在注入的腳本監聽 `pageshow`，`event.persisted` 為真時呼叫 `location.reload()`，Linux 的核心關閉 WebKitGTK 的頁面快取。WebView2 與 Android WebView 在 T12 沒有從快取還原，不另外處理。

`nwv_load_local` 的 origin 依平台不同，網頁不可以寫死：

| 平台 | origin | 做法 |
| --- | --- | --- |
| Windows | `https://nwv-app.example/` | WebView2 的虛擬主機對應 |
| Android | `https://appassets.androidplatform.net/local/` | AndroidX WebKit 的 `WebViewAssetLoader`，預設網域 |
| macOS、iOS | `nwv-app://local/` | `WKURLSchemeHandler`，WKWebView 不能接管 https |
| Linux | `nwv-app://local/` | WebKitGTK 的自訂 URI scheme |

## 8. 狀態

```
建立中 ──ready──▶ 可用 ◀──navigation_completed── 載入中
   │               │ load_*                          ▲
   │               └─────────────────────────────────┘
   └──error_occurred（建立失敗）──▶ 失敗
任何狀態 ──nwv_destroy──▶ 已關閉
```

導覽失敗不會進入「失敗」，只會在 `navigation_completed` 帶 `success: false`。

## 9. 之後才加的功能

`go_forward`、`reload`、`stop`、`focus` 四個函式在 v0 實作過，因為沒有測試保護，v1 不公開，之後連同測試一起加回。貼圖模式（把網頁畫進遊戲的貼圖）不在 v1，要做時再加函式。
