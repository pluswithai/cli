/** Fakes for the device commands: a computer with tools, a host process and a socket, all in memory. */
import { vi } from "vitest";
import type { DeviceIo } from "../src/devices/command.js";
import type { LinkSocket } from "../src/devices/connect.js";
import type { HostProcess } from "../src/devices/host.js";
import type { ExecResult } from "../src/devices/doctor.js";
import type { Key, PromptIo } from "../src/prompts.js";

export const GB = 1024 ** 3;
export const ok = (stdout = "ok"): ExecResult => ({ code: 0, stdout, stderr: "" });
export const missing: ExecResult = { code: null, stdout: "", stderr: "" };

/** A Mac with Android and iOS set up, and maestro-runner installed. */
export const READY_TOOLS: Record<string, ExecResult> = {
  "/home/t/.maestro-runner/bin/maestro-runner": ok("maestro-runner 1.1.31\n  Commit: x"),
  adb: ok("Android Debug Bridge version 1.0.41"),
  emulator: ok("Pixel_8\n"),
  xcrun: ok("-- iOS 18.0 --\n    iPhone 16 (ABC) (Shutdown)"),
  scrcpy: ok("scrcpy 3.1"),
  ffmpeg: ok("ffmpeg version 7"),
};

export class FakeSocket implements LinkSocket {
  sent: Array<string | Uint8Array> = [];
  closed: Array<{ code: number; reason: string }> = [];
  private messageFns: Array<(d: string | Uint8Array) => void> = [];
  private closeFns: Array<(code: number, reason: string) => void> = [];

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }
  onMessage(fn: (d: string | Uint8Array) => void): void {
    this.messageFns.push(fn);
  }
  onClose(fn: (code: number, reason: string) => void): void {
    this.closeFns.push(fn);
  }
  /** The server sends a frame. */
  receive(data: string | Uint8Array | object): void {
    const payload = typeof data === "string" || data instanceof Uint8Array ? data : JSON.stringify(data);
    for (const fn of this.messageFns) fn(payload);
  }
  /** The server closes the connection. */
  serverClose(code: number, reason = ""): void {
    for (const fn of this.closeFns) fn(code, reason);
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.filter((s): s is string => typeof s === "string").map((t) => JSON.parse(t) as Record<string, unknown>);
  }
  binaries(): Uint8Array[] {
    return this.sent.filter((s): s is Uint8Array => s instanceof Uint8Array);
  }
}

export interface FakeHostProcess extends HostProcess {
  exit(code: number | null, signal?: string | null): void;
  /** The host prints a line on stdout. */
  emitLine(line: string): void;
  kills: string[];
}

/** A host process that says it is ready (or never does) and exits when told, or when killed. */
export function fakeHostProcess(opts: { readyLine?: string | null; exitOnKill?: boolean; output?: string } = {}): FakeHostProcess {
  let exitFn!: (v: { code: number | null; signal: string | null }) => void;
  let rejectReady!: (e: Error) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (exitFn = r));
  const line = opts.readyLine === undefined ? "12:00:00 mobile host on http://127.0.0.1:7411" : opts.readyLine;
  const ready = line === null ? new Promise<string>((_, reject) => (rejectReady = reject)) : Promise.resolve(line);
  const kills: string[] = [];
  const lineFns: Array<(line: string) => void> = [];
  const proc: FakeHostProcess = {
    ready,
    exited,
    output: () => opts.output ?? "",
    onLine: (fn) => void lineFns.push(fn),
    emitLine: (line) => {
      for (const fn of lineFns) fn(line);
    },
    kills,
    kill: (signal) => {
      kills.push(signal);
      if (opts.exitOnKill !== false || signal === "SIGKILL") exitFn({ code: null, signal });
    },
    exit: (code, signal = null) => {
      rejectReady?.(new Error(`it ended (exit code ${code})`));
      exitFn({ code, signal });
    },
  };
  return proc;
}

export interface FakeIo extends DeviceIo {
  calls: Array<{ command: string; args: string[] }>;
  removed: string[];
  made: string[];
  answers: string[];
}

export function fakeIo(tools: Record<string, ExecResult> = READY_TOOLS, over: Partial<DeviceIo> = {}): FakeIo {
  const calls: Array<{ command: string; args: string[] }> = [];
  const removed: string[] = [];
  const made: string[] = [];
  const answers: string[] = [];
  const io: FakeIo = {
    calls,
    removed,
    made,
    answers,
    exec: vi.fn(async (command: string, args: string[]) => {
      calls.push({ command, args });
      return tools[`${command} ${args.join(" ")}`] ?? tools[command] ?? missing;
    }),
    run: vi.fn(async () => 0),
    spawnHost: () => fakeHostProcess(),
    hostFetch: vi.fn(async () => new Response("{}")) as unknown as typeof fetch,
    ask: async () => answers.shift() ?? "",
    openSocket: async () => new FakeSocket(),
    machine: () => ({ platform: "darwin", arch: "arm64", ramBytes: 32 * GB, home: "/home/t", pid: 4242, node: "24.14.0" }),
    computerName: async () => "Ana's MacBook Pro",
    listDir: async () => [],
    pidAlive: () => false,
    keepAwake: () => () => {},
    random: () => 0.5,
    download: async () => "0",
    makeDir: async (p) => {
      made.push(p);
    },
    removeDir: async (p) => {
      removed.push(p);
    },
    copyDir: async () => {},
    fileExists: async () => true,
    rename: async () => {},
    ...over,
  };
  return io;
}

export const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
};

/** A terminal where each question gets the next list of key presses. */
export function scriptedPrompt(answers: string[][]): PromptIo & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    columns: 80,
    write: (text) => written.push(text),
    readKeys(onKey: (key: Key) => void) {
      const keys = answers.shift() ?? [];
      queueMicrotask(() => {
        for (const name of keys) onKey({ name, ctrl: false });
      });
      return () => {};
    },
  };
}
