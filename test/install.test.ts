/** Installing what `pluswithai doctor` found missing: fixed commands per package manager, run without a shell. */
import { describe, expect, it, vi } from "vitest";
import { runDoctor, type DoctorResult, type ExecResult } from "../src/devices/doctor.js";
import { detectManager, INSTALLS, installPlan, managerHint, refreshStep, runStep, type InstallStep } from "../src/devices/install.js";
import { GB, missing, ok } from "./device-fakes.js";

const doctor = (tools: Record<string, ExecResult>, platform = "darwin"): Promise<DoctorResult> =>
  runDoctor({ exec: async (command) => tools[command] ?? missing, ramBytes: 32 * GB, platform, env: {}, home: "/h", runner: null, nodeVersion: "24.14.0" });

describe("INSTALLS", () => {
  it("has a fixed command for every tool and manager", () => {
    expect(INSTALLS.adb.brew).toEqual({ command: "brew", args: ["install", "--cask", "android-platform-tools"] });
    expect(INSTALLS.scrcpy.winget).toEqual({ command: "winget", args: ["install", "--exact", "--id", "Genymobile.scrcpy", "--accept-source-agreements", "--accept-package-agreements"] });
    expect(INSTALLS.ffmpeg.apt).toEqual({ command: "sudo", args: ["apt-get", "install", "-y", "ffmpeg"] });
  });
});

describe("detectManager", () => {
  it("picks the system's manager only when it is installed", async () => {
    const exec = vi.fn(async (command: string): Promise<ExecResult> => (command === "missing" ? missing : ok("1.0")));
    expect(await detectManager(exec, "darwin")).toBe("brew");
    expect(await detectManager(exec, "win32")).toBe("winget");
    expect(await detectManager(exec, "linux")).toBe("apt");
    expect(exec.mock.calls.map((c) => c.join(" "))).toEqual(["brew --version", "winget --version", "apt-get --version"]);
    expect(await detectManager(async () => missing, "linux")).toBeNull();
    expect(await detectManager(async () => ({ code: 1, stdout: "", stderr: "" }), "darwin")).toBeNull();
    expect(await detectManager(exec, "freebsd")).toBeNull();
    expect(exec).toHaveBeenCalledTimes(3);
  });
});

describe("installPlan", () => {
  it("lists the failed installable checks in doctor order", async () => {
    const result = await doctor({ scrcpy: ok("scrcpy 3.1") });
    const plan = installPlan(result, "brew");
    expect(plan.map((s) => s.tool)).toEqual(["adb", "ffmpeg"]);
    expect(plan[0]).toEqual({ tool: "adb", manager: "brew", command: "brew", args: ["install", "--cask", "android-platform-tools"], display: "brew install --cask android-platform-tools" });
    expect(installPlan(result, "apt").map((s) => s.display)).toEqual(["sudo apt-get install -y adb", "sudo apt-get install -y ffmpeg"]);
    expect(installPlan(result, "winget")[1]!.display).toBe("winget install --exact --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements");
  });

  it("is empty when nothing installable is missing, and never shares the table's arrays", async () => {
    expect(installPlan(await doctor({ adb: ok("adb"), scrcpy: ok("s"), ffmpeg: ok("f") }), "brew")).toEqual([]);
    const [step] = installPlan(await doctor({}), "brew");
    step!.args.push("--evil");
    expect(INSTALLS.adb.brew.args).not.toContain("--evil");
  });
});

describe("managerHint", () => {
  it("says how to get the manager", () => {
    expect(managerHint("darwin")).toContain("https://brew.sh");
    expect(managerHint("win32")).toContain("App Installer from the Microsoft Store");
    expect(managerHint("linux")).toContain("distribution's package manager");
  });
});

describe("runStep", () => {
  const step: InstallStep = { tool: "scrcpy", manager: "apt", command: "sudo", args: ["apt-get", "install", "-y", "scrcpy"], display: "sudo apt-get install -y scrcpy" };

  it("runs the step's command and arguments, true only on exit code 0", async () => {
    const run = vi.fn(async () => 0);
    expect(await runStep({ run }, step)).toBe(true);
    expect(run).toHaveBeenCalledWith("sudo", ["apt-get", "install", "-y", "scrcpy"]);
    expect(await runStep({ run: async () => 100 }, step)).toBe(false);
    expect(await runStep({ run: async () => null }, step)).toBe(false);
  });
});

describe("refreshStep", () => {
  it("apt updates its package list first; brew and winget need nothing", () => {
    expect(refreshStep("apt")).toEqual({ command: "sudo", args: ["apt-get", "update"], display: "sudo apt-get update" });
    expect(refreshStep("brew")).toBeNull();
    expect(refreshStep("winget")).toBeNull();
  });
});
