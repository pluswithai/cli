import { describe, expect, it, vi } from "vitest";
import { offerInstall, stage, type FixDeps } from "../src/devices/fix.js";
import { runDoctor, type DoctorResult } from "../src/devices/doctor.js";
import { palette } from "../src/terminal.js";
import { fakeIo, GB, missing, ok, READY_TOOLS, scriptedPrompt } from "./device-fakes.js";

const doctorOf = (tools: typeof READY_TOOLS): Promise<DoctorResult> =>
  runDoctor({
    exec: fakeIo(tools).exec,
    ramBytes: 32 * GB,
    platform: "darwin",
    env: {},
    home: "/home/t",
    runner: { version: "1.1.31", path: "/home/t/.maestro-runner/bin/maestro-runner" },
    nodeVersion: "24.14.0",
  });

const NO_SCRCPY_FFMPEG = { ...READY_TOOLS, scrcpy: missing, ffmpeg: missing };
const BREW = { ...NO_SCRCPY_FFMPEG, brew: ok("Homebrew 4.6.0") };

function setup(tools: typeof READY_TOOLS, answers: string[][], runCodes: Array<number | null> = []) {
  const io = fakeIo(tools, { run: vi.fn(async () => (runCodes.length ? runCodes.shift()! : 0)) });
  const lines: string[] = [];
  const prompt = scriptedPrompt(answers);
  const fixed = { ...READY_TOOLS };
  const deps: FixDeps = {
    device: io,
    prompt,
    palette: palette(false),
    platform: "darwin",
    out: (text) => lines.push(text),
    recheck: () => doctorOf(fixed),
  };
  return { io, lines, prompt, deps };
}

describe("offerInstall", () => {
  it("stage: the numbered header without the margin", () => {
    expect(stage(palette(false), 2, "Choose what to install")).toBe("02/03  Choose what to install");
  });

  it("nothing installable is missing: no question", async () => {
    const s = setup(READY_TOOLS, []);
    expect(await offerInstall(s.deps, await doctorOf({ ...READY_TOOLS, emulator: missing }))).toBeNull();
    expect(s.lines).toEqual([]);
    expect(s.prompt.written).toEqual([]);
  });

  it("no package manager: says how to get one and asks nothing", async () => {
    const s = setup(NO_SCRCPY_FFMPEG, []);
    expect(await offerInstall(s.deps, await doctorOf(NO_SCRCPY_FFMPEG))).toBeNull();
    expect(s.lines).toEqual(["! Install Homebrew from https://brew.sh, then try again."]);
    expect(s.io.run).not.toHaveBeenCalled();
  });

  it("picks both, confirms, installs each with the shown command, then checks again", async () => {
    const s = setup(BREW, [["return"], ["return"]], [0, 1]);
    const after = await offerInstall(s.deps, await doctorOf(BREW));
    expect(after?.ok).toBe(true);
    expect(s.io.run).toHaveBeenNthCalledWith(1, "brew", ["install", "scrcpy"]);
    expect(s.io.run).toHaveBeenNthCalledWith(2, "brew", ["install", "ffmpeg"]);
    expect(s.lines).toEqual([
      "",
      "02/03  Choose what to install",
      "",
      "03/03  Installing",
      "$ brew install scrcpy",
      "✓ scrcpy installed",
      "$ brew install ffmpeg",
      "✗ ffmpeg could not be installed",
      "",
    ]);
  });

  it("apt: says it updates the package list, does it once first, and goes on when that fails", async () => {
    const s = setup({ ...BREW, "apt-get": ok("apt 2.6.1") }, [["return"], ["return"]], [100, 0, 0]);
    s.deps.platform = "linux";
    expect(await offerInstall(s.deps, await doctorOf(BREW))).not.toBeNull();
    expect(s.prompt.written.join("")).toContain("Update the package list and install scrcpy, ffmpeg with apt?");
    expect(s.io.run).toHaveBeenNthCalledWith(1, "sudo", ["apt-get", "update"]);
    expect(s.io.run).toHaveBeenNthCalledWith(2, "sudo", ["apt-get", "install", "-y", "scrcpy"]);
    expect(s.io.run).toHaveBeenCalledTimes(3);
    expect(s.lines.slice(3, 6)).toEqual(["03/03  Installing", "$ sudo apt-get update", "! The package list could not be updated."]);
  });

  it("apt: a working update prints no warning", async () => {
    const s = setup({ ...BREW, "apt-get": ok("apt 2.6.1") }, [["return"], ["return"]]);
    s.deps.platform = "linux";
    await offerInstall(s.deps, await doctorOf(BREW));
    expect(s.lines).not.toContain("! The package list could not be updated.");
  });

  it("only the picked ones are installed", async () => {
    const s = setup(BREW, [["space", "return"], ["return"]]);
    await offerInstall(s.deps, await doctorOf(BREW));
    expect(s.io.run).toHaveBeenCalledTimes(1);
    expect(s.io.run).toHaveBeenCalledWith("brew", ["install", "ffmpeg"]);
  });

  it.each([
    ["the list is cancelled", [["escape"]]],
    ["nothing is picked", [["a", "return"]]],
    ["the install is declined", [["return"], ["right", "return"]]],
    ["the confirm is cancelled", [["return"], ["escape"]]],
  ])("%s: nothing runs", async (_case, answers) => {
    const s = setup(BREW, answers);
    expect(await offerInstall(s.deps, await doctorOf(BREW))).toBeNull();
    expect(s.lines.at(-1)).toBe("Nothing installed.");
    expect(s.io.run).not.toHaveBeenCalled();
  });
});
