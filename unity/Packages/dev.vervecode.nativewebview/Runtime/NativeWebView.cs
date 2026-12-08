// Unity adapter, contract v1 (spec/contract.md): calls the 11 C functions of nwv.h with
// P/Invoke and turns the polled event JSON into IWebView events. One class serves every
// platform; only the library name and the parent window differ.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using UnityEngine;

namespace NativeWebView
{
    public static class WebViewFactory
    {
        /// <summary>Folder that LoadLocal reads from: StreamingAssets (the APK's assets on Android).</summary>
        public static string LocalRoot => Application.streamingAssetsPath;

        public static IWebView Create(WebViewOptions options = null)
        {
            options ??= new WebViewOptions();
#if !UNITY_EDITOR && (UNITY_STANDALONE_WIN || UNITY_STANDALONE_OSX || UNITY_STANDALONE_LINUX || UNITY_IOS || UNITY_ANDROID)
            return new CAbiWebView(options);
#else
            return new PlaceholderWebView();
#endif
        }
    }

    /// <summary>Hidden object that polls every web view once per frame on the main thread.</summary>
    [AddComponentMenu("")]
    internal sealed class NwvRunner : MonoBehaviour
    {
        static NwvRunner s_instance;
        static readonly List<Action> s_tick = new List<Action>();

        internal static void Add(Action tick)
        {
            if (s_instance == null)
            {
                var go = new GameObject("NativeWebView Runner") { hideFlags = HideFlags.HideAndDontSave };
                DontDestroyOnLoad(go);
                s_instance = go.AddComponent<NwvRunner>();
            }
            s_tick.Add(tick);
        }

        internal static void Remove(Action tick) => s_tick.Remove(tick);

        // Copy: a callback may create or dispose web views.
        void Update() { foreach (var t in s_tick.ToArray()) t(); }
    }

#if !UNITY_EDITOR && (UNITY_STANDALONE_WIN || UNITY_STANDALONE_OSX || UNITY_STANDALONE_LINUX || UNITY_IOS || UNITY_ANDROID)
    internal sealed class CAbiWebView : IWebView
    {
#if UNITY_IOS
        const string Lib = "__Internal"; // iOS links the core statically
#else
        const string Lib = "NativeWebView";
#endif
        const UnmanagedType Utf8 = UnmanagedType.LPUTF8Str;

        [DllImport(Lib)] static extern int nwv_create(IntPtr parent, [MarshalAs(Utf8)] string optionsJson);
        [DllImport(Lib)] static extern void nwv_destroy(int h);
        [DllImport(Lib)] static extern void nwv_load_url(int h, [MarshalAs(Utf8)] string url);
        [DllImport(Lib)] static extern void nwv_load_html(int h, [MarshalAs(Utf8)] string html);
        [DllImport(Lib)] static extern void nwv_load_local(int h, [MarshalAs(Utf8)] string relativePath);
        [DllImport(Lib)] static extern void nwv_go_back(int h);
        [DllImport(Lib)] static extern void nwv_evaluate_js(int h, [MarshalAs(Utf8)] string script, int requestId);
        [DllImport(Lib)] static extern void nwv_post_message(int h, [MarshalAs(Utf8)] string message);
        [DllImport(Lib)] static extern void nwv_set_frame(int h, int x, int y, int width, int height);
        [DllImport(Lib)] static extern void nwv_set_visible(int h, int visible);
        [DllImport(Lib)] static extern int nwv_poll_event(int h, byte[] buffer, int capacity);

        [Serializable]
        class Options { public bool transparent; public bool devTools; public string localRoot; }

        // Every event field of contract §5; JsonUtility leaves missing ones at their defaults.
        [Serializable]
        class Event
        {
            public string type, runtime, url, error, data, result, code, message;
            public bool success, canGoBack;
            public int requestId;
        }

        readonly Dictionary<int, TaskCompletionSource<string>> _pending = new Dictionary<int, TaskCompletionSource<string>>();
        readonly Action _tick;
        readonly int _handle;
        byte[] _buffer = new byte[4096];
        int _nextRequestId = 1;
        bool _visible = true, _closed;
#if UNITY_ANDROID
        readonly AndroidJavaObject _activity; // keeps the JNI reference to the parent alive
#endif

        public CAbiWebView(WebViewOptions o)
        {
            string json = JsonUtility.ToJson(new Options { transparent = o.Transparent, devTools = o.DevTools, localRoot = WebViewFactory.LocalRoot });
#if UNITY_ANDROID
            // Android needs the Activity as parent.
            using (var player = new AndroidJavaClass("com.unity3d.player.UnityPlayer"))
                _activity = player.GetStatic<AndroidJavaObject>("currentActivity");
            _handle = nwv_create(_activity.GetRawObject(), json);
#else
            // NULL parent: the core finds the game window itself (contract §4).
            _handle = nwv_create(IntPtr.Zero, json);
#endif
            _tick = Poll;
            NwvRunner.Add(_tick);
        }

        public bool CanGoBack { get; private set; }

        public bool Visible
        {
            get => _visible;
            set { _visible = value; nwv_set_visible(_handle, value ? 1 : 0); }
        }

        public void LoadUrl(string url) => nwv_load_url(_handle, url);
        public void LoadHtml(string html) => nwv_load_html(_handle, html);
        public void LoadLocal(string relativePath) => nwv_load_local(_handle, relativePath);
        public void GoBack() => nwv_go_back(_handle);
        public void PostMessage(string message) => nwv_post_message(_handle, message);
        public void SetFrame(PixelRect r) => nwv_set_frame(_handle, r.X, r.Y, r.Width, r.Height);

        public Task<string> EvaluateJavaScriptAsync(string script)
        {
            var tcs = new TaskCompletionSource<string>();
            if (_closed)
            {
                tcs.SetException(new JavaScriptException("invalid_state", "web view is closed"));
                return tcs.Task;
            }
            int id = _nextRequestId++;
            _pending[id] = tcs;
            nwv_evaluate_js(_handle, script, id);
            return tcs.Task;
        }

        public void Dispose()
        {
            if (_closed) return;
            nwv_destroy(_handle);
            Poll(); // delivers "closed" right away
        }

        public event Action<string> Ready;
        public event Action<string> NavigationStarting;
        public event Action<NavigationInfo> NavigationCompleted;
        public event Action<string> MessageReceived;
        public event Action<WebViewError> ErrorOccurred;
        public event Action Closed;

        void Poll()
        {
            while (!_closed)
            {
                int n = nwv_poll_event(_handle, _buffer, _buffer.Length);
                if (n == 0) return;
                if (n < 0)
                {
                    _buffer = new byte[-n * 2];
                    n = nwv_poll_event(_handle, _buffer, _buffer.Length);
                }
                Handle(JsonUtility.FromJson<Event>(Encoding.UTF8.GetString(_buffer, 0, n)));
            }
        }

        void Handle(Event e)
        {
            switch (e.type)
            {
                case "ready": Ready?.Invoke(e.runtime); break;
                case "navigation_starting": NavigationStarting?.Invoke(e.url); break;
                case "navigation_completed":
                    NavigationCompleted?.Invoke(new NavigationInfo(e.url, e.success, string.IsNullOrEmpty(e.error) ? null : e.error));
                    break;
                case "history_changed": CanGoBack = e.canGoBack; break;
                case "message_received": MessageReceived?.Invoke(e.data); break;
                case "eval_result":
                    if (_pending.Remove(e.requestId, out var tcs))
                    {
                        if (e.success) tcs.SetResult(e.result);
                        else tcs.SetException(new JavaScriptException(e.error, e.message ?? ""));
                    }
                    break;
                case "error_occurred": ErrorOccurred?.Invoke(new WebViewError(e.code, e.message)); break;
                case "closed":
                    _closed = true;
                    foreach (var p in _pending.Values)
                        p.TrySetException(new JavaScriptException("invalid_state", "web view was closed"));
                    _pending.Clear();
                    NwvRunner.Remove(_tick);
                    Closed?.Invoke();
                    break;
            }
        }
    }
#endif
}
