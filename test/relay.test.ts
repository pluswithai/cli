/** One relayed call: which paths go to the host, how long they may take, which headers travel, and the log line. */
import { describe, expect, it, vi } from "vitest";
import { callTimeout, eitherSignal, hostTarget, MASK, ORDER_TEXT_MAX, orderLine, orderParts, relayCall, requestHeaders, type RelayAnswer, type RelayFailure } from "../src/devices/relay.js";
import { MAX_BODY_BYTES } from "../src/devices/protocol.js";

const BASE = "http://127.0.0.1:7411";
const MIN = 60_000;

describe("callTimeout", () => {
  it("uses the server's timeout for the route, within bounds; 60 s when it names none", () => {
    expect(callTimeout(undefined)).toBe(MIN);
    expect(callTimeout(6 * MIN)).toBe(6 * MIN);
    expect(callTimeout(10)).toBe(1000);
    expect(callTimeout(60 * MIN)).toBe(15 * MIN);
  });
});

describe("hostTarget", () => {
  it("keeps a path on the host", () => {
    expect(hostTarget(BASE, "/s/abc/state?x=1")).toEqual({ url: `${BASE}/s/abc/state?x=1`, pathname: "/s/abc/state" });
  });

  it("never relays the device list, the health check or the approvals, in any spelling", () => {
    for (const path of ["/devices", "/devices/", "/DEVICES", "/health", "/health?x", "/devices/x", "/%64evices", "/./devices", "/a/../devices", "/%2564evices".replace("%25", "%"), "/approvals", "/Approvals", "/%61pprovals", "/s/../approvals"]) {
      expect(hostTarget(BASE, path)).toEqual({ refused: "This path is not relayed." });
    }
  });

  it("refuses what is not a path on the host", () => {
    for (const path of ["s/abc", "//evil.example/x", "@evil.example/x", "/\\evil", "/%E0%A4%A"]) {
      expect(hostTarget(BASE, path)).toEqual({ refused: "The path is not a path on the host." });
    }
  });

  it("refuses control characters a URL parser would drop, which could turn the path into another host", () => {
    for (const path of ["/\t/evil.example/x", "/\n/evil.example/x", "/\r/evil.example", "/s/a\u0000b", "/s/\u007f"]) {
      expect(hostTarget(BASE, path)).toEqual({ refused: "The path is not a path on the host." });
    }
  });

  it("refuses everything when the host's own address is not a URL", () => {
    expect(hostTarget("not a url", "/s/abc/state")).toEqual({ refused: "The path is not a path on the host." });
  });

  it("refuses a path that resolves to another origin", () => {
    expect(hostTarget(BASE, "/x")).not.toHaveProperty("refused");
    // A base with a path: a relative URL that climbs out still stays on the origin, but a scheme-relative one would not.
    expect(hostTarget("http://127.0.0.1:1/", "/ok")).toEqual({ url: "http://127.0.0.1:1/ok", pathname: "/ok" });
  });
});

describe("requestHeaders", () => {
  it("drops connection headers and credentials, and adds the host key", () => {
    expect(requestHeaders({ "content-type": "application/json", Authorization: "Bearer x", host: "h", "x-pwai-host-key": "forged", "x-pwai-local-key": "forged", "x-trace": "1" }, "key")).toEqual({
      "content-type": "application/json",
      "x-trace": "1",
      "x-pwai-host-key": "key",
    });
  });
});

describe("eitherSignal", () => {
  it("aborts with either signal, or at once when one already did", () => {
    const a = new AbortController();
    const b = new AbortController();
    const s = eitherSignal(a.signal, b.signal);
    expect(s.aborted).toBe(false);
    b.abort();
    expect(s.aborted).toBe(true);
    const done = new AbortController();
    done.abort();
    expect(eitherSignal(done.signal, new AbortController().signal).aborted).toBe(true);
  });
});

describe("relayCall", () => {
  const signal = () => new AbortController().signal;
  const call = (over: Partial<Parameters<typeof relayCall>[0]> = {}) => ({ method: "GET", path: "/s/a/state", headers: {}, body: null, ...over });
  const text = (b: Uint8Array | null) => new TextDecoder().decode(b ?? new Uint8Array());

  it("calls the host with the key and returns its answer", async () => {
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"ok":true}', { status: 201, headers: { "content-type": "application/json", "content-length": "11", connection: "close" } }));
    const answer = await relayCall(call({ method: "POST", path: "/s/a/act", headers: { authorization: "x" }, body: new TextEncoder().encode("{}") }), { fetch: fetchFn as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() });
    expect(answer).toEqual({ status: 201, headers: { "content-type": "application/json" }, body: new TextEncoder().encode('{"ok":true}') });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${BASE}/s/a/act`);
    expect(init).toMatchObject({ method: "POST", headers: { "x-pwai-host-key": "k" }, redirect: "manual" });
    expect(init.body).toBeInstanceOf(Uint8Array);
  });

  it("returns an empty answer with no body", async () => {
    const fetchFn = async () => new Response(null, { status: 204 });
    expect(await relayCall(call(), { fetch: fetchFn as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })).toEqual({ status: 204, headers: {}, body: null });
    const empty = async () => new Response("", { status: 200 });
    expect(((await relayCall(call(), { fetch: empty as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })) as RelayAnswer).body).toBeNull();
  });

  it("refuses local-only paths without calling the host", async () => {
    const fetchFn = vi.fn();
    const answer = (await relayCall(call({ path: "/devices" }), { fetch: fetchFn as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })) as RelayAnswer;
    expect(answer.status).toBe(403);
    expect(text(answer.body)).toContain("not relayed");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("answers 502 when the host is down, 499 when cancelled", async () => {
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    const a = (await relayCall(call(), { fetch: down as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })) as RelayFailure;
    expect(a.error).toContain("ECONNREFUSED");
    const nonError = async () => {
      throw "boom";
    };
    expect(((await relayCall(call(), { fetch: nonError as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })) as RelayFailure).error).toContain("boom");

    const c = new AbortController();
    const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    const pending = relayCall(call(), { fetch: hang as unknown as typeof fetch, base: BASE, hostKey: "k", signal: c.signal });
    c.abort();
    expect(await pending).toEqual({ error: "The call was cancelled." });
  });

  it("gives up when the route's time runs out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const realTimeout = AbortSignal.timeout;
    const timers: AbortController[] = [];
    AbortSignal.timeout = (ms: number) => {
      const c = new AbortController();
      timers.push(c);
      setTimeout(() => c.abort(), ms);
      return c.signal;
    };
    try {
      const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      const pending = relayCall(call({ method: "POST", path: "/s/a/act", timeoutMs: 3 * MIN }), { fetch: hang as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() });
      await vi.advanceTimersByTimeAsync(3 * MIN);
      expect(await pending).toEqual({ error: "The local host did not answer in 180 s." });
    } finally {
      AbortSignal.timeout = realTimeout;
      vi.useRealTimers();
    }
  });

  it("refuses an answer larger than 100 MiB", async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 1024 * 1024;
        c.enqueue(new Uint8Array(1024 * 1024));
        if (sent > MAX_BODY_BYTES + 1024 * 1024) c.close();
      },
    });
    const big = async () => new Response(stream, { status: 200 });
    const answer = (await relayCall(call(), { fetch: big as unknown as typeof fetch, base: BASE, hostKey: "k", signal: signal() })) as RelayFailure;
    expect(answer.error).toContain("more than 100 MiB");
  });
});

describe("orderLine", () => {
  const at = new Date("2026-12-07T12:00:01Z");
  const act = (steps: unknown) => new TextEncoder().encode(JSON.stringify({ steps: typeof steps === "string" ? steps : JSON.stringify(steps) }));
  const line = (method: string, path: string, body: Uint8Array | null = null, status: number | null = 200, extra: { label?: string; device?: string } = {}) =>
    orderLine({ method, path, body, status, ...extra }, at);

  it("gives the line in its parts, and marks a saved test's run only when the host took it", () => {
    const parts = (path: string, status: number | null) => orderParts({ method: "POST", path, body: null, status, label: "run" }, at);
    expect(parts("/runs", 200)).toEqual({ stamp: "12:00:01", who: "run", words: "runs a saved test", failed: "", run: true });
    expect(parts("/runs", 409)).toMatchObject({ failed: "(409)", run: false });
    expect(parts("/s/abc/app/start", null)).toMatchObject({ words: "opens the app", failed: "(no answer)", run: false });
  });

  it("says who acts, on which device, and the step in words", () => {
    expect(line("POST", "/s/abc/act", act('- tapOn: "Login"'), 200, { label: "agent2", device: "iPhone 17" })).toBe('12:00:01  agent2 · iPhone 17 · tap "Login"');
    expect(line("POST", "/s/a/act", act([{ tapOn: { id: "go" } }]))).toBe("12:00:01  tap #go");
    expect(line("POST", "/s/a/act", act("- tapOn:\n    text: Cart\n- back"))).toBe('12:00:01  tap "Cart" (+1 steps)');
    expect(line("POST", "/s/a/act", act(["back"]))).toBe("12:00:01  back");
    expect(line("POST", "/s/a/act", act([{ scroll: null }]))).toBe("12:00:01  scroll");
    expect(line("POST", "/s/a/act", act([{ swipe: { direction: "UP" } }]))).toBe("12:00:01  swipe up");
    expect(line("POST", "/s/a/act", act([{ launchApp: { clearState: true } }]))).toBe("12:00:01  open the app");
    expect(line("GET", "/s/a/inspect", null, 200, { label: "chat" })).toBe("12:00:01  chat · reads the screen");
    expect(line("POST", "/s/a/device/start", null, 200, { label: "agent1" })).toBe("12:00:01  agent1 · starts the device");
  });

  it("reads each kind of selector", () => {
    expect(line("POST", "/s/a/act", act([{ tapOn: { point: "50%,50%" } }]))).toBe("12:00:01  tap at 50%,50%");
    expect(line("POST", "/s/a/act", act([{ pressKey: 4 }]))).toBe("12:00:01  press 4");
    expect(line("POST", "/s/a/act", act([{ tapOn: [1] }]))).toBe("12:00:01  tap");
    expect(line("POST", "/s/a/act", act([{ tapOn: { index: 2 } }]))).toBe("12:00:01  tap");
    expect(line("POST", "/s/a/act", act(["hideKeyboard"]))).toBe("12:00:01  hide the keyboard");
    expect(line("POST", "/s/a/act", new TextEncoder().encode(JSON.stringify({ steps: { back: null } })))).toBe("12:00:01  back");
    expect(line("POST", "/s/a/act", act([[1]]))).toBe("12:00:01  acts");
    expect(line("POST", "/s/a/act", new TextEncoder().encode(JSON.stringify({ steps: 5 })))).toBe("12:00:01  acts");
    expect(line("POST", "/s/a/act", new TextEncoder().encode("{}"))).toBe("12:00:01  acts");
  });

  it("never prints typed text", () => {
    const typed = line("POST", "/s/a/act", act([{ inputText: "hunter2" }]));
    expect(typed).toBe(`12:00:01  type ${MASK}`);
    expect(typed).not.toContain("hunter2");
    expect(line("POST", "/s/a/act", act([{ inputText: { text: "secret" } }]))).not.toContain("secret");
  });

  it("stays quiet for calls that only poll, unless they fail", () => {
    expect(line("GET", "/s/a/state?x=1")).toBeNull();
    expect(line("GET", "/s/a/frame")).toBeNull();
    expect(line("GET", "/runs/r/video.mp4")).toBeNull();
    expect(line("GET", "/s/a/state", null, 500)).toBe("12:00:01  GET /s/a/state  (500)");
  });

  it("falls back to the call, and marks failures", () => {
    expect(line("PUT", "/builds/app.apk", null, 500)).toBe("12:00:01  receives the app build  (500)");
    expect(line("GET", "/runs/r/log", null, null)).toBe("12:00:01  GET /runs/r/log  (no answer)");
    expect(line("POST", "/s/a/act", new TextEncoder().encode("not json"))).toBe("12:00:01  acts");
    expect(line("POST", "/s/a/act", act([]))).toBe("12:00:01  acts");
    expect(line("POST", "/s/a/act", act([{}]))).toBe("12:00:01  acts");
    expect(line("POST", "/s/a/whatever")).toBe("12:00:01  POST /s/a/whatever");
  });

  it("prints a step named like an Object property as its name, never a function", () => {
    expect(line("POST", "/s/a/act", act(["constructor"]))).toBe("12:00:01  constructor");
    expect(line("POST", "/s/a/act", act([{ constructor: "x" }]))).toBe('12:00:01  constructor "x"');
    expect(line("POST", "/s/a/act", act([{ __proto__: null, toString: { id: "a" } }]))).toBe("12:00:01  toString #a");
  });

  it("keeps who and what on one row, without control characters, cut to a length", () => {
    const o = orderParts(
      { method: "POST", path: "/s/a/act", body: act([{ "tap\u001b]0;x\u0007On\nnext": { text: "a\tb" } }]), status: 200, label: "agent\u001b[2J\n1", device: "x".repeat(200) },
      at,
    )!;
    expect(o.words).toBe('tap]0;xOn next "a b"');
    expect(o.who.startsWith("agent[2J 1 · xxx")).toBe(true);
    expect(o.who).toHaveLength(ORDER_TEXT_MAX);
    expect(o.who.endsWith("…")).toBe(true);
    expect(line("GET", `/s/a/${"p".repeat(200)}`, null, 404)!.length).toBeLessThan(120);
  });
});
