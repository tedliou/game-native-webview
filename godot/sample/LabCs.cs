using System;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using NativeWebView;
using NativeWebView.Conformance;

/// <summary>Runs the shared C# conformance scenario (same file as Unity) inside Godot.</summary>
public partial class LabCs : Node
{
    IWebView _hold;

    public override async void _Ready()
    {
        string[] args = HasMeta("nwv_args")
            ? GetMeta("nwv_args").AsStringArray()
            : OS.GetCmdlineArgs().Concat(OS.GetCmdlineUserArgs()).ToArray();
        Vector2I size = DisplayServer.WindowGetSize();
        if (args.Contains("--nwv-hold"))
        {
            // T16 and the article screenshots: the page in the middle, the game around it (main.gd draws it).
            _hold = WebViewFactory.Create();
            _hold.SetFrame(new PixelRect(Mathf.RoundToInt(size.X * 0.18f), Mathf.RoundToInt(size.Y * 0.15f),
                                         Mathf.RoundToInt(size.X * 0.64f), Mathf.RoundToInt(size.Y * 0.70f)));
            _hold.LoadLocal("nwv-test/index.html");
            return;
        }

        var runner = new ConformanceRunner(
            o => WebViewFactory.Create(o),
            NextFrame,
            s => GD.Print(s),
            new PixelRect(0, 0, size.X, size.Y)) { FileProbeUrl = FileProbeUrl() };
        await runner.RunAsync();

        const string resultPath = "user://nwv-result.json";
        string engine = $"godot {Engine.GetVersionInfo()["string"]} (C#)";
        using (var f = FileAccess.Open(resultPath, FileAccess.ModeFlags.Write))
            f.StoreString(runner.ToJson(engine, OS.GetName().ToLowerInvariant(), $"{OS.GetName()} {OS.GetVersion()}",
                OS.HasFeature("mobile") ? OS.GetModelName() : "", BuildType()));
        GD.Print($"[nwv] {runner.Passed}/15 passed, result: {ProjectSettings.GlobalizePath(resultPath)}");
        GetTree().Quit();
    }

    static string BuildType() => OS.HasFeature("editor") ? "editor" : OS.IsDebugBuild() ? "debug" : "release";

    // spec/test-page/file-probe.html as a plain file:// URL in the folder LoadLocal reads from.
    static string FileProbeUrl()
    {
        string root = ProjectSettings.GlobalizePath(OS.HasFeature("editor") ? "res://" : "user://nwv-local");
        string path = root.PathJoin("nwv-test/file-probe.html").Replace('\\', '/').Replace(" ", "%20");
        return (path.StartsWith('/') ? "file://" : "file:///") + path;
    }

    async Task NextFrame() => await ToSignal(GetTree(), SceneTree.SignalName.ProcessFrame);
}
