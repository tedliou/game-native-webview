@tool
extends EditorPlugin
## Android plugin v2: adds the Kotlin core (AAR) and its dependency to Gradle builds.
## The GDExtension .so already contains the JNI shim that calls into it.

var _export: NativeWebViewAndroidExport


func _enter_tree() -> void:
	_export = NativeWebViewAndroidExport.new()
	add_export_plugin(_export)


func _exit_tree() -> void:
	remove_export_plugin(_export)
	_export = null


class NativeWebViewAndroidExport extends EditorExportPlugin:
	func _get_name() -> String:
		return "NativeWebView"

	func _supports_platform(platform: EditorExportPlatform) -> bool:
		return platform is EditorExportPlatformAndroid

	func _get_android_libraries(platform: EditorExportPlatform, debug: bool) -> PackedStringArray:
		# Relative to res://addons/.
		return PackedStringArray(["native_webview/bin/android/nwv-android-release.aar"])

	func _get_android_dependencies(platform: EditorExportPlatform, debug: bool) -> PackedStringArray:
		return PackedStringArray(["androidx.webkit:webkit:1.18.0"])
