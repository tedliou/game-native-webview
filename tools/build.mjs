// Builds the native core, the engine adapters and both sample games for one platform.
//   node tools/build.mjs <windows|android|linux|linux-games|macos|ios> [--core-only]
//   node tools/build.mjs ios --device   (signed iPhone build instead of the simulator one)
// linux builds the core on a Linux computer; linux-games then builds the two games on Windows.
// --core-only stops after the core and adapters are copied into the engine projects.
// Tool locations come from tools/paths.json (copy tools/paths.example.json); see README.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { copy, loadPaths, root, sync } from "./sync.mjs";

const platform = process.argv[2];
const coreOnly = process.argv.includes("--core-only");
const iosDevice = process.argv.includes("--device");
const paths = loadPaths();

const unityPkg = join(root, "unity/Packages/dev.vervecode.nativewebview");
const godotBin = join(root, "godot/addons/native_webview/bin");
const rust = join(root, "native/rust");
const godotTargets = ["template_debug", "template_release"];
// godot-cpp compiles about 1000 large files; an unbounded -j runs out of memory on a small VM.
const jobs = String(Math.max(1, Math.min(cpus().length, Math.floor(totalmem() / 2 ** 30 / 1.5))));

// godot-cpp is not vendored: the build clones the pinned commit once.
const GODOT_CPP = { url: "https://github.com/godotengine/godot-cpp", branch: "4.5", commit: "27d9dd23c83871e0619fca5dc2cddfbfd69e926a" };

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function ensureGodotCpp() {
  const dir = join(root, "native/godot/godot-cpp");
  if (existsSync(join(dir, "CMakeLists.txt"))) return;
  run("git", ["clone", "--branch", GODOT_CPP.branch, GODOT_CPP.url, dir]);
  run("git", ["-C", dir, "checkout", "--quiet", GODOT_CPP.commit]);
}

// Windows needs the MSVC environment; vcvars64.bat sets it for one cmd.exe.
function msvc(command) {
  run("cmd.exe", ["/d", "/s", "/c", `"call "${paths.vcvars64}" >nul && ${command}"`], { windowsVerbatimArguments: true });
}

// -buildTarget opens the project on the right platform, so the build method does not switch it again.
function unityBuild(target, method, log, env = {}) {
  mkdirSync(join(root, "build"), { recursive: true });
  run(paths.unity, ["-batchmode", "-nographics", "-projectPath", join(root, "unity"), "-buildTarget", target,
    "-executeMethod", method, "-logFile", join(root, "build", log)], { env: { ...process.env, ...env } });
}

function godotExport(preset, output) {
  mkdirSync(join(root, "build/godot", output.split("/")[0]), { recursive: true });
  // A fresh clone has no .godot/ yet: import first, the export then builds the C# assembly itself.
  // Without these variables the .NET build leaves MSBuild and compiler servers running, and headless
  // Godot waits for them instead of exiting.
  const env = { ...process.env, MSBUILDDISABLENODEREUSE: "1", DOTNET_CLI_USE_MSBUILD_SERVER: "0", UseSharedCompilation: "false",
    GRADLE_OPTS: "-Dorg.gradle.daemon=false" }; // Android: a Gradle daemon would keep Godot from exiting too
  // On macOS (Godot 4.7.2 mono) the first import of a fresh project finishes, then crashes on exit with
  // signal 11; the second run exits cleanly. So retry once.
  const importArgs = ["--headless", "--path", join(root, "godot"), "--import"];
  try { run(paths.godot, importArgs, { env }); } catch { run(paths.godot, importArgs, { env }); }
  const args = ["--headless", "--path", join(root, "godot")];
  if (preset === "Android") {
    // Debug build, so the test script can reach user:// with run-as. Gradle builds need the Android
    // build template inside the project (godot/android/, not in git); this flag installs it with the export.
    args.push("--export-debug");
    if (!existsSync(join(root, "godot/android/build"))) args.unshift("--install-android-build-template");
  } else {
    args.push("--export-release");
  }
  run(paths.godot, [...args, preset, join(root, "build/godot", output)], { env });
}

// Panic messages keep the source paths of the crates (Cargo home/registry/...) and of this repository,
// user name included; record them without the machine's prefixes. --config arrays are joined with the
// ones in native/rust/.cargo/config.toml, so the Windows static CRT flag stays.
function cargoBuild(triple) {
  const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
  const flags = [`--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${root}=.`];
  run("cargo", ["build", "--release", "--config", `target.${triple}.rustflags=${JSON.stringify(flags)}`], { cwd: rust }); // cwd: so cargo reads .cargo/config.toml
}

function windows() {
  cargoBuild("x86_64-pc-windows-msvc");
  copy(join(rust, "target/release/NativeWebView.dll"), join(unityPkg, "Plugins/Windows/x86_64/NativeWebView.dll"));
  ensureGodotCpp();
  for (const t of godotTargets) {
    const b = join(root, `native/godot/build-windows-${t}`);
    msvc(`cmake -S "${join(root, "native/godot")}" -B "${b}" -G Ninja -DCMAKE_BUILD_TYPE=Release -DGODOTCPP_TARGET=${t} && cmake --build "${b}"`);
  }
  if (coreOnly) return;
  unityBuild("Win64", "NwvLabBuild.BuildWindows", "unity-windows.log");
  godotExport("Windows Desktop", "windows/NwvLab.exe");
}

function android() {
  const ap = paths.unityAndroidPlayer;
  const ndkToolchain = join(ap, "NDK/build/cmake/android.toolchain.cmake");
  const ninja = join(ap, "SDK/cmake/3.22.1/bin/ninja.exe");

  // Kotlin core: AAR with the Gradle and JDK that ship with Unity's Android module.
  const kt = join(root, "native/android/nwv-android");
  run(join(ap, "OpenJDK/bin/java"), ["-cp", join(ap, "Tools/gradle/lib", paths.gradleLauncherJar),
    "org.gradle.launcher.GradleMain", "--no-daemon", "-q", "assembleRelease"], { cwd: kt, env: { ...process.env, JAVA_HOME: join(ap, "OpenJDK") } });
  const aar = join(kt, "build/outputs/aar/nwv-android-release.aar");
  copy(aar, join(godotBin, "android/nwv-android-release.aar")); // Godot's Gradle build takes the AAR as is
  // Unity's Gradle project disables Kotlin, so Unity gets the compiled classes as a jar.
  const tmp = join(kt, "build/aar-extract");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  run(process.platform === "win32" ? join(process.env.SystemRoot ?? "C:/Windows", "System32/tar.exe") : "tar", ["-xf", aar, "-C", tmp, "classes.jar"]);
  const lib = join(unityPkg, "Plugins/Android/NativeWebView.androidlib");
  const jar = join(lib, "libs/nwv-android.jar");
  copy(join(tmp, "classes.jar"), jar);
  utimesSync(jar, new Date(), new Date()); // tar keeps the 1980 time from the AAR; Unity would keep its stale copy
  copy(join(kt, "src/main/AndroidManifest.xml"), join(lib, "src/main/AndroidManifest.xml"));

  // Unity: the JNI layer as libNativeWebView.so. Unity 7 builds arm64 only.
  const android = (abi) => ["-G", "Ninja", `-DCMAKE_MAKE_PROGRAM=${ninja}`, `-DCMAKE_TOOLCHAIN_FILE=${ndkToolchain}`,
    `-DANDROID_ABI=${abi}`, "-DANDROID_PLATFORM=android-24", "-DANDROID_STL=c++_static", "-DCMAKE_BUILD_TYPE=Release"];
  const jniBuild = join(root, "native/android/jni/build-arm64-v8a");
  run(paths.cmake, ["-S", join(root, "native/android/jni"), "-B", jniBuild, ...android("arm64-v8a")]);
  run(paths.cmake, ["--build", jniBuild]);
  rmSync(join(lib, "src/main/jniLibs"), { recursive: true, force: true });
  copy(join(jniBuild, "libNativeWebView.so"), join(lib, "src/main/jniLibs/arm64-v8a/libNativeWebView.so"));

  // Godot: the adapter with the JNI layer compiled in; x86_64 too, for the emulator.
  ensureGodotCpp();
  for (const abi of ["arm64-v8a", "x86_64"]) {
    for (const t of godotTargets) {
      const b = join(root, `native/godot/build-android-${abi}-${t}`);
      // The NDK path has spaces, so CMake calls clang++ by its short name and clang falls back to C mode.
      run(paths.cmake, ["-S", join(root, "native/godot"), "-B", b, ...android(abi), `-DGODOTCPP_TARGET=${t}`,
        "-DCMAKE_CXX_FLAGS=--driver-mode=g++", "-DCMAKE_SHARED_LINKER_FLAGS=--driver-mode=g++"]);
      run(paths.cmake, ["--build", b]);
    }
  }
  if (coreOnly) return;
  unityBuild("Android", "NwvLabBuild.BuildAndroid", "unity-android.log");
  godotExport("Android", "android/NwvLab.apk");
}

function linux() {
  cargoBuild("x86_64-unknown-linux-gnu");
  copy(join(rust, "target/release/libNativeWebView.so"), join(unityPkg, "Plugins/Linux/x86_64/libNativeWebView.so"));
  ensureGodotCpp();
  for (const t of godotTargets) {
    const b = join(root, `native/godot/build-linux-${t}`);
    run("cmake", ["-S", join(root, "native/godot"), "-B", b, "-DCMAKE_BUILD_TYPE=Release", `-DGODOTCPP_TARGET=${t}`]);
    run("cmake", ["--build", b, "-j", jobs]);
  }
}

// The Linux core needs WebKitGTK, so it builds on Linux (above; CMake 3.24 or newer, e.g. pip install cmake,
// because Ubuntu 22.04 ships 3.22); the games build on Windows from the
// libraries copied back into unity/Packages/.../Plugins/Linux and godot/addons/native_webview/bin.
function linuxGames() {
  unityBuild("Linux64", "NwvLabBuild.BuildLinux", "unity-linux.log");
  godotExport("Linux", "linux/NwvLab.x86_64");
}

// ---------- Apple: one Swift source (native/apple) for macOS and iOS ----------
const appleSrc = join(root, "native/apple/Sources/NwvCore");
const appleOut = join(root, "native/apple/build");
const MIN_MACOS = "11.0", MIN_IOS = "15.0";
const sh = (cmd) => execFileSync("sh", ["-c", cmd], { encoding: "utf8" }).trim();
// The Swift objects autolink the Swift runtime, so the C++ link of the GDExtension needs its folders.
const swiftLib = () => join(sh("dirname \"$(xcrun --find swiftc)\""), "../lib/swift");

function swiftCore(sdk, target, output, ...extra) {
  const sources = ["NwvCore.swift", "BridgeJS.swift"].map((f) => join(appleSrc, f));
  run("xcrun", ["--sdk", sdk, "swiftc", "-parse-as-library", "-emit-library", "-O", "-whole-module-optimization",
    "-module-name", "NwvCore", "-target", target, "-sdk", sh(`xcrun --sdk ${sdk} --show-sdk-path`), ...sources, "-o", output, ...extra]);
}

function macos() {
  const out = join(appleOut, "macosx");
  mkdirSync(out, { recursive: true });
  for (const arch of ["arm64", "x86_64"]) {
    const target = `${arch}-apple-macos${MIN_MACOS}`;
    swiftCore("macosx", target, join(out, `libNwvCore-${arch}.a`), "-static");
    swiftCore("macosx", target, join(out, `libNativeWebView-${arch}.dylib`),
      "-Xlinker", "-install_name", "-Xlinker", "@rpath/libNativeWebView.dylib", "-Xlinker", "-dead_strip");
  }
  run("lipo", ["-create", ...["arm64", "x86_64"].map((a) => join(out, `libNwvCore-${a}.a`)), "-output", join(out, "libNwvCore.a")]);
  run("lipo", ["-create", ...["arm64", "x86_64"].map((a) => join(out, `libNativeWebView-${a}.dylib`)), "-output", join(out, "libNativeWebView.dylib")]);
  run("strip", ["-x", join(out, "libNativeWebView.dylib")]);
  copy(join(out, "libNativeWebView.dylib"), join(unityPkg, "Plugins/macOS/libNativeWebView.dylib"));
  ensureGodotCpp();
  for (const t of godotTargets) {
    const b = join(root, `native/godot/build-macos-${t}`);
    run("cmake", ["-S", join(root, "native/godot"), "-B", b, "-DCMAKE_BUILD_TYPE=Release", `-DGODOTCPP_TARGET=${t}`,
      "-DCMAKE_OSX_ARCHITECTURES=arm64;x86_64", `-DCMAKE_OSX_DEPLOYMENT_TARGET=${MIN_MACOS}`, `-DNWV_SWIFT_LIB_DIR=${swiftLib()}`]);
    run("cmake", ["--build", b, "-j8"]);
  }
  if (coreOnly) return;
  unityBuild("OSXUniversal", "NwvLabBuild.BuildMacOS", "unity-macos.log");
  godotExport("macOS", "macos/NwvLab.app");
}

function ios() {
  for (const sdk of ["iphoneos", "iphonesimulator"]) mkdirSync(join(appleOut, sdk), { recursive: true });
  swiftCore("iphoneos", `arm64-apple-ios${MIN_IOS}`, join(appleOut, "iphoneos/libNwvCore.a"), "-static");
  // The simulator library also has x86_64: Godot's official simulator template is x86_64 only (Rosetta).
  for (const arch of ["arm64", "x86_64"]) {
    swiftCore("iphonesimulator", `${arch}-apple-ios${MIN_IOS}-simulator`, join(appleOut, `iphonesimulator/libNwvCore-${arch}.a`), "-static");
  }
  const sim = join(appleOut, "iphonesimulator/libNwvCore.a");
  run("lipo", ["-create", ...["arm64", "x86_64"].map((a) => join(appleOut, `iphonesimulator/libNwvCore-${a}.a`)), "-output", sim]);
  const xcf = join(appleOut, "NwvCore.xcframework");
  rmSync(xcf, { recursive: true, force: true });
  run("xcodebuild", ["-create-xcframework", "-library", join(appleOut, "iphoneos/libNwvCore.a"), "-library", sim, "-output", xcf]);
  // Unity links the static xcframework into UnityFramework; C# calls it with DllImport("__Internal").
  const unityXcf = join(unityPkg, "Plugins/iOS/NwvCore.xcframework");
  rmSync(unityXcf, { recursive: true, force: true });
  copy(xcf, unityXcf);

  // Godot: one dylib per SDK and target, wrapped in the xcframework Godot embeds on export.
  ensureGodotCpp();
  for (const t of godotTargets) {
    const libs = [];
    for (const sdk of ["iphoneos", "iphonesimulator"]) {
      const b = join(root, `native/godot/build-ios-${sdk}-${t}`);
      // godot-cpp names the library .ios.<target>.<arch>: two architectures give "universal", one is read
      // from CMAKE_SYSTEM_PROCESSOR, which stays empty when cross-compiling for iOS (and the name would
      // end in "..dylib"), so the device build names it.
      const processor = sdk === "iphoneos" ? ["-DCMAKE_SYSTEM_PROCESSOR=arm64"] : [];
      rmSync(join(b, "out"), { recursive: true, force: true }); // the xcframework takes the one dylib found here
      run("cmake", ["-S", join(root, "native/godot"), "-B", b, "-G", "Unix Makefiles", "-DCMAKE_SYSTEM_NAME=iOS", ...processor,
        `-DCMAKE_OSX_SYSROOT=${sh(`xcrun --sdk ${sdk} --show-sdk-path`)}`,
        `-DCMAKE_OSX_ARCHITECTURES=${sdk === "iphoneos" ? "arm64" : "arm64;x86_64"}`, `-DCMAKE_OSX_DEPLOYMENT_TARGET=${MIN_IOS}`,
        "-DCMAKE_BUILD_TYPE=Release", `-DGODOTCPP_TARGET=${t}`, `-DNWV_OUTPUT_DIR=${join(b, "out")}/`, `-DNWV_SWIFT_LIB_DIR=${swiftLib()}`]);
      run("cmake", ["--build", b, "-j8"]);
      libs.push("-library", join(b, "out", sh(`ls "${join(b, "out")}" | grep dylib$`)));
    }
    const out = join(godotBin, `libnative_webview.ios.${t}.xcframework`);
    rmSync(out, { recursive: true, force: true });
    run("xcodebuild", ["-create-xcframework", ...libs, "-output", out]);
  }
  if (coreOnly) return;
  if (iosDevice) return iosDeviceGames();
  // Both engines write an Xcode project; build each for the simulator without signing.
  // Godot's official simulator template is x86_64 only, Unity's is arm64.
  unityBuild("iOS", "NwvLabBuild.BuildIOSSimulator", "unity-ios.log");
  xcodeSimulator(join(root, "build/unity/ios-sim/NwvLab/NwvLab.xcodeproj"), "NwvLab", "arm64");
  godotExport("iOS", "ios/NwvLab.xcodeproj");
  xcodeSimulator(join(root, "build/godot/ios/NwvLab.xcodeproj"), "NwvLab", "x86_64");
}

// iPhone: both games signed with the author's team, set only on the xcodebuild command line so neither
// engine's project settings change (Unity does not write a restored appleDeveloperTeamID back to
// ProjectSettings.asset). tools/paths.json gives appleTeamId and iosDeviceBundleIds: a free personal team
// cannot use a bundle ID another team registered, so the device builds get their own.
function iosDeviceGames() {
  const team = paths.appleTeamId, ids = paths.iosDeviceBundleIds ?? {};
  if (!team || !ids.unity || !ids.godot) throw new Error("tools/paths.json needs appleTeamId and iosDeviceBundleIds.unity/.godot for --device");
  unityBuild("iOS", "NwvLabBuild.BuildIOSDevice", "unity-ios-device.log", { NWV_IOS_BUNDLE_ID: ids.unity });
  // Unity already wrote the bundle ID (NWV_IOS_BUNDLE_ID); overriding it here would give UnityFramework
  // the app's ID too, and the iPhone refuses to install two bundles with one ID.
  xcodeDevice(join(root, "build/unity/ios-device/NwvLab/NwvLab.xcodeproj"), "NwvLab", team);
  godotExport("iOS", "ios-device/NwvLab.xcodeproj");
  xcodeDevice(join(root, "build/godot/ios-device/NwvLab.xcodeproj"), "NwvLab", team, ids.godot);
}

function xcodeDevice(project, scheme, team, bundleId) {
  const id = bundleId ? [`PRODUCT_BUNDLE_IDENTIFIER=${bundleId}`] : [];
  // -allowProvisioning*: Xcode creates the development certificate and profile, and registers the
  // connected iPhone, on the first build (the team's Apple ID must be signed in to Xcode).
  run("xcodebuild", ["-project", project, "-scheme", scheme, "-configuration", "Debug", "-sdk", "iphoneos",
    "-destination", "generic/platform=iOS", "-derivedDataPath", join(project, "../xcode"),
    "-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration",
    `DEVELOPMENT_TEAM=${team}`, ...id, "CODE_SIGN_STYLE=Automatic",
    "CODE_SIGN_IDENTITY=Apple Development", "PROVISIONING_PROFILE_SPECIFIER=", "-quiet", "build"]);
}

function xcodeSimulator(project, scheme, arch) {
  run("xcodebuild", ["-project", project, "-scheme", scheme, "-configuration", "Debug", "-sdk", "iphonesimulator",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", join(project, "../xcode"),
    "CODE_SIGNING_ALLOWED=NO", `ARCHS=${arch}`, "ONLY_ACTIVE_ARCH=NO", "-quiet", "build"]);
}

const builders = { windows, android, linux, "linux-games": linuxGames, macos, ios };
if (!builders[platform]) {
  console.error(`usage: node tools/build.mjs <${Object.keys(builders).join("|")}> [--core-only]`);
  process.exit(2);
}
sync();
builders[platform]();
console.log(`built ${platform}`);
