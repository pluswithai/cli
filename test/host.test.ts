/** The local host (host.ts): start with its keys and environment, the device list, stopping, and cleanup rules. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { access } from "node:fs/promises";
import { approvalSha, bootedSince, deviceRows, pendingRows, HOST_DIR, HostError, leftoverCopies, runDataDir, sharedDevices, staleDataDirs, START_TIMEOUT_MS, startHost, STOP_GRACE_MS, type HostDeps, type HostDevice } from "../src/devices/host.js";
import { fakeHostProcess, flush, type FakeHostProcess } from "./device-fakes.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function deps(proc: FakeHostProcess, over: Partial<HostDeps> = {}) {
  const spawned: Array<{ command: string; args: string[]; opts: { cwd: string; env: Record<string, string> } }> = [];
  const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
  const d: HostDeps = {
    spawnHost: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return proc;
    },
    fileExists: async () => true,
    fetch: (async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, init });
      return init?.method === "POST" ? new Response(null, { status: 204 }) : json({ devices: [{ id: "Pixel_8", name: "Pixel_8", platform: "android", state: "off" }] });
    }) as unknown as typeof fetch,
    hostDir: "/pkg/assets/mobile-host",
    dataDir: "/home/t/.pluswithai/mobile-host/1-ab",
    runnerBin: "/home/t/.maestro-runner/bin/maestro-runner",
    signal: new AbortController().signal,
    ...over,
  };
  return { d, spawned, fetchCalls };
}

afterEach(() => vi.useRealTimers());

describe("startHost", () => {
  it("starts the bundled server on 127.0.0.1 with its own port, two keys and nothing allowed yet", async () => {
    const proc = fakeHostProcess();
    const { d, spawned, fetchCalls } = deps(proc);
    const host = await startHost(d);
    expect(host.base).toBe("http://127.0.0.1:7411");
    const { command, args, opts } = spawned[0]!;
    expect(command).toBe(process.execPath);
    expect(args).toEqual(["/pkg/assets/mobile-host/server.mjs"]);
    expect(opts.cwd).toBe("/pkg/assets/mobile-host");
    expect(opts.env).toEqual({
      MY_DEVICES: "1",
      DEVICE_SOURCE: "local",
      MOBILE_HOST_KEY: host.key,
      MOBILE_LOCAL_KEY: expect.stringMatching(/^[0-9a-f]{48}$/),
      LISTEN_HOST: "127.0.0.1",
      PORT: "0",
      MOBILE_HOST_DATA: "/home/t/.pluswithai/mobile-host/1-ab",
      LOCAL_DEVICE_IDS: "",
      MAESTRO_RUNNER_BIN: "/home/t/.maestro-runner/bin/maestro-runner",
    });
    expect(opts.env.MOBILE_LOCAL_KEY).not.toBe(host.key);

    expect(await host.devices()).toEqual([{ id: "Pixel_8", name: "Pixel_8", platform: "android", booted: false, avd: "Pixel_8" }]);
    await host.allow(["Pixel_8"]);
    expect(fetchCalls[0]!.url).toBe("http://127.0.0.1:7411/devices");
    expect(fetchCalls[0]!.init.headers).toEqual({ "x-pwai-host-key": host.key, "x-pwai-local-key": opts.env.MOBILE_LOCAL_KEY });
    expect(fetchCalls[1]!.init).toMatchObject({ method: "POST", body: '{"devices":["Pixel_8"]}' });

    await host.stop();
    expect(proc.kills).toEqual(["SIGTERM"]);
  });

  it("leaves MAESTRO_RUNNER_BIN out when the host finds maestro-runner itself", async () => {
    const { d, spawned } = deps(fakeHostProcess(), { runnerBin: null });
    await startHost(d);
    expect(spawned[0]!.opts.env).not.toHaveProperty("MAESTRO_RUNNER_BIN");
  });

  it("says when the host refuses to list or take the selection", async () => {
    const { d } = deps(fakeHostProcess(), { fetch: (async () => new Response("", { status: 401 })) as unknown as typeof fetch });
    const host = await startHost(d);
    await expect(host.devices()).rejects.toThrow("would not list the devices (401)");
    await expect(host.allow([])).rejects.toThrow("would not take the selection (401)");
  });

  it("passes on the builds the host asks about, lists them and answers, with the local key", async () => {
    const proc = fakeHostProcess();
    const sha = "a".repeat(64);
    const { d, fetchCalls, spawned } = deps(proc, {
      fetch: (async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        return init?.method === "POST" ? json({ ok: true, waiting: true }) : json({ pending: [{ sha256: sha, name: "Shop", version: "2.1", bundleId: "com.example.shop" }] });
      }) as unknown as typeof fetch,
    });
    const host = await startHost(d);
    const asked: string[] = [];
    host.onBuildQuestion((s) => asked.push(s));
    proc.emitLine(`PWAI_APPROVE {"sha256":"${sha}","name":"Shop"}`);
    proc.emitLine("12:00:00 local: booting iOS simulator");
    expect(asked).toEqual([sha]);
    expect(await host.pendingBuilds()).toEqual([{ sha256: sha, name: "Shop", version: "2.1", bundleId: "com.example.shop" }]);
    await host.answerBuild(sha, true);
    const local = spawned[0]!.opts.env.MOBILE_LOCAL_KEY;
    expect(fetchCalls[0]).toMatchObject({ url: "http://127.0.0.1:7411/approvals", init: { headers: { "x-pwai-local-key": local } } });
    expect(fetchCalls[1]).toMatchObject({ url: "http://127.0.0.1:7411/approvals", init: { method: "POST", body: JSON.stringify({ sha256: sha, approved: true }), headers: { "x-pwai-local-key": local } } });
  });

  it("says when the host refuses to list the builds or take an answer", async () => {
    const { d } = deps(fakeHostProcess(), { fetch: (async () => new Response("", { status: 401 })) as unknown as typeof fetch });
    const host = await startHost(d);
    await expect(host.pendingBuilds()).rejects.toThrow("would not list the builds waiting for approval (401)");
    await expect(host.answerBuild("a".repeat(64), false)).rejects.toThrow("would not take the answer (401)");
  });

  it("says when the bundled host is missing", async () => {
    const { d } = deps(fakeHostProcess(), { fileExists: async () => false });
    await expect(startHost(d)).rejects.toThrow(/missing from the CLI package/);
  });

  it("kills a host that ends before it is ready, with its last lines", async () => {
    const proc = fakeHostProcess({ readyLine: null, output: "Error: Cannot find module 'sharp'\n" });
    const { d } = deps(proc);
    const pending = startHost(d);
    proc.exit(1);
    const err = await pending.catch((e: Error) => e);
    expect(err).toBeInstanceOf(HostError);
    expect((err as Error).message).toContain("Cannot find module 'sharp'");
    expect(proc.kills).toEqual(["SIGTERM"]);
  });

  it("kills a host that never gets ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const proc = fakeHostProcess({ readyLine: null });
    const { d } = deps(proc);
    const pending = startHost(d).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
    expect(((await pending) as Error).message).toContain("did not start in 30 s");
    expect(proc.kills).toEqual(["SIGTERM"]);
  });

  it("stops at Ctrl+C while starting, before or during the wait", async () => {
    const before = new AbortController();
    before.abort();
    const p1 = fakeHostProcess({ readyLine: null });
    await expect(startHost(deps(p1, { signal: before.signal }).d)).rejects.toThrow("Stopped.");
    expect(p1.kills).toEqual(["SIGTERM"]);

    const during = new AbortController();
    const p2 = fakeHostProcess({ readyLine: null });
    const pending = startHost(deps(p2, { signal: during.signal }).d).catch((e: Error) => e);
    await flush();
    during.abort();
    expect(((await pending) as Error).message).toBe("Stopped.");
  });

  it("sends SIGKILL when the host does not stop in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const proc = fakeHostProcess({ exitOnKill: false });
    const host = await startHost(deps(proc).d);
    const stopping = host.stop();
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
    await stopping;
    expect(proc.kills).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reports a host that stops by itself, but not one it stopped", async () => {
    const proc = fakeHostProcess({ output: "boom\n" });
    const host = await startHost(deps(proc).d);
    proc.exit(1);
    expect(await host.stopped).toBe("The mobile host stopped (exit code 1).\nboom");
    const quiet = fakeHostProcess();
    const second = await startHost(deps(quiet).d);
    let said = false;
    void second.stopped.then(() => (said = true));
    await second.stop();
    await flush();
    expect(said).toBe(false);
    const killed = fakeHostProcess();
    const third = await startHost(deps(killed).d);
    killed.exit(null, "SIGSEGV");
    expect(await third.stopped).toBe("The mobile host stopped (SIGSEGV).");
  });

  it("wraps a start failure that is not its own", async () => {
    const proc = fakeHostProcess({ readyLine: null });
    const { d } = deps(proc);
    const pending = startHost(d);
    proc.exit(3);
    await expect(pending).rejects.toThrow("The mobile host did not start: it ended (exit code 3)");
  });

  it("finds the bundled host in this checkout", async () => {
    await expect(access(`${HOST_DIR}/server.mjs`)).resolves.toBeUndefined();
  });
});

describe("builds waiting for approval", () => {
  const sha = "f".repeat(64);
  it("reads the sha256 of an approval line, and nothing else", () => {
    expect(approvalSha(`PWAI_APPROVE {"sha256":"${sha}"}`)).toBe(sha);
    expect(approvalSha(`PWAI_APPROVE {"sha256":"${sha}"}  `)).toBe(sha);
    expect(approvalSha(`12:00:00 PWAI_APPROVE {"sha256":"${sha}"}`)).toBeNull();
    expect(approvalSha('PWAI_APPROVE {"sha256":"short"}')).toBeNull();
    expect(approvalSha('PWAI_APPROVE {"sha256":1}')).toBeNull();
    expect(approvalSha("PWAI_APPROVE {broken}")).toBeNull();
    expect(approvalSha("mobile host on http://127.0.0.1:1")).toBeNull();
  });

  it("lists the host's builds on one row each, leaving out any without a sha256", () => {
    expect(
      pendingRows({
        pending: [
          { sha256: sha, name: "Shop\u001b[2J\nNow", version: "2.1", bundleId: "com.example.shop" },
          { sha256: sha.toUpperCase(), name: "x" },
          { sha256: sha },
          { name: "no hash" },
          "junk",
        ],
      }),
    ).toEqual([
      { sha256: sha, name: "Shop[2J Now", version: "2.1", bundleId: "com.example.shop" },
      { sha256: sha, name: "an app", version: "", bundleId: "" },
    ]);
    expect(pendingRows(null)).toEqual([]);
    expect(pendingRows({ pending: "x" })).toEqual([]);
  });
});

describe("device rows", () => {
  it("reads the host's list", () => {
    expect(
      deviceRows({
        devices: [
          { id: "emulator-5554", name: "Pixel_8", platform: "android", model: "Pixel 8", state: "booted" },
          { id: "R58M", name: "Galaxy", platform: "android", state: "booted", usb: true },
          { id: "UDID-1", name: "iPhone 16", platform: "ios", model: "iPhone 16", os: "26.5", state: "off" },
          { id: "R58N", name: "Redmi", platform: "android", os: "12", state: "booted", usb: true, locked: true },
          { id: "R58O", name: "Moto", platform: "android", state: "booted", usb: true, locked: "yes" },
          { id: "UDID-2", platform: "ios", state: "booted", usb: true, locked: true },
          { id: "", platform: "ios" },
          { id: "x", platform: "web" },
          "junk",
        ],
      }),
    ).toEqual([
      { id: "emulator-5554", name: "Pixel_8", platform: "android", booted: true, model: "Pixel 8", avd: "Pixel_8" },
      { id: "R58M", name: "Galaxy", platform: "android", booted: true, usb: true },
      { id: "UDID-1", name: "iPhone 16", platform: "ios", booted: false, model: "iPhone 16", os: "26.5" },
      { id: "R58N", name: "Redmi", platform: "android", booted: true, usb: true, locked: true, os: "12" },
      { id: "R58O", name: "Moto", platform: "android", booted: true, usb: true },
      { id: "UDID-2", name: "UDID-2", platform: "ios", booted: true },
    ]);
    expect(deviceRows(null)).toEqual([]);
    expect(deviceRows({ devices: "x" })).toEqual([]);
  });

  it("keeps names on one row without control characters, and leaves out an id that is not printable", () => {
    expect(
      deviceRows({
        devices: [
          { id: "UDID-1", name: "iPhone\n16\u001b]0;x\u0007", platform: "ios", model: "iPhone\t16", os: "26.5\u001b[2J", state: "off" },
          { id: "UDID-2", name: "\u001b\u0007\t", platform: "ios", model: "\n", state: "off" },
          { id: "UDID-3\u001b[2J", name: "Bad", platform: "ios", state: "off" },
          { id: "UDID 4\n", name: "Bad", platform: "ios", state: "off" },
        ],
      }),
    ).toEqual([
      { id: "UDID-1", name: "iPhone 16]0;x", platform: "ios", booted: false, model: "iPhone 16", os: "26.5[2J" },
      { id: "UDID-2", name: "UDID-2", platform: "ios", booted: false },
    ]);
  });

  const avd: HostDevice = { id: "Pixel_8", name: "Pixel_8", platform: "android", booted: false, avd: "Pixel_8" };
  const sim: HostDevice = { id: "UDID-1", name: "iPhone 16", platform: "ios", booted: false, model: "iPhone 16", os: "26.5" };
  const usb: HostDevice = { id: "R58M", name: "Galaxy", platform: "android", booted: true, usb: true };

  it("tells the server whether each picked device runs", () => {
    const now: HostDevice[] = [{ ...avd, id: "emulator-5556", booted: true }, { ...sim, booted: true }, usb];
    expect(sharedDevices([avd, sim, usb], now)).toEqual([
      { id: "Pixel_8", name: "Pixel_8", platform: "android", state: "booted" },
      { id: "UDID-1", name: "iPhone 16", platform: "ios", model: "iPhone 16", os: "26.5", state: "booted" },
      { id: "R58M", name: "Galaxy", platform: "android", usb: true, state: "booted" },
    ]);
    expect(sharedDevices([avd, sim], [avd, sim]).map((d) => d.state)).toEqual(["off", "off"]);
  });

  it("stops only what was off at the start and runs now", () => {
    const runningAtStart: HostDevice = { id: "emulator-5554", name: "Pixel_8", platform: "android", booted: true, avd: "Pixel_8" };
    const start = [avd, sim, runningAtStart, { ...sim, id: "UDID-9", booted: false }];
    const now: HostDevice[] = [runningAtStart, { ...runningAtStart, id: "emulator-5556" }, { ...sim, booted: true }, { id: "other", name: "Other", platform: "android", booted: true, avd: "Other" }];
    expect(bootedSince(start, ["Pixel_8", "UDID-1", "UDID-9", "emulator-5554"], now)).toEqual([
      { platform: "android", id: "emulator-5556" },
      { platform: "ios", id: "UDID-1" },
    ]);
  });
});

describe("simulator copies left behind", () => {
  const listing = (stdout: string) => async () => ({ code: 0, stdout, stderr: "" });
  it("reads none from anything but simctl's device list", async () => {
    for (const out of ["", "xcrun: error", "null", '{"devices":[]}', '{"devices":"x"}']) expect(await leftoverCopies(listing(out), () => false)).toEqual([]);
  });
  it("takes a copy of a host that is gone, by its udid, and nothing without a name", async () => {
    const doc = { devices: { "iOS-26": [{ udid: "A" }, { udid: "B", name: "X (pluswithai copy 5-1)" }] } };
    expect(await leftoverCopies(listing(JSON.stringify(doc)), () => false)).toEqual(["B"]);
  });
});

describe("data folders", () => {
  it("one per run, and the ones of finished runs are swept", () => {
    expect(runDataDir("/r", 42)).toMatch(/^\/r\/42-[0-9a-f]{8}$/);
    expect(staleDataDirs(["42-ab12", "7-cd34", "builds", "runs"], (pid) => pid === 42)).toEqual(["7-cd34", "builds", "runs"]);
  });
});
