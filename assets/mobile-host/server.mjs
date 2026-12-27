// Generated from the Pluswithai mobile host: do not edit by hand.
// The mobile host of `pluswithai device connect`: drives this computer's
// Android emulators and iOS simulators for Pluswithai sessions, runs and bug
// hunts. It listens on 127.0.0.1 only, and the CLI is its only caller: it
// relays Pluswithai's requests with MOBILE_HOST_KEY, and makes its own calls
// (/health, /devices, /approvals) with MOBILE_LOCAL_KEY.
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { createLocal, releaseLocal, localFrame, localIosErrors, startLocalRecording, listLocalDevices, deleteCopies, deleteStaleCopies, androidAlive, reviveLocal, onRealPhone, DeviceError, EMULATOR_LOG_DIR } from "./local-devices.mjs";
import { readTree, guardTap, lookalikes, tidySteps } from "./screen-tree.mjs";
import { needsSwipeFix, pixelSwipesToPercent, runnerHierarchy, runnerScreenSize, runnerTest, toMaestroTree } from "./maestro-runner.mjs";
import { routeKind, keyFits, buildAllowed, checkSteps, checkFlow, MAX_BODY_BYTES, MAX_BUILD_BYTES, MAX_RECORDED_STEPS, oneAtATime, personalHost, cloudHost, takeKeys, scrubLocal, HOST_DATA_DIR, parseDeviceAllowlist, lowRamWarning, SCREENSHOT_MIN_MS, drivenAppId, androidAppErrors, watchDevice, safeId, buildsToDrop, buildApprovals, SHA256 } from "./host-guard.mjs";
import os from "node:os";

// sharp is an optional dependency of the CLI, loaded when the host starts.
const sharp = (
  await import("sharp").catch(() => {
    throw new Error("The sharp package is missing: reinstall @pluswithai/cli without --omit=optional to share devices.");
  })
).default;

const run = promisify(execFile);
const DATA_DIR = HOST_DATA_DIR;
const RUNS_DIR = path.join(DATA_DIR, "runs");
const BUILDS_DIR = path.join(DATA_DIR, "builds");
const TMP_DIR = path.join(DATA_DIR, "tmp");
const PORT = Number(process.env.PORT ?? 7410);
/**
 * The relay's key, and on the person's computer the key of the CLI's own calls (/health, /devices, /approvals), never relayed.
 * Taken out of the environment, so no program the host starts inherits them.
 */
const { host: HOST_KEY, local: LOCAL_KEY } = takeKeys(process.env);
/**
 * The person's own computer:
 * the closed list, filtered steps, build and device rules and the limits below all turn on.
 */
const MY = personalHost(process.env);
if (!MY && !cloudHost(process.env)) {
  console.error("The mobile host starts with `pluswithai device connect`, which sets MY_DEVICES=1. MOBILE_CLOUD_HOST=1 is for the cloud image only.");
  process.exit(1);
}
/** Only these devices may be claimed or booted (serial, UDID or AVD name); empty = none. */
let ALLOWED_DEVICES = MY ? parseDeviceAllowlist(process.env.LOCAL_DEVICE_IDS) : null;
const SESSION_HARD_TIMEOUT = "30m";
const RUN_HARD_TIMEOUT = "8m";
// A session nobody called for this long loses its device.
const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_MS ?? 10 * 60_000);
/** How long a session waits for the build it asked for: an upload may take 5 minutes (relayTimeoutMs). */
const BUILD_WAIT_MS = Number(process.env.BUILD_WAIT_MS ?? 5.5 * 60_000);

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Whether an error is one of the host's own, with a message written for the person. */
const ownError = (e) => e instanceof HttpError || e instanceof DeviceError;

/**
 * An error's message as it leaves this host. On the person's computer only the host's own errors are sent, without
 * local paths; anything else is logged here and sent as a generic message.
 */
function publicError(e) {
  if (!MY) return e?.message ?? String(e);
  if (ownError(e)) return scrubLocal(e.message);
  log("error", e?.message ?? String(e));
  return "Something failed on this computer; its terminal shows the details.";
}

/** iOS builds the person approved, and the ones waiting for their answer (the CLI asks it in its terminal). */
const approvals = buildApprovals({ write: (text) => process.stdout.write(text) });

function createDevice(platform, buildFile, opts) {
  return createLocal(platform, buildFile, { ...opts, fresh: opts.purpose === "run", tmpDir: TMP_DIR, allowed: ALLOWED_DEVICES, approve: MY ? approvals.ask : null });
}

async function deleteDevice(inst) {
  return releaseLocal(inst);
}

const minutesOf = (d) => {
  const m = /^(\d+)(m|h)$/.exec(String(d));
  return m ? Number(m[1]) * (m[2] === "h" ? 60 : 1) : 30;
};

// ---------- builds ----------
const buildPath = (id) => path.join(BUILDS_DIR, safeId(id));
const platformOfBuild = (name) => (/\.apk$/i.test(name) ? "android" : "ios");

/** A build in use is the newest: kept when old builds are deleted. */
const touchBuild = (file) => fs.utimes(file, new Date(), new Date()).catch(() => {});

/**
 * Keeps the person's disk bounded (buildsToDrop): old builds go, the ones sessions use stay, and a half-written
 * upload (`.part`) older than an hour is a failed one.
 */
async function pruneBuilds() {
  const inUse = new Set([...sessions.values()].map((s) => s.device?.buildFile).filter(Boolean).map((f) => path.basename(f)));
  const entries = await fs.readdir(BUILDS_DIR, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const st = await fs.stat(path.join(BUILDS_DIR, e.name)).catch(() => null);
    if (!st) continue;
    if (e.name.endsWith(".part")) {
      if (Date.now() - st.mtimeMs > 60 * 60_000) await fs.rm(path.join(BUILDS_DIR, e.name), { force: true });
    } else files.push({ name: e.name, size: st.size, mtimeMs: st.mtimeMs });
  }
  for (const name of buildsToDrop(files, inUse)) {
    log("build removed to keep the disk bounded:", name);
    await fs.rm(path.join(BUILDS_DIR, name), { force: true });
  }
}

/** Run folders the server never deleted (a run it lost track of), and old emulator logs: gone after a day. */
async function pruneOld() {
  const DAY = 24 * 60 * 60_000;
  const stale = async (dir, match = () => true) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!match(e.name)) continue;
      const p = path.join(dir, e.name);
      const st = await fs.stat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > DAY) await fs.rm(p, { recursive: true, force: true });
    }
  };
  await stale(RUNS_DIR);
  await stale(EMULATOR_LOG_DIR, (n) => n.endsWith(".log"));
}

/** The app id inside a build: the bundle id of an iOS .app archive, or the package an APK installed. */
async function appIdOf(platform, buildFile, serial) {
  if (platform === "ios") {
    const script = "import sys,zipfile,plistlib;z=zipfile.ZipFile(sys.argv[1]);n=[i for i in z.namelist() if i.endswith('.app/Info.plist')];print(plistlib.loads(z.read(sorted(n,key=len)[0]))['CFBundleIdentifier'])";
    const { stdout } = await run("python3", ["-I", "-c", script, buildFile]);
    return stdout.trim();
  }
  const { stdout } = await run("adb", ["-s", serial, "shell", "pm", "list", "packages", "-3"]);
  const pkgs = stdout.split("\n").map((l) => l.replace("package:", "").trim()).filter((p) => p && !/^(dev\.mobile\.maestro|app\.lawnchair|io\.appium)/.test(p));
  return pkgs[0] ?? null;
}

// ---------- flows ----------
function flowYaml(appId, steps, extraHeader = {}) {
  const header = YAML.stringify({ appId, ...extraHeader }).trim();
  return `${header}\n---\n${steps.length ? YAML.stringify(steps) : ""}`;
}

/** A Maestro flow file as { appId, name, steps }. */
function parseFlow(text) {
  const docs = YAML.parseAllDocuments(String(text ?? "")).map((d) => d.toJS());
  const header = docs.length > 1 ? docs[0] ?? {} : {};
  const steps = docs.length > 1 ? docs[1] : docs[0];
  if (!Array.isArray(steps) || !steps.length) throw new HttpError(400, "the flow has no steps");
  if (!header.appId) throw new HttpError(400, "the flow has no appId");
  return { appId: String(header.appId), name: header.name ? String(header.name) : null, header, steps };
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else out.push(path.relative(base, p));
  }
  return out.sort();
}

/**
 * Replay steps on a device and collect evidence in runs/<id>/: the clean flow,
 * a video, a screenshot after each step, JUnit, the device log.
 */
async function replay({ id, name, appId, steps, inst, fresh = false, recordVideo = true }) {
  const dir = path.join(RUNS_DIR, safeId(id));
  await fs.mkdir(dir, { recursive: true });
  const header = name ? { name } : {};
  await fs.writeFile(path.join(dir, "flow.yaml"), flowYaml(appId, steps, header));
  const evidence = [];
  // maestro-runner skips pixel swipes (maestro-runner.mjs pixelSwipesToPercent); flow.yaml keeps them as recorded.
  const runnable = (needsSwipeFix(steps)
      ? pixelSwipesToPercent(steps, await runnerScreenSize(inst))
      : steps);
  runnable.forEach((s, i) => evidence.push(s, { waitForAnimationToEnd: { timeout: 3000 } }, { takeScreenshot: `step-${String(i + 1).padStart(2, "0")}` }));

  await fs.writeFile(path.join(dir, "run.yaml"), flowYaml(appId, evidence, header).replace(/- stopRecording: null/, "- stopRecording"));

  const started = Date.now();
  let code, output;
  {
    // A session that records already (a hunt's) keeps the only recording; otherwise the screen is recorded for this run (simctl, scrcpy).
    const recorder = recordVideo ? await startLocalRecording(inst, path.join(dir, "video.mp4")).catch((e) => (log("record start failed", e.message), null)) : null;
    ({ code, output } = await runnerTest(inst, path.join(dir, "run.yaml"), { cwd: dir, outputDir: path.join(dir, "artifacts"), timeoutMs: 360_000 }));
    await recorder?.stop();
    // maestro-runner names its JUnit report junit-report.xml; the run's result points at report.xml.
    await fs.copyFile(path.join(dir, "artifacts", "junit-report.xml"), path.join(dir, "report.xml")).catch(() => {});
  }
  await fs.writeFile(path.join(dir, "maestro.out.txt"), output);
  // The device's errors of this run, for the report's console.
  const errors = await deviceErrorLog(inst, appId).catch(() => []);
  await fs.writeFile(path.join(dir, "device-errors.txt"), errors.join("\n"));
  // A simulator records at full resolution: a run's video too big to keep is made smaller, not lost.
  const video = path.join(dir, "video.mp4");
  const videoBytes = (await fs.stat(video).catch(() => null))?.size ?? 0;
  if (videoBytes > RUN_VIDEO_MAX_BYTES && (await hasFfmpeg())) {
    const small = path.join(dir, "video.small.mp4");
    if (await shrinkVideo(video, small, `run ${id}`)) await fs.rename(small, video);
    else await fs.rm(small, { force: true });
  }
  const files = await listFiles(dir);
  const sizes = {};
  for (const f of files) sizes[f] = (await fs.stat(path.join(dir, f))).size;
  const pick = (re) => files.find((f) => re.test(f));
  const failed = output.split("\n").filter((l) => /FAILED|Element not found|Assertion|Timed out|✗/.test(l) && !/^\s*at /.test(l)).slice(0, 6).join("\n");
  const result = {
    ok: code === 0,
    id,
    name,
    platform: inst.platform,
    appId,
    startedAt: started,
    ms: Date.now() - started,
    exitCode: code,
    steps: steps.length,
    failure: code === 0 ? null : failed || output.slice(-600),
    artifacts: {
      flow: "flow.yaml",
      junit: pick(/^report\.xml$/) ?? null,
      video: pick(/\.mp4$/) ?? null,
      // The flow's own takeScreenshot files; maestro-runner also copies them into its report (assets/, allure).
      screenshots: files.filter((f) => /step-\d+\.png$/.test(f) && !/(^|\/)(assets|allure-results)\//.test(f)),
      commands: pick(/commands[^/]*\.json$/) ?? null,
      deviceLog: pick(/device-(logcat|simulator)\.(txt|log)$/) ?? null,
      maestroLog: pick(/maestro(-runner)?\.log$/) ?? null,
      output: "maestro.out.txt",
      deviceErrors: "device-errors.txt",
    },
    sizes,
  };
  await fs.writeFile(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  return result;
}

/** A device's recent errors: the app's log on iOS; on Android the app's crash first, then the app's own errors. */
async function deviceErrorLog(inst, appId, lines = 60) {
  if ((inst.platform === "ios")) return localIosErrors(inst, appId, lines);
  // The crash buffer holds the app's FATAL EXCEPTION and its stack; then the app's own errors. Only lines of the
  // app's own processes are kept (host-guard.mjs): other apps' errors never leave the device.
  if (!appId) return [];
  const adb = (args) => run("adb", ["-s", inst.serial, ...args]).then((r) => r.stdout, () => "");
  const crash = await adb(["logcat", "-d", "-b", "crash", "-t", "200"]);
  const errors = await adb(["logcat", "-d", "-t", String(lines * 20), "*:E"]);
  const pids = (await adb(["shell", "pidof", appId])).trim().split(/\s+/).filter((p) => /^\d+$/.test(p));
  return androidAppErrors({ app: appId, crash, errors, pids, lines });
}

const CLIPS_DIR = path.join(DATA_DIR, "clips");
/** A request slower than this is listed with the failures. */
const SLOW_MS = 3000;
/** A bug's clip: the last this-many seconds of the recording, at most. */
const CLIP_LEAD_MS_DEFAULT = 90_000;
/** A call on a local emulator taking this long asks whether adb still reaches inside it (watchDevice). */
const STUCK_CHECK_MS = 20_000;
/** A call that comes while the emulator restarts waits this long for it, inside the CLI relay's 60 s. */
const RESTART_WAIT_MS = 35_000;
const RESTARTING = "The device stopped answering, so it is being restarted (about a minute). The app starts again from its first screen with nothing kept: wait a moment, start the app, then go on from there.";
/** A clip larger than this is not sent: it travels as base64 in one message. */
const CLIP_MAX_BYTES = 15 * 1024 * 1024;
/** A clip over CLIP_MAX_BYTES is re-encoded at most this wide: enough to see a bug on a phone screen. */
const CLIP_MAX_WIDTH = 540;
/** A saved run's video larger than this is made smaller before the server copies it. */
const RUN_VIDEO_MAX_BYTES = 25 * 1024 * 1024;

/** A video re-encoded at most CLIP_MAX_WIDTH wide into `dest`; false when ffmpeg failed. Never throws. */
function shrinkVideo(src, dest, what) {
  return run("ffmpeg", ["-y", "-loglevel", "error", "-i", src, "-vf", `scale='min(${CLIP_MAX_WIDTH},iw)':-2`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", dest], { timeout: 120_000 }).then(
    () => true,
    (e) => (log("video shrink failed", what, e.message), false),
  );
}

/** A recording that would not start is not tried again on every call for this long. */
const RECORD_RETRY_MS = 5 * 60_000;
/** A clip's answer, kept for the server's retry of the same clip (its id). */
const CLIP_KEEP_MS = 10 * 60_000;

const NET_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const validDomains = (list) => (Array.isArray(list) ? list : []).map((d) => String(d ?? "").trim().toLowerCase()).filter((d) => d.length <= 253 && d !== "localhost" && NET_DOMAIN.test(d) && !/^(\*\.)?[\d.]+$/.test(d)).slice(0, 20);

/** An address as the agent and the card see it: no query string (tokens, signatures, session ids). */
function bareUrl(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    return `${u.origin}${u.pathname}`.slice(0, 300);
  } catch {
    return String(raw ?? "").split(/[?#]/)[0].slice(0, 300);
  }
}

/** The captured requests, oldest first: { at, method, url, status, ms, error }. */
async function capturedRequests(file) {
  const text = await fs.readFile(`${file}.partial`, "utf8").catch(() => "");
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      const e = v?.type === "entry" ? v.entry : null;
      if (!e?.request) continue;
      rows.push({
        at: Date.parse(e.startedDateTime) || null,
        method: String(e.request.method ?? ""),
        url: bareUrl(e.request.url),
        status: Number(e.response?.status) || 0,
        ms: Math.round(Number(e.time) || 0),
        error: null,
      });
    } catch {
      /* a torn last line */
    }
  }
  return rows;
}

const notable = (r) => !!r.error || r.status >= 400 || r.status === 0 || r.ms >= SLOW_MS;
const requestLine = (r) => `${r.method} ${r.url} → ${r.error ? `ERROR ${r.error}` : r.status || "no answer"} (${r.ms} ms)`;

/** Ends a capture: SIGINT lets it write its HAR, SIGKILL after 5 s if it is still there; its files go after. */
function endCapture(n) {
  if (!n) return;
  if (!n.exited) n.proc.kill("SIGINT");
  setTimeout(() => {
    if (!n.exited) n.proc.kill("SIGKILL");
    setTimeout(() => void fs.rm(n.file, { force: true }).then(() => fs.rm(`${n.file}.partial`, { force: true })), 2_000).unref();
  }, 5_000).unref();
}

async function hasFfmpeg() {
  return run("ffmpeg", ["-version"]).then(() => true, () => false);
}

// ---------- sessions ----------
const sessions = new Map();

class Session {
  constructor(id) {
    this.id = id;
    this.device = null; // { platform, inst, build, buildFile, appId, screen }
    this.mcp = null;
    this.appId = null;
    this.steps = [];
    this.actions = [];
    this.busy = null;
    this.starting = null;
    /** When this session last asked for a build the host does not have (BUILD_WAIT_MS); 0 = it is not waiting for one. */
    this.buildAskedAt = 0;
    /** An emulator restart in progress (revive): calls wait for it, a little. */
    this.restarting = null;
    this.lastUsed = Date.now();
    this.lastError = null;
    /** The network capture: { proc, file, domains, error, exited }. */
    this.net = null;
    /** The device's recording in progress: { startedAt }. */
    this.rec = null;
    /** When a recording last failed to start (RECORD_RETRY_MS). */
    this.recFailedAt = 0;
    /** Every recording operation (start, clip, stop) runs one at a time, in order. */
    this.recQueue = Promise.resolve();
    /** Clip answers by id, for a retried request (CLIP_KEEP_MS). */
    this.clips = new Map();
    /** Bumped when the device stops: a capture or recording that finishes after it is undone. */
    this.gen = 0;
    /** On the person's computer one read or act at a time on the device; another one meanwhile is refused. */
    this.one = MY ? oneAtATime(() => new HttpError(429, "The device is still doing the last call: wait for its answer, then call again.", "one-at-a-time")) : (fn) => fn();
  }

  state() {
    if (this.device && this.expired()) {
      try {
        this.need();
      } catch {
        /* now off, with the reason in lastError */
      }
    }
    const d = this.device;
    return {
      session: this.id,
      // A build on its way counts as starting: it takes a minute or more, and "off" said nothing about it.
      device: d ? "ready" : this.starting || Date.now() - this.buildAskedAt < BUILD_WAIT_MS ? "starting" : "off",
      platform: d?.platform ?? this.starting?.platform ?? null,
      build: d?.build ?? this.starting?.build ?? null,
      instanceId: d?.inst.id ?? null,
      os: d?.inst.os ?? null,
      deviceKind: d?.inst.device ?? null,
      model: d?.inst.model ?? null,
      // A device of this computer: its own name and model; other devices have a model id instead.
      deviceName: d?.inst.deviceName ?? null,
      deviceModel: d?.inst.deviceModel ?? null,
      // When the device stops whatever happens: the panel counts down to it.
      endsAt: d ? d.inst.createdAt + minutesOf(d.inst.hardTimeout) * 60_000 : null,
      region: d?.inst.region ?? null,
      bootMs: d?.inst.bootMs ?? null,
      appId: this.appId ?? d?.appId ?? null,
      stream: d?.inst.stream ?? null,
      // "frames": no stream, the live view polls /frame (local devices).
      live: d?.inst.live ?? null,
      source: "local",
      busy: this.busy,
      error: this.lastError,
      flow: this.appId ? flowYaml(this.appId, this.steps) : "",
      steps: this.steps.length,
      actions: this.actions.slice(-12),
    };
  }

  /** A device stops at its hard limit; from then on it is gone, and the person is told why. */
  expired() {
    const d = this.device;
    return !!d && Date.now() >= d.inst.createdAt + minutesOf(d.inst.hardTimeout) * 60_000;
  }

  need() {
    if (this.device && this.expired()) {
      const limit = minutesOf(this.device.inst.hardTimeout);
      this.lastError = `The device reached its ${limit}-minute limit and was stopped. Start a new chat, or start the device again, to go on.`;
      void this.stop().catch(() => {});
      throw new HttpError(410, this.lastError, "device-expired");
    }
    if (!this.device) throw new HttpError(409, this.lastError ?? "no device: it is not started yet", "no-device");
    return this.device;
  }

  /** Start (or return) this session's device. Concurrent calls share one start. */
  async start({ platform, build, os, device: kind, model, deviceId, limitMinutes, network, record }) {
    if (this.device && this.device.platform === platform && this.device.build === build) return this.state();
    if (this.starting) return this.starting.promise;
    if (platform !== "ios" && platform !== "android") throw new HttpError(400, "platform is ios or android");
    const buildFile = build ? buildPath(build) : null;
    if (buildFile && !(await fs.access(buildFile).then(() => true, () => false))) {
      this.buildAskedAt = Date.now();
      this.lastError = null;
      throw new HttpError(409, `the host does not have build ${build}`, "need-build");
    }
    this.buildAskedAt = 0;
    if (buildFile) await touchBuild(buildFile);
    this.lastError = null;
    const promise = (async () => {
      try {
        await this.stop();
        const limit = [15, 30, 60].includes(Number(limitMinutes)) ? `${Number(limitMinutes)}m` : SESSION_HARD_TIMEOUT;
        const inst = await createDevice(platform, buildFile, { hardTimeout: limit, purpose: "session", os, device: kind, model, deviceId, owner: this.id });
        const device = { platform, inst, build: build ?? null, buildFile, appId: null };
        try {

          // On the person's computer an APK's package comes from the APK itself (local-devices.mjs), never from the
          // packages already installed: one of those is someone else's app.
          const guess = buildFile && !(MY && platform === "android");
          device.appId = inst.appId ?? (guess ? await appIdOf(platform, buildFile, inst.serial).catch(() => null) : null);
        } catch (e) {
          await deleteDevice(inst).catch(() => {});
          throw e;
        }
        this.device = device;
        this.appId = null;
        this.steps = [];
        this.actions = [];
        // Both before the app starts: a connection opened earlier keeps its route, and a bug's clip starts here.
        const domains = validDomains(network);
        if (domains.length) await this.startNetwork(domains);
        if (record) await this.beginRecording().catch((e) => log("record start failed", this.id, e.message));
        return this.state();
      } catch (e) {
        this.lastError = publicError(e);
        throw e;
      } finally {
        this.starting = null;
      }
    })();
    this.starting = { platform, build, promise };
    return promise;
  }

  /** Starts the capture on these domains, unless it already runs on them. */
  async startNetwork(list) {
    const domains = validDomains(list);
    if (!domains.length) return { on: false };
    const d = this.need();
    return { on: false, error: "The network is not captured on a device of this computer." };
  }

  stopNetwork() {
    const n = this.net;
    this.net = null;
    endCapture(n);
  }

  /** The app's requests that failed or were slow (all of them with `all`), newest last. */
  async network({ all = false, sinceMs = 0, limit = 40 } = {}) {
    if (!this.net) return { on: false, rows: [], lines: [], note: "The network is not captured on this device." };
    const rows = (await capturedRequests(this.net.file)).filter((r) => (!sinceMs || (r.at ?? 0) >= sinceMs) && (all || notable(r)));
    const last = rows.slice(-limit);
    return { on: true, ...(this.net.error ? { error: this.net.error } : {}), domains: this.net.domains, total: rows.length, rows: last, lines: last.map(requestLine) };
  }

  /** Runs a recording operation after the ones before it. */
  recOp(fn) {
    const next = this.recQueue.then(fn);
    this.recQueue = next.catch(() => {});
    return next;
  }

  beginRecording() {
    return this.recOp(() => this.beginNow());
  }

  async beginNow() {
    const d = this.need();
    if (this.rec) return { ok: true, already: true };
    if (Date.now() - this.recFailedAt < RECORD_RETRY_MS) return { ok: false, error: "The recording would not start a moment ago." };
    const gen = this.gen;
    if (d.platform === "android") await run("adb", ["-s", d.inst.serial, "shell", "settings", "put", "system", "show_touches", "1"]).catch(() => {});
    let local = null;
    try {
      {
        await fs.mkdir(CLIPS_DIR, { recursive: true });
        const file = path.join(CLIPS_DIR, `${this.id}-${Date.now()}-local.mp4`);
        local = { file, recorder: await startLocalRecording(d.inst, file) };
      }
    } catch (e) {
      this.recFailedAt = Date.now();
      throw e;
    }
    if (gen === this.gen && this.device) this.rec = { startedAt: Date.now(), local };
    else if (local) await local.recorder.stop().finally(() => fs.rm(local.file, { force: true }));
    return { ok: true };
  }

  /**
   * A bug's clip: the recording so far is stopped and its last `leadMs` cut (ffmpeg, no re-encoding), and a new
   * recording starts after it for the next bug. Without a recording, one starts now and this clip has none.
   * `clipId`: the same id asked again (the server's retry) gets the same answer, never a second cut.
   */
  clip({ leadMs = CLIP_LEAD_MS_DEFAULT, clipId } = {}) {
    const key = typeof clipId === "string" && clipId ? clipId.slice(0, 80) : null;
    const now = Date.now();
    for (const [k, v] of this.clips) if (now - v.at > CLIP_KEEP_MS) this.clips.delete(k);
    if (key && this.clips.has(key)) return this.clips.get(key).promise;
    const promise = this.recOp(() => this.clipNow(leadMs));
    if (key) this.clips.set(key, { at: now, promise });
    // The next recording starts once this clip is out, in the queue: it never holds the answer.
    // Whether the clip came out or not (a device gone answers 409 to the caller): never an unhandled rejection.
    const restart = () => (this.device ? this.beginRecording().catch((e) => log("record restart failed", this.id, e.message)) : null);
    void promise.then(restart, restart);
    return promise;
  }

  async clipNow(leadMs) {
    const d = this.need();
    if (!this.rec) return { ok: false, error: "The device was not being recorded: the recording starts now, for the next bug." };
    await fs.mkdir(CLIPS_DIR, { recursive: true });
    const stamp = `${this.id}-${Date.now()}`;
    const segment = path.join(CLIPS_DIR, `${stamp}-segment.mp4`);
    const cut = path.join(CLIPS_DIR, `${stamp}-clip.mp4`);
    const small = path.join(CLIPS_DIR, `${stamp}-small.mp4`);
    const startedAt = this.rec.startedAt;
    const local = this.rec.local;
    try {
      try {
        {
          await local.recorder.stop();
          await fs.rename(local.file, segment);
        }
      } finally {
        this.rec = null;
      }
      const lead = Math.max(5_000, Math.min(Number(leadMs) || CLIP_LEAD_MS_DEFAULT, 300_000));
      const segmentMs = Date.now() - startedAt;
      let file = segment;
      let ms = segmentMs;
      if (segmentMs > lead + 2_000) {
        // A long recording is cut, or not kept at all: never sent whole (it can be an hour long).
        if (!(await hasFfmpeg())) return { ok: false, error: "The recording could not be cut (no ffmpeg on the host)." };
        const ok = await run("ffmpeg", ["-y", "-loglevel", "error", "-sseof", `-${Math.round(lead / 1000)}`, "-i", segment, "-c", "copy", "-movflags", "+faststart", cut], { timeout: 30_000 }).then(() => true, (e) => (log("clip cut failed", this.id, e.message), false));
        if (!ok) return { ok: false, error: "The recording could not be cut." };
        file = cut;
        ms = lead;
      }
      let size = (await fs.stat(file).catch(() => null))?.size ?? 0;
      if (!size) return { ok: false, error: "The recording came back empty." };
      // A simulator records at full resolution (90 s of an iPhone screen was 81 MB): too big a clip is made smaller, not lost.
      if (size > CLIP_MAX_BYTES && (await hasFfmpeg())) {
        const smaller = await shrinkVideo(file, small, `clip ${this.id}`);
        if (smaller) {
          file = small;
          size = (await fs.stat(file).catch(() => null))?.size ?? 0;
        }
      }
      if (size > CLIP_MAX_BYTES) return { ok: false, error: `The clip is too large to keep (${Math.round(size / 1e6)} MB).` };
      return { ok: true, mime: "video/mp4", ms, data: (await fs.readFile(file)).toString("base64") };
    } finally {
      await fs.rm(segment, { force: true });
      await fs.rm(cut, { force: true });
      await fs.rm(small, { force: true });
    }
  }

  async stop() {
    this.gen++;
    this.stopNetwork();
    const local = this.rec?.local;
    // Not awaited, so never an unhandled rejection: a recorder that fails to stop must not stop the host.
    if (local) void local.recorder.stop().catch((e) => log("record stop failed", this.id, e.message)).then(() => fs.rm(local.file, { force: true })).catch(() => {});
    this.rec = null;
    this.frameCache = null;
    this.clips.clear();
    const d = this.device;
    this.device = null;
    await this.closeMcp();
    await fs.rm(this.scratchDir(), { recursive: true, force: true }).catch(() => {});
    if (d) await deleteDevice(d.inst);
  }

  /**
   * Runs a call on the device, watching a local emulator: one whose adb stopped answering inside is restarted
   * (reviveLocal) and the caller is told at once, instead of waiting for an answer that never comes.
   */
  async guard(fn, { waitMs = RESTART_WAIT_MS } = {}) {
    if (this.restarting) {
      const done = await Promise.race([this.restarting.then(() => true), sleep(waitMs).then(() => false)]);
      if (!done) throw new HttpError(503, RESTARTING, "device-restarting");
    }
    // Without a device the call itself answers 409 (need()).
    const d = this.device;
    if ((!d) || d.platform !== "android") return fn();
    return watchDevice(fn, { checkAfterMs: STUCK_CHECK_MS, alive: () => androidAlive(d.inst.serial), onStuck: async () => this.restartStuck(d) });
  }

  restartStuck(d) {
    if (!this.restarting) {
      this.restarting = this.revive(d)
        .catch(async (e) => {
          log("device restart failed", this.id, e.message);
          await this.stop().catch(() => {});
          this.lastError = e.code === "device-stuck" ? publicError(e) : `The device stopped answering and could not be restarted: ${publicError(e)}`;
        })
        .finally(() => (this.restarting = null));
    }
    return new HttpError(503, RESTARTING, "device-restarted");
  }

  async revive(d) {
    const local = this.rec?.local;
    this.gen++;
    this.rec = null;
    if (local) void local.recorder.stop().catch(() => {}).then(() => fs.rm(local.file, { force: true })).catch(() => {});
    this.frameCache = null;
    this.lastTree = null;
    await this.closeMcp();
    await reviveLocal(d.inst, d.buildFile);
    // Stopped while it restarted: the new emulator goes back too.
    if (this.device !== d) return releaseLocal(d.inst);

    if (local) await this.beginRecording().catch((e) => log("record start failed", this.id, e.message));
  }

  /** Where this session's device tools write files of their own (a step's takeScreenshot). */
  scratchDir() {
    return path.join(TMP_DIR, `session-${safeId(this.id)}`);
  }

  /** The next call opens a new one (callTool). */
  async closeMcp() {
    const mcp = this.mcp;
    this.mcp = null;
    await mcp?.close().catch(() => {});
  }

  async inspect() {
    const d = this.need();

    let text;
    text = toMaestroTree(await runnerHierarchy(d.inst));
    let tree = readTree(text, this.appId);
    // Look-alike nodes all said to be on the screen: the ones a screenshot shows nothing at are left out.
    const twins = lookalikes(tree.nodes);
    if (twins.length) {
      const blank = await this.blankBoxes(twins.map((n) => n.box), tree.screen).catch((e) => (log("blank check failed", this.id, e.message), null));
      if (blank?.size) tree = readTree(text, this.appId, { blank });
    }
    // The screen the next act is decided on: its taps are checked against it (guardTap).
    this.lastTree = { at: Date.now(), nodes: tree.nodes };
    return tree.lines;
  }

  /** Of these boxes (screen points), the ones where the screen shows nothing at all: one flat colour. */
  async blankBoxes(boxes, screen) {
    const d = this.need();
    let raw;
    raw = await localFrame(d.inst, TMP_DIR);
    // One decode, in grey: each box is then a read of that buffer (a screen can hold a dozen look-alikes).
    const { data, info } = await sharp(raw).greyscale().raw().toBuffer({ resolveWithObject: true });
    const scale = screen && screen[2] > 0 ? info.width / screen[2] : 1;
    const blank = new Set();
    for (const b of boxes) {
      const x1 = Math.max(0, Math.round(b[0] * scale));
      const y1 = Math.max(0, Math.round(b[1] * scale));
      const x2 = Math.min(info.width, Math.round(b[2] * scale));
      const y2 = Math.min(info.height, Math.round(b[3] * scale));
      if (x2 - x1 < 2 || y2 - y1 < 2) continue;
      let n = 0;
      let sum = 0;
      let sq = 0;
      for (let y = y1; y < y2; y += 2) {
        for (let x = x1; x < x2; x += 2) {
          const v = data[(y * info.width + x) * info.channels];
          n++;
          sum += v;
          sq += v * v;
        }
      }
      const mean = sum / n;
      if (Math.sqrt(Math.max(0, sq / n - mean * mean)) < 4) blank.add(b.join(","));
    }
    return blank;
  }

  async screenshot(width = 540) {
    const d = this.need();
    // The person's computer: one screenshot at a time, the live view is /frame.
    if (MY && this.lastShotAt && Date.now() - this.lastShotAt < SCREENSHOT_MIN_MS) {
      throw new HttpError(429, "One screenshot at a time; read the screen instead.", "too-fast");
    }
    this.lastShotAt = Date.now();
    let raw;
    {
      raw = await localFrame(d.inst, TMP_DIR);
    }
    const buf = await sharp(raw).resize({ width }).jpeg({ quality: 70 }).toBuffer();
    return { mime: "image/jpeg", data: buf.toString("base64") };
  }

  /**
   * The live view of a local device: the screen now, small. Several viewers
   * (the panel, a team tile) share one capture for a moment.
   */
  async frame() {
    const d = this.need();

    const now = Date.now();
    if (this.frameCache && now - this.frameCache.at < 400) return this.frameCache.promise;
    const promise = localFrame(d.inst, TMP_DIR).then((raw) => sharp(raw).resize({ width: 420 }).jpeg({ quality: 62 }).toBuffer());
    this.frameCache = { at: now, promise };
    promise.catch(() => (this.frameCache = null));
    return promise;
  }

  /** Run Maestro commands (YAML list); on success they join the recorded flow. */
  async act(stepsYaml, { record = true } = {}) {
    let steps;
    try {
      steps = YAML.parse(String(stepsYaml ?? ""));
    } catch (e) {
      return { ok: false, error: `YAML parse error: ${e.message}` };
    }
    if (steps == null) return { ok: false, error: "no steps given" };
    if (!Array.isArray(steps)) steps = [steps];
    // What an agent commonly writes that Maestro refuses (screen-tree.mjs): fixed before it runs, and recorded fixed.
    const tidy = tidySteps(steps);
    steps = tidy.steps;
    // The person's computer: no scripts, no files outside the session, no other app.
    // Checked on what runs: after tidySteps.
    const checked = MY ? checkSteps(steps, { appId: this.appId ?? undefined, phone: onRealPhone(this.device?.inst) }) : { ok: true };
    if (!checked.ok) return { ok: false, error: checked.error };
    if (MY && record && this.steps.length + steps.length > MAX_RECORDED_STEPS) return { ok: false, error: `A session records at most ${MAX_RECORDED_STEPS} steps: save the test, then start the app again.` };
    const d = this.need();
    if (!this.appId) return { ok: false, error: "no app yet: start the app first" };
    if (this.busy) return { ok: false, error: `the device is busy: ${this.busy}` };
    const started = Date.now();
    let ok, text, note = tidy.notes.length ? `Adjusted: ${tidy.notes.join("; ")}.` : undefined;
    {
      // A tap whose selector also matches a node that is not on the screen goes to the one that is; the
      // recorded flow keeps the selector as written. Only against the screen the agent just read.
      const tree = this.lastTree && Date.now() - this.lastTree.at < 60_000 ? this.lastTree : null;
      this.lastTree = null;
      const guarded = tree ? steps.map((st) => guardTap(st, tree.nodes)) : [];
      if (guarded.some(Boolean)) note = [note, "A copy of that element that is not on the screen also matched (a recycled list row): the tap went to the one on the screen."].filter(Boolean).join(" ");
      const runnable = guarded.some(Boolean) ? steps.map((st, i) => guarded[i] ?? st) : steps;
      {
        // maestro-runner writes a takeScreenshot next to the flow file: both in the session's scratch folder.
        await fs.mkdir(this.scratchDir(), { recursive: true });
        const file = path.join(this.scratchDir(), `act-${Date.now()}.yaml`);
        const forRunner = needsSwipeFix(runnable) ? pixelSwipesToPercent(runnable, await runnerScreenSize(d.inst)) : runnable;
        await fs.writeFile(file, flowYaml(this.appId, forRunner));
        const r = await runnerTest(d.inst, file, { timeoutMs: 120_000 });
        await fs.rm(file, { force: true });
        ok = r.code === 0;
        text = r.summary;
      }
    }
    const entry = { at: new Date().toISOString(), steps, ok, ms: Date.now() - started, detail: ok ? undefined : text.slice(0, 400) };
    this.actions.push(entry);
    if (this.actions.length > 200) this.actions.splice(0, this.actions.length - 200);
    if (ok && record) this.steps.push(...steps);
    return { ok, ms: entry.ms, error: ok ? undefined : text.slice(0, 600), recordedSteps: this.steps.length, ...(note ? { note } : {}) };
  }

  async startApp({ appId, clearState = true } = {}) {
    const d = this.need();
    const driven = drivenAppId({ personal: MY, built: d.appId, asked: appId });
    if (!driven.appId) return { ok: false, error: driven.error };
    this.appId = driven.appId;
    this.steps = [];
    this.actions = [];
    const r = await this.act(YAML.stringify([{ launchApp: { clearState } }]));
    return { ...r, appId: this.appId, platform: d.platform };
  }

  /** The device's recent errors, for a bug report: the app's log on iOS, logcat's errors on Android. */
  async logs(lines = 60) {
    return deviceErrorLog(this.need().inst, this.appId, lines);
  }

  undo() {
    this.steps.pop();
    return { yaml: flowYaml(this.appId, this.steps), recordedSteps: this.steps.length };
  }

  /** Replay the recorded flow on this session's device; on the person's computer its name passes the flow header's check. */
  async test({ name = "flow", runId }) {
    if (MY) {
      if (typeof name !== "string") throw new HttpError(400, "a test's name is text", "bad-name");
      const checked = checkFlow({ appId: this.appId ?? undefined, name }, []);
      if (!checked.ok) throw new HttpError(400, checked.error, "bad-step");
    }
    const d = this.need();
    if (!this.appId || !this.steps.length) return { ok: false, error: "no recorded flow" };
    if (this.busy) return { ok: false, error: `the device is busy: ${this.busy}` };
    this.busy = "replaying the test";
    try {
      // A recording restarting after a clip decides whether the replay may record (one recording per device).
      await this.recQueue;
      return await replay({ id: runId || `${Date.now().toString(36)}-${safeId(name)}`, name, appId: this.appId, steps: this.steps, inst: d.inst, buildFile: d.buildFile, recordVideo: !this.rec });
    } finally {
      // `maestro test` put its own driver on the device: the one this session's MCP talked to is dead.
      await this.closeMcp();
      this.busy = null;
    }
  }
}

const MAX_SESSIONS = 64;

function sessionOf(id, create = true) {
  const sid = safeId(id);
  let s = sessions.get(sid);
  if (!s && create) {
    // On the person's computer a session is a device in use: past this many, the request is refused, not queued in memory.
    if (MY && sessions.size >= MAX_SESSIONS) throw new HttpError(429, `This computer already has ${MAX_SESSIONS} sessions open. Stop one first.`, "too-many-sessions");
    s = new Session(sid);
    sessions.set(sid, s);
  }
  if (s) s.lastUsed = Date.now();
  return s;
}

// Idle sessions give their device back: nobody is paying attention to it.
setInterval(() => {
  for (const [id, s] of sessions) {
    if (s.busy || s.starting || s.restarting || Date.now() - s.lastUsed < SESSION_IDLE_MS) continue;
    sessions.delete(id);
    if (s.device) log("session idle, stopping device", id);
    s.stop().catch((e) => log("idle stop failed", id, e.message));
  }
}, 60_000).unref();

// ---------- unattended runs ----------
/**
 * Run id → the run: its promise while it runs, and its answer for a while after. The cloud asks again with the same
 * id when the person's computer lost its connection for a moment; it gets this run, never a second one. A run that failed to start is forgotten, so it can be asked again.
 */
const activeRuns = new Map();
const RUN_ANSWER_KEEP_MS = 30 * 60_000;

function runFlow(body) {
  const runId = safeId(body.id);
  if (!runId) throw new HttpError(400, "a run needs an id");
  const known = activeRuns.get(runId);
  if (known) return known.promise;
  const entry = { running: true, promise: runFlowOnce(runId, body) };
  activeRuns.set(runId, entry);
  entry.promise.then(
    () => {
      entry.running = false;
      setTimeout(() => activeRuns.get(runId) === entry && activeRuns.delete(runId), RUN_ANSWER_KEEP_MS).unref();
    },
    () => activeRuns.get(runId) === entry && activeRuns.delete(runId),
  );
  return entry.promise;
}

/** One run of a flow on a fresh device, deleted when the run ends. */
async function runFlowOnce(runId, { yaml, build, platform, os, device, model, deviceId }) {
  const flow = parseFlow(yaml);
  // A saved flow could carry anything a person wrote: the person's computer refuses the same steps /act refuses.
  const checked = MY ? checkFlow(flow.header, flow.steps) : { ok: true };
  if (!checked.ok) throw new HttpError(400, checked.error, "bad-step");
  const plat = platform === "ios" || platform === "android" ? platform : platformOfBuild(build ?? "");
  const buildFile = build ? buildPath(build) : null;
  if (!buildFile) throw new HttpError(400, "a run needs a build to install on the fresh device");
  if (!(await fs.access(buildFile).then(() => true, () => false))) throw new HttpError(409, `the host does not have build ${build}`, "need-build");
  await touchBuild(buildFile);
  const started = Date.now();
  let inst = null;
  try {
    inst = await createDevice(plat, buildFile, { hardTimeout: RUN_HARD_TIMEOUT, purpose: "run", os, device, model, deviceId, owner: `run-${runId}` });
    // Only now is it known which device the run got: a real phone refuses more than an emulator.
    const onDevice = MY ? checkFlow(flow.header, flow.steps, { phone: onRealPhone(inst) }) : { ok: true };
    if (!onDevice.ok) throw new HttpError(400, onDevice.error, "bad-step");
    // The flow's appId must be the app the build installed: a saved flow never drives another app of the computer.
    const driven = drivenAppId({ personal: MY, built: MY ? inst.appId : null, asked: flow.appId });
    if (!driven.appId) throw new HttpError(400, driven.error, "bad-app");
    const result = await replay({ id: runId, name: flow.name, appId: driven.appId, steps: flow.steps, inst, buildFile, fresh: true });
    return { ...result, bootMs: inst.bootMs, totalMs: Date.now() - started, region: inst.region };
  } finally {
    await deleteDevice(inst);
  }
}

// ---------- http ----------
const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "the body is too large", "too-large");
  const chunks = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += c.length;
    if (bytes > MAX_BODY_BYTES) throw new HttpError(413, "the body is too large", "too-large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "the body is not JSON", "bad-json");
  }
}

const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".mp4": "video/mp4", ".xml": "application/xml", ".yaml": "text/yaml", ".json": "application/json", ".txt": "text/plain", ".log": "text/plain" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  const method = req.method;
  try {
    // The person's computer: only the closed list reaches any handler
    // below, the CLI's own routes with its local key and the relayed ones with the host key.
    if (MY) {
      const kind = routeKind(method, p);
      if (!kind) return json(res, 404, { error: "not found" });
      if (!keyFits(kind, req.headers, { host: HOST_KEY, local: LOCAL_KEY })) return json(res, 401, { error: "unauthorized" });
    }
    if (p === "/health" && method === "GET") {
      const body = { ok: true, source: "local", sessions: sessions.size, runs: [...activeRuns.values()].filter((r) => r.running).length };
      if (MY) Object.assign(body, { ramGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10, lowRam: lowRamWarning(os.totalmem()) });
      return json(res, 200, body);
    }
    if (!MY && HOST_KEY && req.headers["x-pwai-host-key"] !== HOST_KEY) return json(res, 401, { error: "unauthorized" });

    // The computer's devices, for `pluswithai device connect` to list (the CLI's local key on the person's computer).
    if (p === "/devices" && method === "GET") return json(res, 200, { devices: await listLocalDevices() });
    // The person's selection: from then on only these may be claimed or booted.
    if (p === "/devices" && method === "POST") {
      if (!MY) return json(res, 404, { error: "not found" });
      const { devices } = await readBody(req);
      if (!Array.isArray(devices)) throw new HttpError(400, "devices must be a list", "bad-devices");
      ALLOWED_DEVICES = parseDeviceAllowlist(devices.map((d) => String(d ?? "")).join(","));
      return json(res, 200, { ok: true, allowed: [...ALLOWED_DEVICES] });
    }

    // iOS builds waiting for the person's approval, and the CLI's answer (its local key only).
    if (p === "/approvals" && method === "GET") {
      if (!MY) return json(res, 404, { error: "not found" });
      return json(res, 200, { pending: approvals.pending() });
    }
    if (p === "/approvals" && method === "POST") {
      if (!MY) return json(res, 404, { error: "not found" });
      const { sha256, approved } = await readBody(req);
      if (typeof sha256 !== "string" || !SHA256.test(sha256) || typeof approved !== "boolean") throw new HttpError(400, "sha256 and approved (true or false) are needed", "bad-approval");
      return json(res, 200, { ok: true, waiting: approvals.answer(sha256, approved) });
    }

    const buildMatch = p.match(/^\/builds\/([^/]+)$/);
    if (buildMatch && method === "HEAD") {
      const ok = await fs.access(buildPath(decodeURIComponent(buildMatch[1]))).then(() => true, () => false);
      res.writeHead(ok ? 200 : 404);
      return res.end();
    }
    if (buildMatch && method === "PUT") {
      const id = decodeURIComponent(buildMatch[1]);
      const verdict = buildAllowed(id, Number(req.headers["content-length"] ?? 0), { local: true });
      if (!verdict.ok) throw new HttpError(400, verdict.error, "bad-build");
      await fs.mkdir(BUILDS_DIR, { recursive: true });
      const file = buildPath(id);
      const tmp = `${file}.part`;
      let bytes = 0;
      const written = new Promise((resolve, reject) => {
        const w = createWriteStream(tmp);
        req.on("data", (c) => {
          bytes += c.length;
          if (bytes > MAX_BUILD_BYTES) {
            req.destroy(new HttpError(413, `A build can be up to ${MAX_BUILD_BYTES / 1024 / 1024} MB.`, "too-large"));
          }
        });
        req.pipe(w);
        w.on("finish", resolve);
        w.on("error", reject);
        req.on("error", reject);
      });
      try {
        await written;
        await fs.rename(tmp, file);
      } catch (e) {
        await fs.rm(tmp, { force: true });
        throw e;
      }
      if (MY) await pruneBuilds();
      return json(res, 200, { ok: true, bytes: (await fs.stat(file)).size });
    }

    const sm = p.match(/^\/s\/([^/]+)(\/.*)$/);
    if (sm) {
      const sub = sm[2];
      if (sub === "/state" && method === "GET") {
        const s = sessionOf(decodeURIComponent(sm[1]), false);
        return json(res, 200, s ? s.state() : { session: safeId(decodeURIComponent(sm[1])), device: "off", platform: null, build: null, stream: null, busy: null, error: null, flow: "", steps: 0, actions: [] });
      }
      const s = sessionOf(decodeURIComponent(sm[1]));
      if (sub === "/device/start" && method === "POST") return json(res, 200, await s.start({ ...(await readBody(req)) }));
      if (sub === "/device/stop" && method === "POST") {
        await s.stop();
        sessions.delete(s.id);
        return json(res, 200, { ok: true });
      }
      if (sub === "/app/start" && method === "POST") {
        const b = await readBody(req);
        return json(res, 200, await s.one(() => s.guard(() => s.startApp(b))));
      }
      if (sub === "/inspect" && method === "GET") return json(res, 200, { platform: s.need().platform, hierarchy: await s.one(() => s.guard(() => s.inspect())) });
      if (sub === "/screenshot" && method === "GET") return json(res, 200, await s.guard(() => s.screenshot()));
      if (sub === "/frame" && method === "GET") {
        // The live view polls: during a restart it is told so at once, it asks again anyway.
        const img = await s.guard(() => s.frame(), { waitMs: 0 });
        res.writeHead(200, { "content-type": "image/jpeg", "content-length": img.length, "cache-control": "no-store" });
        return res.end(img);
      }
      if (sub === "/act" && method === "POST") {
        const b = await readBody(req);
        return json(res, 200, await s.one(() => s.guard(() => s.act(b.steps, { record: b.record !== false }))));
      }
      if (sub === "/logs" && method === "GET") return json(res, 200, { lines: await s.guard(() => s.logs()) });
      if (sub === "/network" && method === "GET") {
        return json(res, 200, await s.network({ all: url.searchParams.get("all") === "1", sinceMs: Number(url.searchParams.get("since")) || 0, limit: Math.min(200, Number(url.searchParams.get("limit")) || 40) }));
      }
      if (sub === "/record/begin" && method === "POST") return json(res, 200, await s.beginRecording().catch((e) => ({ ok: false, error: e.message })));
      if (sub === "/network/begin" && method === "POST") return json(res, 200, await s.startNetwork((await readBody(req)).domains));
      if (sub === "/record/clip" && method === "POST") return json(res, 200, await s.clip(await readBody(req)));
      if (sub === "/flow" && method === "GET") return json(res, 200, { appId: s.appId, yaml: s.appId ? flowYaml(s.appId, s.steps) : "", steps: s.steps });
      if (sub === "/flow/undo" && method === "POST") return json(res, 200, s.undo());
      if (sub === "/test" && method === "POST") {
        const b = await readBody(req);
        return json(res, 200, await s.guard(() => s.test(b)));
      }
      return json(res, 404, { error: "not found" });
    }

    if (p === "/runs" && method === "POST") return json(res, 200, await runFlow({ ...(await readBody(req)) }));
    const rm = p.match(/^\/runs\/([^/]+)(?:\/(.+))?$/);
    if (rm && method === "GET" && rm[2]) {
      const base = path.join(RUNS_DIR, safeId(decodeURIComponent(rm[1])));
      const file = path.normalize(path.join(base, decodeURIComponent(rm[2])));
      if (!file.startsWith(base + path.sep)) return json(res, 400, { error: "bad path" });
      const data = await fs.readFile(file).catch(() => null);
      if (!data) return json(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "content-length": data.length });
      return res.end(data);
    }
    if (rm && method === "DELETE" && !rm[2]) {
      await fs.rm(path.join(RUNS_DIR, safeId(decodeURIComponent(rm[1]))), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    const status = Number.isInteger(e?.status) && e.status >= 400 ? e.status : 500;
    if (status >= 500) log("error", method, p, e.message);
    json(res, status, { error: publicError(e), ...(e.code && (!MY || ownError(e)) ? { code: e.code } : {}) });
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await Promise.allSettled([...sessions.values()].map((s) => s.stop()));
  // Simulator copies made for this run's sessions are the host's own: none stays behind.
  await deleteCopies();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
await fs.mkdir(BUILDS_DIR, { recursive: true });
if (MY && (!HOST_KEY || !LOCAL_KEY)) {
  console.error("MY_DEVICES=1 needs MOBILE_HOST_KEY and MOBILE_LOCAL_KEY: pluswithai device connect sets them.");
  process.exit(1);
}
if (MY && process.platform === "darwin") await deleteStaleCopies();
if (MY) {
  await pruneBuilds();
  await pruneOld();
  setInterval(() => void pruneOld().catch(() => {}), 60 * 60_000).unref();
}
if (MY && lowRamWarning(os.totalmem())) log("warning: less than 16 GB of RAM — hunts may be slow or fail");
// On a person's own computer it answers that computer only (its devices are theirs): never the local network.
const LISTEN_HOST = process.env.LISTEN_HOST ?? ("127.0.0.1");
server.listen(PORT, LISTEN_HOST, () => log(`mobile host on http://${LISTEN_HOST ?? "localhost"}:${server.address().port}`));
