/** maestro-runner: found where it lives, or installed from its pinned, checksummed release (the download is faked). */
import { describe, expect, it, vi } from "vitest";
import { findRunner, installRunner, RUNNER_SHA256, RUNNER_VERSION, runnerTarget, runnerUrl, type RunnerIo } from "../src/devices/runner.js";
import { missing, ok } from "./device-fakes.js";

const exec = (tools: Record<string, { code: number | null; stdout: string; stderr: string }>) =>
  vi.fn(async (command: string, args: string[]) => tools[`${command} ${args.join(" ")}`] ?? tools[command] ?? missing);

describe("runnerTarget", () => {
  it("names the release for macOS and Linux, on arm64 and x64", () => {
    expect(runnerTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(runnerTarget("darwin", "x64")).toBe("darwin-amd64");
    expect(runnerTarget("linux", "x64")).toBe("linux-amd64");
    expect(runnerTarget("linux", "arm64")).toBe("linux-arm64");
    expect(runnerTarget("win32", "x64")).toBeNull();
    expect(runnerTarget("linux", "ia32")).toBeNull();
    for (const t of ["darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64"]) expect(RUNNER_SHA256[t]).toMatch(/^[0-9a-f]{64}$/);
    expect(runnerUrl("darwin-arm64")).toBe(`https://github.com/devicelab-dev/maestro-runner/releases/download/v${RUNNER_VERSION}/maestro-runner-${RUNNER_VERSION}-darwin-arm64.tar.gz`);
  });
});

describe("findRunner", () => {
  it("prefers MAESTRO_RUNNER_BIN, then ~/.maestro-runner, then PATH", async () => {
    const tools = { "/custom/mr": ok("maestro-runner 1.2.0"), "/h/.maestro-runner/bin/maestro-runner": ok("maestro-runner v1.1.31"), which: ok("/usr/local/bin/maestro-runner\n"), "/usr/local/bin/maestro-runner": ok("maestro-runner 1.0.0") };
    expect(await findRunner({ exec: exec(tools) }, { MAESTRO_RUNNER_BIN: "/custom/mr" }, "/h", "darwin")).toEqual({ path: "/custom/mr", version: "1.2.0" });
    expect(await findRunner({ exec: exec(tools) }, {}, "/h", "darwin")).toEqual({ path: "/h/.maestro-runner/bin/maestro-runner", version: "1.1.31" });
    expect(await findRunner({ exec: exec({ which: tools.which, "/usr/local/bin/maestro-runner": tools["/usr/local/bin/maestro-runner"] }) }, {}, "/h", "linux")).toEqual({ path: "/usr/local/bin/maestro-runner", version: "1.0.0" });
  });

  it("finds nothing when no candidate answers with a version", async () => {
    expect(await findRunner({ exec: exec({ which: { code: 1, stdout: "", stderr: "" }, "/h/.maestro-runner/bin/maestro-runner": ok("garbage") }) }, {}, "/h", "darwin")).toBeNull();
    const windows = exec({});
    expect(await findRunner({ exec: windows }, {}, "C:\\h", "win32")).toBeNull();
    expect(windows.mock.calls.map((c) => c[0])).not.toContain("which");
  });
});

function io(over: Partial<RunnerIo> = {}, tools: Record<string, { code: number | null; stdout: string; stderr: string }> = {}) {
  const calls = { download: [] as string[], removed: [] as string[], made: [] as string[], copied: [] as Array<[string, string]>, renamed: [] as Array<[string, string]> };
  const runner: RunnerIo = {
    exec: exec({ tar: ok(""), chmod: ok(""), xattr: ok(""), "/h/.maestro-runner/bin/maestro-runner": ok("maestro-runner 1.1.31"), ...tools }),
    download: async (url) => {
      calls.download.push(url);
      return RUNNER_SHA256["darwin-arm64"]!;
    },
    makeDir: async (p) => {
      calls.made.push(p);
    },
    removeDir: async (p) => {
      calls.removed.push(p);
    },
    copyDir: async (from, to) => {
      calls.copied.push([from, to]);
    },
    fileExists: async (p) => p.endsWith("unpacked/maestro-runner/bin"),
    rename: async (from, to) => {
      calls.renamed.push([from, to]);
    },
    ...over,
  };
  return { runner, calls };
}

const opts = (over: Partial<{ platform: string; arch: string }> = {}) => ({ home: "/h", platform: "darwin", arch: "arm64", signal: new AbortController().signal, log: vi.fn(), ...over });

describe("installRunner", () => {
  it("downloads the pinned release, checks it, and unpacks it into ~/.maestro-runner", async () => {
    const { runner, calls } = io();
    const o = opts();
    expect(await installRunner(runner, o)).toEqual({ path: "/h/.maestro-runner/bin/maestro-runner", version: RUNNER_VERSION });
    expect(calls.download).toEqual([runnerUrl("darwin-arm64")]);
    expect(calls.copied).toEqual([[`/h/.pluswithai/runner-download-${process.pid}/unpacked/maestro-runner`, "/h/.maestro-runner"]]);
    expect(calls.removed).toEqual([`/h/.pluswithai/runner-download-${process.pid}`, `/h/.pluswithai/runner-download-${process.pid}`]);
    const run = (runner.exec as ReturnType<typeof vi.fn>).mock.calls.map((c) => `${c[0]} ${(c[1] as string[]).join(" ")}`);
    expect(run).toContain("chmod +x /h/.maestro-runner/bin/maestro-runner");
    expect(run).toContain("xattr -d com.apple.quarantine /h/.maestro-runner/bin/maestro-runner");
    expect(o.log).toHaveBeenCalledWith(`Installed maestro-runner ${RUNNER_VERSION} in /h/.maestro-runner.`);
  });

  it("moves a binary left at the root into bin/, and skips the quarantine step on Linux", async () => {
    const { runner, calls } = io({
      fileExists: async (p) => p === "/h/.maestro-runner/maestro-runner",
      download: async () => RUNNER_SHA256["linux-amd64"]!,
    });
    await installRunner(runner, opts({ platform: "linux", arch: "x64" }));
    expect(calls.copied[0]![0]).toBe(`/h/.pluswithai/runner-download-${process.pid}/unpacked`);
    expect(calls.renamed).toEqual([["/h/.maestro-runner/maestro-runner", "/h/.maestro-runner/bin/maestro-runner"]]);
    expect((runner.exec as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).not.toContain("xattr");
  });

  it("refuses a download that does not match its checksum, and installs nothing", async () => {
    const { runner, calls } = io({ download: async () => "0".repeat(64) });
    await expect(installRunner(runner, opts())).rejects.toThrow("does not match its checksum");
    expect(calls.copied).toEqual([]);
    expect(calls.removed).toHaveLength(2);
  });

  it("removes the download folder when the download itself fails (a full disk)", async () => {
    const { runner, calls } = io({ download: async () => Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" })) });
    await expect(installRunner(runner, opts())).rejects.toThrow("no space left");
    expect(calls.copied).toEqual([]);
    expect(calls.removed).toEqual([`/h/.pluswithai/runner-download-${process.pid}`, `/h/.pluswithai/runner-download-${process.pid}`]);
  });

  it("refuses computers it has no build for, broken archives and binaries that do not run", async () => {
    await expect(installRunner(io().runner, opts({ platform: "win32", arch: "x64" }))).rejects.toThrow("no build for win32/x64");
    await expect(installRunner(io({}, { tar: { code: 2, stdout: "", stderr: "gzip: not in gzip format" } }).runner, opts())).rejects.toThrow("could not be unpacked: gzip");
    await expect(installRunner(io({}, { "/h/.maestro-runner/bin/maestro-runner": { code: 1, stdout: "", stderr: "bad CPU type" } }).runner, opts())).rejects.toThrow("does not run: bad CPU type");
    await expect(installRunner(io({}, { tar: { code: 1, stdout: "tar: truncated", stderr: "" } }).runner, opts())).rejects.toThrow("could not be unpacked: tar: truncated");
    await expect(installRunner(io({}, { "/h/.maestro-runner/bin/maestro-runner": { code: 126, stdout: "exec format error", stderr: "" } }).runner, opts())).rejects.toThrow("does not run: exec format error");
  });

  it("finds a nested binary without a bin folder", async () => {
    const { runner, calls } = io({ fileExists: async (p) => p.endsWith("unpacked/maestro-runner/maestro-runner") });
    await installRunner(runner, opts());
    expect(calls.copied[0]![0]).toMatch(/unpacked\/maestro-runner$/);
  });
});
