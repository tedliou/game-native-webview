# 一致性測試 v1

每個引擎、每個平台都跑同一份情境，結果寫成同格式的 JSON。兩個引擎在同一個平台的結果一樣，才算行為一致。

T01～T15 由遊戲裡的測試程式執行（`shared/cs/ConformanceRunner.cs` 與 `godot/sample/conformance.gd`）。T16 由測試腳本 `tools/test.mjs` 執行，因為只有作業系統的截圖拍得到蓋在遊戲上的系統 webview，引擎自己的截圖拍不到。

測試網頁在 `spec/test-page/`，複製到本機根資料夾下的 `nwv-test/`。Unity 的本機根資料夾是 StreamingAssets，Godot 是 `user://nwv-local`（從 `res://nwv-test` 複製過去）。

| 編號 | 動作 | 預期 | 逾時 |
| --- | --- | --- | --- |
| T01 | 建立 | 收到 `ready`，`runtime` 不是空字串 | 15 秒 |
| T02 | `LoadLocal("nwv-test/index.html")` | `navigation_starting` 與成功的 `navigation_completed` | 10 秒 |
| T03 | 等網頁訊息 | 收到 `hello:index` | 10 秒 |
| T04 | 等網頁訊息 | 收到 `fetch:local-ok`（相對路徑的 `fetch` 可用） | 10 秒 |
| T05 | `PostMessage("ping:42")` | 收到 `pong:42` | 5 秒 |
| T06 | 執行 `1+2` | 成功，結果 `3` | 5 秒 |
| T07 | 執行 `document.title` | 成功，結果 `"NWV Test"` | 5 秒 |
| T08 | 執行 `throw new Error('x')` | 失敗，錯誤碼 `script_error` | 5 秒 |
| T09 | `SetFrame(100, 80, 640, 360)` | `innerWidth × devicePixelRatio` 在 640 ± 2 | 5 秒 |
| T10 | 隱藏，執行 `1+2`，再顯示 | 隱藏時 JavaScript 仍可執行 | 5 秒 |
| T11 | `LoadLocal("nwv-test/page2.html")` | 收到 `hello:page2`，`CanGoBack` 為 true | 10 秒 |
| T12 | `GoBack()` | 收到 `hello:index` | 10 秒 |
| T13 | `LoadHtml(...)`，HTML 裡呼叫 `postMessage('hello:html')` | 收到 `hello:html` | 10 秒 |
| T14 | `LoadUrl("https://nonexistent.invalid/")` | 失敗的 `navigation_completed`，錯誤碼 `name_not_resolved` | 20 秒 |
| T15 | 關閉 | 收到 `closed` | 5 秒 |
| T16 | 以 hold 模式啟動，用作業系統截圖：桌面平台拍遊戲視窗，手機拍整個螢幕 | 截圖裡測試網頁的背景色 `#1f2937`（每個色版誤差 8 以內）佔整張圖的 25% 以上 | 啟動後 15 秒截圖 |

T16 用「背景色佔多少面積」判斷，不用固定座標，因為各平台的截圖範圍不同（含或不含標題列、手機的狀態列）。桌面平台只拍遊戲視窗，因為整個螢幕的截圖裡遊戲視窗可能只佔一小塊。hold 模式的網頁區在遊戲畫面中央，寬 64%、高 70%（左上角在寬 18%、高 15% 的位置），四周露出範例的遊戲畫面（棋盤格地板與引擎名稱），所以這張截圖也直接當文章的截圖。網頁有畫出來時背景色約佔 35～45%；網頁沒畫出來（Linux 的空白、Unity macOS 的灰色）時接近 0%。

## 參數與結果

測試程式啟動時讀遊戲資料夾裡的 `nwv-args.txt`，一行一個參數；桌面平台另外接受命令列參數。資料夾是 Unity 的 `Application.persistentDataPath`、Godot 的 `user://`。

| 參數 | 意思 |
| --- | --- |
| `--nwv-lang=cs` | Godot 改跑 C# 版的測試程式（預設 GDScript）。Unity 只有 C# |
| `--nwv-hold` | 不跑測試，畫出範例的遊戲畫面，在中央開一個網頁區留在畫面上，給 T16 截圖 |

結果固定寫在遊戲資料夾的 `nwv-result.json`，寫完結束遊戲。`tools/test.mjs` 取回後存成 `results/<引擎>-<語言>-<平台>[-<裝置>].json`，再把 T16 的結果加進同一個檔：

```json
{
  "engine": "unity 7000.0.0a23",
  "platform": "windows",
  "os": "Windows 11  (10.0.26300) 64bit",
  "device": "",
  "build": "release",
  "runtime": "WebView2 158.0.4370.61",
  "fileProbe": { "url": "file:///C:/.../nwv-test/file-probe.html", "navigation": "ok", "page": "..." },
  "steps": [ { "id": "T01", "pass": true, "ms": 412, "detail": "" } ],
  "passed": 16,
  "total": 16
}
```

`runtime` 是 `ready` 事件帶的系統 webview 名稱與版本。`os` 是引擎回報的作業系統與版本，`device` 是手機的型號（桌面平台空白），`build` 是 `editor`（從編輯器執行）、`debug` 或 `release`。

## file:// 探測

T14 之後、T15 之前，測試程式用 `load_url` 開 `file://` 網址的 `nwv-test/file-probe.html`（本機根資料夾裡的同一份測試網頁；Android 的 Unity 是 `file:///android_asset/`），等 `navigation_completed`，再用 `evaluate_js` 讀網頁記下的 `window.__probe`：網址的 protocol、`nativeBridge` 有沒有注入，以及用相對路徑 `fetch("data.json")` 的結果。結果寫在 `fileProbe`，不算進 16 項，用來說明為什麼讀遊戲內附的網頁要用 `load_local`，不直接開 `file://`。
