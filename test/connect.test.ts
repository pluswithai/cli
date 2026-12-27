/**
 * The device link (connect.ts) over a fake socket and fake clocks: the
 * ticket, hello and welcome, relayed requests and bodies, heartbeats, close
 * codes, reconnects with backoff, and Ctrl+C at every stage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/client.js";
import {
  backoffMs,
  BACKOFF_MAX_MS,
  connectUrl,
  DEVICE_POLL_MS,
  LinkRefused,
  MACHINE_ID,
  newMachineId,
  ASSEMBLY_IDLE_MS,
  MAX_ASSEMBLING,
  MAX_INFLIGHT,
  PING_MS,
  requestTicket,
  runLink,
  SIGNED_OUT,
  UPDATE_HINT,
  WELCOME_TIMEOUT_MS,
  type LinkDeps,
  type LinkEnd,
  type LinkSocket,
  linkText,
  type LinkEvent,
} from "../src/devices/connect.js";
import { chunkFrames, parseChunk, type DeviceInfo } from "../src/devices/protocol.js";
import { FakeSocket, flush } from "./device-fakes.js";

const ID = "00000000000000a1";
const ID2 = "00000000000000b2";
const HOST = "http://127.0.0.1:7411";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PIXEL: DeviceInfo = { id: "Pixel_8", name: "Pixel_8", platform: "android", model: "Android emulator", state: "off" };

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

function harness(opts: { ticket?: FetchFn; host?: FetchFn; open?: (url: string, signal: AbortSignal) => Promise<LinkSocket>; devices?: () => Promise<DeviceInfo[]>; token?: () => Promise<string>; account?: string } = {}) {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const log: string[] = [];
  const events: LinkEvent[] = [];
  const user = new AbortController();
  let stopHost!: (message: string) => void;
  const hostCalls: Array<{ url: string; init: RequestInit }> = [];
  const ticketCalls: RequestInit[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/devices/ticket")) {
      ticketCalls.push(init);
      return opts.ticket ? opts.ticket(url, init) : json({ ticket: `t${ticketCalls.length}.x/y`, expiresAt: 1, accountId: "u1" });
    }
    hostCalls.push({ url, init });
    return opts.host ? opts.host(url, init) : json({ ok: true });
  });
  const deps: LinkDeps = {
    apiUrl: "https://api.example",
    machineId: "m-12345678",
    token: opts.token ?? (async () => "tok"),
    ...(opts.account ? { account: opts.account } : {}),
    fetch: fetchFn as unknown as typeof fetch,
    hostFetch: fetchFn as unknown as typeof fetch,
    openSocket:
      opts.open ??
      (async (url) => {
        urls.push(url);
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      }),
    host: { base: HOST, key: "host-key" },
    hostStopped: new Promise<string>((r) => (stopHost = r)),
    hello: { version: "0.7.0", os: "darwin", arch: "arm64", ramGb: 32, machine: { name: "Ana's Mac" } },
    devices: opts.devices ?? (async () => [PIXEL]),
    on: (e) => {
      events.push(e);
      const text = linkText(e);
      if (text) log.push(text);
    },
    random: () => 0.5,
    now: () => new Date("2026-12-07T12:00:00Z"),
    signal: user.signal,
  };
  let end: LinkEnd | undefined;
  const run = runLink(deps).then((e) => (end = e));
  return {
    deps,
    sockets,
    urls,
    log,
    events,
    hostCalls,
    ticketCalls,
    run,
    ended: () => end,
    interrupt: () => user.abort(),
    stopHost: (m: string) => stopHost(m),
    socket: () => sockets[sockets.length - 1]!,
  };
}

/** Lets the link open its socket and get welcomed. */
async function connected(h: ReturnType<typeof harness>) {
  await flush();
  h.socket().receive({ type: "welcome", protocol: 1, machineId: "m-12345678" });
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("connect: ticket and hello", () => {
  it("connects with a fresh ticket, never the login token, and says hello first", async () => {
    const h = harness({ account: "u-team" });
    await flush();
    expect(h.ticketCalls).toHaveLength(1);
    const ticket = h.ticketCalls[0]!;
    expect(ticket.method).toBe("POST");
    expect((ticket.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(ticket.body))).toEqual({ account: "u-team" });
    expect(h.urls[0]).toBe("wss://api.example/devices/connect?ticket=t1.x%2Fy&machineId=m-12345678");
    expect(h.urls[0]).not.toContain("tok");
    const hello = h.socket().frames()[0]!;
    expect(hello).toEqual({ type: "hello", protocol: 1, version: "0.7.0", os: "darwin", arch: "arm64", ramGb: 32, machine: { name: "Ana's Mac" }, devices: [PIXEL], acks: true });
    expect(JSON.stringify(hello)).not.toMatch(/hostKey|host-key|hostname/);
    h.socket().receive({ type: "welcome", protocol: 1, machineId: "m-12345678" });
    expect(h.log).toContain("Connected. Your devices are ready for tests and hunts. Press Ctrl+C to stop sharing them.");
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });
  });

  it("sends an empty ticket body for the login's own account", async () => {
    const h = harness();
    await flush();
    expect(String(h.ticketCalls[0]!.body)).toBe("{}");
    h.interrupt();
    await h.run;
  });

  it("starts with no devices when the host cannot list them", async () => {
    const h = harness({ devices: async () => Promise.reject(new Error("busy")) });
    await flush();
    expect(h.socket().frames()[0]).toMatchObject({ devices: [] });
    h.interrupt();
    await h.run;
  });

  it("builds ids and connect URLs", () => {
    expect(newMachineId()).toMatch(MACHINE_ID);
    expect(connectUrl("http://localhost:8080", "a b", "m-1")).toBe("ws://localhost:8080/devices/connect?ticket=a%20b&machineId=m-1");
  });
});

describe("connect: the server's refusals", () => {
  const ticketCase = async (res: () => Response) => {
    const h = harness({ ticket: async () => res() });
    return h.run;
  };

  it("ends on a refused ticket, with the server's words", async () => {
    expect(await ticketCase(() => json({ error: "Signed out: run pluswithai login" }, 401))).toEqual({ kind: "refused", message: "Signed out: run pluswithai login" });
    expect(await ticketCase(() => new Response("", { status: 401 }))).toEqual({ kind: "refused", message: SIGNED_OUT });
    expect(await ticketCase(() => json({ error: "Run pluswithai login again.", code: "scope" }, 403))).toEqual({ kind: "refused", message: "Run pluswithai login again." });
    expect(await ticketCase(() => json({ code: "scope" }, 403))).toMatchObject({ message: expect.stringContaining('"pluswithai login" again') });
    expect(await ticketCase(() => json({ message: "Not a member of that team.", code: "team" }, 403))).toMatchObject({ message: "Not a member of that team." });
    expect(await ticketCase(() => new Response("nope", { status: 403 }))).toMatchObject({ message: expect.stringContaining("cannot connect its own devices") });
    expect(await ticketCase(() => json({ error: "Devices are not set up on this server." }, 503))).toMatchObject({ kind: "refused", message: "Devices are not set up on this server." });
    expect(await ticketCase(() => new Response("", { status: 404 }))).toMatchObject({ message: expect.stringContaining("(404)") });
  });

  it("ends when the login cannot be refreshed", async () => {
    const h = harness({ token: async () => Promise.reject(new ApiError("Your login expired.", 401, false)) });
    expect(await h.run).toEqual({ kind: "refused", message: "Your login expired." });
  });

  it("ends on an HTTP refusal of the upgrade", async () => {
    const h = harness({ open: async () => Promise.reject(new LinkRefused(400, "machineId is malformed")) });
    expect(await h.run).toEqual({ kind: "refused", message: "machineId is malformed" });
  });

  it.each([
    [4400, "Update the CLI: npm i -g @pluswithai/cli", { kind: "refused", message: "Update the CLI: npm i -g @pluswithai/cli" }],
    [4400, "", { kind: "refused", message: UPDATE_HINT }],
    [4401, "", { kind: "refused", message: SIGNED_OUT }],
    [4403, "Not admitted", { kind: "refused", message: "Not admitted" }],
    [4403, "", { kind: "refused", message: expect.stringContaining("cannot connect") }],
    [4409, "replaced", { kind: "replaced", message: "This computer connected again from another terminal." }],
  ])("close %i ends the link without reconnecting", async (code, reason, end) => {
    const h = harness();
    await connected(h);
    h.socket().serverClose(code, reason);
    expect(await h.run).toEqual(end);
    expect(h.sockets).toHaveLength(1);
  });

  it("ends when the server speaks another protocol", async () => {
    const h = harness();
    await flush();
    h.socket().receive({ type: "welcome", protocol: 2, machineId: "m" });
    expect(await h.run).toEqual({ kind: "refused", message: UPDATE_HINT });
    expect(h.socket().closed[0]).toEqual({ code: 1000, reason: "protocol" });
  });
});

describe("connect: reconnects", () => {
  it("connects again after any other close, with a new ticket each time, forever", async () => {
    let failures = 0;
    const h = harness({
      ticket: async (_u, init) => {
        void init;
        if (failures++ < 4) throw new TypeError("fetch failed");
        return json({ ticket: `t${failures}` });
      },
    });
    // Four failed tickets in a row: 1, 2, 4, 8 s (jitter 0.5 → ×1).
    for (const wait of [1000, 2000, 4000, 8000]) {
      await flush();
      expect(h.log.at(-1)).toBe(`Could not connect: fetch failed. Trying again in ${wait / 1000} s.`);
      await vi.advanceTimersByTimeAsync(wait);
    }
    await connected(h);
    expect(h.log.at(-1)).toMatch(/^Connected\./);
    // A welcomed connection resets the wait.
    h.socket().serverClose(1006, "");
    await flush();
    expect(h.log.at(-1)).toBe("Connection lost: closed (1006). Trying again in 1 s.");
    await vi.advanceTimersByTimeAsync(1000);
    await connected(h);
    expect(h.log.at(-1)).toBe("Connected again.");
    h.socket().serverClose(4408, "no hello");
    await flush();
    expect(h.log.at(-1)).toBe("Connection lost: no hello (4408). Trying again in 1 s.");
    expect(h.ticketCalls.length).toBe(6);
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });
  });

  it("retries a busy server, a missing ticket, a transient login error and a failed upgrade", async () => {
    const answers = [new Response("", { status: 503 }), new Response("not json"), new Response("", { status: 429 })];
    let calls = 0;
    const h = harness({
      ticket: async () => answers.shift() ?? json({ ticket: "ok" }),
      token: async () => {
        if (++calls === 4) throw new ApiError("network", 0, true);
        return "tok";
      },
      open: async () => Promise.reject(new LinkRefused(502, "Bad gateway")),
    });
    await flush();
    expect(h.log.at(-1)).toContain("the server answered 503");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.log.at(-1)).toContain("the server sent no ticket");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.log.at(-1)).toContain("the server answered 429");
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.log.at(-1)).toContain("network");
    await vi.advanceTimersByTimeAsync(8000);
    expect(h.log.at(-1)).toContain("Bad gateway");
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });
  });

  it("says what went wrong even when it is not an Error", async () => {
    const h = harness({ ticket: async () => Promise.reject("offline") });
    await flush();
    expect(h.log.at(-1)).toBe("Could not connect: offline. Trying again in 1 s.");
    h.interrupt();
    await h.run;
  });

  it("waits 1 s up to 30 s, with jitter", () => {
    expect(backoffMs(0, 0)).toBe(750);
    expect(backoffMs(0, 1)).toBe(1250);
    expect(backoffMs(3, 0.5)).toBe(8000);
    expect(backoffMs(10, 1)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(40, 0)).toBe(22500);
  });

  it("closes and reconnects when no welcome comes", async () => {
    const h = harness();
    await flush();
    await vi.advanceTimersByTimeAsync(WELCOME_TIMEOUT_MS);
    expect(h.sockets[0]!.closed[0]).toEqual({ code: 4000, reason: "no welcome" });
    expect(h.log.at(-1)).toContain("no welcome from the server (4000)");
    h.interrupt();
    await h.run;
  });
});

describe("connect: heartbeat", () => {
  // A server that sends a big app whole holds the pong back behind it: the connection is alive all the same.
  it("stays connected while a body keeps arriving, however long the pong takes", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive({ type: "request", id: ID, method: "PUT", path: "/builds/app.apk", headers: {}, size: 200 });
    for (const frame of chunkFrames(ID, new Uint8Array(200), 20)) {
      await vi.advanceTimersByTimeAsync(20_000);
      h.socket().receive(frame);
    }
    await flush();
    expect(h.sockets).toHaveLength(1);
    expect(h.hostCalls).toHaveLength(1);
    // Silent from here on: it reconnects as before.
    await vi.advanceTimersByTimeAsync(PING_MS * 4);
    expect(h.sockets[0]!.closed[0]).toEqual({ code: 4000, reason: "no pong" });
    h.interrupt();
    await h.run;
  });

  it("pings every 25 s with the exact text, and reconnects after 60 s without a pong", async () => {
    const h = harness();
    await connected(h);
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(h.socket().sent.at(-1)).toBe('{"type":"ping"}');
    h.socket().receive('{"type":"pong"}');
    await vi.advanceTimersByTimeAsync(PING_MS * 2);
    expect(h.sockets).toHaveLength(1);
    // 75 s since the last pong: the next tick closes it.
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(h.sockets[0]!.closed[0]).toEqual({ code: 4000, reason: "no pong" });
    expect(h.log.at(-1)).toContain("no answer to pings");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sockets).toHaveLength(2);
    // The old socket's timers are gone: nothing more is sent on it.
    const before = h.sockets[0]!.sent.length;
    await vi.advanceTimersByTimeAsync(PING_MS * 3);
    expect(h.sockets[0]!.sent.length).toBe(before);
    h.interrupt();
    await h.run;
  });
});

describe("connect: Ctrl+C at every stage", () => {
  it("while the ticket is requested", async () => {
    const h = harness({ ticket: (_u, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))) });
    await flush();
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });
  });

  it("while the socket opens, and when it opens just after", async () => {
    const h = harness({ open: (_u, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
    await flush();
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });

    const late = new FakeSocket();
    let open!: () => void;
    const h2 = harness({ open: () => new Promise((resolve) => (open = () => resolve(late))) });
    await flush();
    h2.interrupt();
    open();
    expect(await h2.run).toEqual({ kind: "interrupted" });
    expect(late.closed[0]).toEqual({ code: 1000, reason: "Stopped on this computer" });
  });

  it("while connected: the socket closes", async () => {
    const h = harness();
    await connected(h);
    h.interrupt();
    expect(await h.run).toEqual({ kind: "interrupted" });
    expect(h.socket().closed[0]).toEqual({ code: 1000, reason: "Stopped on this computer" });
  });

  it("while waiting to reconnect: at once, not after the wait", async () => {
    const h = harness({ ticket: async () => Promise.reject(new Error("offline")) });
    await flush();
    expect(h.log.at(-1)).toContain("Trying again");
    h.interrupt();
    await flush();
    expect(h.ended()).toEqual({ kind: "interrupted" });
  });

  it("ends when the host stops by itself", async () => {
    const h = harness();
    await connected(h);
    h.stopHost("The mobile host stopped (exit code 1).");
    expect(await h.run).toEqual({ kind: "host-stopped", message: "The mobile host stopped (exit code 1)." });
  });
});

describe("connect: relaying requests", () => {
  const request = (over: Record<string, unknown> = {}) => ({ type: "request", id: ID, method: "POST", path: "/s/abc/act", headers: { "content-type": "application/json" }, body: '{"steps":"[{\\"tapOn\\":\\"Login\\"}]"}', timeoutMs: 180000, ...over });

  it("uses 60 s for a request that names no timeout, and ignores an ended socket", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive(request({ timeoutMs: undefined, method: "GET", path: "/s/abc/state", body: undefined }));
    await flush();
    expect(h.hostCalls).toHaveLength(1);
    h.interrupt();
    await h.run;
    // The real socket reports its close after ours, and may still deliver a frame: both are ignored.
    h.socket().serverClose(1000, "bye");
    h.socket().receive(request({ id: ID2 }));
    await flush();
    expect(h.hostCalls).toHaveLength(1);
  });

  it("ignores requests before the welcome, and junk", async () => {
    const h = harness();
    await flush();
    h.socket().receive(request());
    h.socket().receive("not json");
    h.socket().receive(new Uint8Array(3));
    await flush();
    expect(h.hostCalls).toHaveLength(0);
    h.interrupt();
    await h.run;
  });

  it("names the agent and the device in the terminal once the device has started", async () => {
    const answers: Record<string, unknown> = { "/s/abc/device/start": { instanceId: PIXEL.id }, "/s/xyz/device/start": { instanceId: "SERIAL-NOT-LISTED-1234" }, "/s/bad/device/start": "not json", "/s/long/device/start": { instanceId: "00000000-AAAA-4BBB-8CCC-000000000001" } };
    const h = harness({ host: async (url) => {
      const path = new URL(url).pathname;
      const a = answers[path];
      return typeof a === "string" ? new Response(a, { status: 200 }) : json(a ?? { ok: true });
    } });
    await connected(h);
    const label = { "x-pwai-label": "agent2" };
    for (const [n, path] of [["1", "/s/abc/device/start"], ["2", "/s/xyz/device/start"], ["3", "/s/bad/device/start"], ["4", "/s/long/device/start"]] as const) {
      h.socket().receive(request({ id: `00000000000000a${n}`, path, headers: label, body: "{}" }));
      await flush();
    }
    h.socket().receive(request({ id: "00000000000000b1", headers: label }));
    await flush();
    expect(h.log.at(-1)).toBe(`12:00:00  agent2 · ${PIXEL.name} · tap "Login"`);
    h.socket().receive(request({ id: "00000000000000b2", path: "/s/xyz/act", headers: label }));
    await flush();
    expect(h.log.at(-1)).toBe('12:00:00  agent2 · SERIAL-NOT-LISTED-1234 · tap "Login"');
    h.socket().receive(request({ id: "00000000000000b3", path: "/s/bad/act", headers: label }));
    await flush();
    expect(h.log.at(-1)).toBe('12:00:00  agent2 · tap "Login"');
    h.socket().receive(request({ id: "00000000000000b4", path: "/s/long/act", headers: label }));
    await flush();
    expect(h.log.at(-1)).toBe('12:00:00  agent2 · 00000000… · tap "Login"');
    h.interrupt();
    await h.run;
  });

  it("relays a request to the host with its key and sends the answer back", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive(request());
    h.socket().receive(request()); // the same id again: ignored while in flight
    await flush();
    expect(h.hostCalls).toHaveLength(1);
    const call = h.hostCalls[0]!;
    expect(call.url).toBe(`${HOST}/s/abc/act`);
    expect(call.init.headers).toMatchObject({ "x-pwai-host-key": "host-key", "content-type": "application/json" });
    expect(new TextDecoder().decode(call.init.body as Uint8Array)).toBe('{"steps":"[{\\"tapOn\\":\\"Login\\"}]"}');
    expect(h.socket().frames().at(-1)).toEqual({ type: "response", id: ID, status: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}' });
    expect(h.log.at(-1)).toBe('12:00:00  tap "Login"');
    h.interrupt();
    await h.run;
  });

  it("sends a large answer as chunks after a frame with its size", async () => {
    const big = new Uint8Array(40 * 1024).fill(9);
    const h = harness({ host: async () => new Response(big, { headers: { "content-type": "image/png" } }) });
    await connected(h);
    h.socket().receive(request({ method: "GET", path: "/s/abc/screenshot", body: undefined }));
    await flush();
    expect(h.socket().frames().at(-1)).toEqual({ type: "response", id: ID, status: 200, headers: { "content-type": "image/png" }, size: big.byteLength });
    const chunk = parseChunk(h.socket().binaries()[0]!)!;
    expect(chunk).toMatchObject({ id: ID, index: 0, last: true });
    expect(chunk.payload.byteLength).toBe(big.byteLength);
    h.interrupt();
    await h.run;
  });

  it("assembles a chunked request body (a build) before relaying it", async () => {
    const body = new Uint8Array(50).map((_, i) => i);
    const h = harness();
    await connected(h);
    h.socket().receive(request({ method: "PUT", path: "/builds/app.apk", body: undefined, size: 50, headers: { "content-type": "application/octet-stream" } }));
    const frames = [...chunkFrames(ID, body, 20)];
    h.socket().receive(frames[0]!);
    h.socket().receive(frames[1]!);
    await flush();
    expect(h.hostCalls).toHaveLength(0);
    // Each chunk is said to have arrived, so the server sends the next ones; the last one's answer is the host's.
    expect(h.socket().frames().filter((f) => f.type === "ack")).toEqual([
      { type: "ack", id: ID, chunks: 1 },
      { type: "ack", id: ID, chunks: 2 },
    ]);
    h.socket().receive(frames[2]!);
    await flush();
    expect(h.socket().frames().filter((f) => f.type === "ack")).toHaveLength(2);
    expect(h.hostCalls).toHaveLength(1);
    expect(h.hostCalls[0]!.init.body).toEqual(body);
    // A chunk for no pending body is ignored.
    h.socket().receive([...chunkFrames(ID2, body)][0]!);
    h.interrupt();
    await h.run;
  });

  it("refuses a request body past the ones being received at once", async () => {
    const h = harness();
    await connected(h);
    for (let i = 0; i < MAX_ASSEMBLING; i++) h.socket().receive(request({ id: `00000000000000c${i}`, body: undefined, size: 10 }));
    expect(h.socket().frames().filter((f) => f.type === "error")).toEqual([]);
    h.socket().receive(request({ id: "00000000000000d0", body: undefined, size: 10 }));
    expect(h.socket().frames().at(-1)).toEqual({ type: "error", id: "00000000000000d0", message: `at most ${MAX_ASSEMBLING} request bodies at once` });
    h.interrupt();
    await h.run;
  });

  it("drops a request body that stops arriving, and answers with an error frame", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive(request({ body: undefined, size: 50 }));
    const frames = [...chunkFrames(ID, new Uint8Array(50), 20)];
    // The server keeps answering pings, so only the body's own wait runs out.
    const wait = async (ms: number) => {
      h.socket().receive({ type: "pong" });
      await vi.advanceTimersByTimeAsync(ms);
    };
    await wait(ASSEMBLY_IDLE_MS - 1000);
    // Each chunk gives it the whole wait again.
    h.socket().receive(frames[0]!);
    await wait(ASSEMBLY_IDLE_MS - 1000);
    expect(h.socket().frames().filter((f) => f.type === "error")).toEqual([]);
    await wait(1000);
    expect(h.socket().frames().at(-1)).toEqual({ type: "error", id: ID, message: "no part of the request body arrived in 60 s" });
    // The rest of it no longer counts.
    h.socket().receive(frames[1]!);
    h.socket().receive(frames[2]!);
    await flush();
    expect(h.hostCalls).toHaveLength(0);
    // One the server gave up on stops waiting as well: no error frame for it later.
    h.socket().receive(request({ id: ID2, body: undefined, size: 50 }));
    h.socket().receive({ type: "error", id: ID2, message: "gave up" });
    const sent = h.socket().sent.length;
    await wait(ASSEMBLY_IDLE_MS);
    expect(h.socket().sent.slice(sent).map((d) => (typeof d === "string" ? JSON.parse(d).type : "binary"))).not.toContain("error");
    h.interrupt();
    await h.run;
  });

  it("answers busy past the calls carried out at once", async () => {
    const h = harness({ host: (_u, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))) });
    await connected(h);
    const id = (i: number) => `0000000000000${i.toString(16).padStart(3, "0")}`;
    for (let i = 0; i < MAX_INFLIGHT; i++) h.socket().receive(request({ id: id(i) }));
    await flush();
    expect(h.hostCalls).toHaveLength(MAX_INFLIGHT);
    expect(h.socket().frames().filter((f) => f.type === "error")).toEqual([]);
    h.socket().receive(request({ id: id(MAX_INFLIGHT) }));
    h.socket().receive(request({ id: id(MAX_INFLIGHT + 1), body: undefined, size: 50 }));
    await flush();
    expect(h.hostCalls).toHaveLength(MAX_INFLIGHT);
    expect(h.socket().frames().slice(-2)).toEqual([
      { type: "error", id: id(MAX_INFLIGHT), message: `busy: at most ${MAX_INFLIGHT} calls at once` },
      { type: "error", id: id(MAX_INFLIGHT + 1), message: `busy: at most ${MAX_INFLIGHT} calls at once` },
    ]);
    h.interrupt();
    await h.run;
  });

  it("answers with an error frame when a request body is broken or too large", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive(request({ body: undefined, size: 200 * 1024 * 1024 }));
    expect(h.socket().frames().at(-1)).toEqual({ type: "error", id: ID, message: "a body can be up to 100 MiB" });
    h.socket().receive(request({ id: ID2, body: undefined, size: 10 }));
    h.socket().receive([...chunkFrames(ID2, new Uint8Array(20), 20)][0]!);
    expect(h.socket().frames().at(-1)).toEqual({ type: "error", id: ID2, message: "the body is larger than the 10 bytes announced" });
    h.interrupt();
    await h.run;
  });

  it("tells the server when the host does not answer", async () => {
    const h = harness({ host: async () => Promise.reject(new Error("ECONNREFUSED")) });
    await connected(h);
    h.socket().receive(request());
    await flush();
    expect(h.socket().frames().at(-1)).toEqual({ type: "error", id: ID, message: "The local host did not answer: ECONNREFUSED" });
    expect(h.log.at(-1)).toContain("(no answer): The local host did not answer");
    h.interrupt();
    await h.run;
  });

  it("refuses the device list and the health check without calling the host", async () => {
    const h = harness();
    await connected(h);
    h.socket().receive(request({ method: "GET", path: "/devices", body: undefined }));
    h.socket().receive(request({ id: ID2, method: "GET", path: "/health", body: undefined }));
    await flush();
    expect(h.hostCalls).toHaveLength(0);
    expect(h.socket().frames().slice(-2).map((f) => f.status)).toEqual([403, 403]);
    h.interrupt();
    await h.run;
  });

  it("says which call is under way and when it ends, for the calls worth a line", async () => {
    let answer!: (r: Response) => void;
    const h = harness({ host: () => new Promise<Response>((r) => (answer = r)) });
    await connected(h);
    const kinds = () => h.events.filter((e) => e.type !== "connected").map((e) => e.type);
    h.socket().receive(request({ headers: { "x-pwai-label": "agent2" } }));
    await flush();
    expect(h.events.at(-1)).toEqual({ type: "busy", id: ID, who: "agent2", words: 'tap "Login"' });
    answer(json({ ok: true }));
    await flush();
    expect(kinds()).toEqual(["busy", "idle", "order"]);
    expect(h.events.at(-2)).toEqual({ type: "idle", id: ID });
    // A call that gets no line of its own (the state the app polls) is not announced either.
    h.socket().receive(request({ id: ID2, method: "GET", path: "/s/abc/state", body: undefined }));
    await flush();
    answer(json({ ok: true }));
    await flush();
    expect(kinds()).toEqual(["busy", "idle", "order"]);
    // One the server gave up on still ends.
    h.socket().receive(request({ id: "00000000000000c3" }));
    await flush();
    h.socket().receive({ type: "error", id: "00000000000000c3", message: "timed out" });
    answer(json({ ok: true }));
    await flush();
    expect(kinds().slice(3)).toEqual(["busy", "idle"]);
    h.interrupt();
    await h.run;
  });

  it("cancels a request the server gave up on, and logs other notices", async () => {
    const h = harness({ host: (_u, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))) });
    await connected(h);
    h.socket().receive(request());
    await flush();
    const before = h.socket().sent.length;
    h.socket().receive({ type: "error", id: ID, message: "timed out" });
    await flush();
    expect(h.socket().sent.length).toBe(before);
    h.socket().receive({ type: "error", message: "maintenance at 3 am" });
    expect(h.log.at(-1)).toBe("Server: maintenance at 3 am");
    h.socket().receive({ type: "error", message: "line\none\u001b]0;title\u0007\tend" });
    expect(h.log.at(-1)).toBe("Server: line one]0;title end");
    // A late request after the connection ends is dropped too.
    h.socket().receive(request({ id: ID2 }));
    await flush();
    h.interrupt();
    await h.run;
  });
});

describe("connect: device updates", () => {
  it("sends the picked devices again when one boots or stops", async () => {
    let list: DeviceInfo[] = [PIXEL];
    let fail = false;
    const h = harness({
      devices: async () => {
        if (fail) throw new Error("busy");
        return list;
      },
    });
    await flush();
    await vi.advanceTimersByTimeAsync(DEVICE_POLL_MS); // not welcomed yet: nothing
    h.socket().receive({ type: "welcome", protocol: 1, machineId: "m" });
    await vi.advanceTimersByTimeAsync(DEVICE_POLL_MS); // unchanged: nothing
    expect(h.socket().frames().filter((f) => f.type === "devices")).toHaveLength(0);
    list = [{ ...PIXEL, state: "booted" }];
    await vi.advanceTimersByTimeAsync(DEVICE_POLL_MS);
    expect(h.socket().frames().filter((f) => f.type === "devices")).toEqual([{ type: "devices", devices: list }]);
    fail = true;
    await vi.advanceTimersByTimeAsync(DEVICE_POLL_MS);
    expect(h.socket().frames().filter((f) => f.type === "devices")).toHaveLength(1);
    // A reconnect says hello with the latest list.
    fail = false;
    h.socket().serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.socket().frames()[0]).toMatchObject({ type: "hello", devices: list });
    h.interrupt();
    await h.run;
  });

  it("drops a device answer that arrives after the connection ended", async () => {
    let resolve!: (l: DeviceInfo[]) => void;
    let first = true;
    const h = harness({
      devices: () => {
        if (first) {
          first = false;
          return Promise.resolve([PIXEL]);
        }
        return new Promise((r) => (resolve = r));
      },
    });
    await connected(h);
    await vi.advanceTimersByTimeAsync(DEVICE_POLL_MS);
    h.interrupt();
    await h.run;
    resolve([{ ...PIXEL, state: "booted" }]);
    await flush();
    expect(h.socket().frames().filter((f) => f.type === "devices")).toHaveLength(0);
  });
});

describe("requestTicket", () => {
  const ticketDeps = (answers: Array<() => Response>, renew?: () => Promise<boolean>) => {
    const tokens: string[] = [];
    let n = 0;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      tokens.push(new Headers(init?.headers).get("Authorization")!);
      return answers[Math.min(n++, answers.length - 1)]!();
    });
    let issued = 0;
    return { tokens, deps: { apiUrl: "http://x", token: async () => `t${++issued}`, ...(renew ? { renew } : {}), fetch: fetchFn as unknown as typeof fetch, signal: new AbortController().signal } };
  };
  const unauthorized = () => new Response("", { status: 401 });

  it("refreshes the login once after a 401 and asks again with the new token", async () => {
    const renew = vi.fn(async () => true);
    const t = ticketDeps([unauthorized, () => json({ ticket: "tk" })], renew);
    expect(await requestTicket(t.deps)).toBe("tk");
    expect(t.tokens).toEqual(["Bearer t1", "Bearer t2"]);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("a 401 is final when the login cannot be refreshed, or is refused again after it", async () => {
    await expect(requestTicket(ticketDeps([unauthorized], async () => false).deps)).rejects.toThrow(SIGNED_OUT);
    await expect(requestTicket(ticketDeps([unauthorized], async () => Promise.reject(new Error("offline"))).deps)).rejects.toThrow(SIGNED_OUT);
    const again = ticketDeps([unauthorized], async () => true);
    await expect(requestTicket(again.deps)).rejects.toThrow(SIGNED_OUT);
    expect(again.tokens).toHaveLength(2);
    // No refresh to try (nothing gave one): final at once.
    const none = ticketDeps([unauthorized]);
    await expect(requestTicket(none.deps)).rejects.toThrow(SIGNED_OUT);
    expect(none.tokens).toHaveLength(1);
  });

  it("rethrows what is not a login failure", async () => {
    const deps = { apiUrl: "http://x", token: async () => Promise.reject(new Error("disk")), fetch: vi.fn() as unknown as typeof fetch, signal: new AbortController().signal };
    await expect(requestTicket(deps)).rejects.toThrow("disk");
  });
});
