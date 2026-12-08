// Runs the conformance test (spec/conformance.md) for the three combinations on one platform:
// Unity C#, Godot GDScript, Godot C#. Each runs T01-T15 in the game, then once more in hold mode
// for the T16 screenshot. Results: results/<engine>-<lang>-<platform>[-<device>].json
//   node tools/test.mjs <windows|linux|macos>   (on that computer, in its desktop session)
//   node tools/test.mjs ios   (iOS simulator, on a Mac)
//   node tools/test.mjs ios --device <name> --udid <udid> [--uninstall]   (iPhone, on a Mac)
//   node tools/test.mjs android --serial <adb serial> --device <name> [--uninstall]
//   any of these with --engine godot (or unity) to run one engine only
// Build first with tools/build.mjs. Android: screen on and unlocked; --uninstall removes the
// test apps afterwards (use it on someone else's phone).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { join } from "node:path";
import { backgroundShare, T16_MIN_SHARE, t16Step } from "./shot.mjs";
import { loadPaths, root } from "./sync.mjs";

const platform = process.argv[2];
const opt = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const device = opt("--device");
const paths = loadPaths();
const results = join(root, "results");
const shots = join(results, "shots");
mkdirSync(shots, { recursive: true });

const HOLD_SECONDS = 15;
// Desktop: keep taking the screenshot until the page shows, up to this long. Godot on a VM without a
// GPU (llvmpipe) sometimes needs about 30 s before the first frame with the page.
const HOLD_MAX_SECONDS = 45;
const RUN_TIMEOUT_SECONDS = 240;
// --engine unity|godot runs one engine only (e.g. a Godot preview build, with --device naming the row).
const combos = [
  { engine: "unity", lang: "cs", args: [] },
  { engine: "godot", lang: "gd", args: [] },
  { engine: "godot", lang: "cs", args: ["--nwv-lang=cs"] },
].filter((c) => !opt("--engine") || c.engine === opt("--engine"));
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const name = (c) => `${c.engine}-${c.lang}-${platform}${device ? "-" + device : ""}`;

function save(c, result, shot, ms) {
  if (result.fileProbe) {
    // The probe URL holds this machine's path to the game; keep only the part under the local folder.
    result.fileProbe.url = result.fileProbe.url.replace(/^(file:\/\/).*?(\/nwv-test\/)/, "$1<local root>$2");
    try { result.fileProbe.page = JSON.parse(JSON.parse(result.fileProbe.page)); } catch {}
  }
  result.steps.push(t16Step(shot, ms));
  result.passed = result.steps.filter((s) => s.pass).length;
  result.total = 16;
  // Error details can name files on this machine: record them relative to the repository and the home folder.
  let text = JSON.stringify(result, null, 2) + "\n";
  for (const [path, short] of [[root, "<repo>"], [homedir(), "~"]])
    for (const p of new Set([path, path.replaceAll("\\", "/"), path.replaceAll("\\", "\\\\")]))
      text = text.replaceAll(p, short);
  writeFileSync(join(results, name(c) + ".json"), text);
  const failed = result.steps.filter((s) => !s.pass).map((s) => `${s.id} ${s.detail}`);
  console.log(`${name(c).padEnd(28)} ${result.runtime}  ${result.passed}/16${failed.length ? "  " + failed.join("; ") : ""}`);
  if (result.fileProbe) console.log(`${"".padEnd(28)} file:// ${result.fileProbe.navigation} ${JSON.stringify(result.fileProbe.page)}`);
}

// ---------- Desktop: Windows, Linux, macOS ----------
// exe: the game; data: Unity's persistentDataPath and Godot's user:// for the sample's names.
const home = homedir();
const desktop = {
  windows: {
    unity: { exe: "build/unity/windows/NwvLab.exe", data: join(home, "AppData/LocalLow/DefaultCompany/NwvLab") },
    godot: { exe: "build/godot/windows/NwvLab.exe", data: join(process.env.APPDATA ?? "", "Godot/app_userdata/NwvLab") },
    capture: (pid, out) => execFileSync("pwsh", ["-NoProfile", "-File", join(root, "tools/capture-window.ps1"), "-ProcessId", String(pid), "-Out", out], { stdio: "inherit" }),
  },
  linux: {
    unity: { exe: "build/unity/linux/NwvLab.x86_64", data: join(home, ".config/unity3d/DefaultCompany/NwvLab") },
    godot: { exe: "build/godot/linux/NwvLab.x86_64", data: join(home, ".local/share/godot/app_userdata/NwvLab") },
    // xdotool finds the windows marked with the process id. Godot does not mark its game window, so a
    // match can be the web view's own child window: walk each match up to its top-level window and take
    // the largest. Then crop that area from the whole screen, which is what the compositor shows
    // (capturing the window itself gave a black image for Unity). import saves an 8-bit RGB PNG.
    capture: (pid, out) => {
      const x = (...args) => execFileSync(args[0], args.slice(1), { encoding: "utf8" });
      const topLevel = (id) => {
        for (;;) {
          const tree = x("xwininfo", "-tree", "-id", id);
          const parent = /Parent window id: (0x[0-9a-f]+)/.exec(tree)[1];
          if (parent === /Root window id: (0x[0-9a-f]+)/.exec(tree)[1]) return id;
          id = parent;
        }
      };
      const geometry = (id) => {
        const info = x("xwininfo", "-id", id);
        const n = (label) => Number(new RegExp(label + ":\\s+(-?\\d+)").exec(info)[1]);
        return { x: n("Absolute upper-left X"), y: n("Absolute upper-left Y"), w: n("Width"), h: n("Height") };
      };
      const ids = x("xdotool", "search", "--onlyvisible", "--pid", String(pid)).trim().split("\n");
      const g = ids.map((id) => geometry(topLevel(id))).reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
      execFileSync("import", ["-window", "root", "-crop", `${g.w}x${g.h}+${g.x}+${g.y}`, "+repage", "-depth", "8", `PNG24:${out}`]);
    },
  },
  macos: {
    unity: { exe: "build/unity/macos/NwvLab.app/Contents/MacOS/NwvLab", data: join(home, "Library/Application Support/DefaultCompany/NwvLab") },
    godot: { exe: "build/godot/macos/NwvLab.app/Contents/MacOS/NwvLab", data: join(home, "Library/Application Support/Godot/app_userdata/NwvLab") },
    capture: (pid, out) => {
      // A game started from a script stays behind the frontmost app. WebKit stops drawing a window that
      // other windows cover (the page area goes plain gray after a few seconds) and draws again once it
      // is in front, so bring the game forward and give WebKit a second to paint.
      execFileSync("osascript", ["-l", "JavaScript", "-e",
        `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions(3);`]);
      execFileSync("sleep", ["1"]);
      const id = execFileSync("osascript", ["-l", "JavaScript", join(root, "tools/macos-window-id.js"), String(pid)], { encoding: "utf8" }).trim();
      if (!id) throw new Error("game window not found");
      execFileSync("screencapture", ["-x", "-o", `-l${id}`, out]);
    },
  },
};

async function desktopRun(c) {
  const host = desktop[platform];
  const exe = join(root, host[c.engine].exe);
  const data = host[c.engine].data;
  if (!existsSync(exe)) throw new Error(`${exe} not built`);
  mkdirSync(data, { recursive: true });
  const argsFile = join(data, "nwv-args.txt");
  const resultFile = join(data, "nwv-result.json");
  rmSync(resultFile, { force: true });
  // Unity players remember the last window size; the samples are 1600x900 (screenshots wider than 800).
  const screenArgs = c.engine === "unity" ? ["-screen-width", "1600", "-screen-height", "900", "-screen-fullscreen", "0"] : [];

  writeFileSync(argsFile, c.args.join("\n"));
  await new Promise((resolve, reject) => {
    const p = spawn(exe, screenArgs, { stdio: "ignore" });
    const timer = setTimeout(() => { p.kill(); reject(new Error(`${name(c)}: no exit in ${RUN_TIMEOUT_SECONDS}s`)); }, RUN_TIMEOUT_SECONDS * 1000);
    p.on("exit", () => { clearTimeout(timer); resolve(); });
  });
  if (!existsSync(resultFile)) throw new Error(`${name(c)}: no nwv-result.json`);
  const result = JSON.parse(readFileSync(resultFile, "utf8"));

  writeFileSync(argsFile, [...c.args, "--nwv-hold"].join("\n"));
  const start = Date.now();
  const p = spawn(exe, screenArgs, { stdio: "ignore" });
  await sleep(HOLD_SECONDS);
  const shot = join(shots, name(c) + ".png");
  try {
    host.capture(p.pid, shot);
    while (backgroundShare(shot) < T16_MIN_SHARE && Date.now() - start < HOLD_MAX_SECONDS * 1000) {
      await sleep(3);
      host.capture(p.pid, shot);
    }
  } finally {
    p.kill();
    rmSync(argsFile, { force: true });
  }
  save(c, result, shot, Date.now() - start);
}

// ---------- Android ----------
const serial = opt("--serial");
const adbArgs = (args) => (serial ? ["-s", serial, ...args] : args);
const adb = (...args) => execFileSync(paths.adb, adbArgs(args), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const adbBytes = (...args) => execFileSync(paths.adb, adbArgs(args), { maxBuffer: 64 << 20 });
const and = {
  unity: { apk: join(root, "build/unity/android/NwvLab.apk"), pkg: "dev.vervecode.nwvlab", activity: "com.unity3d.player.UnityPlayerGameActivity" },
  godot: { apk: join(root, "build/godot/android/NwvLab.apk"), pkg: "dev.vervecode.nwvlab.godot", activity: "com.godot.game.GodotAppLauncher" },
};
const installed = new Set();

// Unity's persistentDataPath is app-specific external storage, which adb can write.
// Godot's user:// is internal storage, reachable with run-as because the export is a debug build.
function androidFiles(c) {
  const { pkg } = and[c.engine];
  if (c.engine === "unity") {
    const dir = `/sdcard/Android/data/${pkg}/files`;
    return {
      write: (file, args) => adb("shell", `mkdir -p ${dir} && printf '%s\\n' ${args.join(" ")} > ${dir}/${file}`),
      read: (file) => adb("shell", `cat ${dir}/${file}`),
      exists: (file) => adb("shell", `ls ${dir}/${file} 2>/dev/null || true`).trim() !== "",
      remove: (file) => adb("shell", `rm -f ${dir}/${file}`),
    };
  }
  return {
    write: (file, args) => adb("shell", `run-as ${pkg} sh -c 'mkdir -p files && printf "%s\\n" ${args.join(" ")} > files/${file}'`),
    read: (file) => adb("shell", `run-as ${pkg} cat files/${file}`),
    exists: (file) => adb("shell", `run-as ${pkg} sh -c 'ls files/${file} 2>/dev/null || true'`).trim() !== "",
    remove: (file) => adb("shell", `run-as ${pkg} rm -f files/${file}`),
  };
}

async function android(c) {
  const { apk, pkg, activity } = and[c.engine];
  if (!installed.has(pkg)) {
    if (!existsSync(apk)) throw new Error(`${apk} not built`);
    console.log(adb("install", "-r", apk).trim().split("\n").pop());
    installed.add(pkg);
  }
  const files = androidFiles(c);
  const launch = () => { adb("shell", "am", "force-stop", pkg); adb("shell", "am", "start", "-n", `${pkg}/${activity}`); };
  adb("shell", "am", "force-stop", pkg);
  files.remove("nwv-result.json");
  files.write("nwv-args.txt", c.args);
  launch();
  const deadline = Date.now() + RUN_TIMEOUT_SECONDS * 1000;
  while (!files.exists("nwv-result.json")) {
    if (Date.now() > deadline) throw new Error(`${name(c)}: no nwv-result.json in ${RUN_TIMEOUT_SECONDS}s`);
    await sleep(3);
  }
  await sleep(1); // the game may still be writing
  const result = JSON.parse(files.read("nwv-result.json"));

  files.write("nwv-args.txt", [...c.args, "--nwv-hold"]);
  const start = Date.now();
  launch();
  await sleep(HOLD_SECONDS);
  const shot = join(shots, name(c) + ".png");
  writeFileSync(shot, adbBytes("exec-out", "screencap", "-p"));
  adb("shell", "am", "force-stop", pkg);
  files.remove("nwv-args.txt");
  save(c, result, shot, Date.now() - start);
}

// ---------- iOS simulator ----------
// Godot's official simulator template is x86_64 only, which iOS 26 and later simulators no longer run,
// so Godot uses an iOS 18.6 simulator under Rosetta. Neither engine passes simctl launch arguments
// to the game, so arguments go in Documents/nwv-args.txt like on the other platforms.
const sim = {
  unity: { app: "build/unity/ios-sim/NwvLab/xcode/Build/Products/Debug-iphonesimulator/NwvLab.app", bundle: "dev.vervecode.nwvlab",
    device: ["NwvLab iPhone", "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", "com.apple.CoreSimulator.SimRuntime.iOS-27-2"] },
  godot: { app: "build/godot/ios/xcode/Build/Products/Debug-iphonesimulator/NwvLab.app", bundle: "dev.vervecode.nwvlab.godot",
    device: ["NwvLab iPhone (x86_64)", "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro", "com.apple.CoreSimulator.SimRuntime.iOS-18-6"] },
};
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();
const simReady = new Map();
const warmedUp = new Set();
const WARM_UP_SECONDS = 30;

/** Creates the simulator once (by name), boots it and installs the game. Returns its UDID. */
function simDevice(c) {
  const { app, device: [simName, type, runtime] } = sim[c.engine];
  if (simReady.has(c.engine)) return simReady.get(c.engine);
  const devices = JSON.parse(simctl("list", "devices", "--json")).devices;
  let udid = Object.values(devices).flat().find((d) => d.name === simName)?.udid;
  if (!udid) udid = simctl("create", simName, type, runtime);
  try { simctl("boot", udid); } catch {} // already booted
  simctl("bootstatus", udid, "-b");
  simctl("install", udid, join(root, app));
  simReady.set(c.engine, udid);
  return udid;
}

/** Waits until the 1-minute load average drops below the CPU count, or 10 minutes pass. */
async function waitForQuietHost() {
  const limit = availableParallelism();
  const deadline = Date.now() + 600_000;
  while (loadavg()[0] >= limit && Date.now() < deadline) {
    console.log(`waiting for load ${loadavg()[0].toFixed(1)} to drop below ${limit}`);
    await sleep(15);
  }
}

async function iosSim(c) {
  const udid = simDevice(c);
  // Booting a simulator or building right before pushes the load past 100 on a Mac, and then T01-T03
  // time out and the hold screenshot is black even after the warm-up.
  await waitForQuietHost();
  const { bundle } = sim[c.engine];
  const docs = join(simctl("get_app_container", udid, bundle, "data"), "Documents");
  mkdirSync(docs, { recursive: true });
  const argsFile = join(docs, "nwv-args.txt");
  const resultFile = join(docs, "nwv-result.json");
  rmSync(resultFile, { force: true });
  if (!warmedUp.has(c.engine)) {
    // A simulator that just booted is busy for a while; a cold first run timed out T02-T06 on a Mac
    // with a load average of 50-70. Start the game once in hold mode and let it settle.
    warmedUp.add(c.engine);
    writeFileSync(argsFile, "--nwv-hold");
    simctl("launch", "--terminate-running-process", udid, bundle);
    await sleep(WARM_UP_SECONDS);
    simctl("terminate", udid, bundle);
  }
  writeFileSync(argsFile, c.args.join("\n"));
  simctl("launch", "--terminate-running-process", udid, bundle);
  const deadline = Date.now() + RUN_TIMEOUT_SECONDS * 1000;
  while (!existsSync(resultFile)) {
    if (Date.now() > deadline) throw new Error(`${name(c)}: no nwv-result.json in ${RUN_TIMEOUT_SECONDS}s`);
    await sleep(2);
  }
  await sleep(1);
  const result = JSON.parse(readFileSync(resultFile, "utf8"));

  writeFileSync(argsFile, [...c.args, "--nwv-hold"].join("\n"));
  const start = Date.now();
  simctl("launch", "--terminate-running-process", udid, bundle);
  await sleep(HOLD_SECONDS);
  const shot = join(shots, name(c) + ".png");
  simctl("io", udid, "screenshot", shot);
  simctl("terminate", udid, bundle);
  rmSync(argsFile, { force: true });
  save(c, result, shot, Date.now() - start);
}

// ---------- iPhone ----------
// node tools/test.mjs ios --device <name> --udid <udid> [--uninstall], after node tools/build.mjs ios --device.
// devicectl installs the signed apps, copies files in and out of the app's Documents, launches the game
// and takes the screenshot. A file on the phone cannot be deleted from here, so the old result is
// overwritten with "{}" and the run waits for a longer one. Unity exits after the run; Godot does not,
// so the run waits for the result, not the process. The iPhone must be unlocked.
const udid = opt("--udid");
const phone = {
  unity: { app: "build/unity/ios-device/NwvLab/xcode/Build/Products/Debug-iphoneos/NwvLab.app", bundle: paths.iosDeviceBundleIds?.unity },
  godot: { app: "build/godot/ios-device/xcode/Build/Products/Debug-iphoneos/NwvLab.app", bundle: paths.iosDeviceBundleIds?.godot },
};
// verbs: the subcommand words; args: its options and arguments (devicectl wants options before positionals).
const devicectl = (verbs, ...args) => execFileSync("xcrun", ["devicectl", ...verbs, "--device", udid, "-q", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const phoneInstalled = new Set();
const phoneTmp = join(root, "build/ios-device-files");

function phoneFiles(bundle) {
  mkdirSync(phoneTmp, { recursive: true });
  const container = ["--domain-type", "appDataContainer", "--domain-identifier", bundle];
  return {
    write: (file, text) => {
      const local = join(phoneTmp, file);
      writeFileSync(local, text);
      devicectl(["device", "copy", "to"], ...container, "--source", local, "--destination", `Documents/${file}`);
    },
    /** The file's text, or "" when it is missing. */
    read: (file) => {
      const local = join(phoneTmp, "got-" + file);
      rmSync(local, { force: true });
      try { devicectl(["device", "copy", "from"], ...container, "--source", `Documents/${file}`, "--destination", local); } catch { return ""; }
      return existsSync(local) ? readFileSync(local, "utf8") : "";
    },
  };
}

function phoneLaunch(bundle) {
  try {
    devicectl(["device", "process", "launch"], "--terminate-existing", bundle);
  } catch (e) {
    // Usually the iPhone is locked, or the developer is not trusted yet (Settings > General >
    // VPN & Device Management; iOS drops the trust when the last app from that developer is removed).
    const why = String(e.stderr ?? e.message).split("\n").find((l) => l.includes("NSLocalizedFailureReason")) ?? "";
    throw new Error(`launch failed (iPhone locked, or developer not trusted on it?) ${why.trim()}`);
  }
}

/** Terminates the test game (both engines' apps are NwvLab.app). */
function phoneTerminate() {
  const list = join(phoneTmp, "processes.json");
  devicectl(["device", "info", "processes"], "-j", list);
  const procs = JSON.parse(readFileSync(list, "utf8")).result.runningProcesses ?? [];
  for (const p of procs.filter((x) => (x.executable ?? "").includes("/NwvLab.app/"))) {
    devicectl(["device", "process", "terminate"], "--pid", String(p.processIdentifier));
  }
}

async function iosDevice(c) {
  const { app, bundle } = phone[c.engine];
  if (!bundle) throw new Error("tools/paths.json needs iosDeviceBundleIds (see tools/build.mjs)");
  if (!phoneInstalled.has(c.engine)) {
    if (!existsSync(join(root, app))) throw new Error(`${app} not built (node tools/build.mjs ios --device)`);
    devicectl(["device", "install", "app"], join(root, app));
    phoneInstalled.add(c.engine);
  }
  const files = phoneFiles(bundle);
  const resultName = "nwv-result.json";
  files.write(resultName, "{}"); // stale-result marker
  files.write("nwv-args.txt", c.args.join("\n"));
  phoneLaunch(bundle);
  const deadline = Date.now() + RUN_TIMEOUT_SECONDS * 1000;
  let text = "";
  while ((text = files.read(resultName)).length <= 2) {
    if (Date.now() > deadline) throw new Error(`${name(c)}: no nwv-result.json in ${RUN_TIMEOUT_SECONDS}s`);
    await sleep(2);
  }
  await sleep(1); // the game may still be writing
  const result = JSON.parse(files.read(resultName));

  files.write("nwv-args.txt", [...c.args, "--nwv-hold"].join("\n"));
  const start = Date.now();
  phoneLaunch(bundle);
  await sleep(HOLD_SECONDS);
  const shot = join(shots, name(c) + ".png");
  devicectl(["device", "capture", "screenshot"], "--destination", shot);
  phoneTerminate();
  files.write("nwv-args.txt", "");
  save(c, result, shot, Date.now() - start);
}

const runners = { windows: desktopRun, linux: desktopRun, macos: desktopRun, android, ios: udid ? iosDevice : iosSim };
if (!runners[platform]) {
  console.error(`usage: node tools/test.mjs <${Object.keys(runners).join("|")}> [--serial s] [--device name] [--uninstall]`);
  process.exit(2);
}
let failed = 0;
if (platform === "ios" && !udid) for (const c of combos) simDevice(c); // boot every simulator before the first run
for (const c of combos) {
  try { await runners[platform](c); } catch (e) { failed++; console.error(String(e.message ?? e)); }
}
if (platform === "ios" && udid && process.argv.includes("--uninstall")) {
  for (const engine of phoneInstalled) {
    devicectl(["device", "uninstall", "app"], phone[engine].bundle);
    console.log(`uninstalled ${phone[engine].bundle}`);
  }
}
if (platform === "android" && process.argv.includes("--uninstall")) {
  for (const pkg of installed) console.log(adb("uninstall", pkg).trim());
}
process.exit(failed ? 1 : 0);
