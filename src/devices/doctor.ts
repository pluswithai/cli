/**
 * `pluswithai doctor`: what this computer needs to share its devices, per
 * platform, with the command that installs anything missing. One platform
 * is enough: Android (adb, and an emulator or a phone on USB) or iOS
 * (Xcode's simulators, on macOS). maestro-runner drives both.
 */
import { installDisplay, type Manager, type Tool } from "./install.js";
import { RUNNER_VERSION, type RunnerInfo } from "./runner.js";

export type ExecResult = { code: number | null; stdout: string; stderr: string };

export interface DoctorDeps {
  /** Runs a command; code null when it could not run at all. */
  exec(command: string, args: string[]): Promise<ExecResult>;
  ramBytes: number;
  platform: string;
  env: Record<string, string | undefined>;
  home: string;
  /** maestro-runner, when it is installed. */
  runner: RunnerInfo | null;
  /** The running Node.js version, e.g. "24.14.0". */
  nodeVersion: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** What to run (or do) to fix it. */
  fix?: string;
  /** "android" / "ios": needed for that platform; "all": needed for both; absent: optional. */
  needed?: "android" | "ios" | "all";
  /** Advice, never a failure. */
  advice?: true;
}

export interface DoctorResult {
  ok: boolean;
  platforms: { android: boolean; ios: boolean };
  ramGb: number;
  checks: DoctorCheck[];
}

const GB = 1024 ** 3;

/** The oldest Node.js the CLI runs on (package.json "engines"): the device host's image library, sharp, needs 20.9. */
export const DEVICE_NODE = [20, 9] as const;

/** Whether a Node.js version ("20.9.0", "v18.3.0") runs the device host. */
export function nodeFits(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  return major > DEVICE_NODE[0] || (major === DEVICE_NODE[0] && minor >= DEVICE_NODE[1]);
}

export const NODE_CHECK = "Node.js";

type Os = "darwin" | "linux" | "win32" | "other";
const osOf = (platform: string): Os => (platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "other");

/** The install command for a tool on this OS. */
function installHint(tool: Tool, os: Os): string {
  const manager: Partial<Record<Os, Manager>> = { darwin: "brew", linux: "apt", win32: "winget" };
  const m = manager[os];
  if (!m) return `Install ${tool} with your package manager`;
  return installDisplay(tool, m) + (tool === "adb" && os === "linux" ? "  (or install Android Studio)" : "");
}

/** Where the Android SDK's emulator lives when it is not on PATH. */
export function emulatorPath(env: Record<string, string | undefined>, platform: string, home: string): string {
  const sdk =
    env.ANDROID_HOME ||
    env.ANDROID_SDK_ROOT ||
    (platform === "darwin" ? `${home}/Library/Android/sdk` : platform === "win32" ? `${env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\Android\\Sdk` : `${home}/Android/Sdk`);
  return platform === "win32" ? `${sdk}\\emulator\\emulator.exe` : `${sdk}/emulator/emulator`;
}

/** The phones "adb devices" lists: ready, or plugged in and still waiting for the person to allow this computer. */
export function phonesOnUsb(adbDevices: string): { ready: number; waiting: number } {
  const states = [...adbDevices.matchAll(/^(?!emulator-)\S+[ \t]+(device|unauthorized)[ \t]*\r?$/gm)].map((m) => m[1]);
  const ready = states.filter((s) => s === "device").length;
  return { ready, waiting: states.length - ready };
}

const firstLine = (r: ExecResult) => (r.stdout || r.stderr).trim().split("\n")[0]!;

async function checks(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const os = osOf(deps.platform);
  const out: DoctorCheck[] = [];

  const fits = nodeFits(deps.nodeVersion);
  out.push({
    name: NODE_CHECK,
    ok: fits,
    detail: fits ? deps.nodeVersion : `${deps.nodeVersion}: sharing devices needs Node ${DEVICE_NODE.join(".")} or later.`,
    fix: `Install Node ${DEVICE_NODE.join(".")} or later (https://nodejs.org), then install @pluswithai/cli again`,
    needed: "all",
  });

  out.push(
    deps.runner
      ? { name: "maestro-runner", ok: true, detail: `${deps.runner.version} (${deps.runner.path})`, needed: "all" }
      : {
          name: "maestro-runner",
          ok: false,
          detail: os === "win32" ? "Not available on Windows: use WSL." : "Not installed. It drives the emulators and simulators.",
          fix: os === "win32" ? "Run pluswithai inside WSL" : `pluswithai device connect installs it (version ${RUNNER_VERSION}) after asking`,
          needed: "all",
        },
  );

  // Android: adb, and a device: an emulator to boot, or a phone plugged in.
  const adb = await deps.exec("adb", ["version"]);
  out.push({ name: "adb", ok: adb.code === 0, detail: adb.code === 0 ? firstLine(adb) : "Not installed.", fix: installHint("adb", os), needed: "android" });
  let emulator = await deps.exec("emulator", ["-list-avds"]);
  if (emulator.code !== 0) emulator = await deps.exec(emulatorPath(deps.env, deps.platform, deps.home), ["-list-avds"]);
  const avds = emulator.code === 0 ? emulator.stdout.split("\n").map((s) => s.trim()).filter((s) => s && !/^(INFO|WARNING|ERROR)\b/.test(s)) : [];
  const phones = adb.code === 0 ? phonesOnUsb((await deps.exec("adb", ["devices"])).stdout) : { ready: 0, waiting: 0 };
  const onUsb = phones.ready ? `${phones.ready} phone${phones.ready === 1 ? "" : "s"} on USB` : "";
  const has = [...avds, onUsb].filter(Boolean);
  out.push({
    name: "Android device",
    ok: has.length > 0,
    detail: has.length
      ? has.join(", ")
      : phones.waiting
        ? "The phone on USB has not allowed this computer yet."
        : emulator.code === 0
          ? "No virtual device yet, and no phone on USB."
          : "The Android SDK emulator is not installed, and no phone is on USB.",
    fix: phones.waiting
      ? "Unlock the phone and accept \"Allow USB debugging\""
      : "Android Studio → Device Manager → create a virtual device, or plug in an Android phone with USB debugging on",
    needed: "android",
  });

  // iOS: Xcode's simulators, macOS only.
  if (os === "darwin") {
    const sims = await deps.exec("xcrun", ["simctl", "list", "devices", "available"]);
    const has = sims.code === 0 && /iPhone|iPad/.test(sims.stdout);
    out.push({
      name: "iOS simulators",
      ok: has,
      detail: has ? "Xcode has simulators." : sims.code === 0 ? "Xcode has no iPhone or iPad simulator." : "Xcode is not installed.",
      fix: "Install Xcode from the App Store, then Xcode → Settings → Components → iOS",
      needed: "ios",
    });
  }

  const scrcpy = await deps.exec("scrcpy", ["--version"]);
  out.push({ name: "scrcpy", ok: scrcpy.code === 0, detail: scrcpy.code === 0 ? firstLine(scrcpy) : "Not installed: Android bugs will have no video.", fix: installHint("scrcpy", os) });
  const ffmpeg = await deps.exec("ffmpeg", ["-version"]);
  out.push({ name: "ffmpeg", ok: ffmpeg.code === 0, detail: ffmpeg.code === 0 ? "Installed." : "Not installed: bug videos will not be trimmed.", fix: installHint("ffmpeg", os) });

  const ramGb = deps.ramBytes / GB;
  out.push({
    name: "Memory",
    advice: true,
    ok: ramGb >= 16,
    detail: `${Math.round(ramGb)} GB.${ramGb >= 16 ? "" : " 16 GB or more is recommended; hunts may be slow."}`,
  });
  return out;
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorResult> {
  const list = await checks(deps);
  const ready = (platform: "android" | "ios") => {
    const needed = list.filter((c) => c.needed === platform);
    return needed.length > 0 && needed.every((c) => c.ok);
  };
  const platforms = { android: ready("android"), ios: ready("ios") };
  const common = list.filter((c) => c.needed === "all").every((c) => c.ok);
  return { ok: common && (platforms.android || platforms.ios), platforms, ramGb: Math.round(deps.ramBytes / GB), checks: list };
}

const LABEL = { android: "Android", ios: "iOS", all: "Android and iOS" } as const;

/** The report, one line per check, the fix under what is missing. */
export function doctorText(result: DoctorResult): string {
  const lines = result.checks.map((c) => {
    const mark = c.ok ? "✓" : c.needed ? "✗" : "!";
    const scope = c.needed ? ` (${LABEL[c.needed]})` : c.advice ? "" : " (optional)";
    return `${mark} ${c.name}${scope}: ${c.detail}${!c.ok && c.fix ? `\n    ${c.fix}` : ""}`;
  });
  const ready = [result.platforms.android ? "Android" : "", result.platforms.ios ? "iOS" : ""].filter(Boolean);
  lines.push("");
  if (result.ok) lines.push(`Ready to share your ${ready.join(" and ")} devices.`);
  else if (result.checks.some((c) => c.name === NODE_CHECK && !c.ok)) lines.push(`Not ready: Node ${DEVICE_NODE.join(".")} or later is needed.`);
  else if (!ready.length) lines.push("Not ready: set up Android or iOS (one is enough), as shown above.");
  else lines.push("Not ready: maestro-runner is missing.");
  return lines.join("\n");
}
