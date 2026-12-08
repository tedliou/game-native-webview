// NativeWebView bridge shim v1. Injected before any page script runs.
// Each platform sets window.__nwvPlatformPost (web -> engine) before this
// script, and calls window.__nwvDispatch(string) for engine -> web.
(function () {
  if (window.nativeBridge) return;
  var listeners = [];
  var bridge = {
    onmessage: null,
    postMessage: function (message) {
      window.__nwvPlatformPost(String(message));
    },
    addEventListener: function (type, fn) {
      if (type === "message" && typeof fn === "function") listeners.push(fn);
    },
    removeEventListener: function (type, fn) {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    }
  };
  window.__nwvDispatch = function (data) {
    var ev = { data: String(data) };
    if (typeof bridge.onmessage === "function") bridge.onmessage(ev);
    for (var i = 0; i < listeners.length; i++) listeners[i](ev);
  };
  Object.defineProperty(window, "nativeBridge", { value: bridge, writable: false });
})();
