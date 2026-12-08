// Used in the Unity Editor and on platforms without a native core: the overlay only runs
// in built players. Reports not_supported on the next frame, then does nothing.
using System;
using System.Threading.Tasks;

namespace NativeWebView
{
    internal sealed class PlaceholderWebView : IWebView
    {
        readonly Action _tick;

        public PlaceholderWebView()
        {
            _tick = () =>
            {
                NwvRunner.Remove(_tick);
                ErrorOccurred?.Invoke(new WebViewError("not_supported",
                    "Native WebView runs only in built players; the Editor shows nothing."));
            };
            NwvRunner.Add(_tick);
        }

        public bool CanGoBack => false;
        public bool Visible { get; set; } = true;

        public void LoadUrl(string url) { }
        public void LoadHtml(string html) { }
        public void LoadLocal(string relativePath) { }
        public void GoBack() { }
        public void PostMessage(string message) { }
        public void SetFrame(PixelRect rect) { }

        public Task<string> EvaluateJavaScriptAsync(string script) =>
            Task.FromException<string>(new JavaScriptException("not_supported", "placeholder"));

        public void Dispose()
        {
            NwvRunner.Remove(_tick);
            Closed?.Invoke();
        }

#pragma warning disable 67
        public event Action<string> Ready;
        public event Action<string> NavigationStarting;
        public event Action<NavigationInfo> NavigationCompleted;
        public event Action<string> MessageReceived;
#pragma warning restore 67
        public event Action<WebViewError> ErrorOccurred;
        public event Action Closed;
    }
}
