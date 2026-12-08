// Conformance scenario v1 (spec/conformance.md), shared by Unity and Godot C#.
// Engine specifics come in through the constructor: frame awaiter, clock, logger.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Threading.Tasks;

namespace NativeWebView.Conformance
{
    public sealed class StepResult
    {
        public string Id; public bool Pass; public long Ms; public string Detail = "";
    }

    public sealed class ConformanceRunner
    {
        readonly Func<WebViewOptions, IWebView> _create;
        readonly Func<Task> _nextFrame;
        readonly Action<string> _log;
        readonly PixelRect _initialFrame;
        readonly List<string> _messages = new List<string>();
        readonly List<NavigationInfo> _completed = new List<NavigationInfo>();
        readonly List<StepResult> _results = new List<StepResult>();
        IWebView _web;
        bool _ready, _closed;
        string _runtime;
        WebViewError? _error;

        public ConformanceRunner(Func<WebViewOptions, IWebView> create, Func<Task> nextFrame,
                                 Action<string> log, PixelRect initialFrame)
        {
            _create = create; _nextFrame = nextFrame; _log = log; _initialFrame = initialFrame;
        }

        public IReadOnlyList<StepResult> Results => _results;
        /// <summary>System web view name and version from the ready event.</summary>
        public string Runtime => _runtime;
        public int Passed { get { int n = 0; foreach (var r in _results) if (r.Pass) n++; return n; } }

        async Task<bool> WaitUntil(Func<bool> condition, double timeoutSeconds)
        {
            var sw = Stopwatch.StartNew();
            while (!condition())
            {
                if (sw.Elapsed.TotalSeconds > timeoutSeconds) return false;
                await _nextFrame();
            }
            return true;
        }

        async Task Step(string id, Func<Task<string>> body)
        {
            var sw = Stopwatch.StartNew();
            var r = new StepResult { Id = id };
            try
            {
                string failure = await body();
                r.Pass = failure == null;
                r.Detail = failure ?? "";
            }
            catch (Exception e)
            {
                r.Pass = false;
                r.Detail = e.GetType().Name + ": " + e.Message;
            }
            r.Ms = sw.ElapsedMilliseconds;
            _results.Add(r);
            _log($"[nwv] {id} {(r.Pass ? "PASS" : "FAIL")} {r.Ms}ms {r.Detail}");
        }

        async Task<string> WaitMessage(string expected, double timeout)
        {
            bool ok = await WaitUntil(() => _messages.Contains(expected), timeout);
            return ok ? null : $"no '{expected}', got [{string.Join(", ", _messages)}]";
        }

        async Task<string> Eval(string script, double timeout)
        {
            var task = _web.EvaluateJavaScriptAsync(script);
            if (!await WaitUntil(() => task.IsCompleted, timeout)) throw new TimeoutException("eval timeout");
            return await task;
        }

        public async Task RunAsync()
        {
            await Step("T01", async () =>
            {
                _web = _create(new WebViewOptions());
                _web.Ready += r => { _ready = true; _runtime = r; };
                _web.MessageReceived += m => _messages.Add(m);
                _web.NavigationCompleted += n => _completed.Add(n);
                _web.ErrorOccurred += e => _error = e;
                _web.Closed += () => _closed = true;
                _web.SetFrame(_initialFrame);
                bool ok = await WaitUntil(() => _ready || _error.HasValue, 15);
                if (_error.HasValue) return $"error {_error.Value.Code}: {_error.Value.Message}";
                if (!ok) return "no ready";
                return string.IsNullOrEmpty(_runtime) ? "empty runtime" : null;
            });
            if (!_ready) return;

            await Step("T02", async () =>
            {
                string started = null;
                _web.NavigationStarting += u => started ??= u;
                _web.LoadLocal("nwv-test/index.html");
                bool ok = await WaitUntil(() => _completed.Count > 0, 10);
                if (!ok) return "no navigation_completed";
                if (started == null) return "no navigation_starting";
                return _completed[0].Success ? null : "failed: " + _completed[0].Error;
            });
            await Step("T03", () => WaitMessage("hello:index", 10));
            await Step("T04", () => WaitMessage("fetch:local-ok", 10));
            await Step("T05", async () =>
            {
                _web.PostMessage("ping:42");
                return await WaitMessage("pong:42", 5);
            });
            await Step("T06", async () =>
            {
                string r = await Eval("1+2", 5);
                return r == "3" ? null : "result " + r;
            });
            await Step("T07", async () =>
            {
                string r = await Eval("document.title", 5);
                return r == "\"NWV Test\"" ? null : "result " + r;
            });
            await Step("T08", async () =>
            {
                try { await Eval("throw new Error('x')", 5); return "no exception"; }
                catch (JavaScriptException e) { return e.Code == "script_error" ? null : "code " + e.Code; }
            });
            await Step("T09", async () =>
            {
                _web.SetFrame(new PixelRect(100, 80, 640, 360));
                string last = "";
                await WaitUntil(() => false, 0.3); // let the resize land
                for (int i = 0; i < 20; i++)
                {
                    last = await Eval("window.innerWidth*window.devicePixelRatio", 5);
                    if (double.TryParse(last, NumberStyles.Float, CultureInfo.InvariantCulture, out double w)
                        && Math.Abs(w - 640) <= 2) return null;
                    await WaitUntil(() => false, 0.1);
                }
                return "physical width " + last;
            });
            await Step("T10", async () =>
            {
                _web.Visible = false;
                string r = await Eval("1+2", 5);
                _web.Visible = true;
                return r == "3" ? null : "result " + r;
            });
            await Step("T11", async () =>
            {
                _web.LoadLocal("nwv-test/page2.html");
                string m = await WaitMessage("hello:page2", 10);
                if (m != null) return m;
                return await WaitUntil(() => _web.CanGoBack, 5) ? null : "CanGoBack false";
            });
            await Step("T12", async () =>
            {
                _messages.Remove("hello:index");
                _web.GoBack();
                return await WaitMessage("hello:index", 10);
            });
            await Step("T13", async () =>
            {
                _web.LoadHtml("<html><body><script>nativeBridge.postMessage('hello:html')</script></body></html>");
                return await WaitMessage("hello:html", 10);
            });
            await Step("T14", async () =>
            {
                _completed.Clear();
                _web.LoadUrl("https://nonexistent.invalid/");
                // Only a failed completion counts: the previous page (T13) may still report its own
                // completion after this load has started.
                bool ok = await WaitUntil(() => _completed.Exists(n => !n.Success), 20);
                if (!ok)
                {
                    bool succeeded = _completed.Exists(n => n.Url != null && n.Url.Contains("nonexistent"));
                    return succeeded ? "navigation succeeded" : "no failed navigation_completed";
                }
                var n = _completed.Find(x => !x.Success);
                return n.Error == "name_not_resolved" ? null : "error " + n.Error;
            });
            if (FileProbeUrl != null) await RunFileProbe();
            await Step("T15", async () =>
            {
                _web.Dispose();
                return await WaitUntil(() => _closed, 5) ? null : "no closed";
            });
        }

        /// <summary>file:// URL of spec/test-page/file-probe.html in the local folder; null skips the probe.</summary>
        public string FileProbeUrl { get; set; }
        string _probeNavigation = "", _probeResult = "";

        // Not a pass/fail step: records what each platform does with a plain file:// page, for the
        // articles' "why not file://" section (spec/conformance.md).
        async Task RunFileProbe()
        {
            _completed.Clear();
            _web.LoadUrl(FileProbeUrl);
            if (await WaitUntil(() => _completed.Count > 0, 8))
                _probeNavigation = _completed[0].Success ? "ok" : "failed: " + _completed[0].Error;
            else
                _probeNavigation = "no navigation_completed";
            await WaitUntil(() => false, 2); // let fetch settle
            try { _probeResult = await Eval("JSON.stringify(window.__probe || null)", 5); }
            catch (Exception e) { _probeResult = e.GetType().Name + ": " + e.Message; }
            _log($"[nwv] file probe {_probeNavigation} {_probeResult}");
        }

        /// <param name="os">Operating system name and version, as the engine reports it.</param>
        /// <param name="device">Device model; empty on desktops where the engine has none.</param>
        /// <param name="build">editor, debug or release.</param>
        public string ToJson(string engine, string platform, string os = "", string device = "", string build = "")
        {
            var sb = new StringBuilder();
            sb.Append("{\n  \"engine\": ").Append(Q(engine))
              .Append(",\n  \"platform\": ").Append(Q(platform))
              .Append(",\n  \"os\": ").Append(Q(os))
              .Append(",\n  \"device\": ").Append(Q(device))
              .Append(",\n  \"build\": ").Append(Q(build))
              .Append(",\n  \"runtime\": ").Append(Q(_runtime));
            if (FileProbeUrl != null)
                sb.Append(",\n  \"fileProbe\": { \"url\": ").Append(Q(FileProbeUrl))
                  .Append(", \"navigation\": ").Append(Q(_probeNavigation))
                  .Append(", \"page\": ").Append(Q(_probeResult)).Append(" }");
            sb.Append(",\n  \"steps\": [\n");
            for (int i = 0; i < _results.Count; i++)
            {
                var r = _results[i];
                sb.Append("    { \"id\": ").Append(Q(r.Id)).Append(", \"pass\": ").Append(r.Pass ? "true" : "false")
                  .Append(", \"ms\": ").Append(r.Ms).Append(", \"detail\": ").Append(Q(r.Detail)).Append(" }")
                  .Append(i + 1 < _results.Count ? ",\n" : "\n");
            }
            sb.Append("  ],\n  \"passed\": ").Append(Passed).Append(",\n  \"total\": 15\n}\n");
            return sb.ToString();
        }

        static string Q(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s ?? "")
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }
    }
}
