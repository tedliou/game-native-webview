// Test entry point (spec/conformance.md): runs T01-T15 and writes nwv-result.json,
// or with --nwv-hold leaves one web view on screen for the T16 screenshot.
using System;
using System.IO;
using System.Linq;
using NativeWebView;
using NativeWebView.Conformance;
using UnityEngine;

public sealed class NwvConformanceBehaviour : MonoBehaviour
{
    bool _hold, _backNav;
    IWebView _web;

    static string PlatformName() => Application.platform switch
    {
        RuntimePlatform.Android => "android",
        RuntimePlatform.LinuxPlayer => "linux",
        RuntimePlatform.OSXPlayer => "macos",
        RuntimePlatform.IPhonePlayer => "ios",
        _ => "windows",
    };

    // <persistentDataPath>/nwv-args.txt, one argument per line, works on every platform;
    // desktop players also accept the same arguments on the command line.
    static string[] Args()
    {
        string file = Path.Combine(Application.persistentDataPath, "nwv-args.txt");
        var fromFile = File.Exists(file)
            ? File.ReadAllLines(file).Select(l => l.Trim()).Where(l => l.Length > 0)
            : Enumerable.Empty<string>();
        return Environment.GetCommandLineArgs().Concat(fromFile).ToArray();
    }

    // spec/test-page/file-probe.html as a plain file:// URL. On Android StreamingAssets is inside the APK,
    // which Android WebView names file:///android_asset/.
    static string FileProbeUrl() => Application.platform == RuntimePlatform.Android
        ? "file:///android_asset/nwv-test/file-probe.html"
        : new Uri(Path.Combine(Application.streamingAssetsPath, "nwv-test", "file-probe.html")).AbsoluteUri;

    async void Start()
    {
        if (Args().Contains("--nwv-hold"))
        {
            // T16 and the article screenshots: the page in the middle, the game around it.
            _hold = true;
            int w = Screen.width, h = Screen.height;
            var web = WebViewFactory.Create();
            web.SetFrame(new PixelRect(Mathf.RoundToInt(w * 0.18f), Mathf.RoundToInt(h * 0.15f),
                                       Mathf.RoundToInt(w * 0.64f), Mathf.RoundToInt(h * 0.70f)));
            // --nwv-hold-page=nwv-test/input.html: the manual Android back key and soft keyboard check.
            string page = Args().FirstOrDefault(a => a.StartsWith("--nwv-hold-page="))?.Substring(16) ?? "nwv-test/index.html";
            web.MessageReceived += m => Debug.Log($"[nwv] message {m}");
            web.LoadLocal(page);
            _web = web;
            _backNav = Args().Contains("--nwv-back-nav");
            return;
        }

        var runner = new ConformanceRunner(
            o => WebViewFactory.Create(o),
            async () => await Awaitable.NextFrameAsync(),
            Debug.Log,
            new PixelRect(0, 0, Screen.width, Screen.height)) { FileProbeUrl = FileProbeUrl() };
        await runner.RunAsync();

        string resultPath = Path.Combine(Application.persistentDataPath, "nwv-result.json");
        bool desktop = Application.platform is not (RuntimePlatform.Android or RuntimePlatform.IPhonePlayer);
        File.WriteAllText(resultPath, runner.ToJson($"unity {Application.unityVersion}", PlatformName(),
            SystemInfo.operatingSystem, desktop ? "" : SystemInfo.deviceModel, Debug.isDebugBuild ? "debug" : "release"));
        Debug.Log($"[nwv] {runner.Passed}/15 passed, result: {resultPath}");
        Application.Quit();
    }

    // The Android back key arrives as Escape. Logged so the manual check can see whether the game gets it.
    void Update()
    {
        if (!_hold || !Input.GetKeyDown(KeyCode.Escape)) return;
        Debug.Log("[nwv] back key");
        // --nwv-back-nav: the handling the Android article recommends, back in the page first.
        if (_backNav && _web.CanGoBack) { _web.GoBack(); Debug.Log("[nwv] go back"); }
    }

    // A stand-in game scene behind the web view: a tiled floor and the engine's name, the same in the Godot sample.
    void OnGUI()
    {
        if (!_hold) return;
        int w = Screen.width, h = Screen.height, tile = Mathf.Max(32, h / 9);
        var dark = new Color32(74, 45, 117, 255);
        for (int y = 0; y < h; y += tile)
            for (int x = (y / tile % 2) * tile; x < w; x += tile * 2)
            {
                GUI.color = dark;
                GUI.DrawTexture(new Rect(x, y, tile, tile), Texture2D.whiteTexture);
            }
        GUI.color = Color.white;
        var style = new GUIStyle(GUI.skin.label) { fontSize = Mathf.RoundToInt(h * 0.06f), fontStyle = FontStyle.Bold };
        style.normal.textColor = Color.white;
        GUI.Label(new Rect(w * 0.18f, h * 0.03f, w * 0.64f, h * 0.10f), "NwvLab · Unity", style);
    }
}
