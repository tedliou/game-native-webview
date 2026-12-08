extends Node
## Test entry point (spec/conformance.md). Picks the runner: GDScript (default) or C# (--nwv-lang=cs).
## Arguments come from user://nwv-args.txt (one per line, every platform) and, on desktop, the command line.

func _ready() -> void:
	var args := OS.get_cmdline_args() + OS.get_cmdline_user_args()
	if FileAccess.file_exists("user://nwv-args.txt"):
		args += FileAccess.get_file_as_string("user://nwv-args.txt").strip_edges().split("\n")
	if "--nwv-hold" in args:
		_add_scene("C#" if "--nwv-lang=cs" in args else "GDScript")
	var runner: Node
	if "--nwv-lang=cs" in args:
		runner = load("res://sample/LabCs.cs").new()
	else:
		runner = load("res://sample/conformance.gd").new()
	runner.set_meta("nwv_args", args)  # the runners read this instead of the raw command line
	add_child(runner)


## A stand-in game scene behind the web view (T16 and the article screenshots): a tiled floor and
## the engine's name, the same as the Unity sample. The clear color is the purple background.
func _add_scene(lang: String) -> void:
	var size := DisplayServer.window_get_size()
	var tile := maxi(32, size.y / 9)
	var ground := Control.new()
	ground.set_anchors_preset(Control.PRESET_FULL_RECT)
	ground.mouse_filter = Control.MOUSE_FILTER_IGNORE
	ground.draw.connect(func():
		for y in range(0, size.y, tile):
			for x in range((y / tile % 2) * tile, size.x, tile * 2):
				ground.draw_rect(Rect2(x, y, tile, tile), Color8(74, 45, 117)))
	add_child(ground)
	var label := Label.new()
	label.text = "NwvLab · Godot " + lang
	label.position = Vector2(size.x * 0.18, size.y * 0.03)
	label.add_theme_font_size_override("font_size", roundi(size.y * 0.06))
	label.add_theme_color_override("font_color", Color.WHITE)
	add_child(label)


## The Android back key. Logged so the manual check can see whether the game gets it.
func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_GO_BACK_REQUEST:
		print("[nwv] back key")
