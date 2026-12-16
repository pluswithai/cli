/** The real computer behind DeviceIo: processes, files, the terminal and the WebSocket. */
import { execFile, spawn } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { createWriteStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { access, cp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { homedir, hostname, totalmem } from "node:os";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { fit, oneLine } from "../terminal.js";
import type { DeviceIo } from "./command.js";
import { LinkRefused, type LinkSocket } from "./connect.js";
import { READY_LINE, type HostProcess } from "./host.js";

const OUTPUT_KEEP = 16 * 1024;
const DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** Variables of the parent shell the host must not inherit: it is configured only by the CLI. */
const HOST_ENV_DROP = /^(PORT|LISTEN_HOST|MY_DEVICES|DEVICE_SOURCE|LOCAL_DEVICE_IDS|MOBILE_HOST_.*|MOBILE_LOCAL_KEY|NODE_OPTIONS)$/;

export function hostEnv(parent: NodeJS.ProcessEnv, own: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parent)) if (!HOST_ENV_DROP.test(k)) env[k] = v;
  return { ...env, ...own };
}

/** Starts the host with piped output, keeping only its last lines. */
export function spawnHost(command: string, args: string[], opts: { cwd: string; env: Record<string, string> }): HostProcess {
  const child = spawn(command, args, { cwd: opts.cwd, env: hostEnv(process.env, opts.env), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let settle: { resolve(line: string): void; reject(e: Error): void };
  const readyPromise = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  // Whoever starts it may stop waiting; an end before ready is then nobody's error.
  readyPromise.catch(() => {});
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    // Rejecting a ready that already resolved changes nothing.
    child.once("exit", (code, signal) => {
      settle.reject(new Error(`it ended (${signal ?? `exit code ${code}`})`));
      resolve({ code, signal });
    });
    child.once("error", (e) => {
      settle.reject(e);
      resolve({ code: null, signal: null });
    });
  });
  const onData = (d: Buffer) => {
    out = (out + d.toString("utf8")).slice(-OUTPUT_KEEP);
    const m = READY_LINE.exec(out);
    if (m) settle.resolve(m[0]);
  };
  // Whole lines of stdout for whoever listens; a line longer than OUTPUT_KEEP is dropped, all of it.
  const lineFns: Array<(line: string) => void> = [];
  let partial = "";
  let skipping = false;
  const onStdout = (d: Buffer) => {
    onData(d);
    const lines = (partial + d.toString("utf8")).split("\n");
    partial = lines.pop()!;
    if (skipping && lines.length) {
      lines.shift();
      skipping = false;
    }
    if (partial.length > OUTPUT_KEEP) {
      partial = "";
      skipping = true;
    }
    for (const l of lines) for (const fn of lineFns) fn(l);
  };
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onData);
  return {
    ready: readyPromise,
    exited,
    output: () => out,
    onLine: (fn) => void lineFns.push(fn),
    kill: (signal) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    },
  };
}

export function exec(command: string, args: string[], timeoutMs = 60_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Runs a command attached to this terminal, so it can show progress and ask for a password itself.
 * No shell: the arguments reach the program as they are. Null when it could not start; a signal is a failure.
 */
export function run(command: string, args: string[], start: typeof spawn = spawn): Promise<number | null> {
  return new Promise((resolve) => {
    const child = start(command, args, { stdio: "inherit", shell: false });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

/** Statuses whose response has no body (a Response refuses one). */
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * A fetch for the local host over node:http. Node's fetch gives up after 5 minutes without an answer, and some host
 * calls take longer (a team's devices start one after another); the caller's signal is the only timeout here.
 */
export function hostFetch(url: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const req = httpRequest(String(url), { method: init.method ?? "GET", headers, ...(init.signal ? { signal: init.signal } : {}) }, (res) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) out.set(k, [v].flat().join(", "));
      // A client response always has its status.
      const status = Number(res.statusCode);
      const body = NO_BODY.has(status) ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      if (!body) res.resume();
      resolve(new Response(body, { status, headers: out }));
    });
    req.on("error", reject);
    req.end(init.body ? Buffer.from(init.body as Uint8Array) : undefined);
  });
}

/** Downloads `url` into `file` while hashing it; follows redirects. A network or disk error rejects. */
export async function download(url: string, file: string, signal: AbortSignal, doFetch: typeof fetch = fetch, maxBytes = DOWNLOAD_MAX_BYTES): Promise<string> {
  const both = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const res = await doFetch(url, { redirect: "follow", signal: both });
  if (!res.ok || !res.body) throw new Error(`The download failed (${res.status}): ${url}`);
  const hash = createHash("sha256");
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) return done(new Error("The download is larger than expected."));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), count, createWriteStream(file));
  return hash.digest("hex");
}

/**
 * Asks on the terminal. The terminal stays in its normal mode, so Ctrl+C at
 * the prompt is a SIGINT like anywhere else, and aborts the signal.
 */
export function ask(question: string, signal: AbortSignal, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input, terminal: false });
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
      rl.close();
    };
    const onAbort = () => done(() => reject(new Error("aborted")));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    rl.once("line", (answer) => done(() => resolve(answer)));
    rl.once("close", () => done(() => reject(new Error("no answer"))));
    output.write(question);
  });
}

/** A message as ws hands it over: a Buffer (its default binaryType). */
const bytesOf = (data: WebSocket.RawData): Uint8Array => {
  const buf = data as Buffer;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

/** The longest refusal reason shown: its first line, cut to this length. */
const REFUSAL_MAX = 300;

/** Opens the WebSocket; an HTTP answer instead of an upgrade becomes LinkRefused with the server's reason. */
export function openSocket(url: string, signal: AbortSignal, userAgent: string, closeGraceMs = 5_000): Promise<LinkSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { "User-Agent": userAgent }, handshakeTimeout: 30_000, maxPayload: 2 * 1024 * 1024 });
    const onAbort = () => {
      ws.terminate();
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    ws.once("unexpected-response", (_req, res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (text = (text + d).slice(0, 4000)));
      res.on("end", () => {
        signal.removeEventListener("abort", onAbort);
        ws.terminate();
        let message = text.trim();
        try {
          const body = JSON.parse(text) as { message?: unknown; error?: unknown };
          message = String(body.message ?? body.error ?? message);
        } catch {
          // Plain text.
        }
        message = fit(oneLine(message.trim().split(/\r?\n/)[0]!).trim(), REFUSAL_MAX);
        reject(new LinkRefused(res.statusCode!, message || `The server refused the connection (${res.statusCode}).`));
      });
    });
    ws.once("error", (e) => {
      signal.removeEventListener("abort", onAbort);
      reject(e);
    });
    ws.once("open", () => {
      signal.removeEventListener("abort", onAbort);
      ws.removeAllListeners("error");
      // Errors are followed by a close; the close is what the link acts on.
      ws.on("error", () => {});
      resolve({
        send: (data) => ws.send(data),
        close: (code, reason) => {
          ws.close(code, reason);
          // A dead connection never answers the close: drop it after a moment.
          setTimeout(() => ws.terminate(), closeGraceMs).unref();
        },
        onMessage: (fn) => ws.on("message", (data, isBinary) => fn(isBinary ? bytesOf(data) : Buffer.from(bytesOf(data)).toString("utf8"))),
        onClose: (fn) => ws.on("close", (code, reason) => fn(code, oneLine(reason.toString()))),
      });
    });
  });
}

/** The computer's name as people know it: macOS's ComputerName, else the host name without its domain. */
export async function computerName(platform: string, run = exec): Promise<string> {
  if (platform === "darwin") {
    const r = await run("scutil", ["--get", "ComputerName"]);
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return hostname().split(".")[0]!;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * macOS: `caffeinate -i` holds off idle sleep for as long as this process lives (-w), so a CLI killed
 * without its cleanup cannot leave it behind. Elsewhere nothing: no tool every system has.
 */
export function keepAwake(platform: string = process.platform, pid: number = process.pid, start: typeof spawn = spawn): () => void {
  if (platform !== "darwin") return () => {};
  const child = start("caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" });
  child.on("error", () => {});
  return () => {
    child.kill();
  };
}

export function nodeDeviceIo(version: string): DeviceIo {
  return {
    exec: (command, args) => exec(command, args),
    run: (command, args) => run(command, args),
    spawnHost,
    hostFetch,
    ask: (question, signal) => ask(question, signal),
    openSocket: (url, signal) => openSocket(url, signal, `pluswithai-cli/${version}`),
    machine: () => ({ platform: process.platform, arch: process.arch, ramBytes: totalmem(), home: homedir(), pid: process.pid, node: process.versions.node }),
    computerName: () => computerName(process.platform),
    listDir: (path) => readdir(path).catch(() => []),
    pidAlive,
    keepAwake: () => keepAwake(),
    random: () => randomInt(0, 1_000_000) / 1_000_000,
    download: (url, file, signal) => download(url, file, signal),
    makeDir: async (path) => {
      // The host's data: screenshots, recordings and builds of the person's devices. Theirs only.
      await mkdir(path, { recursive: true, mode: 0o700 });
    },
    removeDir: (path) => rm(path, { recursive: true, force: true }),
    copyDir: (from, to) => cp(from, to, { recursive: true, force: true }),
    fileExists: (path) => access(path).then(() => true, () => false),
    rename: (from, to) => rename(from, to),
  };
}
