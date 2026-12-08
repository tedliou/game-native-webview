Android 返回鍵與軟鍵盤（2026-12-08，手動檢查，不在一致性測試裡）
環境：Android 模擬器 Medium_Phone（Android 17、x86_64 加 arm64 轉譯、WebView 145.0.7632.218、2400x1080 橫向），Unity 7000.0.0a23、Godot 4.7.2 GDScript。
測試頁：spec/test-page/input.html。參數 --nwv-hold --nwv-hold-page=nwv-test/input.html [--nwv-back-nav]。

- 軟鍵盤：兩個引擎點輸入框都會跳出鍵盤，打字收得到（input 事件）。網頁的 innerHeight 不變（288）。Unity 整個畫面往上推，輸入框在鍵盤上方；Godot 畫面不動，鍵盤蓋住網頁底部的輸入框。
- 鍵盤開著時按返回鍵：兩個引擎都收起鍵盤。Unity 同時收到 Escape；Godot 沒收到。
- 返回鍵（鍵盤收起後、或在第二頁）：WebView 不會自己回上一頁，返回鍵交給遊戲。Unity 收到 Escape，App 繼續執行；Godot 收到 NOTIFICATION_WM_GO_BACK_REQUEST 後結束 App（quit_on_go_back 預設為 true）。
- --nwv-back-nav（Godot 設 quit_on_go_back = false，收到返回鍵時 can_go_back 就 go_back；Unity 收到 Escape 時 CanGoBack 就 GoBack）：第二頁按返回鍵回到輸入頁（收到 hello:input），再按一次遊戲收到返回鍵，App 不結束。兩個引擎相同。
