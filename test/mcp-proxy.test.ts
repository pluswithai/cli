import { describe, expect, it, vi } from "vitest";
import { createMcpProxy, MCP_REQUEST_TIMEOUT_MS, runMcpProxy } from "../src/mcp-proxy.js";
import { ApiError, apiKeyAuth } from "../src/client.js";

const KEY_HINT = "Check PLUSWITHAI_API_KEY.";
import { VERSION } from "../src/version.js";

const KEY = "pwai_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

function harness(handler: (body: any, init: RequestInit) => Response | Promise<Response>) {
  const out: string[] = [];
  const logs: string[] = [];
  const calls: Array<{ url: string; init: RequestInit; body: any }> = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), init: init ?? {}, body });
    return handler(body, init ?? {});
  });
  const proxy = createMcpProxy({
    apiUrl: "https://api.example",
    auth: apiKeyAuth(KEY),
    unauthorizedHint: KEY_HINT,
    fetch: fetchFn as unknown as typeof fetch,
    write: (line) => out.push(line),
    log: (msg) => logs.push(msg),
  });
  return { proxy, out, logs, calls, parsed: () => out.map((l) => JSON.parse(l)) };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("createMcpProxy", () => {
  it("forwards a request with the key and writes the JSON response as one line", async () => {
    const h = harness((body) => json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(h.calls[0]!.url).toBe("https://api.example/mcp");
    const headers = h.calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers.Accept).toBe("application/json, text/event-stream");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["User-Agent"]).toBe(`pluswithai-cli/${VERSION} (mcp)`);
    expect(h.out).toEqual(['{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}']);
  });

  it("remembers the negotiated protocol version and sends it afterwards", async () => {
    const h = harness((body) =>
      body.method === "initialize"
        ? json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "pluswithai" } } })
        : json({ jsonrpc: "2.0", id: body.id, result: {} }),
    );
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    expect((h.calls[0]!.init.headers as Record<string, string>)["MCP-Protocol-Version"]).toBeUndefined();
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect((h.calls[1]!.init.headers as Record<string, string>)["MCP-Protocol-Version"]).toBe("2025-06-18");
  });

  it("writes nothing for an accepted notification (202)", async () => {
    const h = harness(() => new Response(null, { status: 202 }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(h.out).toEqual([]);
  });

  it("unpacks a server-sent-events response, one message per data line", async () => {
    const h = harness(
      (body) =>
        new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: 1 } })}\n\n: comment\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    );
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }));
    expect(h.parsed()).toEqual([{ jsonrpc: "2.0", id: 7, result: { ok: 1 } }]);
  });

  it("writes a JSON-RPC batch response element by element", async () => {
    const h = harness(() => json([{ jsonrpc: "2.0", id: 1, result: {} }, { jsonrpc: "2.0", id: 2, result: {} }]));
    await h.proxy.handleLine(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]));
    expect(h.parsed().map((m) => m.id)).toEqual([1, 2]);
  });

  it("answers a parse error for a line that is not JSON, and ignores blank lines", async () => {
    const h = harness(() => json({}));
    await h.proxy.handleLine("   ");
    await h.proxy.handleLine("{nope");
    expect(h.calls).toHaveLength(0);
    expect(h.parsed()).toEqual([{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the line is not JSON" } }]);
  });

  it("turns an HTTP error into a JSON-RPC error for that request, with the API's message", async () => {
    const h = harness(() => json({ error: "invalid_token", error_description: "Invalid or revoked API key" }, 401));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: "a", method: "tools/list" }));
    expect(h.parsed()).toEqual([
      { jsonrpc: "2.0", id: "a", error: { code: -32001, message: "Pluswithai: 401 Invalid or revoked API key. Check PLUSWITHAI_API_KEY." } },
    ]);
  });

  it("a 401 for a login says the login expired, whatever the server's wording", async () => {
    const out: string[] = [];
    const proxy = createMcpProxy({
      apiUrl: "https://api.example",
      auth: { token: async () => "pwao_x", unauthorized: "Your login has expired or was revoked." },
      unauthorizedHint: 'Run "pluswithai login" again.',
      fetch: (async () => json({ error: "invalid_token", error_description: "Invalid or revoked API key" }, 401)) as unknown as typeof fetch,
      write: (line) => out.push(line),
      log: () => {},
    });
    await proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }));
    expect(JSON.parse(out[0]!).error.message).toBe('Pluswithai: 401 Your login has expired or was revoked. Run "pluswithai login" again.');
  });

  it("a login that cannot give a token (its refresh unreachable) answers each request with why", async () => {
    const out: string[] = [];
    const proxy = createMcpProxy({
      apiUrl: "https://api.example",
      auth: { token: async () => { throw new ApiError("Could not reach api.example: offline", 0, true); } },
      unauthorizedHint: 'Run "pluswithai login" again.',
      fetch: vi.fn() as unknown as typeof fetch,
      write: (line) => out.push(line),
      log: () => {},
    });
    await proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }));
    expect(JSON.parse(out[0]!).error.message).toBe("Pluswithai: Could not reach api.example: offline");
  });

  it("uses the error field, or the status text, when there is no description", async () => {
    const h = harness(() => json({ error: "API keys can't call this endpoint." }, 403));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    expect(h.parsed()[0].error.message).toBe("Pluswithai: 403 API keys can't call this endpoint.");
    const bare = harness(() => new Response("oops", { status: 502, statusText: "Bad Gateway" }));
    await bare.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    expect(bare.parsed()[0].error.message).toBe("Pluswithai: 502 Bad Gateway");
    const empty = harness(() => new Response("", { status: 500 }));
    await empty.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    expect(empty.parsed()[0].error.message).toBe("Pluswithai: 500 request failed");
  });

  it("a failed batch answers an error for every request id in it, none for its notifications", async () => {
    const h = harness(() => json({ error: "down" }, 503));
    await h.proxy.handleLine(JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]));
    expect(h.parsed().map((m) => [m.id, m.error.message])).toEqual([
      [1, "Pluswithai: 503 down"],
      [2, "Pluswithai: 503 down"],
    ]);
  });

  it("falls back to the status text when the JSON error body has no message", async () => {
    const h = harness(() => new Response("{}", { status: 503, statusText: "Service Unavailable" }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    expect(h.parsed()[0].error.message).toBe("Pluswithai: 503 Service Unavailable");
  });

  it("reads a JSON body even when the server sends no Content-Type", async () => {
    const h = harness((body) => new Response(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }))));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }));
    expect(h.parsed()).toEqual([{ jsonrpc: "2.0", id: 5, result: {} }]);
  });

  it("only logs errors for notifications (they get no response)", async () => {
    const h = harness(() => json({ error: "nope" }, 500));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" }));
    expect(h.out).toEqual([]);
    expect(h.logs[0]).toContain("500 nope");
  });

  it("network failures become JSON-RPC errors, never leaking the key", async () => {
    const h = harness(() => { throw new TypeError(`connect failed ${KEY}`); });
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }));
    const msg = h.parsed()[0].error.message as string;
    expect(msg).toContain("Could not reach api.example");
    expect(msg).not.toContain(KEY);
    const thrown = harness(() => { throw "weird"; });
    await thrown.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }));
    expect(thrown.parsed()[0].error.message).toContain("weird");
  });

  it("a broken server-sent event is an error for that request, not a crash", async () => {
    const h = harness(() => new Response("data: {not json\n\n", { headers: { "Content-Type": "text/event-stream" } }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }));
    expect(h.parsed()).toEqual([{ jsonrpc: "2.0", id: 4, error: { code: -32001, message: "Pluswithai: Unexpected response from api.example" } }]);
  });

  it("skips a null message from the server, and a null in a batch the client sent", async () => {
    const h = harness(() => json([null, { jsonrpc: "2.0", id: 1, result: {} }]));
    await h.proxy.handleLine(JSON.stringify([null, { jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(h.parsed()).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
    const failing = harness(() => new Response("x", { status: 500 }));
    await failing.proxy.handleLine(JSON.stringify([null, { jsonrpc: "2.0", id: 2, method: "ping" }]));
    expect(failing.parsed().map((m) => m.id)).toEqual([2]);
  });

  it("gives each relayed request a generous timeout of its own, and names a timeout as such", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const h = harness((body) => json({ jsonrpc: "2.0", id: body.id, result: {} }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(timeout).toHaveBeenCalledWith(MCP_REQUEST_TIMEOUT_MS);
    expect(MCP_REQUEST_TIMEOUT_MS).toBe(600_000);
    expect(h.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    timeout.mockRestore();
    const slow = harness(() => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); });
    await slow.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect(slow.parsed()[0].error.message).toBe("Pluswithai: Could not reach api.example: timed out");
  });

  it("reads only the start of an endless error answer, and shows at most 200 characters of its text", async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(16 * 1024).fill(120));
      },
    });
    const h = harness(() => new Response(endless, { status: 500, statusText: "Internal Server Error" }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(h.parsed()[0].error.message).toBe("Pluswithai: 500 Internal Server Error");
    expect(pulls).toBeLessThan(10);
    const wordy = harness(() => json({ error_description: "y".repeat(500) }, 400));
    await wordy.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect(wordy.parsed()[0].error.message).toBe(`Pluswithai: 400 ${"y".repeat(200)}`);
    const empty = harness(() => new Response(null, { status: 502, statusText: "Bad Gateway" }));
    await empty.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }));
    expect(empty.parsed()[0].error.message).toBe("Pluswithai: 502 Bad Gateway");
  });

  it("an answer that breaks off is an error for that request", async () => {
    const h = harness(() => ({ status: 200, ok: true, headers: new Headers(), text: () => Promise.reject(new Error("socket hang up")) }) as unknown as Response);
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }));
    expect(h.parsed()[0].error.message).toBe("Pluswithai: The answer from api.example broke off: socket hang up");
    const odd = harness(() => ({ status: 200, ok: true, headers: new Headers(), text: () => Promise.reject("gone") }) as unknown as Response);
    await odd.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }));
    expect(odd.parsed()[0].error.message).toBe("Pluswithai: The answer from api.example broke off: gone");
  });

  it("logs what it could not relay instead of crashing", async () => {
    const logs: string[] = [];
    const proxy = createMcpProxy({
      apiUrl: "https://api.example",
      auth: apiKeyAuth(KEY),
      unauthorizedHint: KEY_HINT,
      fetch: (async () => json({ jsonrpc: "2.0", id: 1, result: {} })) as unknown as typeof fetch,
      write: () => {
        throw new Error("stdout closed");
      },
      log: (m) => logs.push(m),
    });
    await proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(logs).toEqual(["Pluswithai: stdout closed"]);
    const other = createMcpProxy({
      apiUrl: "https://api.example",
      auth: apiKeyAuth(KEY),
      unauthorizedHint: KEY_HINT,
      fetch: (async () => json({ jsonrpc: "2.0", id: 1, result: {} })) as unknown as typeof fetch,
      write: () => {
        throw "closed";
      },
      log: (m) => logs.push(m),
    });
    await other.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect(logs[1]).toBe("Pluswithai: closed");
  });

  it("an unreadable 200 body is an error too", async () => {
    const h = harness(() => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    await h.proxy.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }));
    expect(h.parsed()[0].error.message).toContain("Unexpected response");
  });
});

describe("runMcpProxy", () => {
  it("handles lines concurrently and waits for all of them before returning", async () => {
    const out: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const fetchFn = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === "tools/call") await slow;
      return json({ jsonrpc: "2.0", id: body.id, result: {} });
    });
    async function* lines() {
      yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" });
      yield JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    }
    const done = runMcpProxy({
      apiUrl: "https://api.example",
      auth: apiKeyAuth(KEY),
    unauthorizedHint: KEY_HINT,
      fetch: fetchFn as unknown as typeof fetch,
      write: (l) => out.push(l),
      log: () => {},
      lines: lines(),
    });
    // The ping answers while the slow call is still in flight.
    await vi.waitFor(() => expect(out.map((l) => JSON.parse(l).id)).toEqual([2]));
    release();
    expect(await done).toBe(0);
    expect(out.map((l) => JSON.parse(l).id)).toEqual([2, 1]);
  });
});
