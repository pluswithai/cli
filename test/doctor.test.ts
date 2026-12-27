/** `pluswithai doctor`: one platform is enough, maestro-runner is needed, hints follow the OS. */
import { describe, expect, it } from "vitest";
import { doctorText, emulatorPath, nodeFits, phonesOnUsb, runDoctor, type DoctorDeps } from "../src/devices/doctor.js";
import type { ExecResult } from "../src/devices/doctor.js";
import { GB, missing, ok } from "./device-fakes.js";

const RUNNER = { path: "/home/t/.maestro-runner/bin/maestro-runner", version: "1.1.31" };

function deps(tools: Record<string, ExecResult>, over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    exec: async (command) => tools[command] ?? missing,
    ramBytes: 32 * GB,
    platform: "darwin",
    env: {},
    home: "/home/t",
    runner: RUNNER,
    nodeVersion: "24.14.0",
    ...over,
  };
}

const ANDROID = { adb: { code: 0, stdout: "", stderr: "Android Debug Bridge version 1.0.41\nVersion 35" }, emulator: ok("INFO    | something\nPixel_8\n\n") };
const IOS = { xcrun: ok("== Devices ==\n    iPhone 16 (A) (Shutdown)") };

describe("runDoctor", () => {
  it("is ready with both platforms", async () => {
    const r = await runDoctor(deps({ ...ANDROID, ...IOS, scrcpy: ok("scrcpy 3.1"), ffmpeg: ok() }));
    expect(r).toMatchObject({ ok: true, platforms: { android: true, ios: true }, ramGb: 32 });
    expect(r.checks.map((c) => c.name)).toEqual(["Node.js", "maestro-runner", "adb", "Android device", "iOS simulators", "scrcpy", "ffmpeg", "Memory"]);
    expect(doctorText(r)).toContain("Ready to share your Android and iOS devices.");
    expect(doctorText(r)).toContain("✓ adb (Android): Android Debug Bridge version 1.0.41");
    expect(doctorText(r)).toContain("✓ maestro-runner (Android and iOS): 1.1.31 (/home/t/.maestro-runner/bin/maestro-runner)");
  });

  it("is ready with Android alone, or iOS alone", async () => {
    const android = await runDoctor(deps(ANDROID));
    expect(android).toMatchObject({ ok: true, platforms: { android: true, ios: false } });
    expect(doctorText(android)).toContain("Ready to share your Android devices.");
    const ios = await runDoctor(deps(IOS));
    expect(ios).toMatchObject({ ok: true, platforms: { android: false, ios: true } });
    expect(doctorText(ios)).toContain("✗ adb (Android): Not installed.\n    brew install --cask android-platform-tools");
    expect(doctorText(ios)).toContain("! scrcpy (optional): Not installed: Android bugs will have no video.\n    brew install scrcpy");
  });

  it("is not ready without a platform, or without maestro-runner", async () => {
    const none = await runDoctor(deps({}));
    expect(none.ok).toBe(false);
    expect(doctorText(none)).toContain("Not ready: set up Android or iOS (one is enough)");
    expect(doctorText(none)).toContain("Xcode is not installed.");
    expect(doctorText(none)).toContain("The Android SDK emulator is not installed, and no phone is on USB.");
    const noRunner = await runDoctor(deps(ANDROID, { runner: null }));
    expect(noRunner).toMatchObject({ ok: false, platforms: { android: true } });
    expect(doctorText(noRunner)).toContain("pluswithai device connect installs it (version 1.1.31) after asking");
    expect(doctorText(noRunner)).toContain("Not ready: maestro-runner is missing.");
  });

  it("finds the SDK's emulator when it is not on PATH, and says when there is no AVD", async () => {
    const seen: string[] = [];
    const r = await runDoctor(
      deps(
        { adb: ok("adb"), "/sdk/emulator/emulator": ok("Pixel_9\n") },
        {
          env: { ANDROID_HOME: "/sdk" },
          exec: async (command) => {
            seen.push(command);
            return ({ adb: ok("adb"), "/sdk/emulator/emulator": ok("Pixel_9\n") } as Record<string, ExecResult>)[command] ?? missing;
          },
        },
      ),
    );
    expect(seen).toContain("/sdk/emulator/emulator");
    expect(r.checks.find((c) => c.name === "Android device")!.detail).toBe("Pixel_9");
    const noAvd = await runDoctor(deps({ adb: ok("adb"), emulator: ok("") }));
    expect(noAvd.checks.find((c) => c.name === "Android device")!.detail).toBe("No virtual device yet, and no phone on USB.");
    const noSim = await runDoctor(deps({ xcrun: ok("== Devices ==") }));
    expect(noSim.checks.find((c) => c.name === "iOS simulators")!.detail).toBe("Xcode has no iPhone or iPad simulator.");
  });

  it("is ready for Android with a phone on USB and no emulator", async () => {
    const withPhones = (devices: string, over: Record<string, ExecResult> = {}) =>
      runDoctor(deps({}, { exec: async (command, args) => (command === "adb" ? ok(args[0] === "devices" ? `List of devices attached\n${devices}` : "adb") : (over[command] ?? missing)) }));
    const device = (r: Awaited<ReturnType<typeof runDoctor>>) => r.checks.find((c) => c.name === "Android device")!;

    const phone = await withPhones("r58m\tdevice\n");
    expect(phone).toMatchObject({ ok: true, platforms: { android: true, ios: false } });
    expect(device(phone).detail).toBe("1 phone on USB");
    expect(device(await withPhones("r58m\tdevice\n192.168.1.7:5555\tdevice\n", { emulator: ok("Pixel_8\n") })).detail).toBe("Pixel_8, 2 phones on USB");

    // Plugged in, and the person has not allowed this computer on the phone.
    const waiting = await withPhones("r58m\tunauthorized\n");
    expect(waiting.platforms.android).toBe(false);
    expect(doctorText(waiting)).toContain('✗ Android device (Android): The phone on USB has not allowed this computer yet.\n    Unlock the phone and accept "Allow USB debugging"');
    // A running emulator is not a phone.
    expect((await withPhones("emulator-5554\tdevice\n")).platforms.android).toBe(false);
  });

  it("reads adb's list of phones", () => {
    expect(phonesOnUsb("List of devices attached\n")).toEqual({ ready: 0, waiting: 0 });
    expect(phonesOnUsb("* daemon started successfully\nList of devices attached\nr58m\tdevice\r\nabc\tunauthorized\nxyz\toffline\nemulator-5554\tdevice\n")).toEqual({ ready: 1, waiting: 1 });
  });

  it("gives Linux and Windows hints, and skips iOS off macOS", async () => {
    const linux = await runDoctor(deps({}, { platform: "linux" }));
    expect(linux.checks.map((c) => c.name)).not.toContain("iOS simulators");
    expect(doctorText(linux)).toContain("sudo apt-get install -y adb  (or install Android Studio)");
    expect(doctorText(linux)).toContain("sudo apt-get install -y ffmpeg");
    const win = await runDoctor(deps({}, { platform: "win32", runner: null }));
    expect(doctorText(win)).toContain("winget install --exact --id Google.PlatformTools --accept-source-agreements --accept-package-agreements");
    expect(doctorText(win)).toContain("Not available on Windows: use WSL.");
    expect(doctorText(win)).not.toContain("brew");
    const other = await runDoctor(deps({}, { platform: "freebsd" }));
    expect(doctorText(other)).toContain("Install adb with your package manager");
  });

  it("warns below 16 GB, without refusing", async () => {
    const small = await runDoctor(deps(ANDROID, { ramBytes: 8 * GB }));
    expect(small.ok).toBe(true);
    expect(doctorText(small)).toContain("! Memory: 8 GB. 16 GB or more is recommended; hunts may be slow.");
    const tiny = await runDoctor(deps(ANDROID, { ramBytes: 4 * GB }));
    expect(tiny.checks.at(-1)!.detail).toBe("4 GB. 16 GB or more is recommended; hunts may be slow.");
    const big = await runDoctor(deps(ANDROID, { ramBytes: 64 * GB }));
    expect(big.checks.at(-1)!.detail).toBe("64 GB.");
  });
});

describe("emulatorPath", () => {
  it("follows each OS's SDK location", () => {
    expect(emulatorPath({ ANDROID_SDK_ROOT: "/r" }, "linux", "/h")).toBe("/r/emulator/emulator");
    expect(emulatorPath({}, "darwin", "/h")).toBe("/h/Library/Android/sdk/emulator/emulator");
    expect(emulatorPath({}, "linux", "/h")).toBe("/h/Android/Sdk/emulator/emulator");
    expect(emulatorPath({ LOCALAPPDATA: "C:\\L" }, "win32", "C:\\h")).toBe("C:\\L\\Android\\Sdk\\emulator\\emulator.exe");
    expect(emulatorPath({}, "win32", "C:\\h")).toBe("C:\\h\\AppData\\Local\\Android\\Sdk\\emulator\\emulator.exe");
  });
});

describe("the Node.js the device host needs", () => {
  it("is 20.9 or later", () => {
    for (const v of ["20.9.0", "v20.9.0", "20.10.1", "22.0.0", "24.14.0"]) expect(nodeFits(v)).toBe(true);
    for (const v of ["18.3.0", "v18.20.4", "20.8.1", "19.9.0", "", "x"]) expect(nodeFits(v)).toBe(false);
  });

  it("is not ready on an older Node, whatever else is there, and says what to install", async () => {
    const r = await runDoctor(deps({ ...ANDROID, ...IOS }, { nodeVersion: "18.20.4" }));
    expect(r.ok).toBe(false);
    expect(doctorText(r)).toContain("✗ Node.js (Android and iOS): 18.20.4: sharing devices needs Node 20.9 or later.\n    Install Node 20.9 or later (https://nodejs.org), then install @pluswithai/cli again");
    expect(doctorText(r)).toContain("Not ready: Node 20.9 or later is needed.");
  });
});
