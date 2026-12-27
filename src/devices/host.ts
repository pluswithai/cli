/**
 * The local mobile host: the server in assets/mobile-host, started on
 * 127.0.0.1 with a port of its own choosing and two random keys. One key
 * goes with every relayed call; the other only with this CLI's own calls
 * (the device list, the selection and the answers about iOS builds), which
 * the relay never forwards.
 */
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { oneLine } from "../terminal.js";
import type { DeviceInfo } from "./protocol.js";

/** The bundled host, next to the compiled dist. */
export const HOST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "mobile-host");

export const READY_LINE = /mobile host on http:\/\/127\.0\.0\.1:(\d+)/;
export const START_TIMEOUT_MS = 30_000;
export const STOP_GRACE_MS = 15_000;

/** The running host process, as the CLI sees it. */
export interface HostProcess {
  /** Resolves with the output that holds the ready line; rejects when the process ends first. */
  ready: Promise<string>;
  /** Resolves when the process has ended. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** The last lines it printed. */
  output(): string;
  /** Calls `fn` with each whole line the host prints on stdout. */
  onLine(fn: (line: string) => void): void;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface HostDevice {
  id: string;
  platform: "ios" | "android";
  name: string;
  booted: boolean;
  usb?: boolean;
  /** A phone whose screen is locked or off; absent when the host could not tell. */
  locked?: boolean;
  model?: string;
  /** Its system version ("26.5"), when the host knows it (simulators). */
  os?: string;
  /** The emulator's AVD (Android). */
  avd?: string;
}

/** An iOS build waiting for the person's approval, as the host read it from the build. */
export interface PendingBuild {
  sha256: string;
  name: string;
  version: string;
  bundleId: string;
}

export interface HostDeps {
  spawnHost(command: string, args: string[], opts: { cwd: string; env: Record<string, string> }): HostProcess;
  fileExists(path: string): Promise<boolean>;
  fetch: typeof fetch;
  hostDir: string;
  /** Builds, runs and clips of this run; removed when it ends. */
  dataDir: string;
  /** maestro-runner, when it is not where the host looks by default. */
  runnerBin: string | null;
  /** Ctrl+C while the host starts. */
  signal: AbortSignal;
}

export interface LocalHost {
  base: string;
  /** Sent with every relayed call. */
  key: string;
  devices(): Promise<HostDevice[]>;
  /** From now on only these ids may be used. */
  allow(ids: string[]): Promise<void>;
  /** Calls `fn` with the sha256 of each iOS build the host asks the person about. */
  onBuildQuestion(fn: (sha256: string) => void): void;
  /** The iOS builds waiting for an answer. */
  pendingBuilds(): Promise<PendingBuild[]>;
  /** The person's answer about one build. */
  answerBuild(sha256: string, approved: boolean): Promise<void>;
  /** Resolves with a message if the host stops by itself. */
  stopped: Promise<string>;
  /** Stops it: sessions, recordings and the host's own processes end. */
  stop(): Promise<void>;
}

export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
  }
}

const tail = (text: string) => {
  const lines = text.trim().split("\n").slice(-8).join("\n");
  return lines ? `\n${lines}` : "";
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** A name from adb or simctl, safe to print on one row; undefined when nothing is left. */
const text = (v: unknown) => {
  const s = str(v);
  return (s && oneLine(s).trim()) || undefined;
};

/** The host's GET /devices answer ({ devices: [...] }) as rows. A device whose id is not printable as it is is left out. */
export function deviceRows(listing: unknown): HostDevice[] {
  const list = isRecord(listing) && Array.isArray(listing.devices) ? listing.devices : [];
  return list.filter(isRecord).flatMap((v): HostDevice[] => {
    const id = str(v.id);
    const platform = v.platform === "ios" || v.platform === "android" ? v.platform : null;
    if (!id || !platform || oneLine(id) !== id) return [];
    const name = text(v.name) ?? id;
    const usb = platform === "android" && v.usb === true;
    const model = text(v.model);
    const os = text(v.os);
    return [
      {
        id,
        platform,
        name,
        booted: v.state === "booted",
        ...(usb ? { usb: true } : {}),
        ...(usb && typeof v.locked === "boolean" ? { locked: v.locked } : {}),
        ...(model ? { model } : {}),
        ...(os ? { os } : {}),
        // An emulator's name is its AVD: the same AVD runs under another id once booted.
        ...(platform === "android" && !usb ? { avd: name } : {}),
      },
    ];
  });
}

export const SHA256 = /^[0-9a-f]{64}$/;
const APPROVAL_LINE = /^PWAI_APPROVE (\{.*\})\s*$/;

/** The sha256 a host's approval line names, or null when the line is not one. */
export function approvalSha(line: string): string | null {
  const json = APPROVAL_LINE.exec(line)?.[1];
  if (!json) return null;
  try {
    const sha = (JSON.parse(json) as { sha256?: unknown }).sha256;
    return typeof sha === "string" && SHA256.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** The host's GET /approvals answer ({ pending: [...] }): the builds whose hash is a sha256, their texts on one row. */
export function pendingRows(listing: unknown): PendingBuild[] {
  const list = isRecord(listing) && Array.isArray(listing.pending) ? listing.pending : [];
  return list.filter(isRecord).flatMap((v): PendingBuild[] => {
    const sha256 = str(v.sha256);
    if (!sha256 || !SHA256.test(sha256)) return [];
    return [{ sha256, name: text(v.name) ?? "an app", version: text(v.version) ?? "", bundleId: text(v.bundleId) ?? "" }];
  });
}

/** Whether a picked device is running in this listing (an AVD runs under another id once booted). */
function running(picked: HostDevice, now: HostDevice[]): boolean {
  if (picked.platform === "android" && picked.avd) return now.some((d) => d.platform === "android" && d.booted && (d.id === picked.id || d.avd === picked.avd));
  return now.some((d) => d.id === picked.id && d.booted);
}

/** The picked devices as the server is told about them. */
export function sharedDevices(picked: HostDevice[], now: HostDevice[]): DeviceInfo[] {
  return picked.map((d) => ({ id: d.id, name: d.name, platform: d.platform, ...(d.model ? { model: d.model } : {}), ...(d.os ? { os: d.os } : {}), ...(d.usb ? { usb: true as const } : {}), state: running(d, now) ? "booted" : "off" }));
}

/** What to stop on exit: picked devices that were off when the CLI started and run now. */
export function bootedSince(start: HostDevice[], pickedIds: string[], now: HostDevice[]): Array<{ platform: "ios" | "android"; id: string }> {
  const picked = start.filter((d) => pickedIds.includes(d.id) && !d.booted);
  const runningAtStart = new Set(start.filter((d) => d.booted).map((d) => d.id));
  const out: Array<{ platform: "ios" | "android"; id: string }> = [];
  for (const p of picked) {
    if (p.platform === "ios") {
      if (now.some((d) => d.id === p.id && d.booted)) out.push({ platform: "ios", id: p.id });
      continue;
    }
    for (const d of now) if (d.platform === "android" && d.booted && d.avd === p.avd && !runningAtStart.has(d.id)) out.push({ platform: "android", id: d.id });
  }
  return out;
}

type Exec = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * The emulators and simulators running now, asked of adb and simctl directly. For the end, when the host
 * cannot answer: Ctrl+C in a terminal reaches the host too (same process group), which has then already quit.
 * An emulator adb shows offline still runs: its console (`adb emu`) answers, so it can be named and stopped.
 */
export async function bootedNow(exec: Exec): Promise<HostDevice[]> {
  const out: HostDevice[] = [];
  const serials = (await exec("adb", ["devices"])).stdout.match(/^emulator-\d+(?=\s+(?:device|offline)\s*$)/gm) ?? [];
  for (const serial of serials) {
    const avd = (await exec("adb", ["-s", serial, "emu", "avd", "name"])).stdout.split("\n")[0]!.trim();
    if (avd) out.push({ id: serial, platform: "android", name: avd, booted: true, avd });
  }
  // `simctl list devices booted` lists booted simulators only; anything but its JSON means none.
  const sims = (await exec("xcrun", ["simctl", "list", "devices", "booted", "-j"])).stdout;
  const udids = sims.trimStart().startsWith("{") ? [...sims.matchAll(/"udid"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!) : [];
  for (const udid of udids) out.push({ id: udid, platform: "ios", name: udid, booted: true });
  return out;
}

/**
 * Simulator copies a host made because every shared simulator of a kind was in use, whose host is gone: it
 * names them "<name> (pluswithai copy <host pid>-<n>)" and deletes them itself, unless it was stopped first.
 */
export async function leftoverCopies(exec: Exec, alive: (pid: number) => boolean): Promise<string[]> {
  const text = (await exec("xcrun", ["simctl", "list", "devices", "-j"])).stdout;
  let doc: unknown = null;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  const all = isRecord(doc) && isRecord(doc.devices) ? Object.values(doc.devices).flat() : [];
  return all.filter(isRecord).flatMap((d) => {
    const pid = Number(/ \(pluswithai copy (\d+)-\d+\)$/.exec(str(d.name) ?? "")?.[1]);
    const udid = str(d.udid);
    return pid && udid && !alive(pid) ? [udid] : [];
  });
}

const secret = () => randomBytes(24).toString("hex");

export async function startHost(deps: HostDeps): Promise<LocalHost> {
  const server = join(deps.hostDir, "server.mjs");
  if (!(await deps.fileExists(server))) throw new HostError(`The mobile host is missing from the CLI package (${deps.hostDir}). Reinstall @pluswithai/cli.`);
  const key = secret();
  const localKey = secret();
  const proc = deps.spawnHost(process.execPath, [server], {
    cwd: deps.hostDir,
    env: {
      MY_DEVICES: "1",
      DEVICE_SOURCE: "local",
      MOBILE_HOST_KEY: key,
      MOBILE_LOCAL_KEY: localKey,
      LISTEN_HOST: "127.0.0.1",
      PORT: "0",
      MOBILE_HOST_DATA: deps.dataDir,
      LOCAL_DEVICE_IDS: "",
      ...(deps.runnerBin ? { MAESTRO_RUNNER_BIN: deps.runnerBin } : {}),
    },
  });

  // Settled once; a late rejection after a timeout is not an error of its own.
  proc.ready.catch(() => {});
  let stopping = false;
  const kill = async () => {
    stopping = true;
    proc.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), STOP_GRACE_MS)));
    if ((await Promise.race([proc.exited, grace])) === "late") proc.kill("SIGKILL");
    clearTimeout(timer);
    await proc.exited;
  };

  let line: string;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    line = await Promise.race([
      proc.ready,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new HostError(`The mobile host did not start in ${START_TIMEOUT_MS / 1000} s.${tail(proc.output())}`)), START_TIMEOUT_MS))),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new HostError("Stopped."));
        if (deps.signal.aborted) onAbort();
        else deps.signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch (e) {
    await kill();
    throw e instanceof HostError ? e : new HostError(`The mobile host did not start: ${(e as Error).message}${tail(proc.output())}`);
  } finally {
    clearTimeout(timer);
    deps.signal.removeEventListener("abort", onAbort!);
  }
  const port = READY_LINE.exec(line)?.[1];
  const base = `http://127.0.0.1:${port}`;
  const headers = { "x-pwai-host-key": key, "x-pwai-local-key": localKey };

  const questions: Array<(sha256: string) => void> = [];
  proc.onLine((l) => {
    const sha = approvalSha(l);
    if (sha) for (const fn of questions) fn(sha);
  });

  const stopped = proc.exited.then(
    ({ code, signal }) =>
      new Promise<string>((resolve) => {
        if (!stopping) resolve(`The mobile host stopped (${signal ?? `exit code ${code}`}).${tail(proc.output())}`);
      }),
  );

  return {
    base,
    key,
    stopped,
    devices: async () => {
      const res = await deps.fetch(`${base}/devices`, { headers, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new HostError(`The mobile host would not list the devices (${res.status}).`);
      return deviceRows(await res.json());
    },
    allow: async (ids) => {
      const res = await deps.fetch(`${base}/devices`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ devices: ids }), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new HostError(`The mobile host would not take the selection (${res.status}).`);
    },
    onBuildQuestion: (fn) => void questions.push(fn),
    pendingBuilds: async () => {
      const res = await deps.fetch(`${base}/approvals`, { headers, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new HostError(`The mobile host would not list the builds waiting for approval (${res.status}).`);
      return pendingRows(await res.json());
    },
    answerBuild: async (sha256, approved) => {
      const res = await deps.fetch(`${base}/approvals`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ sha256, approved }), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new HostError(`The mobile host would not take the answer (${res.status}).`);
    },
    stop: kill,
  };
}

/** A data folder per run, under `root`: `<pid>-<random>`. */
export const runDataDir = (root: string, pid: number) => join(root, `${pid}-${randomBytes(4).toString("hex")}`);

/** The folders of earlier runs whose process is gone (and anything else left in `root`). */
export function staleDataDirs(entries: string[], alive: (pid: number) => boolean): string[] {
  return entries.filter((name) => {
    const m = /^(\d+)-[0-9a-f]+$/.exec(name);
    return !m || !alive(Number(m[1]));
  });
}
