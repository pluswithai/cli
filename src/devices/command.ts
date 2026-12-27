/**
 * `pluswithai doctor` and `pluswithai device connect`, from checks to the
 * last cleanup. Every effect goes through DeviceIo, so this file runs in
 * tests without devices, processes or a network.
 */
import { join } from "node:path";
import { NODE_CHECK, runDoctor, type DoctorResult, type ExecResult } from "./doctor.js";
import { bootedNow, bootedSince, HostError, leftoverCopies, runDataDir, sharedDevices, staleDataDirs, startHost, type HostDevice, type HostProcess, type LocalHost } from "./host.js";
import { phoneWatch } from "./phones.js";
import { pickDevices, PickError } from "./pick.js";
import { findRunner, installRunner, RUNNER_VERSION, RunnerError, runnerHome, runnerTarget, type RunnerInfo, type RunnerIo } from "./runner.js";
import { runLink, type LinkEnd, type LinkSocket } from "./connect.js";
import { liveDeviceView, plainDeviceView, STOPPING_STEP, type DeviceView, type LiveTerminal } from "./view.js";
import { approvedBuildsPath, buildApprover, buildQuestion } from "./approvals.js";
import { cancelOnAbort, checklist, confirm, type PromptIo } from "../prompts.js";
import type { Palette } from "../terminal.js";

export interface DeviceIo extends RunnerIo {
  exec(command: string, args: string[]): Promise<ExecResult>;
  /** Runs a command with this terminal's stdin/stdout/stderr; resolves the exit code (null when it could not start). */
  run(command: string, args: string[]): Promise<number | null>;
  spawnHost(command: string, args: string[], opts: { cwd: string; env: Record<string, string> }): HostProcess;
  /** Calls to the local host: no limit but the call's own timeout. */
  hostFetch: typeof fetch;
  /** Asks one question on the terminal; rejects when the signal aborts. */
  ask(question: string, signal: AbortSignal): Promise<string>;
  openSocket(url: string, signal: AbortSignal): Promise<LinkSocket>;
  machine(): { platform: string; arch: string; ramBytes: number; home: string; pid: number; node: string };
  /** The name people know this computer by ("Ana's MacBook Pro"), without a domain. */
  computerName(): Promise<string>;
  listDir(path: string): Promise<string[]>;
  pidAlive(pid: number): boolean;
  random(): number;
  /** Keeps the computer from idle sleep while devices are shared (sleep drops the link and every device call); returns the release. */
  keepAwake(): () => void;
}

export type DeviceOutcome = "ok" | "failed" | "refused" | "usage";

async function inspect(io: DeviceIo, env: Record<string, string | undefined>): Promise<{ doctor: DoctorResult; runner: RunnerInfo | null }> {
  const m = io.machine();
  const runner = await findRunner(io, env, m.home, m.platform);
  return { runner, doctor: await runDoctor({ exec: io.exec, ramBytes: m.ramBytes, platform: m.platform, env, home: m.home, runner, nodeVersion: m.node }) };
}

export const doctorReport = async (io: DeviceIo, env: Record<string, string | undefined>): Promise<DoctorResult> => (await inspect(io, env)).doctor;

export interface ConnectOptions {
  apiUrl: string;
  machineId: string;
  token(): Promise<string>;
  /** After a 401 on the connect ticket: refresh the login once (connect.ts). */
  renew?(): Promise<boolean>;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  devices: string[];
  all: boolean;
  useOpen: boolean;
  useUsb: boolean;
  /** Install maestro-runner without asking. */
  yes: boolean;
  name: string | undefined;
  account: string | undefined;
  hostDir: string;
  tty: boolean;
  version: string;
  out(text: string): void;
  err(text: string): void;
  /** A terminal to draw on (view.ts); absent where the output is read as plain lines. */
  live?: LiveTerminal;
  /**
   * Key-by-key questions, where a person can answer them (stdin and stdout are terminals, not CI): the devices are
   * picked and iOS builds approved here.
   */
  prompt?: { io(): PromptIo; palette: Palette };
  /** The approved iOS builds file (approvals.ts) is read and written with these. */
  readText(path: string): Promise<string | null>;
  writePrivate(path: string, data: string): Promise<void>;
  onInterrupt(handler: () => void): () => void;
}

const yes = (answer: string) => /^y(es)?$/i.test(answer.trim());

class Stopped extends Error {}

/** The answer; Stopped when Ctrl+C comes first. */
async function ask(io: DeviceIo, view: DeviceView, question: string, signal: AbortSignal): Promise<string> {
  try {
    return await io.ask(view.question(question), signal);
  } catch {
    if (signal.aborted) throw new Stopped();
    throw new PickError("The terminal closed before an answer.");
  }
}

/** Installs maestro-runner after the person agrees (or with --yes); null when they do not. */
async function installAfterAsking(io: DeviceIo, opts: ConnectOptions, view: DeviceView, signal: AbortSignal): Promise<RunnerInfo | null> {
  const m = io.machine();
  const where = runnerHome(m.home);
  if (!opts.yes) {
    if (!opts.tty) {
      view.error(`maestro-runner is not installed. Pass --yes to install version ${RUNNER_VERSION} into ${where}.`);
      return null;
    }
    view.info(`maestro-runner drives your emulators and simulators, and it is not installed.`);
    const answer = await ask(io, view, `Download maestro-runner ${RUNNER_VERSION} from GitHub into ${where}? [y/N] `, signal);
    if (!yes(answer)) {
      view.error("maestro-runner is needed to share devices. Nothing was installed.");
      return null;
    }
  }
  return installRunner(io, { home: m.home, platform: m.platform, arch: m.arch, signal, log: (text) => view.info(text) });
}

const OUTCOME: Record<Exclude<LinkEnd["kind"], "interrupted">, DeviceOutcome> = { refused: "refused", replaced: "failed", "host-stopped": "failed" };

export async function deviceConnect(io: DeviceIo, opts: ConnectOptions): Promise<DeviceOutcome> {
  const abort = new AbortController();
  const view = opts.live ? liveDeviceView(opts.live, opts.err) : plainDeviceView(opts.out, opts.err);
  const removeInterrupt = opts.onInterrupt(() => {
    if (abort.signal.aborted) return;
    view.stopping();
    abort.abort();
  });
  const signal = abort.signal;
  try {
    return await connectSteps(io, opts, view, signal);
  } catch (e) {
    if (e instanceof Stopped || signal.aborted) {
      view.stopped();
      return "ok";
    }
    if (e instanceof PickError) {
      view.error(e.message);
      return "usage";
    }
    if (e instanceof HostError || e instanceof RunnerError) {
      view.error(e.message);
      return "failed";
    }
    throw e;
  } finally {
    view.close();
    removeInterrupt();
  }
}

async function connectSteps(io: DeviceIo, opts: ConnectOptions, view: DeviceView, signal: AbortSignal): Promise<DeviceOutcome> {
  const m = io.machine();
  const name = (opts.name ?? (await io.computerName())).trim().slice(0, 120) || "This computer";
  view.header(name);
  view.step("Checking this computer…");
  const { doctor, runner: found } = await inspect(io, opts.env);
  if ((!doctor.platforms.android && !doctor.platforms.ios) || doctor.checks.some((c) => c.name === NODE_CHECK && !c.ok)) {
    view.notReady(doctor);
    return "failed";
  }
  // A platform is ready, so all that can be missing is maestro-runner: nothing to offer where it has no build.
  if (!found && !runnerTarget(m.platform, m.arch)) {
    view.error(`maestro-runner, which drives the devices, has no build for this computer (${m.platform}/${m.arch}).${m.platform === "win32" ? " Run pluswithai inside WSL." : ""}`);
    return "failed";
  }
  const runner = found ?? (await installAfterAsking(io, opts, view, signal));
  if (!runner) return "failed";
  if (signal.aborted) throw new Stopped();
  view.ready(doctor);

  view.step("Looking for your devices…");
  const root = join(m.home, ".pluswithai", "mobile-host");
  await io.makeDir(root);
  for (const stale of staleDataDirs(await io.listDir(root), io.pidAlive)) await io.removeDir(join(root, stale));
  const dataDir = runDataDir(root, m.pid);

  const host = await startHost({ spawnHost: io.spawnHost, fileExists: io.fileExists, fetch: opts.fetch, hostDir: opts.hostDir, dataDir, runnerBin: runner.path, signal });
  const release = io.keepAwake();
  // Each iOS build is approved by the person before it is installed; --yes never approves one.
  const asking = new AbortController();
  const prompt = opts.prompt;
  const approver = buildApprover({
    host,
    file: approvedBuildsPath(m.home),
    readText: opts.readText,
    writePrivate: opts.writePrivate,
    ...(prompt
      ? {
          ask: (build) => {
            const { question, detail } = buildQuestion(build);
            const io = cancelOnAbort(prompt.io(), AbortSignal.any([signal, asking.signal]));
            return view.pause(() => confirm(io, prompt.palette, question, { yes: "Install", no: "Skip" }, detail)).then((yes) => yes === true);
          },
        }
      : {}),
    say: (text) => view.info(text),
    now: () => new Date(),
  });
  host.onBuildQuestion((sha256) => void approver.question(sha256));
  let start: HostDevice[] = [];
  let picked: HostDevice[] = [];
  try {
    start = await host.devices();
    picked = await pickDevices(start, {
      devices: opts.devices,
      all: opts.all,
      useOpen: opts.useOpen,
      useUsb: opts.useUsb,
      tty: opts.tty,
      ask: (q) => ask(io, view, q, signal),
      ...(prompt
        ? {
            check: async (question, choices) => {
              const picked = await view.pause(() => checklist(cancelOnAbort(prompt.io(), signal), prompt.palette, question, choices, "Pick a device with Space first."));
              // Ctrl+C reaches a key-by-key question as a key, not as a signal.
              if (!picked) throw new Stopped();
              return picked;
            },
          }
        : {}),
      log: (text, kind) => view.info(text, kind),
    });
    await host.allow(picked.map((d) => d.id));
    view.sharing(picked.map((d) => d.name), name);
    view.step("Connecting…");
    const watchPhones = phoneWatch(picked, (news) => view.phone(news));
    const end = await runLink({
      apiUrl: opts.apiUrl,
      machineId: opts.machineId,
      token: opts.token,
      ...(opts.renew ? { renew: opts.renew } : {}),
      ...(opts.account ? { account: opts.account } : {}),
      fetch: opts.fetch,
      hostFetch: io.hostFetch,
      openSocket: io.openSocket,
      host,
      hostStopped: host.stopped,
      hello: { version: opts.version, os: m.platform, arch: m.arch, ramGb: doctor.ramGb, machine: { name } },
      devices: async () => {
        const now = await host.devices();
        // A listing that comes back once the sharing is over is no news.
        if (!signal.aborted && !asking.signal.aborted) watchPhones(now);
        return sharedDevices(picked, now);
      },
      on: (event) => view.link(event),
      random: io.random,
      now: () => new Date(),
      signal,
    });
    if (end.kind === "interrupted") throw new Stopped();
    view.error(end.message);
    return OUTCOME[end.kind];
  } finally {
    asking.abort();
    release();
    view.step(STOPPING_STEP);
    await shutdown(io, host, start, picked, dataDir, view);
  }
}

/** Stops the host, then the devices it booted and any simulator copy left, then removes this run's files. */
async function shutdown(io: DeviceIo, host: LocalHost, start: HostDevice[], picked: HostDevice[], dataDir: string, view: DeviceView): Promise<void> {
  let now: HostDevice[] = [];
  if (picked.some((d) => !d.booted)) {
    // The host lists devices adb can talk to; an emulator whose adb went offline still runs and still answers its console.
    const listed = await host.devices().catch(() => [] as HostDevice[]);
    const running = await bootedNow(io.exec);
    const ids = new Set(listed.map((d) => d.id));
    now = [...listed, ...running.filter((d) => !ids.has(d.id))];
  }
  await host.stop();
  for (const d of bootedSince(start, picked.map((p) => p.id), now)) {
    view.cleaned(`Stopping ${d.platform === "ios" ? "simulator" : "emulator"} ${d.id}…`, "device");
    if (d.platform === "ios") await io.exec("xcrun", ["simctl", "shutdown", d.id]);
    else await io.exec("adb", ["-s", d.id, "emu", "kill"]);
  }
  for (const udid of await leftoverCopies(io.exec, io.pidAlive)) {
    view.cleaned(`Removing simulator copy ${udid}…`, "copy");
    await io.exec("xcrun", ["simctl", "shutdown", udid]);
    await io.exec("xcrun", ["simctl", "delete", udid]);
  }
  await io.removeDir(dataDir);
}
