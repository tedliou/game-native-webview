// Godot C# adapter: wraps the NativeWebView GDExtension object behind IWebView,
// so C# game code is the same as in Unity.
using System;
using System.Threading.Tasks;
using Godot;

namespace NativeWebView
{
    public static class WebViewFactory
    {
        public static IWebView Create(WebViewOptions options = null) => new GodotWebView(options ?? new WebViewOptions());
    }

    internal sealed class GodotWebView : IWebView
    {
        readonly GodotObject _obj;

        public GodotWebView(WebViewOptions o)
        {
            var d = new Godot.Collections.Dictionary { { "transparent", o.Transparent }, { "devTools", o.DevTools } };
            _obj = ClassDB.ClassCallStatic("NativeWebView", "create", d).AsGodotObject();

            _obj.Connect("ready", Callable.From<string>(r => Ready?.Invoke(r)));
            _obj.Connect("navigation_starting", Callable.From<string>(u => NavigationStarting?.Invoke(u)));
            _obj.Connect("navigation_completed", Callable.From<string, bool, string>((u, ok, err) =>
                NavigationCompleted?.Invoke(new NavigationInfo(u, ok, string.IsNullOrEmpty(err) ? null : err))));
            _obj.Connect("message_received", Callable.From<string>(m => MessageReceived?.Invoke(m)));
            _obj.Connect("error_occurred", Callable.From<string, string>((c, m) => ErrorOccurred?.Invoke(new WebViewError(c, m))));
            _obj.Connect("closed", Callable.From(() => Closed?.Invoke()));
        }

        public bool CanGoBack => _obj.Call("can_go_back").AsBool();

        public bool Visible
        {
            get => _obj.Call("is_visible").AsBool();
            set => _obj.Call("set_visible", value);
        }

        public void LoadUrl(string url) => _obj.Call("load_url", url);
        public void LoadHtml(string html) => _obj.Call("load_html", html);
        public void LoadLocal(string relativePath) => _obj.Call("load_local", relativePath);
        public void GoBack() => _obj.Call("go_back");
        public void PostMessage(string message) => _obj.Call("post_message", message);
        public void SetFrame(PixelRect r) => _obj.Call("set_frame", new Rect2I(r.X, r.Y, r.Width, r.Height));
        public void Dispose() => _obj.Call("close");

        public Task<string> EvaluateJavaScriptAsync(string script)
        {
            var tcs = new TaskCompletionSource<string>();
            var r = _obj.Call("evaluate_javascript", script).AsGodotObject();
            void Complete()
            {
                if (r.Get("success").AsBool()) tcs.TrySetResult(r.Get("result").AsString());
                else tcs.TrySetException(new JavaScriptException(r.Get("error").AsString(), ""));
            }
            if (r.Get("done").AsBool()) Complete();
            else r.Connect("completed", Callable.From(Complete), (uint)GodotObject.ConnectFlags.OneShot);
            return tcs.Task;
        }

        public event Action<string> Ready;
        public event Action<string> NavigationStarting;
        public event Action<NavigationInfo> NavigationCompleted;
        public event Action<string> MessageReceived;
        public event Action<WebViewError> ErrorOccurred;
        public event Action Closed;
    }
}
