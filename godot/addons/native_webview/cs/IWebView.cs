// NativeWebView public C# API, contract v1 (spec/contract.md).
// The same file is copied into the Unity package and the Godot addon by tools/sync.mjs,
// so it must not reference UnityEngine or Godot types.
using System;
using System.Threading.Tasks;

namespace NativeWebView
{
    /// <summary>Rectangle in physical pixels of the game window's client area, origin at top-left.</summary>
    public readonly struct PixelRect
    {
        public readonly int X, Y, Width, Height;
        public PixelRect(int x, int y, int width, int height) { X = x; Y = y; Width = width; Height = height; }
        public override string ToString() => $"({X}, {Y}, {Width}x{Height})";
    }

    public sealed class WebViewOptions
    {
        /// <summary>Transparent page background, so the game shows through.</summary>
        public bool Transparent { get; set; }
        /// <summary>Allow developer tools (F12 on Windows, Safari Web Inspector, Chrome remote debugging).</summary>
        public bool DevTools { get; set; } = true;
    }

    public readonly struct NavigationInfo
    {
        public readonly string Url;
        public readonly bool Success;
        /// <summary>Contract error code when Success is false, otherwise null.</summary>
        public readonly string Error;
        public NavigationInfo(string url, bool success, string error) { Url = url; Success = success; Error = error; }
    }

    public readonly struct WebViewError
    {
        public readonly string Code;
        public readonly string Message;
        public WebViewError(string code, string message) { Code = code; Message = message; }
    }

    public sealed class JavaScriptException : Exception
    {
        public string Code { get; }
        public JavaScriptException(string code, string message) : base(message) { Code = code; }
    }

    public interface IWebView : IDisposable
    {
        bool CanGoBack { get; }
        /// <summary>Hidden web views keep running JavaScript.</summary>
        bool Visible { get; set; }

        void LoadUrl(string url);
        void LoadHtml(string html);
        /// <summary>Opens a file under the engine's local web folder (StreamingAssets or res://), e.g. "ui/index.html".</summary>
        void LoadLocal(string relativePath);
        void GoBack();

        /// <summary>Returns the JSON text of the script's value, e.g. 3, "title" or null.</summary>
        Task<string> EvaluateJavaScriptAsync(string script);
        void PostMessage(string message);
        void SetFrame(PixelRect rect);

        /// <summary>Creation finished. The argument names the system web view and its version.</summary>
        event Action<string> Ready;
        event Action<string> NavigationStarting;
        event Action<NavigationInfo> NavigationCompleted;
        event Action<string> MessageReceived;
        event Action<WebViewError> ErrorOccurred;
        event Action Closed;
    }
}
