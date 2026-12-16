/** The real computer behind DeviceIo: child processes, files, the prompt and a real local WebSocket server. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { ask, computerName, download, exec, hostEnv, hostFetch, keepAwake, nodeDeviceIo, openSocket, pidAlive, run, spawnHost } from "../src/devices/node-io.js";
import { LinkRefused } from "../src/devices/connect.js";

const node = process.execPath;

describe("hostEnv", () => {
  it("keeps the shell's PATH and HOME but none of the host's own settings", () => {
    const env = hostEnv({ PATH: "/bin", HOME: "/h", PORT: "80", LISTEN_HOST: "0.0.0.0", MOBILE_HOST_KEY: "x", MOBILE_LOCAL_KEY: "y", LOCAL_DEVICE_IDS: "all", NODE_OPTIONS: "--inspect" }, { PORT: "0" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", PORT: "0" });
  });
});

describe("spawnHost", () => {
  it("resolves on the ready line, keeps only the last output, and stops on kill", async () => {
    const script = "process.stdout.write('x'.repeat(40000)+'\\n'); console.log('12:00:00 mobile host on http://127.0.0.1:5555'); console.error('more'); setInterval(()=>{},1000)";
    const proc = spawnHost(node, ["-e", script], { cwd: tmpdir(), env: { FOO: "1" } });
    expect(await proc.ready).toBe("mobile host on http://127.0.0.1:5555");
    await new Promise((r) => setTimeout(r, 50));
    expect(proc.output().length).toBeLessThanOrEqual(16 * 1024);
    proc.kill("SIGTERM");
    expect(await proc.exited).toEqual({ code: null, signal: "SIGTERM" });
    proc.kill("SIGKILL"); // already gone: nothing happens
  });

  it("rejects ready when the process ends first, or cannot start", async () => {
    const proc = spawnHost(node, ["-e", "console.error('no sharp'); process.exit(3)"], { cwd: tmpdir(), env: {} });
    await expect(proc.ready).rejects.toThrow("it ended (exit code 3)");
    expect(await proc.exited).toEqual({ code: 3, signal: null });
    expect(proc.output()).toContain("no sharp");

    const killed = spawnHost(node, ["-e", "process.kill(process.pid, 'SIGKILL')"], { cwd: tmpdir(), env: {} });
    await expect(killed.ready).rejects.toThrow("it ended (SIGKILL)");

    const none = spawnHost("/no/such/binary", [], { cwd: tmpdir(), env: {} });
    await expect(none.ready).rejects.toThrow(/ENOENT/);
    expect(await none.exited).toEqual({ code: null, signal: null });
  });

  it("hands over whole lines of stdout, never stderr, and drops a line too long to keep", async () => {
    const script = [
      "const w = (t) => new Promise((r) => process.stdout.write(t, () => setTimeout(r, 30)));",
      "(async () => {",
      "  await w('first ha'); await w('lf\\nsecond\\n');",
      "  console.error('on stderr');",
      "  await w('y'.repeat(20000)); await w('y'.repeat(20000)); await w('PWAI_APPROVE {}\\nafter\\n');",
      "  setTimeout(() => process.exit(0), 30);",
      "})();",
    ].join("\n");
    const proc = spawnHost(node, ["-e", script], { cwd: tmpdir(), env: {} });
    const lines: string[] = [];
    proc.onLine((l) => lines.push(l));
    await proc.exited;
    expect(lines).toEqual(["first half", "second", "after"]);
  });

  it("ignores a late end after it was ready", async () => {
    const proc = spawnHost(node, ["-e", "console.log('mobile host on http://127.0.0.1:1'); setTimeout(()=>process.exit(0), 20)"], { cwd: tmpdir(), env: {} });
    await proc.ready;
    expect(await proc.exited).toEqual({ code: 0, signal: null });
  });
});

describe("exec", () => {
  it("returns the code and output, null when it cannot run", async () => {
    expect(await exec(node, ["-e", "console.log('hi')"])).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
    expect(await exec(node, ["-e", "console.error('bad'); process.exit(4)"])).toMatchObject({ code: 4, stderr: "bad\n" });
    expect(await exec("/no/such/binary", [])).toMatchObject({ code: null });
  });
});

describe("run", () => {
  it("resolves the exit code, 1 after a signal, null when it cannot start", async () => {
    expect(await run(node, ["-e", "process.exit(0)"])).toBe(0);
    expect(await run(node, ["-e", "process.exit(5)"])).toBe(5);
    expect(await run(node, ["-e", "process.kill(process.pid, 'SIGKILL')"])).toBe(1);
    expect(await run("/no/such/binary", [])).toBeNull();
  });

  it("attaches the terminal and never uses a shell", async () => {
    const start = vi.fn(() => {
      const handlers: Record<string, (v: unknown) => void> = {};
      const child = { once: (event: string, fn: (v: unknown) => void) => (handlers[event] = fn) };
      setImmediate(() => handlers.exit!(0));
      return child;
    }) as unknown as Parameters<typeof run>[2];
    expect(await run("brew", ["install", "a & b"], start)).toBe(0);
    expect(start).toHaveBeenCalledWith("brew", ["install", "a & b"], { stdio: "inherit", shell: false });
  });
});

describe("download", () => {
  it("writes the file and returns its SHA-256", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    const file = join(dir, "a.tgz");
    const body = new Uint8Array(100_000).fill(3);
    const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(body));
    const sha = await download("https://example/a.tgz", file, new AbortController().signal, f as unknown as typeof fetch);
    expect(sha).toBe(createHash("sha256").update(body).digest("hex"));
    expect((await readFile(file)).byteLength).toBe(100_000);
    expect(f.mock.calls[0]![1]).toMatchObject({ redirect: "follow" });
  });

  it("refuses a failed answer and one larger than expected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    await expect(download("https://example/x", join(dir, "x"), new AbortController().signal, (async () => new Response("", { status: 404 })) as unknown as typeof fetch)).rejects.toThrow("The download failed (404)");
    await expect(download("https://example/x", join(dir, "y"), new AbortController().signal, (async () => new Response(new Uint8Array(10))) as unknown as typeof fetch, 5)).rejects.toThrow("larger than expected");
  });

  it("stops on Ctrl+C", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    const c = new AbortController();
    const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    const pending = download("https://example/x", join(dir, "x"), c.signal, hang as unknown as typeof fetch);
    c.abort();
    await expect(pending).rejects.toThrow("aborted");
  });

  it("rejects on a disk error, so the caller's cleanup runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    // A file in a directory that does not exist cannot be written.
    await expect(download("https://example/x", join(dir, "missing", "x"), new AbortController().signal, (async () => new Response(stream)) as unknown as typeof fetch)).rejects.toMatchObject({ code: "ENOENT" });
    expect(cancelled).toBe(true);
  });

  it("leaves no listener on the caller's signal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    const c = new AbortController();
    const add = vi.spyOn(c.signal, "addEventListener");
    await download("https://example/x", join(dir, "x"), c.signal, (async () => new Response("abc")) as unknown as typeof fetch);
    expect(add).not.toHaveBeenCalled();
  });

  it("waits for the disk when it is slower than the network", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pwai-dl-"));
    const chunks = 64;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < chunks; i++) c.enqueue(new Uint8Array(64 * 1024).fill(i));
        c.close();
      },
    });
    await download("https://example/big", join(dir, "big"), new AbortController().signal, (async () => new Response(stream)) as unknown as typeof fetch);
    expect((await readFile(join(dir, "big"))).byteLength).toBe(chunks * 64 * 1024);
  });
});

describe("ask", () => {
  it("returns the typed line", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = ask("Share? ", new AbortController().signal, input, output);
    input.write("1,2\n");
    expect(await answer).toBe("1,2");
    expect(output.read()?.toString()).toBe("Share? ");
  });

  it("rejects on Ctrl+C, before or while asking, and when the input ends", async () => {
    const before = new AbortController();
    before.abort();
    await expect(ask("?", before.signal, new PassThrough(), new PassThrough())).rejects.toThrow("aborted");
    const during = new AbortController();
    const pending = ask("?", during.signal, new PassThrough(), new PassThrough());
    during.abort();
    await expect(pending).rejects.toThrow("aborted");
    const input = new PassThrough();
    const ended = ask("?", new AbortController().signal, input, new PassThrough());
    input.end();
    await expect(ended).rejects.toThrow("no answer");
  });
});

describe("openSocket", () => {
  let server: WebSocketServer;
  let url: string;
  const accepted: ServerSocket[] = [];

  beforeAll(async () => {
    server = new WebSocketServer({
      port: 0,
      verifyClient: (info, cb) => {
        const u = new URL(info.req.url ?? "", "http://x");
        if (u.searchParams.get("ticket") === "bad") return cb(false, 403, "Forbidden", { "content-type": "application/json" });
        cb(true);
      },
    });
    server.on("connection", (ws) => accepted.push(ws));
    await new Promise<void>((r) => server.once("listening", () => r()));
    url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("exchanges text and binary frames and reports the close", async () => {
    const socket = await openSocket(`${url}/devices/connect?ticket=ok`, new AbortController().signal, "pluswithai-cli/test");
    const peer = accepted.at(-1)!;
    const got: Array<string | Uint8Array> = [];
    socket.onMessage((d) => got.push(d));
    const closed = new Promise<[number, string]>((r) => socket.onClose((code, reason) => r([code, reason])));
    const fromCli: Array<{ data: unknown; binary: boolean }> = [];
    peer.on("message", (data, binary) => fromCli.push({ data, binary }));
    socket.send('{"type":"ping"}');
    socket.send(new Uint8Array([1, 2, 3]));
    peer.send('{"type":"pong"}');
    peer.send(Buffer.from([9, 8]));
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got[0]).toBe('{"type":"pong"}');
    expect(Array.from(got[1] as Uint8Array)).toEqual([9, 8]);
    await vi.waitFor(() => expect(fromCli).toHaveLength(2));
    expect(fromCli.map((m) => m.binary)).toEqual([false, true]);
    peer.close(4409, "replaced\n\u001b[2Jnow");
    expect(await closed).toEqual([4409, "replaced [2Jnow"]);
    socket.close(1000, "done");
  });

  it("closes from this side, and drops the connection if the close is not answered", async () => {
    const socket = await openSocket(`${url}/x?ticket=ok`, new AbortController().signal, "ua", 10);
    const closed = new Promise<number>((r) => socket.onClose((code) => r(code)));
    socket.close(1000, "Stopped on this computer");
    expect(await closed).toBe(1000);
    await new Promise((r) => setTimeout(r, 30));
  });

  it("survives a broken frame: the close that follows is what counts", async () => {
    const socket = await openSocket(`${url}/x?ticket=ok`, new AbortController().signal, "ua");
    const closed = new Promise<number>((r) => socket.onClose((code) => r(code)));
    (accepted.at(-1) as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0x8f, 0x00]));
    expect([1002, 1006]).toContain(await closed);
  });

  it("turns an HTTP refusal into LinkRefused with the status", async () => {
    const err = await openSocket(`${url}/x?ticket=bad`, new AbortController().signal, "ua").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinkRefused);
    expect((err as LinkRefused).status).toBe(403);
  });

  it("reads the server's reason from a JSON or text refusal", async () => {
    const http = await import("node:http");
    const plain = http.createServer((req, res) => {
      const json = req.url?.includes("json");
      res.writeHead(json ? 400 : 503, { "content-type": json ? "application/json" : "text/plain" });
      const body = req.url?.includes("message") ? { message: "Missing ticket" } : req.url?.includes("other") ? { status: "no" } : { error: "machineId is malformed" };
      const text = req.url?.includes("empty") ? "" : req.url?.includes("lines") ? "  first\tline\u001b]0;x\u0007\r\nsecond line\n" : req.url?.includes("long") ? "x".repeat(1000) : "Service Unavailable";
      res.end(json ? JSON.stringify(body) : text);
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", () => r()));
    const base = `ws://127.0.0.1:${(plain.address() as { port: number }).port}`;
    const signal = new AbortController().signal;
    await expect(openSocket(`${base}/json`, signal, "ua")).rejects.toMatchObject({ status: 400, message: "machineId is malformed" });
    await expect(openSocket(`${base}/json-message`, signal, "ua")).rejects.toMatchObject({ status: 400, message: "Missing ticket" });
    await expect(openSocket(`${base}/json-other`, signal, "ua")).rejects.toMatchObject({ status: 400, message: '{"status":"no"}' });
    await expect(openSocket(`${base}/text`, signal, "ua")).rejects.toMatchObject({ status: 503, message: "Service Unavailable" });
    await expect(openSocket(`${base}/empty`, signal, "ua")).rejects.toMatchObject({ status: 503, message: "The server refused the connection (503)." });
    await expect(openSocket(`${base}/lines`, signal, "ua")).rejects.toMatchObject({ status: 503, message: "first line]0;x" });
    const long = (await openSocket(`${base}/long`, signal, "ua").catch((e: unknown) => e)) as LinkRefused;
    expect(long.message).toHaveLength(300);
    expect(long.message.endsWith("…")).toBe(true);
    plain.close();
  });

  it("rejects when nothing listens, and on Ctrl+C while connecting", async () => {
    await expect(openSocket("ws://127.0.0.1:1/x", new AbortController().signal, "ua")).rejects.toThrow();
    const net = await import("node:net");
    const silent = net.createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    const c = new AbortController();
    const pending = openSocket(`ws://127.0.0.1:${(silent.address() as { port: number }).port}/x`, c.signal, "ua");
    c.abort();
    await expect(pending).rejects.toThrow("aborted");
    silent.close();
  });
});

describe("computerName and pidAlive", () => {
  it("uses macOS's computer name, else the host name without its domain", async () => {
    expect(await computerName("darwin", async () => ({ code: 0, stdout: "Ana's MacBook Pro\n", stderr: "" }))).toBe("Ana's MacBook Pro");
    expect(await computerName("darwin", async () => ({ code: 1, stdout: "", stderr: "" }))).toBe(hostname().split(".")[0]);
    expect(await computerName("linux")).toBe(hostname().split(".")[0]);
  });

  it("tells a live process from a finished one", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });
});

describe("nodeDeviceIo", () => {
  it("wires the real computer", async () => {
    const io = nodeDeviceIo("0.7.0");
    const m = io.machine();
    expect(m).toMatchObject({ platform: process.platform, arch: process.arch, pid: process.pid });
    expect(m.ramBytes).toBeGreaterThan(0);
    const r = io.random();
    expect(r).toBeGreaterThanOrEqual(0);
    expect(r).toBeLessThan(1);
    expect(typeof (await io.computerName())).toBe("string");
    expect((await io.exec(node, ["-e", "process.exit(0)"])).code).toBe(0);
    expect(await io.run(node, ["-e", "process.exit(0)"])).toBe(0);
    expect(io.pidAlive(process.pid)).toBe(true);

    const dir = await mkdtemp(join(tmpdir(), "pwai-io-"));
    await io.makeDir(join(dir, "a", "b"));
    await writeFile(join(dir, "a", "b", "f"), "x");
    expect(await io.listDir(join(dir, "a"))).toEqual(["b"]);
    expect(await io.listDir(join(dir, "missing"))).toEqual([]);
    await io.copyDir(join(dir, "a"), join(dir, "c"));
    expect(await io.fileExists(join(dir, "c", "b", "f"))).toBe(true);
    await io.rename(join(dir, "c", "b", "f"), join(dir, "c", "g"));
    expect(await io.fileExists(join(dir, "c", "g"))).toBe(true);
    await io.removeDir(join(dir, "c"));
    expect(await io.fileExists(join(dir, "c"))).toBe(false);

    const before = new AbortController();
    before.abort();
    await expect(io.ask("?", before.signal)).rejects.toThrow("aborted");
    await expect(io.openSocket("ws://127.0.0.1:1/x", new AbortController().signal)).rejects.toThrow();
    const proc = io.spawnHost(node, ["-e", "process.exit(0)"], { cwd: tmpdir(), env: {} });
    await proc.exited;

    vi.stubGlobal("fetch", async () => new Response("abc"));
    try {
      expect(await io.download("https://example/x", join(dir, "dl"), new AbortController().signal)).toBe(createHash("sha256").update("abc").digest("hex"));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("hostFetch", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/empty") {
          res.writeHead(204).end();
          return;
        }
        if (req.url === "/never") return;
        res.setHeader("set-cookie", ["a=1", "b=2"]);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ method: req.method, key: req.headers["x-pwai-host-key"], body: Buffer.concat(chunks).toString() }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it("sends the method, headers and body, and answers like fetch", async () => {
    const res = await hostFetch(`${base}/s/x/act`, { method: "POST", headers: { "x-pwai-host-key": "k" }, body: new TextEncoder().encode("hi") });
    expect(res.status).toBe(201);
    expect(res.headers.get("set-cookie")).toBe("a=1, b=2");
    expect(await res.json()).toEqual({ method: "POST", key: "k", body: "hi" });
  });

  it("is a GET without a body by default", async () => {
    const res = await hostFetch(`${base}/health`);
    expect(await res.json()).toEqual({ method: "GET", body: "" });
  });

  it("gives no body for a status that has none", async () => {
    const res = await hostFetch(`${base}/empty`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });

  it("stops when the signal aborts, and fails when nothing listens", async () => {
    const stop = new AbortController();
    const pending = hostFetch(`${base}/never`, { signal: stop.signal });
    stop.abort();
    await expect(pending).rejects.toThrow();
    await expect(hostFetch("http://127.0.0.1:1/health")).rejects.toThrow();
  });
});


describe("keepAwake", () => {
  function fakeChild() {
    const handlers: Record<string, (e: Error) => void> = {};
    return { kill: vi.fn(), on: vi.fn((ev: string, fn: (e: Error) => void) => (handlers[ev] = fn)), handlers };
  }

  it("holds caffeinate on macOS for this process, and kills it on release", () => {
    const child = fakeChild();
    const start = vi.fn(() => child) as unknown as Parameters<typeof keepAwake>[2];
    const release = keepAwake("darwin", 4242, start);
    expect(start).toHaveBeenCalledWith("caffeinate", ["-i", "-w", "4242"], { stdio: "ignore" });
    // A Mac without caffeinate: the error is swallowed, sharing goes on.
    expect(() => child.handlers.error!(new Error("ENOENT"))).not.toThrow();
    release();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("does nothing elsewhere", () => {
    const start = vi.fn() as unknown as Parameters<typeof keepAwake>[2];
    keepAwake("linux", 4242, start)();
    expect(start).not.toHaveBeenCalled();
  });

  it("is what the device io uses, and lets go cleanly", () => {
    expect(() => nodeDeviceIo("0.7.0").keepAwake()()).not.toThrow();
  });
});
