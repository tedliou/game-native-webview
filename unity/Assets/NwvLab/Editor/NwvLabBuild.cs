using System;
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;

public static class NwvLabBuild
{
    const string ScenePath = "Assets/NwvLab/NwvLab.unity";

    [MenuItem("NwvLab/Build Windows")]
    public static void BuildWindows() => Build(BuildTarget.StandaloneWindows64, "windows/NwvLab.exe");

    [MenuItem("NwvLab/Build Linux")]
    public static void BuildLinux() => Build(BuildTarget.StandaloneLinux64, "linux/NwvLab.x86_64");

    [MenuItem("NwvLab/Build macOS")]
    public static void BuildMacOS()
    {
        // Standalone settings are shared with Windows and Linux, so put them back after the build.
        var standalone = UnityEditor.Build.NamedBuildTarget.Standalone;
        string oldId = PlayerSettings.GetApplicationIdentifier(standalone);
        var oldBackend = PlayerSettings.GetScriptingBackend(standalone);
        try
        {
            PlayerSettings.SetApplicationIdentifier(standalone, "dev.vervecode.nwvlab");
            PlayerSettings.SetScriptingBackend(standalone, ScriptingImplementation.IL2CPP);
            Build(BuildTarget.StandaloneOSX, "macos/NwvLab.app", exitWhenDone: false);
        }
        finally
        {
            PlayerSettings.SetApplicationIdentifier(standalone, oldId);
            PlayerSettings.SetScriptingBackend(standalone, oldBackend);
            AssetDatabase.SaveAssets();
        }
        ExitIfBatch();
    }

    [MenuItem("NwvLab/Build iOS Simulator")]
    public static void BuildIOSSimulator()
    {
        // The SDK choice is project-wide; put it back so a device build is not silently a simulator build.
        var ios = UnityEditor.Build.NamedBuildTarget.iOS;
        var oldSdk = PlayerSettings.iOS.sdkVersion;
        try
        {
            PlayerSettings.SetApplicationIdentifier(ios, "dev.vervecode.nwvlab");
            PlayerSettings.iOS.sdkVersion = iOSSdkVersion.SimulatorSDK;
            Build(BuildTarget.iOS, "ios-sim/NwvLab", exitWhenDone: false);
        }
        finally
        {
            PlayerSettings.iOS.sdkVersion = oldSdk;
            AssetDatabase.SaveAssets();
        }
        ExitIfBatch();
    }

    // Device build; NWV_IOS_BUNDLE_ID = a bundle id nobody registered yet. Signing (team, automatic style)
    // is passed to xcodebuild instead: Unity did not persist restoring appleDeveloperTeamID / automatic signing.
    [MenuItem("NwvLab/Build iOS Device")]
    public static void BuildIOSDevice()
    {
        var ios = UnityEditor.Build.NamedBuildTarget.iOS;
        string oldId = PlayerSettings.GetApplicationIdentifier(ios);
        var oldSdk = PlayerSettings.iOS.sdkVersion;
        try
        {
            PlayerSettings.SetApplicationIdentifier(ios,
                Environment.GetEnvironmentVariable("NWV_IOS_BUNDLE_ID") ?? "dev.vervecode.nwvlab");
            PlayerSettings.iOS.sdkVersion = iOSSdkVersion.DeviceSDK;
            Build(BuildTarget.iOS, "ios-device/NwvLab", exitWhenDone: false);
        }
        finally
        {
            PlayerSettings.SetApplicationIdentifier(ios, oldId);
            PlayerSettings.iOS.sdkVersion = oldSdk;
            AssetDatabase.SaveAssets();
        }
        ExitIfBatch();
    }

    [MenuItem("NwvLab/Build Android")]
    public static void BuildAndroid()
    {
        var android = UnityEditor.Build.NamedBuildTarget.Android;
        PlayerSettings.SetApplicationIdentifier(android, "dev.vervecode.nwvlab");
        PlayerSettings.SetScriptingBackend(android, ScriptingImplementation.IL2CPP);
        PlayerSettings.Android.targetArchitectures = AndroidArchitecture.ARM64; // Unity 7 removed x86_64
        Build(BuildTarget.Android, "android/NwvLab.apk");
    }

    static bool _succeeded;

    static void ExitIfBatch()
    {
        if (Application.isBatchMode)
            EditorApplication.Exit(_succeeded ? 0 : 1);
    }

    const string UrpAssetPath = "Assets/NwvLab/Rendering/NwvLabUrp.asset";
    const string UrpRendererPath = "Assets/NwvLab/Rendering/NwvLabUrpRenderer.asset";

    // Unity 7 no longer renders with the Built-In Render Pipeline: without a pipeline asset the
    // camera draws nothing and the game area stays black behind the web view.
    static void EnsureRenderPipeline()
    {
        var asset = AssetDatabase.LoadAssetAtPath<UniversalRenderPipelineAsset>(UrpAssetPath);
        if (asset == null)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(UrpAssetPath));
            var renderer = ScriptableObject.CreateInstance<UniversalRendererData>();
            AssetDatabase.CreateAsset(renderer, UrpRendererPath);
            asset = UniversalRenderPipelineAsset.Create(renderer);
            AssetDatabase.CreateAsset(asset, UrpAssetPath);
            AssetDatabase.SaveAssets();
        }
        // No quality level overrides the pipeline, so the default applies everywhere.
        GraphicsSettings.defaultRenderPipeline = asset;
    }

    static void Build(BuildTarget target, string relativeOutput, bool exitWhenDone = true)
    {
        EnsureRenderPipeline();
        var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var cam = new GameObject("Main Camera").AddComponent<Camera>();
        cam.tag = "MainCamera";
        cam.clearFlags = CameraClearFlags.SolidColor;
        cam.backgroundColor = new Color(0.36f, 0.20f, 0.55f); // purple: the game behind the overlay
        new GameObject("Conformance").AddComponent<NwvConformanceBehaviour>();
        EditorSceneManager.SaveScene(scene, ScenePath);

        PlayerSettings.productName = "NwvLab";
        PlayerSettings.fullScreenMode = FullScreenMode.Windowed;
        PlayerSettings.defaultScreenWidth = 1600; // wider than 800, so the article screenshots get a 2x version
        PlayerSettings.defaultScreenHeight = 900;
        PlayerSettings.defaultInterfaceOrientation = UIOrientation.LandscapeLeft; // phones: same as the Godot sample
        PlayerSettings.resizableWindow = true;
        PlayerSettings.runInBackground = true;

        string output = Path.GetFullPath("../build/unity/" + relativeOutput);
        var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
        {
            scenes = new[] { ScenePath },
            locationPathName = output,
            target = target,
            options = BuildOptions.None,
        });
        Debug.Log($"[nwv-build] {report.summary.result} {output}");
        _succeeded = report.summary.result == UnityEditor.Build.Reporting.BuildResult.Succeeded;
        if (exitWhenDone)
            ExitIfBatch();
    }
}
