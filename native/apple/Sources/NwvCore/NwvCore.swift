// NativeWebView core for iOS and macOS (contract v1, spec/contract.md): WKWebView in overlay mode.
// One source for both platforms; only creating the view, finding the parent and converting
// coordinates differ (#if os(...) blocks below). Exports the C ABI in native/include/nwv.h with
// @_cdecl, so the engine adapters stay the same: Unity calls it through DllImport ("__Internal" on iOS,
// libNativeWebView.dylib on macOS), Godot links the static library into its GDExtension.
//
// Frames come in physical pixels with the origin at the top left of the game view. Both UIKit and
// AppKit use points, so divide by the screen's scale; AppKit's origin is at the bottom left unless
// the view is flipped.
//   iOS parent:   a UIView, a UIWindow, a UIViewController, or NULL (the key window's root view).
//   macOS parent: an NSView, an NSWindow (its content view), or NULL (main, key, or largest visible window).
#if os(iOS)
import UIKit
typealias PlatformView = UIView
#elseif os(macOS)
import AppKit
typealias PlatformView = NSView
#endif
import WebKit

private let scheme = "nwv-app"
private let localOrigin = "nwv-app://local/"
// WebKit's back-forward cache restores a page without running its scripts again, and WKWebView has
// no public switch for it, so a page restored from the cache reloads itself, as on other platforms.
private let platformJS = """
window.__nwvPlatformPost=function(m){window.webkit.messageHandlers.nwv.postMessage(String(m));};
window.addEventListener('pageshow',function(e){if(e.persisted)location.reload();});

"""

// MARK: - JSON

private func jsonString(_ s: String) -> String {
    let data = try! JSONSerialization.data(withJSONObject: [s], options: [.fragmentsAllowed])
    let text = String(decoding: data, as: UTF8.self)
    return String(text.dropFirst().dropLast())  // strip [ ]
}

private func eventJSON(_ fields: [String: Any]) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: fields, options: [])) ?? Data("{}".utf8)
    return String(decoding: data, as: UTF8.self)
}

private func errorCode(_ error: Error) -> String {
    let e = error as NSError
    guard e.domain == NSURLErrorDomain else { return "unknown" }
    switch e.code {
    case NSURLErrorCancelled: return "aborted"
    case NSURLErrorTimedOut: return "timeout"
    case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: return "name_not_resolved"
    case -1206 ... -1200: return "certificate_error"
    case NSURLErrorFileDoesNotExist, NSURLErrorBadServerResponse: return "not_found"
    case NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet,
         NSURLErrorInternationalRoamingOff, NSURLErrorDataNotAllowed: return "connection_failed"
    default: return "unknown"
    }
}

private func mime(for url: URL) -> String {
    switch url.pathExtension.lowercased() {
    case "html", "htm": return "text/html"
    case "js", "mjs": return "text/javascript"
    case "json": return "application/json"
    case "css": return "text/css"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "wasm": return "application/wasm"
    default: return "application/octet-stream"
    }
}

// MARK: - View

private final class NwvView: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKURLSchemeHandler {
    let handle: Int32
    var events: [String] = []
    var webView: WKWebView?
    /// The game view frames are given in. The web view is its subview or, on macOS, its sibling.
    var parent: PlatformView?
    var localRoot: URL?
    var canBack = false
    var closed = false
    /// URL of each navigation, recorded when it starts. A superseded navigation can still finish after the
    /// next load() has started, when wv.url already names the new page, so completion events use this.
    var navigationURLs: [ObjectIdentifier: String] = [:]

    init(handle: Int32) { self.handle = handle }

    func emit(_ fields: [String: Any]) {
        if !closed { events.append(eventJSON(fields)) }
    }

    func updateHistory(_ wv: WKWebView) {
        if wv.canGoBack != canBack {
            canBack = wv.canGoBack
            emit(["type": "history_changed", "canGoBack": canBack])
        }
    }

    func setRoot(_ folder: String) {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: folder, isDirectory: &isDir), isDir.boolValue else {
            emit(["type": "error_occurred", "code": "not_found", "message": "local root folder does not exist: \(folder)"])
            return
        }
        localRoot = URL(fileURLWithPath: folder, isDirectory: true)
    }

    // WKNavigationDelegate
    func webView(_ wv: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        let url = wv.url?.absoluteString ?? ""
        if let navigation { navigationURLs[ObjectIdentifier(navigation)] = url }
        emit(["type": "navigation_starting", "url": url])
    }

    func webView(_ wv: WKWebView, didCommit navigation: WKNavigation!) { updateHistory(wv) }

    /// The URL recorded when this navigation started, then forgets it.
    private func takeURL(_ navigation: WKNavigation?, _ wv: WKWebView) -> String {
        if let navigation, let url = navigationURLs.removeValue(forKey: ObjectIdentifier(navigation)) { return url }
        return wv.url?.absoluteString ?? ""
    }

    func webView(_ wv: WKWebView, didFinish navigation: WKNavigation!) {
        emit(["type": "navigation_completed", "url": takeURL(navigation, wv), "success": true, "error": NSNull()])
        updateHistory(wv)
    }

    func webView(_ wv: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(wv, navigation, error)
    }

    func webView(_ wv: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(wv, navigation, error) }

    private func failed(_ wv: WKWebView, _ navigation: WKNavigation?, _ error: Error) {
        let recorded = takeURL(navigation, wv)
        let url = (error as NSError).userInfo[NSURLErrorFailingURLStringErrorKey] as? String ?? recorded
        emit(["type": "navigation_completed", "url": url, "success": false, "error": errorCode(error)])
        updateHistory(wv)
    }

    // WKScriptMessageHandler
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        emit(["type": "message_received", "data": (message.body as? String) ?? "\(message.body)"])
    }

    // WKURLSchemeHandler: serves nwv-app://local/<path> from the local root; refuses paths outside it.
    func webView(_ wv: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        var status = 404
        var body = Data("Not Found".utf8)
        var type = "text/plain"
        if let root = localRoot?.standardizedFileURL.resolvingSymlinksInPath() {
            let rel = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
            let file = root.appendingPathComponent(rel.isEmpty ? "index.html" : rel).standardizedFileURL.resolvingSymlinksInPath()
            if file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) {
                status = 200
                body = data
                type = mime(for: file)
            }
        }
        let headers = ["Content-Type": type, "Content-Length": String(body.count), "Access-Control-Allow-Origin": "*"]
        if let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) {
            task.didReceive(response)
        }
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ wv: WKWebView, stop task: WKURLSchemeTask) {}
}

private var views: [Int32: NwvView] = [:]
private var nextHandle: Int32 = 1

private func live(_ h: Int32) -> (NwvView, WKWebView)? {
    guard let v = views[h], !v.closed, let wv = v.webView else { return nil }
    return (v, wv)
}

private func str(_ p: UnsafePointer<CChar>?) -> String { p.map { String(cString: $0) } ?? "" }

// MARK: - Platform: parent, placement, coordinates

#if os(iOS)
private func parentView(_ parent: UnsafeMutableRawPointer?) -> UIView? {
    if let parent {
        let obj = Unmanaged<AnyObject>.fromOpaque(parent).takeUnretainedValue()
        if let window = obj as? UIWindow { return window.rootViewController?.view ?? window }
        if let view = obj as? UIView { return view }
        if let vc = obj as? UIViewController { return vc.view }
        return nil
    }
    let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }
    let window = windows.first(where: { $0.isKeyWindow }) ?? windows.first
    return window?.rootViewController?.view ?? window
}

private func attach(_ wv: WKWebView, to parent: UIView) {
    wv.frame = parent.bounds
    parent.addSubview(wv)
}

private func pixelsToPoints(_ wv: WKWebView, _ parent: UIView, _ px: CGRect) -> CGRect {
    let scale = wv.window?.screen.scale ?? parent.contentScaleFactor
    return CGRect(x: px.minX / scale, y: px.minY / scale, width: px.width / scale, height: px.height / scale)
}

private func platformSetup(_ wv: WKWebView, transparent: Bool) {
    wv.scrollView.contentInsetAdjustmentBehavior = .never
    if transparent {
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
    }
}

#elseif os(macOS)
private func parentView(_ parent: UnsafeMutableRawPointer?) -> NSView? {
    if let parent {
        let obj = Unmanaged<AnyObject>.fromOpaque(parent).takeUnretainedValue()
        if let view = obj as? NSView { return view }
        if let window = obj as? NSWindow { return window.contentView }
        return nil
    }
    let app = NSApplication.shared
    let window = app.mainWindow ?? app.keyWindow
        ?? app.windows.filter { $0.isVisible }.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    return window?.contentView
}

private func attach(_ wv: WKWebView, to parent: NSView) {
    // Engines draw into a CAMetalLayer on the content view. When that view hosts the layer itself
    // (Unity), AppKit does not composite its subviews: the page never shows although every event
    // arrives. A sibling above the content view always composites, so use that for the content view.
    // Frames are still given in the content view's space.
    let isContentView = parent.window?.contentView === parent
    let host = isContentView ? (parent.superview ?? parent) : parent
    wv.frame = parent.convert(parent.bounds, to: host)
    // Keep the top edge fixed when the window resizes.
    wv.autoresizingMask = host.isFlipped ? [.maxYMargin] : [.minYMargin]
    if host === parent {
        parent.addSubview(wv)
    } else {
        host.addSubview(wv, positioned: .above, relativeTo: parent)
    }
}

private func pixelsToPoints(_ wv: WKWebView, _ parent: NSView, _ px: CGRect) -> CGRect {
    let scale = parent.window?.backingScaleFactor ?? 1
    let w = px.width / scale, h = px.height / scale, x = px.minX / scale, y = px.minY / scale
    let rect = CGRect(x: x, y: parent.isFlipped ? y : parent.bounds.height - y - h, width: w, height: h)
    return parent.convert(rect, to: wv.superview)
}

private func platformSetup(_ wv: WKWebView, transparent: Bool) {
    if transparent {
        wv.setValue(false, forKey: "drawsBackground")
        if #available(macOS 12.0, *) { wv.underPageBackgroundColor = .clear }
    }
}

#endif

private func bridgeSource() -> String {
    // spec/bridge.js, generated as BridgeJS.swift by tools/sync.mjs.
    nwvBridgeJS
}

// MARK: - C ABI

@_cdecl("nwv_create")
public func nwv_create(_ parent: UnsafeMutableRawPointer?, _ optionsJSON: UnsafePointer<CChar>?) -> Int32 {
    let h = nextHandle
    nextHandle += 1
    let view = NwvView(handle: h)
    views[h] = view
    guard Thread.isMainThread else {
        view.emit(["type": "error_occurred", "code": "invalid_state", "message": "nwv_create must be called on the main thread"])
        return h
    }
    let options = (try? JSONSerialization.jsonObject(with: Data(str(optionsJSON).utf8))) as? [String: Any] ?? [:]
    guard let host = parentView(parent) else {
        view.emit(["type": "error_occurred", "code": "creation_failed", "message": "game view not found"])
        return h
    }

    let config = WKWebViewConfiguration()
    #if os(iOS)
    config.allowsInlineMediaPlayback = true
    #endif
    let ucc = config.userContentController
    ucc.addUserScript(WKUserScript(source: platformJS + bridgeSource(), injectionTime: .atDocumentStart, forMainFrameOnly: false))
    ucc.add(view, name: "nwv")
    config.setURLSchemeHandler(view, forURLScheme: scheme)

    let wv = WKWebView(frame: host.bounds, configuration: config)
    wv.navigationDelegate = view
    if #available(iOS 16.4, macOS 13.3, *), options["devTools"] as? Bool ?? true { wv.isInspectable = true }
    platformSetup(wv, transparent: options["transparent"] as? Bool ?? false)
    attach(wv, to: host)
    view.webView = wv
    view.parent = host
    if let root = options["localRoot"] as? String { view.setRoot(root) }
    let v = ProcessInfo.processInfo.operatingSystemVersion
    #if os(iOS)
    let osName = "iOS"
    #else
    let osName = "macOS"
    #endif
    view.emit(["type": "ready", "runtime": "WKWebView \(osName) \(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"])
    return h
}

@_cdecl("nwv_destroy")
public func nwv_destroy(_ h: Int32) {
    guard let v = views[h], !v.closed else { return }
    if let wv = v.webView {
        wv.stopLoading()
        wv.navigationDelegate = nil
        wv.configuration.userContentController.removeScriptMessageHandler(forName: "nwv")
        wv.configuration.userContentController.removeAllUserScripts()
        wv.removeFromSuperview()
    }
    v.webView = nil
    v.parent = nil
    v.closed = true
    v.events.append(eventJSON(["type": "closed"]))
}

@_cdecl("nwv_load_url")
public func nwv_load_url(_ h: Int32, _ url: UnsafePointer<CChar>?) {
    guard let (v, wv) = live(h) else { return }
    let s = str(url)
    guard let u = URL(string: s) else {
        v.emit(["type": "navigation_completed", "url": s, "success": false, "error": "unknown"])
        return
    }
    wv.load(URLRequest(url: u))
}

@_cdecl("nwv_load_html")
public func nwv_load_html(_ h: Int32, _ html: UnsafePointer<CChar>?) {
    guard let (_, wv) = live(h) else { return }
    wv.loadHTMLString(str(html), baseURL: URL(string: localOrigin))
}

@_cdecl("nwv_load_local")
public func nwv_load_local(_ h: Int32, _ relativePath: UnsafePointer<CChar>?) {
    var rel = str(relativePath)
    while rel.hasPrefix("/") { rel.removeFirst() }
    (localOrigin + rel).withCString { nwv_load_url(h, $0) }
}

@_cdecl("nwv_go_back")
public func nwv_go_back(_ h: Int32) { _ = live(h)?.1.goBack() }

@_cdecl("nwv_evaluate_js")
public func nwv_evaluate_js(_ h: Int32, _ script: UnsafePointer<CChar>?, _ requestId: Int32) {
    guard let (v, wv) = live(h) else { return }
    // Serialize in the page so `result` is JSON text, as WebView2 and WebKitGTK give.
    let wrapped = "(function(){var r=(0,eval)(\(jsonString(str(script))));if(r===undefined)return 'null';"
        + "var s=JSON.stringify(r);return s===undefined?'null':s;})()"
    wv.evaluateJavaScript(wrapped) { [weak v] result, error in
        guard let v else { return }
        if let error {
            let message = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription
            v.emit(["type": "eval_result", "requestId": requestId, "success": false, "result": NSNull(),
                    "error": "script_error", "message": message])
        } else {
            v.emit(["type": "eval_result", "requestId": requestId, "success": true, "result": (result as? String) ?? "null"])
        }
    }
}

@_cdecl("nwv_post_message")
public func nwv_post_message(_ h: Int32, _ message: UnsafePointer<CChar>?) {
    live(h)?.1.evaluateJavaScript("window.__nwvDispatch&&window.__nwvDispatch(\(jsonString(str(message))))")
}

@_cdecl("nwv_set_frame")
public func nwv_set_frame(_ h: Int32, _ x: Int32, _ y: Int32, _ width: Int32, _ height: Int32) {
    guard let (v, wv) = live(h), let parent = v.parent else { return }
    let px = CGRect(x: CGFloat(x), y: CGFloat(y), width: CGFloat(max(width, 1)), height: CGFloat(max(height, 1)))
    wv.frame = pixelsToPoints(wv, parent, px)
}

@_cdecl("nwv_set_visible")
public func nwv_set_visible(_ h: Int32, _ visible: Int32) { live(h)?.1.isHidden = visible == 0 }

@_cdecl("nwv_poll_event")
public func nwv_poll_event(_ h: Int32, _ buffer: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard let v = views[h], let event = v.events.first else { return 0 }
    let bytes = Array(event.utf8)
    let len = Int32(bytes.count)
    guard let buffer, capacity >= len else { return -len }
    bytes.withUnsafeBufferPointer { src in
        buffer.withMemoryRebound(to: UInt8.self, capacity: bytes.count) { $0.update(from: src.baseAddress!, count: bytes.count) }
    }
    v.events.removeFirst()
    return len
}
