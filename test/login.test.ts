import { describe, expect, it, vi } from "vitest";
import { callbackVerdict, login, LoginError, logout, type CallbackServer, type LoginDeps } from "../src/login.js";
import { credentialStore, type Credentials } from "../src/credentials.js";
import { API, fakeAuthServer, type FakeAuthOptions } from "./oauth-fake.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Browser = (authorize: URL, server: ReturnType<typeof fakeAuthServer>) => Record<string, string> | null;

/** The person approves in the browser: the consent gives a code for exactly the URL that was opened. */
const approves: Browser = (authorize, server) => ({ code: server.approve(authorize), state: authorize.searchParams.get("state")!, iss: API });

function harness(opts: FakeAuthOptions & { browser?: Browser; opens?: boolean; previous?: Credentials; port?: number } = {}) {
  const server = fakeAuthServer({ anyLoopbackPort: true, ...opts });
  const logs: string[] = [];
  const opened: string[] = [];
  const replies: Array<{ ok: boolean; message: string }> = [];
  const disk: Record<string, string> = {};
  if (opts.previous) disk["/c.json"] = JSON.stringify(opts.previous);
  const store = credentialStore("/c.json", {
    readText: async (p) => disk[p] ?? null,
    writePrivate: async (p, d) => { disk[p] = d; },
    remove: async (p) => { delete disk[p]; },
    exists: async (p) => p in disk,
  });
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth/authorize") return server.authorize(url);
    return server.route(init?.method ?? "GET", url.pathname, init) ?? json({ error: "no route" }, 404);
  });
  let closed = 0;
  const callback: CallbackServer = {
    redirectUri: `http://127.0.0.1:${opts.port ?? 50123}/callback`,
    wait: async (_ms, reply) => {
      const authorize = new URL(logs.join("\n").match(/http:\/\/api\.test\/oauth\/authorize\S+/)![0]);
      const fields = (opts.browser ?? approves)(authorize, server);
      if (!fields) return null;
      const q = new URLSearchParams(fields);
      replies.push(reply(q));
      return q;
    },
    close: async () => { closed++; },
  };
  const deps: LoginDeps = {
    fetch: fetchFn as unknown as typeof fetch,
    now: () => 1_000,
    log: (t) => logs.push(t),
    openBrowser: async (url) => {
      opened.push(url);
      return opts.opens ?? true;
    },
    callbackServer: async () => callback,
    store,
  };
  return { server, deps, logs, opened, replies, disk, fetchFn, closed: () => closed };
}

const go = (h: ReturnType<typeof harness>, browser = true) => login(h.deps, { apiUrl: API, browser, timeoutMs: 300_000 });

describe("callbackVerdict", () => {
  const q = (fields: Record<string, string>) => new URLSearchParams(fields);
  it.each([
    ["a foreign state", { code: "c", state: "other" }, /does not belong to this login/],
    ["a foreign issuer", { code: "c", state: "s", iss: "http://evil.test" }, /came from http:\/\/evil\.test, not http:\/\/api\.test/],
    ["a refusal", { error: "access_denied", state: "s" }, /^Login cancelled in the browser\.$/],
    ["an error with a description", { error: "server_error", error_description: "db down", state: "s" }, /Login failed: db down\./],
    ["an error without one", { error: "invalid_scope", state: "s" }, /Login failed: invalid_scope\./],
    ["no code", { state: "s" }, /without a code/],
  ])("refuses %s", (_l, fields, message) => {
    const v = callbackVerdict(q(fields), "s", API);
    expect("error" in v && v.error).toBeInstanceOf(LoginError);
    expect("error" in v && v.error.message).toMatch(message);
  });

  it("takes the code, with or without iss", () => {
    expect(callbackVerdict(q({ code: "c", state: "s", iss: API }), "s", API)).toEqual({ code: "c" });
    expect(callbackVerdict(q({ code: "c", state: "s" }), "s", API)).toEqual({ code: "c" });
  });
});

describe("login", () => {
  it("registers the CLI, opens the browser, exchanges the code with PKCE and saves the login", async () => {
    const h = harness();
    const c = await go(h);
    expect(h.server.st.registered).toEqual([
      {
        client_name: "Pluswithai CLI",
        redirect_uris: ["http://127.0.0.1/callback", "http://127.0.0.1:50123/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
    ]);
    const authorize = new URL(h.opened[0]!);
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:50123/callback");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(h.logs.join("\n")).toContain("Open this page to log in");
    expect(h.logs.join("\n")).toContain("up to 5 minutes");
    expect(h.replies).toEqual([{ ok: true, message: "You are logged in to the Pluswithai CLI. You can close this tab." }]);
    expect(c).toEqual({
      version: 1,
      apiUrl: API,
      clientId: "pwac_1",
      accessToken: expect.stringMatching(/^pwao_/),
      refreshToken: expect.stringMatching(/^pwar_/),
      expiresAt: 1_000 + 3_600_000,
      scope: "read run write",
      tokenEndpoint: `${API}/oauth/token`,
      revocationEndpoint: null,
      account: { userId: "u-login", email: null },
      savedAt: 1_000,
    });
    expect(JSON.parse(h.disk["/c.json"]!)).toEqual(c);
    expect(h.closed()).toBe(1);
  });

  it("keeps the server's revocation endpoint", async () => {
    expect((await go(harness({ revocation: true }))).revocationEndpoint).toBe(`${API}/oauth/revoke`);
  });

  it("reuses the client this machine registered, on another port", async () => {
    const first = harness({ port: 50123 });
    const c = await go(first);
    const again = harness({ port: 60999, previous: c });
    again.server.st.clients.set(c.clientId, ["http://127.0.0.1/callback"]);
    const c2 = await go(again);
    expect(again.server.st.registered).toEqual([]);
    expect(c2.clientId).toBe(c.clientId);
  });

  it("registers again when the server no longer takes the stored client (deleted, or exact-port matching)", async () => {
    const c = await go(harness());
    const h = harness({ previous: c, anyLoopbackPort: false, port: 61000 });
    h.server.st.clients.set(c.clientId, ["http://127.0.0.1/callback", "http://127.0.0.1:50123/callback"]);
    const c2 = await go(h);
    expect(h.server.st.registered).toHaveLength(1);
    expect(c2.clientId).toBe("pwac_1");
  });

  it("never reuses a client registered with another API", async () => {
    const h = harness({ previous: { ...(await go(harness())), apiUrl: "http://other.test" } });
    await go(h);
    expect(h.server.st.registered).toHaveLength(1);
  });

  it("--no-browser only prints the page; a browser that cannot open says so", async () => {
    const quiet = harness();
    await go(quiet, false);
    expect(quiet.opened).toEqual([]);
    const broken = harness({ opens: false });
    await go(broken);
    expect(broken.logs.join("\n")).toContain("Could not open a browser");
  });

  it("times out (exit 4) and closes the listener", async () => {
    const h = harness({ browser: () => null });
    await expect(go(h)).rejects.toMatchObject({ exitCode: 4, message: 'Timed out waiting for the browser. Run "pluswithai login" again.' });
    expect(h.closed()).toBe(1);
    expect(h.disk).toEqual({});
  });

  it("a refusal or a forged answer fails (exit 1), and the browser is told", async () => {
    const denied = harness({ browser: (u) => ({ error: "access_denied", state: u.searchParams.get("state")! }) });
    await expect(go(denied)).rejects.toMatchObject({ exitCode: 1, message: "Login cancelled in the browser." });
    expect(denied.replies[0]).toEqual({ ok: false, message: "Login cancelled in the browser. You can close this tab." });
    const forged = harness({ browser: (u, s) => ({ code: s.approve(u), state: "forged" }) });
    await expect(go(forged)).rejects.toThrow(/does not belong to this login/);
    expect(forged.server.st.n).toBe(1);
  });

  it("a code the server refuses is an API error", async () => {
    const h = harness({ browser: (u) => ({ code: "pwacode_wrong", state: u.searchParams.get("state")! }) });
    await expect(go(h)).rejects.toMatchObject({ status: 400 });
    expect(h.closed()).toBe(1);
  });
});

describe("logout", () => {
  it("without a login: nothing to revoke, and an unreadable file is removed anyway", async () => {
    const h = harness();
    h.disk["/c.json"] = "garbage";
    expect(await logout({ fetch: h.deps.fetch, store: h.deps.store })).toEqual({ removed: null, revocation: "unsupported" });
    expect(h.disk).toEqual({});
  });

  it("revokes both tokens when the server can, then deletes the file", async () => {
    const h = harness({ revocation: true });
    const c = await go(h);
    const result = await logout({ fetch: h.deps.fetch, store: h.deps.store });
    expect(result).toEqual({ removed: c, revocation: "revoked" });
    expect(h.server.st.revoked.map((r) => r.token_type_hint)).toEqual(["refresh_token", "access_token"]);
    expect(h.server.st.access.size).toBe(0);
    expect(h.server.st.refresh.size).toBe(0);
    expect(h.disk).toEqual({});
  });

  it.each([
    ["offline", () => true],
    ["the second request fails", (n: number) => n === 2],
  ])("a revocation that fails (%s) still deletes the file, and says so", async (_l, failOn) => {
    const h = harness({ revocation: true });
    await go(h);
    let n = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/oauth/revoke") && failOn(++n)) throw new Error("offline");
      return h.deps.fetch(input, init);
    }) as typeof fetch;
    expect((await logout({ fetch: flaky, store: h.deps.store })).revocation).toBe("failed");
    expect(h.disk).toEqual({});
  });

  it("only deletes the file when the server has no revocation", async () => {
    const h = harness();
    const c = await go(h);
    const calls = h.fetchFn.mock.calls.length;
    expect(await logout({ fetch: h.deps.fetch, store: h.deps.store })).toEqual({ removed: c, revocation: "unsupported" });
    expect(h.fetchFn.mock.calls.length).toBe(calls);
    expect(h.disk).toEqual({});
  });
});
