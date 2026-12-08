extends Node
## Conformance scenario v1 (spec/conformance.md), GDScript version.
## Same steps and result format as shared/cs/ConformanceRunner.cs.

var web: NativeWebView
var messages: PackedStringArray = []
var completed: Array[Dictionary] = []
var results: Array[Dictionary] = []
var is_ready := false
var is_closed := false
var last_error := ""
var started_url := ""
var runtime := ""
var probe_navigation := ""
var probe_page := ""


func _ready() -> void:
	var args: PackedStringArray = get_meta("nwv_args", OS.get_cmdline_args() + OS.get_cmdline_user_args())
	if "--nwv-hold" in args:
		# T16 and the article screenshots: the page in the middle, the game around it (main.gd draws it).
		var view := NativeWebView.create({})
		var size := DisplayServer.window_get_size()
		view.set_frame(Rect2i(roundi(size.x * 0.18), roundi(size.y * 0.15), roundi(size.x * 0.64), roundi(size.y * 0.70)))
		# --nwv-hold-page=nwv-test/input.html: the manual Android back key and soft keyboard check.
		var page := "nwv-test/index.html"
		for a in args:
			if a.begins_with("--nwv-hold-page="):
				page = a.substr(16)
		view.message_received.connect(func(m): print("[nwv] message ", m))
		view.load_local(page)
		# --nwv-back-nav: the handling the Android article recommends, back in the page first.
		get_tree().quit_on_go_back = not ("--nwv-back-nav" in args)
		set_meta("hold_view", view)  # keep a reference alive
		return
	await run()
	var passed := results.filter(func(r): return r.pass).size()
	var result_path := "user://nwv-result.json"
	var file := FileAccess.open(result_path, FileAccess.WRITE)
	file.store_string(JSON.stringify({
		"engine": "godot %s (GDScript)" % Engine.get_version_info().string,
		"platform": OS.get_name().to_lower(),
		"os": "%s %s" % [OS.get_name(), OS.get_version()],
		"device": OS.get_model_name() if OS.has_feature("mobile") else "",
		"build": build_type(),
		"runtime": runtime,
		"fileProbe": {"url": file_probe_url(), "navigation": probe_navigation, "page": probe_page},
		"steps": results,
		"passed": passed,
		"total": 15,
	}, "  "))
	file.close()
	print("[nwv] %d/15 passed, result: %s" % [passed, ProjectSettings.globalize_path(result_path)])
	get_tree().quit()


static func build_type() -> String:
	if OS.has_feature("editor"):
		return "editor"
	return "debug" if OS.is_debug_build() else "release"


## spec/test-page/file-probe.html as a plain file:// URL in the folder load_local reads from.
static func file_probe_url() -> String:
	var root := ProjectSettings.globalize_path("res://" if OS.has_feature("editor") else "user://nwv-local")
	var path := root.path_join("nwv-test/file-probe.html").replace("\\", "/").replace(" ", "%20")
	return ("file://" if path.begins_with("/") else "file:///") + path


## Not a pass/fail step: what the platform does with a plain file:// page (spec/conformance.md).
func run_file_probe() -> void:
	completed.clear()
	web.load_url(file_probe_url())
	if await wait_until(func(): return completed.size() > 0, 8):
		probe_navigation = "ok" if completed[0].success else "failed: " + completed[0].error
	else:
		probe_navigation = "no navigation_completed"
	await wait_until(func(): return false, 2)
	var r := await eval("JSON.stringify(window.__probe || null)", 5)
	probe_page = r[1] if r[0] else "error: %s" % r[2]
	print("[nwv] file probe %s %s" % [probe_navigation, probe_page])


func wait_until(condition: Callable, timeout: float) -> bool:
	var start := Time.get_ticks_msec()
	while not condition.call():
		if Time.get_ticks_msec() - start > timeout * 1000.0:
			return false
		await get_tree().process_frame
	return true


func wait_message(expected: String, timeout: float) -> String:
	if await wait_until(func(): return expected in messages, timeout):
		return ""
	return "no '%s', got %s" % [expected, messages]


## Returns [success, result, error].
func eval(script: String, timeout: float) -> Array:
	var r := web.evaluate_javascript(script)
	if not r.done:
		await wait_until(func(): return r.done, timeout)
	return [r.success, r.result, r.error]


func step(id: String, body: Callable) -> void:
	var start := Time.get_ticks_msec()
	var failure: String = await body.call()
	var ms := Time.get_ticks_msec() - start
	results.append({"id": id, "pass": failure == "", "ms": ms, "detail": failure})
	print("[nwv] %s %s %dms %s" % [id, "PASS" if failure == "" else "FAIL", ms, failure])


func run() -> void:
	await step("T01", func():
		web = NativeWebView.create({})
		web.ready.connect(func(r):
			is_ready = true
			runtime = r)
		web.message_received.connect(func(m): messages.append(m))
		web.navigation_completed.connect(func(url, success, error):
			completed.append({"url": url, "success": success, "error": error}))
		web.navigation_starting.connect(func(url): if started_url == "": started_url = url)
		web.error_occurred.connect(func(code, message): last_error = "%s: %s" % [code, message])
		web.closed.connect(func(): is_closed = true)
		var size := DisplayServer.window_get_size()
		web.set_frame(Rect2i(0, 0, size.x, size.y))
		var ok: bool = await wait_until(func(): return is_ready or last_error != "", 15)
		if last_error != "":
			return "error " + last_error
		if not ok:
			return "no ready"
		return "empty runtime" if runtime == "" else "")
	if not is_ready:
		return

	await step("T02", func():
		web.load_local("nwv-test/index.html")
		if not await wait_until(func(): return completed.size() > 0, 10):
			return "no navigation_completed"
		if started_url == "":
			return "no navigation_starting"
		return "" if completed[0].success else "failed: " + completed[0].error)
	await step("T03", func(): return await wait_message("hello:index", 10))
	await step("T04", func(): return await wait_message("fetch:local-ok", 10))
	await step("T05", func():
		web.post_message("ping:42")
		return await wait_message("pong:42", 5))
	await step("T06", func():
		var r := await eval("1+2", 5)
		return "" if r[0] and r[1] == "3" else "result %s" % [r])
	await step("T07", func():
		var r := await eval("document.title", 5)
		return "" if r[0] and r[1] == "\"NWV Test\"" else "result %s" % [r])
	await step("T08", func():
		var r := await eval("throw new Error('x')", 5)
		if r[0]:
			return "no exception"
		return "" if r[2] == "script_error" else "code " + r[2])
	await step("T09", func():
		web.set_frame(Rect2i(100, 80, 640, 360))
		await wait_until(func(): return false, 0.3)
		var last := ""
		for i in 20:
			var r := await eval("window.innerWidth*window.devicePixelRatio", 5)
			last = r[1]
			if r[0] and absf(float(last) - 640.0) <= 2.0:
				return ""
			await wait_until(func(): return false, 0.1)
		return "physical width " + last)
	await step("T10", func():
		web.visible = false
		var r := await eval("1+2", 5)
		web.visible = true
		return "" if r[1] == "3" else "result %s" % [r])
	await step("T11", func():
		web.load_local("nwv-test/page2.html")
		var m: String = await wait_message("hello:page2", 10)
		if m != "":
			return m
		return "" if await wait_until(func(): return web.can_go_back(), 5) else "can_go_back false")
	await step("T12", func():
		var i := messages.find("hello:index")
		if i >= 0:
			messages.remove_at(i)
		web.go_back()
		return await wait_message("hello:index", 10))
	await step("T13", func():
		web.load_html("<html><body><script>nativeBridge.postMessage('hello:html')</script></body></html>")
		return await wait_message("hello:html", 10))
	await step("T14", func():
		completed.clear()
		web.load_url("https://nonexistent.invalid/")
		if not await wait_until(func(): return completed.any(func(n): return not n.success), 20):
			return "no failed navigation_completed"
		var n: Dictionary = completed.filter(func(x): return not x.success)[0]
		return "" if n.error == "name_not_resolved" else "error " + n.error)
	await run_file_probe()
	await step("T15", func():
		web.close()
		return "" if await wait_until(func(): return is_closed, 5) else "no closed")


func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_GO_BACK_REQUEST and has_meta("hold_view") and not get_tree().quit_on_go_back:
		var view = get_meta("hold_view")
		if view.can_go_back():
			view.go_back()
			print("[nwv] go back")
