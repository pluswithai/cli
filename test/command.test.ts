/**
 * `device connect` from start to cleanup (command.ts), over a fake computer:
 * checks, maestro-runner with consent, the host, the pick, the link, and
 * what Ctrl+C leaves behind (nothing).
 */
import { describe, expect, it, vi } from "vitest";
import { deviceConnect, type ConnectOptions, type DeviceOutcome } from "../src/devices/command.js";
import { RUNNER_SHA256 } from "../src/devices/runner.js";
import type { ExecResult } from "../src/devices/doctor.js";
import { FakeSocket, fakeHostProcess, fakeIo, flush, GB, missing, ok, READY_TOOLS, scriptedPrompt, type FakeIo } from "./device-fakes.js";
import { palette } from "../src/terminal.js";
import type { DeviceIo } from "../src/devices/command.js";

const HOST = "http://127.0.0.1:7411";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const AVD = { id: "Pixel_8", name: "Pixel_8", platform: "android", state: "off" };
const SIM = { id: "UDID-1", name: "iPhone 16", platform: "ios", model: "iOS 18", state: "booted" };

function setup(over: { tools?: Record<string, ExecResult>; io?: Partial<DeviceIo>; opts?: Partial<ConnectOptions>; listings?: unknown[]; ticket?: () => Response; waiting?: unknown[] } = {}) {
  const sockets: FakeSocket[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let interrupt: (() => void) | null = null;
  let removed = 0;
  const listings = over.listings ?? [{ devices: [AVD, SIM] }];
  let listCalls = 0;
  const hostCalls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/devices/ticket")) return over.ticket ? over.ticket() : json({ ticket: "tk" });
    hostCalls.push({ url, ...(init ? { init } : {}) });
    if (url === `${HOST}/devices` && init?.method === "POST") return new Response(null, { status: 204 });
    if (url === `${HOST}/approvals`) return json(init?.method === "POST" ? { ok: true, waiting: true } : { pending: over.waiting ?? [] });
    if (url === `${HOST}/devices`) {
      const listing = listings[Math.min(listCalls++, listings.length - 1)];
      return listing === "fail" ? new Response("", { status: 500 }) : json(listing);
    }
    return json({});
  });
  const io: FakeIo = fakeIo(over.tools ?? READY_TOOLS, {
    openSocket: async () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    listDir: async () => ["4242-aa11", "999-bb22", "builds"],
    pidAlive: (pid) => pid === 4242,
    ...over.io,
  });
  const opts: ConnectOptions = {
    apiUrl: "https://api.example",
    machineId: "m-12345678",
    token: async () => "tok",
    fetch: fetchFn as unknown as typeof fetch,
    env: {},
    devices: [],
    all: true,
    useOpen: false,
    useUsb: false,
    yes: false,
    name: undefined,
    account: undefined,
    hostDir: "/pkg/assets/mobile-host",
    tty: true,
    readText: async () => null,
    writePrivate: async () => {},
    version: "0.7.0",
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    onInterrupt: (h) => {
      interrupt = h;
      return () => {
        removed++;
        interrupt = null;
      };
    },
    ...over.opts,
  };
  let result: DeviceOutcome | undefined;
  const run = deviceConnect(io, opts).then((r) => (result = r));
  return {
    io,
    out,
    err,
    sockets,
    hostCalls,
    run,
    result: () => result,
    interrupt: () => interrupt?.(),
    removedInterrupt: () => removed,
  };
}

describe("device connect", () => {
  it("checks, starts the host, shares the pick, and cleans everything up on Ctrl+C", async () => {
    const proc = fakeHostProcess();
    const h = setup({
      io: { spawnHost: () => proc },
      // At the start the AVD is off; when it ends, the host had booted it as emulator-5556.
      listings: [{ devices: [AVD, SIM] }, { devices: [AVD, SIM] }, { devices: [{ ...AVD, id: "emulator-5556", state: "booted" }, SIM] }],
    });
    await flush(10);
    expect(h.out).toContain('Sharing Pixel_8 as "Ana\'s MacBook Pro".');
    const hostPost = h.hostCalls.find((c) => c.init?.method === "POST")!;
    expect(hostPost.init!.body).toBe('{"devices":["Pixel_8"]}');
    const socket = h.sockets[0]!;
    expect(socket.frames()[0]).toMatchObject({ type: "hello", machine: { name: "Ana's MacBook Pro" }, devices: [{ id: "Pixel_8", state: "off" }], ramGb: 32 });
    expect(h.io.removed).toEqual(["/home/t/.pluswithai/mobile-host/999-bb22", "/home/t/.pluswithai/mobile-host/builds"]);
    // One relayed call shows as one line.
    socket.receive({ type: "welcome", protocol: 1, machineId: "m-12345678" });
    socket.receive({ type: "request", id: "00000000000000c3", method: "GET", path: "/s/abc/inspect", headers: { "x-pwai-label": "agent1" } });
    await flush(10);
    expect(h.out.at(-1)).toMatch(/^\d\d:\d\d:\d\d  agent1 · reads the screen$/);

    h.interrupt();
    h.interrupt(); // a second Ctrl+C while stopping changes nothing
    expect(await h.run).toBe("ok");
    expect(h.out.at(-1)).toBe("Stopped.");
    expect(h.out.filter((l) => l.startsWith("Stopping:"))).toHaveLength(1);
    expect(proc.kills).toEqual(["SIGTERM"]);
    expect(h.io.calls).toContainEqual({ command: "adb", args: ["-s", "emulator-5556", "emu", "kill"] });
    expect(h.out).toContain("Stopping emulator emulator-5556…");
    expect(h.io.removed.at(-1)).toMatch(/^\/home\/t\/\.pluswithai\/mobile-host\/4242-[0-9a-f]{8}$/);
    expect(h.removedInterrupt()).toBe(1);
  });

  it("shuts down a simulator it booted", async () => {
    const off = { ...SIM, state: "off" };
    const h = setup({ opts: { devices: ["UDID-1"], all: false }, listings: [{ devices: [off] }, { devices: [off] }, { devices: [SIM] }] });
    await flush(10);
    h.interrupt();
    await h.run;
    expect(h.io.calls).toContainEqual({ command: "xcrun", args: ["simctl", "shutdown", "UDID-1"] });
    expect(h.out).toContain("Stopping simulator UDID-1…");
  });

  it("deletes simulator copies a host that is gone left behind, never another simulator", async () => {
    const list = {
      devices: {
        "iOS-26-5": [
          { udid: "COPY-1", name: "iPhone 16 (pluswithai copy 999-1)", state: "Booted" },
          { udid: "COPY-2", name: "iPhone 17e (pluswithai copy 777-2)", state: "Shutdown" },
          { udid: "UDID-1", name: "iPhone 16 (pluswithai copy)", state: "Booted" },
          { name: "no udid (pluswithai copy 999-3)" },
          "junk",
        ],
        broken: "x",
      },
    };
    const h = setup({ tools: { ...READY_TOOLS, "xcrun simctl list devices -j": ok(JSON.stringify(list)) }, io: { pidAlive: (pid) => pid === 777 } });
    await flush(10);
    h.interrupt();
    await h.run;
    expect(h.io.calls.filter((c) => c.args[1] === "delete")).toEqual([{ command: "xcrun", args: ["simctl", "delete", "COPY-1"] }]);
    expect(h.io.calls).toContainEqual({ command: "xcrun", args: ["simctl", "shutdown", "COPY-1"] });
    expect(h.out).toContain("Removing simulator copy COPY-1…");
  });

  it("leaves devices alone when every picked one was already running", async () => {
    const h = setup({ opts: { devices: ["UDID-1"], all: false, name: "  Lab Mac  " } });
    await flush(10);
    expect(h.out).toContain('Sharing iPhone 16 as "Lab Mac".');
    h.interrupt();
    await h.run;
    expect(h.io.calls.filter((c) => c.args.includes("kill") || c.args.includes("shutdown"))).toEqual([]);
    expect(h.out.some((l) => l.startsWith("Stopping emulator") || l.startsWith("Stopping simulator"))).toBe(false);
  });

  it("shares with a team account, and still stops when the host cannot list at the end", async () => {
    const h = setup({ opts: { account: "u-team" }, listings: [{ devices: [AVD] }, { devices: [AVD] }, "fail"], ticket: () => json({ ticket: "tk" }) });
    await flush(10);
    h.interrupt();
    expect(await h.run).toBe("ok");
    expect(h.out.some((l) => l.startsWith("Stopping emulator") || l.startsWith("Stopping simulator"))).toBe(false);
  });

  it("stops what it booted when Ctrl+C already ended the host: asks adb and simctl", async () => {
    // A terminal's Ctrl+C reaches the host too, so the host may be gone before the CLI cleans up.
    const tools = {
      ...READY_TOOLS,
      "adb devices": ok("List of devices attached\nemulator-5556\tdevice\nemulator-5558\tdevice\nemulator-5560\toffline\nemulator-5562\tdevice\n"),
      "adb -s emulator-5562 emu avd name": ok(""),
      "adb -s emulator-5556 emu avd name": ok("Pixel_8\nOK"),
      "adb -s emulator-5558 emu avd name": ok("Pixel_8\nOK"),
      "xcrun simctl list devices booted -j": ok(JSON.stringify({ devices: { "iOS-18": [{ udid: "UDID-1", name: "iPhone 16", state: "Booted" }] } })),
    };
    const h = setup({ tools, listings: [{ devices: [AVD] }, { devices: [AVD] }, "fail"] });
    await flush(10);
    h.interrupt();
    expect(await h.run).toBe("ok");
    expect(h.io.calls).toContainEqual({ command: "adb", args: ["-s", "emulator-5556", "emu", "kill"] });
    expect(h.io.calls).toContainEqual({ command: "adb", args: ["-s", "emulator-5558", "emu", "kill"] });
    expect(h.io.calls.some((c) => c.args.includes("emulator-5560") && c.args.includes("kill"))).toBe(false);
    // The simulator was not picked: left alone.
    expect(h.io.calls.some((c) => c.args.includes("shutdown"))).toBe(false);
  });

  it("stops an emulator it booted whose adb went offline: the host no longer lists it, its console still answers", async () => {
    const tools = {
      ...READY_TOOLS,
      "adb devices": ok("List of devices attached\nemulator-5556\toffline\n"),
      "adb -s emulator-5556 emu avd name": ok("Pixel_8\nOK"),
    };
    const h = setup({ tools, listings: [{ devices: [AVD] }, { devices: [AVD] }, { devices: [AVD] }] });
    await flush(10);
    h.interrupt();
    expect(await h.run).toBe("ok");
    expect(h.io.calls).toContainEqual({ command: "adb", args: ["-s", "emulator-5556", "emu", "kill"] });
  });

  it("keeps the computer awake while sharing, and lets it sleep again before the cleanup", async () => {
    const order: string[] = [];
    const h = setup({ io: { keepAwake: () => { order.push("awake"); return () => order.push("release"); }, removeDir: async () => { order.push("cleanup"); } } });
    await flush(10);
    const since = () => order.slice(order.indexOf("awake"));
    expect(since()).toEqual(["awake"]);
    h.interrupt();
    expect(await h.run).toBe("ok");
    expect(since()).toEqual(["awake", "release", "cleanup"]);
  });

  it("names a nameless computer", async () => {
    const h = setup({ io: { computerName: async () => "" } });
    await flush(10);
    expect(h.out).toContain('Sharing Pixel_8 as "This computer".');
    h.interrupt();
    await h.run;
  });

  it("prints the checks and stops when no platform is ready", async () => {
    const h = setup({ tools: { "/home/t/.maestro-runner/bin/maestro-runner": READY_TOOLS["/home/t/.maestro-runner/bin/maestro-runner"]! } });
    expect(await h.run).toBe("failed");
    expect(h.out.join("\n")).toContain("Not ready: set up Android or iOS");
  });

  it("stops on a Node.js older than the device host needs, before anything starts", async () => {
    const h = setup({ io: { machine: () => ({ platform: "darwin", arch: "arm64", ramBytes: 32 * GB, home: "/home/t", pid: 4242, node: "18.20.4" }) } });
    expect(await h.run).toBe("failed");
    expect(h.out.join("\n")).toContain("Not ready: Node 20.9 or later is needed.");
    expect(h.sockets).toHaveLength(0);
  });

  it("warns about memory below 16 GB", async () => {
    const h = setup({ io: { machine: () => ({ platform: "darwin", arch: "arm64", ramBytes: 8 * GB, home: "/home/t", pid: 4242, node: "24.14.0" }) } });
    await flush(10);
    expect(h.out).toContain("This computer has 8 GB of memory: 16 GB or more is recommended, so hunts may be slow.");
    h.interrupt();
    await h.run;
  });

  it("ends with the server's reason and a matching exit", async () => {
    const refused = setup({ ticket: () => json({ error: "Your account cannot connect its own devices yet.", code: "beta" }, 403) });
    expect(await refused.run).toBe("refused");
    expect(refused.err).toEqual(["error: Your account cannot connect its own devices yet."]);

    const replaced = setup();
    await flush(10);
    replaced.sockets[0]!.receive({ type: "welcome", protocol: 1, machineId: "m" });
    replaced.sockets[0]!.serverClose(4409, "replaced");
    expect(await replaced.run).toBe("failed");
    expect(replaced.err).toEqual(["error: This computer connected again from another terminal."]);
  });

  it("ends when the host crashes", async () => {
    const proc = fakeHostProcess({ output: "Segmentation fault\n" });
    const h = setup({ io: { spawnHost: () => proc } });
    await flush(10);
    proc.exit(139);
    expect(await h.run).toBe("failed");
    expect(h.err[0]).toBe("error: The mobile host stopped (exit code 139).\nSegmentation fault");
  });

  it("refuses an empty pick, and a missing host", async () => {
    const empty = setup({ opts: { all: false }, io: { ask: async () => "" } });
    expect(await empty.run).toBe("usage");
    expect(empty.err).toEqual(["error: No device picked: nothing to share."]);

    const closed = setup({ opts: { all: false }, io: { ask: async () => Promise.reject(new Error("no answer")) } });
    expect(await closed.run).toBe("usage");
    expect(closed.err).toEqual(["error: The terminal closed before an answer."]);

    const noHost = setup({ io: { fileExists: async () => false } });
    expect(await noHost.run).toBe("failed");
    expect(noHost.err[0]).toContain("missing from the CLI package");
  });

  it("rethrows what it does not know", async () => {
    const h = setup({ io: { computerName: async () => Promise.reject(new TypeError("boom")) } });
    await expect(h.run).rejects.toThrow("boom");
  });
});

describe("device connect: on a terminal", () => {
  function screen() {
    const lines: string[] = [];
    let tick: (() => void) | null = null;
    const live = {
      write: (text: string) => {
         
        for (const part of text.replace(/\u001b\[[0-9;]*m/g, "").split(/(\u001b\[\d+F\u001b\[J)/)) {
           
          const up = part.match(/^\u001b\[(\d+)F/);
          if (up) lines.splice(lines.length - Number(up[1]));
          else if (part) lines.push(...part.slice(0, -1).split("\n"));
        }
      },
      every: (_ms: number, fn: () => void) => {
        tick = fn;
        return () => (tick = null);
      },
      columns: () => 100,
      depth: "256" as const,
      now: () => 0,
    };
    return { live, lines, ticking: () => tick !== null };
  }

  it("draws the steps, the orders and, on Ctrl+C, the summary; nothing goes out as plain lines", async () => {
    const s = screen();
    const h = setup({
      opts: { live: s.live },
      listings: [{ devices: [AVD, SIM] }, { devices: [AVD, SIM] }, { devices: [{ ...AVD, id: "emulator-5556", state: "booted" }, SIM] }],
    });
    await flush(10);
    expect(s.lines.slice(-4)).toEqual(["  device connect · Ana's MacBook Pro", "", "  ✓ Computer ready · Android, iOS · 32 GB", "  ✓ Sharing Pixel_8"].concat("  ⠋ Connecting…").slice(-4));
    const socket = h.sockets[0]!;
    socket.receive({ type: "welcome", protocol: 1, machineId: "m-12345678" });
    socket.receive({ type: "request", id: "00000000000000c3", method: "GET", path: "/s/abc/inspect", headers: { "x-pwai-label": "agent1" } });
    await flush(10);
    expect(s.lines.at(-3)).toMatch(/^ {2}\d\d:\d\d:\d\d {2}agent1 · reads the screen$/);
    expect(s.lines.at(-1)).toBe("  ● SHARING · 1 device · 00:00 · Ctrl+C to stop");

    h.interrupt();
    expect(s.lines.at(-1)).toBe("  ⠋ Stopping the devices this CLI started…");
    expect(await h.run).toBe("ok");
    expect(s.lines.slice(-5)).toEqual([
      "  ╭─ Summary ────────────────────╮",
      "  │ Shared for under a minute    │",
      "  │ 1 action · 0 saved test runs │",
      "  │ Shut down 1 device           │",
      "  ╰──────────────────────────────╯",
    ]);
    expect(s.ticking()).toBe(false);
    expect(h.out).toEqual([]);
  });

  it("asks under the list, moved in like the rest; an error ends the drawing", async () => {
    const s = screen();
    const asked: string[] = [];
    const h = setup({
      opts: { live: s.live, all: false },
      io: {
        ask: async (q) => {
          asked.push(q);
          return "9";
        },
      },
    });
    expect(await h.run).toBe("usage");
    expect(asked).toEqual(['  Numbers separated by commas, or "all": ']);
    expect(s.lines.slice(-3)).toEqual(["  ? Which devices do you want to share?", "     1. Pixel_8  Android emulator  [Pixel_8]", "  Left out: 1 running (--use-open)."]);
    expect(h.err).toEqual(['error: "9" is not a number from the list.']);
    expect(s.ticking()).toBe(false);
  });

  const PHONE = { id: "r58m", name: "Redmi Note 11", platform: "android", os: "12", state: "booted", usb: true };
  const keys = (...answers: string[][]) => ({ io: () => scriptedPrompt(answers), palette: palette(false) });

  it("a phone on USB is in the list without a flag: picked with the keys, and only then shared", async () => {
    const s = screen();
    const h = setup({ opts: { live: s.live, all: false, prompt: keys(["return", "space", "return"]) }, listings: [{ devices: [PHONE, AVD] }] });
    await flush(10);
    expect(h.hostCalls.find((c) => c.init?.method === "POST")!.init!.body).toBe('{"devices":["r58m"]}');
    expect(s.lines.join("\n")).toContain("Shared: Redmi Note 11. The agent sees and controls the whole screen");
    expect(h.sockets[0]!.frames()[0]).toMatchObject({ devices: [{ id: "r58m", name: "Redmi Note 11", usb: true, state: "booted" }] });
    h.interrupt();
    expect(await h.run).toBe("ok");
  });

  it("Ctrl+C in the list of devices shares nothing and ends well", async () => {
    const s = screen();
    const h = setup({ opts: { live: s.live, all: false, prompt: keys(["escape"]) }, listings: [{ devices: [PHONE] }] });
    expect(await h.run).toBe("ok");
    expect(s.lines.at(-1)).toBe("  Stopped.");
    expect(h.hostCalls.some((c) => c.init?.method === "POST")).toBe(false);
    expect(h.sockets).toHaveLength(0);
  });

  it("a shared phone that is locked is said before the first hunt; the server is not told about the lock", async () => {
    const s = screen();
    const h = setup({ opts: { live: s.live, devices: ["r58m"], all: false }, listings: [{ devices: [{ ...PHONE, locked: true }] }] });
    await flush(10);
    expect(s.lines.join("\n")).toContain("  ! Redmi Note 11 is locked. Unlock it so the agent can use it.");
    expect(JSON.stringify(h.sockets[0]!.frames()[0])).not.toContain("locked");
    h.interrupt();
    expect(await h.run).toBe("ok");
  });

  it("a listing that answers once the sharing is over says nothing", async () => {
    let answer!: (r: Response) => void;
    let calls = 0;
    const late = new Promise<Response>((r) => (answer = r));
    const s = screen();
    const h = setup({
      opts: {
        live: s.live,
        devices: ["r58m"],
        all: false,
        fetch: (async (url: string, init?: RequestInit) => {
          if (url.endsWith("/devices") && init?.method !== "POST") return ++calls === 2 ? late : json({ devices: [PHONE] });
          return url.endsWith("/ticket") ? json({ ticket: "tk" }) : new Response(null, { status: 204 });
        }) as unknown as typeof fetch,
      },
    });
    await flush(10);
    h.interrupt();
    answer(json({ devices: [] }));
    expect(await h.run).toBe("ok");
    expect(s.lines.join("\n")).not.toContain("unplugged");
  });
});

describe("device connect: Ctrl+C at every stage", () => {
  it("during the checks", async () => {
    let interrupt!: () => void;
    const h = setup({
      io: {
        exec: vi.fn(async (command: string) => {
          if (command === "ffmpeg") interrupt();
          return READY_TOOLS[command] ?? missing;
        }),
      },
      opts: {
        onInterrupt: (fn) => {
          interrupt = fn;
          return () => {};
        },
      },
    });
    expect(await h.run).toBe("ok");
    expect(h.out).toEqual(["Stopping: ending the sessions and shutting down the devices this CLI started…", "Stopped."]);
  });

  it("at the pick", async () => {
    let interrupt!: () => void;
    const h = setup({
      opts: {
        all: false,
        onInterrupt: (fn) => {
          interrupt = fn;
          return () => {};
        },
      },
      io: {
        ask: (_q, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
            interrupt();
          }),
      },
    });
    expect(await h.run).toBe("ok");
    expect(h.out.at(-1)).toBe("Stopped.");
  });

  it("while the host starts", async () => {
    let interrupt!: () => void;
    const proc = fakeHostProcess({ readyLine: null });
    const h = setup({
      io: { spawnHost: () => (queueMicrotask(() => interrupt()), proc) },
      opts: {
        onInterrupt: (fn) => {
          interrupt = fn;
          return () => {};
        },
      },
    });
    expect(await h.run).toBe("ok");
    expect(proc.kills).toEqual(["SIGTERM"]);
  });
});

describe("device connect: maestro-runner", () => {
  /** A computer without maestro-runner until it is installed. */
  function withoutRunner() {
    let installed = false;
    const exec = vi.fn(async (command: string, args: string[]) => {
      if (command === "/home/t/.maestro-runner/bin/maestro-runner") return installed ? ok("maestro-runner 1.1.31") : missing;
      if (command === "tar") {
        installed = true;
        return ok("");
      }
      return READY_TOOLS[`${command} ${args.join(" ")}`] ?? READY_TOOLS[command] ?? missing;
    });
    const downloads: string[] = [];
    return {
      exec,
      downloads,
      download: async (url: string) => {
        downloads.push(url);
        return RUNNER_SHA256["darwin-arm64"]!;
      },
    };
  }

  it("asks first, and installs it when the person agrees", async () => {
    const r = withoutRunner();
    const asked: string[] = [];
    const h = setup({
      io: {
        exec: r.exec,
        download: r.download,
        ask: async (q) => {
          asked.push(q);
          return "y";
        },
      },
    });
    await flush(20);
    expect(asked[0]).toBe("Download maestro-runner 1.1.31 from GitHub into /home/t/.maestro-runner? [y/N] ");
    expect(r.downloads).toHaveLength(1);
    expect(h.out).toContain("Installed maestro-runner 1.1.31 in /home/t/.maestro-runner.");
    h.interrupt();
    expect(await h.run).toBe("ok");
  });

  it.each([
    ["win32", "x64", "error: maestro-runner, which drives the devices, has no build for this computer (win32/x64). Run pluswithai inside WSL."],
    ["linux", "ia32", "error: maestro-runner, which drives the devices, has no build for this computer (linux/ia32)."],
  ])("where it has no build (%s/%s) it says so, without offering a download", async (platform, arch, message) => {
    const r = withoutRunner();
    const ask = vi.fn(async () => "y");
    const h = setup({ io: { exec: r.exec, download: r.download, ask, machine: () => ({ platform, arch, ramBytes: 32 * GB, home: "/home/t", pid: 4242, node: "24.14.0" }) } });
    expect(await h.run).toBe("failed");
    expect(h.err).toEqual([message]);
    expect(ask).not.toHaveBeenCalled();
    expect(r.downloads).toHaveLength(0);
  });

  it("installs nothing when the person says no", async () => {
    const r = withoutRunner();
    const h = setup({ io: { exec: r.exec, download: r.download, ask: async () => "n" } });
    expect(await h.run).toBe("failed");
    expect(r.downloads).toHaveLength(0);
    expect(h.err).toEqual(["error: maestro-runner is needed to share devices. Nothing was installed."]);
  });

  it("without a terminal, installs only with --yes", async () => {
    const r = withoutRunner();
    const h = setup({ io: { exec: r.exec, download: r.download }, opts: { tty: false } });
    expect(await h.run).toBe("failed");
    expect(h.err[0]).toContain("Pass --yes to install version 1.1.31");

    const r2 = withoutRunner();
    const asked = vi.fn();
    const h2 = setup({ io: { exec: r2.exec, download: r2.download, ask: asked }, opts: { tty: false, yes: true } });
    await flush(20);
    expect(asked).not.toHaveBeenCalled();
    expect(r2.downloads).toHaveLength(1);
    h2.interrupt();
    expect(await h2.run).toBe("ok");
  });

  it("fails cleanly when the download does not match", async () => {
    const r = withoutRunner();
    const h = setup({ io: { exec: r.exec, download: async () => "f".repeat(64) }, opts: { yes: true } });
    expect(await h.run).toBe("failed");
    expect(h.err[0]).toContain("does not match its checksum");
  });
});

describe("device connect: iOS builds", () => {
  const SHA = "d".repeat(64);
  const BUILD = { sha256: SHA, name: "Shop", version: "2.1", bundleId: "com.example.shop" };
  const LINE = `PWAI_APPROVE ${JSON.stringify(BUILD)}`;
  const answers = (h: ReturnType<typeof setup>) => h.hostCalls.filter((c) => c.url.endsWith("/approvals") && c.init?.method === "POST").map((c) => JSON.parse(String(c.init!.body)) as unknown);

  it("asks in the terminal before an iOS build is installed, and saves the approval", async () => {
    const proc = fakeHostProcess();
    const prompt = scriptedPrompt([["return"]]);
    const saved: Array<[string, string]> = [];
    const h = setup({
      io: { spawnHost: () => proc },
      waiting: [BUILD],
      opts: { prompt: { io: () => prompt, palette: palette(false) }, writePrivate: async (path, data) => void saved.push([path, data]), yes: true },
    });
    await flush(10);
    proc.emitLine(LINE);
    await flush(20);
    expect(prompt.written.join("")).toContain('? Install "Shop" 2.1 (com.example.shop) on your simulator?');
    expect(prompt.written.join("")).toContain("sha256 dddd…dddd");
    expect(answers(h)).toEqual([{ sha256: SHA, approved: true }]);
    expect(saved[0]![0]).toBe("/home/t/.pluswithai/approved-builds.json");
    expect(JSON.parse(saved[0]![1])[SHA]).toMatchObject({ name: "Shop", version: "2.1", bundleId: "com.example.shop" });
    h.interrupt();
    expect(await h.run).toBe("ok");
  });

  it("without a terminal to ask in, refuses the build and says how to approve it, even with --yes", async () => {
    const proc = fakeHostProcess();
    const h = setup({ io: { spawnHost: () => proc }, waiting: [BUILD], opts: { yes: true } });
    await flush(10);
    proc.emitLine(LINE);
    await flush(20);
    expect(answers(h)).toEqual([{ sha256: SHA, approved: false }]);
    expect(h.out).toContain('iOS builds need your approval: run "pluswithai device connect" in a terminal to approve them.');
    h.interrupt();
    expect(await h.run).toBe("ok");
  });

  it("Ctrl+C while the question is open answers no and stops", async () => {
    const proc = fakeHostProcess();
    // No key is ever pressed: the question stays open until Ctrl+C.
    const prompt = scriptedPrompt([[]]);
    const h = setup({ io: { spawnHost: () => proc }, waiting: [BUILD], opts: { prompt: { io: () => prompt, palette: palette(false) } } });
    await flush(10);
    proc.emitLine(LINE);
    await flush(10);
    expect(prompt.written.join("")).toContain("on your simulator?");
    h.interrupt();
    expect(await h.run).toBe("ok");
    await flush(10);
    expect(answers(h)).toEqual([{ sha256: SHA, approved: false }]);
  });
});
