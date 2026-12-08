// NativeWebView core for Android (contract v1, spec/contract.md), on android.webkit.WebView.
// The C ABI in nwv.h is a thin JNI layer (native/android/jni/nwv_jni.cpp) over these static methods.
// Engine threads call in; every WebView operation is posted to the UI thread in call order,
// so calls made before "ready" run after creation without a separate queue.
// Follows the official WebView guidance: bundled pages through WebViewAssetLoader, the page-to-game
// channel through addWebMessageListener, file access off. WebView builds without WEB_MESSAGE_LISTENER
// or DOCUMENT_START_SCRIPT get a not_supported error instead of a fallback path.
package dev.vervecode.nativewebview

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger

object NwvAndroid {
    // The default WebViewAssetLoader domain; bundled pages live under /local/.
    private const val LOCAL_HOST = WebViewAssetLoader.DEFAULT_DOMAIN
    private const val LOCAL_PREFIX = "/local/"
    private const val LOCAL_ORIGIN = "https://$LOCAL_HOST$LOCAL_PREFIX"
    private const val PLATFORM_JS =
        "window.__nwvPlatformPost=function(m){window.__nwvHost.postMessage(String(m));};\n"

    private val views = ConcurrentHashMap<Int, NwvView>()
    private val nextHandle = AtomicInteger(1)
    private val ui = Handler(Looper.getMainLooper())

    @JvmStatic fun create(activity: Activity, optionsJson: String): Int {
        val h = nextHandle.getAndIncrement()
        val view = NwvView(activity, JSONObject(optionsJson.ifEmpty { "{}" }))
        views[h] = view
        ui.post { view.open() }
        return h
    }

    private inline fun onUi(h: Int, crossinline action: (NwvView) -> Unit) {
        val view = views[h] ?: return
        ui.post { if (!view.closed) action(view) }
    }

    @JvmStatic fun destroy(h: Int) = onUi(h) { it.close() }
    @JvmStatic fun loadUrl(h: Int, url: String) = onUi(h) { it.web?.loadUrl(url) }
    @JvmStatic fun loadHtml(h: Int, html: String) =
        onUi(h) { it.web?.loadDataWithBaseURL(LOCAL_ORIGIN, html, "text/html", "utf-8", null) }
    @JvmStatic fun loadLocal(h: Int, path: String) = onUi(h) { it.web?.loadUrl(LOCAL_ORIGIN + path.trimStart('/')) }
    @JvmStatic fun goBack(h: Int) = onUi(h) { it.web?.goBack() }
    @JvmStatic fun evaluate(h: Int, script: String, requestId: Int) = onUi(h) { it.evaluate(script, requestId) }
    @JvmStatic fun postMessage(h: Int, message: String) = onUi(h) {
        it.web?.evaluateJavascript("window.__nwvDispatch&&window.__nwvDispatch(${JSONObject.quote(message)})", null)
    }
    @JvmStatic fun setFrame(h: Int, x: Int, y: Int, width: Int, height: Int) = onUi(h) { it.setFrame(x, y, width, height) }
    @JvmStatic fun setVisible(h: Int, visible: Boolean) = onUi(h) { it.web?.visibility = if (visible) View.VISIBLE else View.INVISIBLE }

    /** Next event as UTF-8 JSON, or null. Called from the engine thread. */
    @JvmStatic fun poll(h: Int): ByteArray? = views[h]?.events?.poll()?.toByteArray(Charsets.UTF_8)

    private class NwvView(val activity: Activity, val options: JSONObject) {
        val events = ConcurrentLinkedQueue<String>()
        var web: WebView? = null
        @Volatile var closed = false
        private var loader: WebViewAssetLoader? = null
        private var navError: String? = null

        fun emit(type: String, fill: JSONObject.() -> Unit = {}) {
            events.add(JSONObject().put("type", type).apply(fill).toString())
        }

        @SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
        fun open() {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                emit("error_occurred") { put("code", "not_supported"); put("message", "WebView is too old: needs WEB_MESSAGE_LISTENER and DOCUMENT_START_SCRIPT") }
                return
            }
            val w = try {
                WebView(activity)
            } catch (e: Exception) {
                // No WebView provider installed or disabled.
                emit("error_occurred") { put("code", "runtime_missing"); put("message", e.toString()) }
                return
            }
            web = w
            w.settings.javaScriptEnabled = true
            w.settings.domStorageEnabled = true
            w.settings.allowFileAccess = false
            w.settings.allowContentAccess = false
            WebView.setWebContentsDebuggingEnabled(options.optBoolean("devTools", true))
            if (options.optBoolean("transparent", false)) w.setBackgroundColor(Color.TRANSPARENT)

            // Open to every origin for now (series decision); origin rules are a later topic.
            WebViewCompat.addWebMessageListener(w, "__nwvHost", setOf("*")) { _, message, _, _, _ ->
                emit("message_received") { put("data", message.data ?: "") }
            }
            WebViewCompat.addDocumentStartJavaScript(w, PLATFORM_JS + BridgeJs.SOURCE, setOf("*"))

            w.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    if (request.url.host != LOCAL_HOST) null
                    else loader?.shouldInterceptRequest(request.url)
                        ?: WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), null)

                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    navError = null
                    emit("navigation_starting") { put("url", url) }
                }

                override fun onPageFinished(view: WebView, url: String) {
                    val error = navError
                    emit("navigation_completed") {
                        put("url", url); put("success", error == null); put("error", error ?: JSONObject.NULL)
                    }
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) navError = mapError(error.errorCode)
                }

                override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                    navError = "certificate_error"
                    handler.cancel()
                }

                override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                    emit("history_changed") { put("canGoBack", view.canGoBack()) }
                }
            }

            activity.addContentView(w, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            options.optString("localRoot", "").takeIf { it.isNotEmpty() && it != "null" }?.let { setLocalRoot(it) }
            val pkg = WebViewCompat.getCurrentWebViewPackage(activity)
            emit("ready") { put("runtime", "Android WebView ${pkg?.versionName ?: "unknown"}") }
        }

        fun setLocalRoot(folder: String) {
            // Unity's StreamingAssets on Android is "jar:file:///...base.apk!/assets[/sub]": serve APK assets.
            val marker = "!/assets"
            val handler: WebViewAssetLoader.PathHandler = if (folder.startsWith("jar:") && folder.contains(marker)) {
                val sub = folder.substringAfter(marker).trim('/')
                val assets = WebViewAssetLoader.AssetsPathHandler(activity)
                if (sub.isEmpty()) assets else WebViewAssetLoader.PathHandler { path -> assets.handle("$sub/$path") }
            } else {
                // Godot copies its pages to user://nwv-local, inside the app's internal storage.
                val dir = File(folder)
                if (!dir.isDirectory) {
                    emit("error_occurred") { put("code", "not_found"); put("message", "local root does not exist: $folder") }
                    return
                }
                try {
                    WebViewAssetLoader.InternalStoragePathHandler(activity, dir)
                } catch (e: IllegalArgumentException) {
                    emit("error_occurred") { put("code", "not_found"); put("message", "local root must be inside app storage: $folder") }
                    return
                }
            }
            loader = WebViewAssetLoader.Builder().addPathHandler(LOCAL_PREFIX, handler).build()
        }

        fun evaluate(script: String, requestId: Int) {
            val w = web ?: return
            // evaluateJavascript does not report exceptions, so the wrapper returns them as data.
            val wrapped = "(function(){try{var r=(0,eval)(${JSONObject.quote(script)});" +
                "return JSON.stringify({ok:true,v:JSON.stringify(r===undefined?null:r)});}" +
                "catch(e){return JSON.stringify({ok:false,m:String(e)});}})()"
            w.evaluateJavascript(wrapped) { raw ->
                val out = try {
                    JSONObject(JSONTokener(raw).nextValue() as String)
                } catch (e: Exception) {
                    null
                }
                emit("eval_result") {
                    put("requestId", requestId)
                    when {
                        out == null -> { put("success", false); put("result", JSONObject.NULL); put("error", "unknown") }
                        out.optBoolean("ok") -> { put("success", true); put("result", out.optString("v", "null")); put("error", JSONObject.NULL) }
                        else -> { put("success", false); put("result", JSONObject.NULL); put("error", "script_error"); put("message", out.optString("m")) }
                    }
                }
            }
        }

        fun setFrame(x: Int, y: Int, width: Int, height: Int) {
            val w = web ?: return
            w.layoutParams = FrameLayout.LayoutParams(width, height).apply { leftMargin = x; topMargin = y }
        }

        fun close() {
            closed = true
            web?.let { w ->
                (w.parent as? ViewGroup)?.removeView(w)
                w.destroy()
            }
            web = null
            emit("closed")
        }

        private fun mapError(code: Int) = when (code) {
            WebViewClient.ERROR_HOST_LOOKUP -> "name_not_resolved"
            WebViewClient.ERROR_CONNECT, WebViewClient.ERROR_IO -> "connection_failed"
            WebViewClient.ERROR_TIMEOUT -> "timeout"
            WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> "certificate_error"
            WebViewClient.ERROR_FILE_NOT_FOUND -> "not_found"
            else -> "unknown"
        }
    }
}
