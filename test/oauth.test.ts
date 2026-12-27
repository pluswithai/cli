import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { ApiError } from "../src/client.js";
import {
  authorizeAccepted,
  authorizeUrl,
  base64url,
  discover,
  exchangeCode,
  pkceChallenge,
  pkcePair,
  randomState,
  refreshTokens,
  registerClient,
  revokeToken,
  type ServerMetadata,
} from "../src/oauth.js";
import { credentialStore, credentialsPath, parseCredentials, type Credentials, type CredentialIo } from "../src/credentials.js";
import { LoginSession, REFRESH_SKEW_MS } from "../src/session.js";
import { statusPage } from "../src/status-page.js";
import { browserCommand, callbackPage, openBrowser, startCallbackServer } from "../src/loopback.js";
import { API, fakeAuthServer } from "./oauth-fake.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const text = (body: string, status = 200) => new Response(body, { status });
const fetchOf = (respond: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => respond(String(input), init)) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

const META: ServerMetadata = {
  issuer: API,
  authorization_endpoint: `${API}/oauth/authorize`,
  token_endpoint: `${API}/oauth/token`,
  registration_endpoint: `${API}/oauth/register`,
};

export function creds(over: Partial<Credentials> = {}): Credentials {
  return {
    version: 1,
    apiUrl: API,
    clientId: "pwac_1",
    accessToken: "pwao_access_aaaaaaaaaaaaaaaaaaaa",
    refreshToken: "pwar_refresh_bbbbbbbbbbbbbbbbbbbb",
    expiresAt: 10_000_000,
    scope: "read run write",
    tokenEndpoint: `${API}/oauth/token`,
    revocationEndpoint: null,
    account: { userId: "u-login", email: null },
    savedAt: 0,
    ...over,
  };
}

function memoryIo(initial: Record<string, string> = {}) {
  const disk: Record<string, string> = { ...initial };
  const io: CredentialIo = {
    readText: async (p) => disk[p] ?? null,
    writePrivate: async (p, d) => { disk[p] = d; },
    remove: async (p) => { delete disk[p]; },
    exists: async (p) => p in disk,
  };
  return { io, disk };
}

describe("PKCE (RFC 7636)", () => {
  it("S256 of the RFC's appendix B verifier", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("a fresh 43-character verifier and its challenge; random state", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(pkceChallenge(verifier));
    expect(pkcePair().verifier).not.toBe(verifier);
    expect(randomState()).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("takes an injected random source", () => {
    const zeros = (n: number) => new Uint8Array(n);
    expect(pkcePair(zeros).verifier).toBe(base64url(new Uint8Array(32)));
    expect(randomState(zeros)).toBe("AAAAAAAAAAAAAAAAAAAAAA");
  });
});

describe("discovery and registration", () => {
  it("reads the metadata at the API root", async () => {
    const f = fetchOf(() => json({ ...META, code_challenge_methods_supported: ["S256"] }));
    expect((await discover(f, API)).token_endpoint).toBe(`${API}/oauth/token`);
    expect(String(f.mock.calls[0]![0])).toBe(`${API}/.well-known/oauth-authorization-server`);
  });

  it.each([
    ["an http token endpoint", { ...META, token_endpoint: "http://api.test/oauth/token" }],
    ["a revocation endpoint that is not a URL", { ...META, revocation_endpoint: "not a url" }],
    ["a registration endpoint that is not text", { ...META, registration_endpoint: 42 }],
    ["a javascript authorization endpoint", { ...META, authorization_endpoint: "javascript:alert(1)" }],
  ])("refuses login addresses that are not https: %s", async (_l, body) => {
    await expect(discover(fetchOf(() => json({ ...body, code_challenge_methods_supported: ["S256"] })), API)).rejects.toThrow(/gave login addresses that are not https/);
  });

  it("takes http login addresses on this computer, and no revocation endpoint", async () => {
    const local = { issuer: "http://127.0.0.1:8787", authorization_endpoint: "http://localhost:8787/a", token_endpoint: "http://127.0.0.1:8787/t", revocation_endpoint: null };
    expect((await discover(fetchOf(() => json({ ...local, code_challenge_methods_supported: ["S256"] })), "http://127.0.0.1:8787")).token_endpoint).toBe("http://127.0.0.1:8787/t");
  });

  it.each([
    ["no endpoints", { issuer: API, code_challenge_methods_supported: ["S256"] }],
    ["no token endpoint", { issuer: API, authorization_endpoint: "x", code_challenge_methods_supported: ["S256"] }],
    ["no PKCE list", { ...META }],
    ["no S256", { ...META, code_challenge_methods_supported: ["plain"] }],
  ])("refuses a server with %s", async (_l, body) => {
    await expect(discover(fetchOf(() => json(body)), API)).rejects.toThrow(/does not offer browser login with PKCE/);
  });

  it.each([
    ["no issuer", { ...META, issuer: undefined }],
    ["an empty issuer", { ...META, issuer: "" }],
    ["an issuer that is not text", { ...META, issuer: 42 }],
  ])("refuses login settings with %s", async (_l, body) => {
    await expect(discover(fetchOf(() => json({ ...body, code_challenge_methods_supported: ["S256"] })), API)).rejects.toMatchObject({
      name: "ApiError",
      message: `${API} gave login settings without an issuer. Use PLUSWITHAI_API_KEY instead.`,
    });
  });

  it("discovery follows no redirect", async () => {
    const f = fetchOf(() => json({ ...META, code_challenge_methods_supported: ["S256"] }));
    await discover(f, API);
    expect((f.mock.calls[0]![1] as RequestInit).redirect).toBe("error");
  });

  it("a server's error text is printed plain, without tokens, and at most 200 characters", async () => {
    const long = `b\u001bad\u0007 pwar_${"r".repeat(20)} ${"x".repeat(300)}`;
    const err = (await registerClient(fetchOf(() => json({ error_description: long }, 400)), META, []).catch((e: unknown) => e)) as ApiError;
    expect(err.message).toBe(`400 Registering the CLI failed: bad pwar_… ${"x".repeat(200 - "bad pwar_… ".length)}`);
  });

  it("a server without OAuth (404) says to use a key", async () => {
    await expect(discover(fetchOf(() => json({}, 404)), API)).rejects.toThrow(/Use PLUSWITHAI_API_KEY/);
  });

  it("registers a public client and returns its id", async () => {
    const f = fetchOf(() => json({ client_id: "pwac_9" }, 201));
    expect(await registerClient(f, META, ["http://127.0.0.1/callback"])).toBe("pwac_9");
    const body = JSON.parse(String((f.mock.calls[0]![1] as RequestInit).body));
    expect(body).toMatchObject({ client_name: "Pluswithai CLI", token_endpoint_auth_method: "none", redirect_uris: ["http://127.0.0.1/callback"] });
  });

  it("registration errors", async () => {
    await expect(registerClient(fetchOf(() => json({})), { ...META, registration_endpoint: undefined }, [])).rejects.toThrow(/does not let the CLI register/);
    await expect(registerClient(fetchOf(() => json({ ok: 1 }, 201)), META, [])).rejects.toThrow(/no client_id/);
    await expect(registerClient(fetchOf(() => json({ error: "invalid_redirect_uri", error_description: "bad uri" }, 400)), META, [])).rejects.toThrow(
      "400 Registering the CLI failed: bad uri",
    );
  });

  it("builds the authorize URL", () => {
    const url = new URL(authorizeUrl(META, { clientId: "c", redirectUri: "http://127.0.0.1:1/callback", challenge: "ch", state: "st" }));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "c",
      redirect_uri: "http://127.0.0.1:1/callback",
      code_challenge: "ch",
      code_challenge_method: "S256",
      state: "st",
      scope: "read run write device:connect",
    });
  });

  it("checks an authorize URL without following it", async () => {
    const seen: RequestInit[] = [];
    const f = (status: number, body: string | null = null) =>
      fetchOf((_u, init) => {
        seen.push(init!);
        return new Response(body, { status });
      });
    expect(await authorizeAccepted(f(302), "http://a/x")).toBe(true);
    expect(seen[0]!.redirect).toBe("manual");
    expect(await authorizeAccepted(f(400, "{}"), "http://a/x")).toBe(false);
    await expect(authorizeAccepted(f(503), "http://a/x")).rejects.toMatchObject({ status: 503, transient: true });
    await expect(authorizeAccepted(f(429), "http://a/x")).rejects.toMatchObject({ status: 429, transient: true });
    await expect(authorizeAccepted(f(403), "http://a/x")).rejects.toMatchObject({ status: 403, transient: false });
  });
});

describe("transport errors", () => {
  it("network failures, timeouts and odd throws become ApiError 0, transient", async () => {
    const thrown = (e: unknown) => fetchOf(() => { throw e; });
    await expect(discover(thrown(new Error("ECONNREFUSED")), API)).rejects.toMatchObject({ status: 0, transient: true, message: "Could not reach api.test: ECONNREFUSED" });
    await expect(discover(thrown(Object.assign(new Error("x"), { name: "TimeoutError" })), API)).rejects.toThrow("timed out");
    await expect(discover(thrown(Object.assign(new Error("x"), { name: "AbortError" })), API)).rejects.toThrow("timed out");
    await expect(discover(thrown("boom"), API)).rejects.toThrow("Could not reach api.test: boom");
    await expect(discover(thrown(null), API)).rejects.toThrow("Could not reach api.test: null");
  });

  it("unreadable or unexpected bodies", async () => {
    const tok = (r: Response) => exchangeCode(fetchOf(() => r), META.token_endpoint, { clientId: "c", code: "x", verifier: "v", redirectUri: "r" });
    await expect(tok(text("<html>", 502))).rejects.toMatchObject({ message: "502 Finishing the login failed", transient: true });
    await expect(tok(json({ error: "invalid_grant" }, 400))).rejects.toMatchObject({ message: "400 Finishing the login failed: invalid_grant", transient: false });
    await expect(registerClient(fetchOf(() => json({}, 429)), META, [])).rejects.toMatchObject({ message: "429 Registering the CLI failed", transient: true });
    await expect(tok(text('"just a string"'))).rejects.toThrow("200 Finishing the login failed");
    await expect(tok(text("null"))).rejects.toThrow("200 Finishing the login failed");
    await expect(tok(json({ access_token: "a" }))).rejects.toThrow("200 The server's token answer has no tokens");
    await expect(tok(json({ refresh_token: "r" }))).rejects.toThrow("no tokens");
  });
});

describe("tokens", () => {
  it("exchanges a code, form-encoded with the verifier; defaults a missing lifetime and scope", async () => {
    const f = fetchOf(() => json({ access_token: "a", refresh_token: "r" }));
    expect(await exchangeCode(f, META.token_endpoint, { clientId: "c", code: "k", verifier: "v", redirectUri: "http://127.0.0.1:9/callback" })).toEqual({
      access_token: "a",
      refresh_token: "r",
      expires_in: 3600,
      scope: "read run write device:connect",
    });
    const init = f.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: "authorization_code",
      code: "k",
      code_verifier: "v",
      redirect_uri: "http://127.0.0.1:9/callback",
      client_id: "c",
    });
  });

  it("refresh: new tokens, null when the login is over, an error when the server fails", async () => {
    const ok = await refreshTokens(fetchOf(() => json({ access_token: "a2", refresh_token: "r2", expires_in: 60, scope: "read" })), "http://a/token", "c", "r1");
    expect(ok).toEqual({ access_token: "a2", refresh_token: "r2", expires_in: 60, scope: "read" });
    expect(await refreshTokens(fetchOf(() => json({ error: "invalid_grant" }, 400)), "http://a/token", "c", "r1")).toBeNull();
    expect(await refreshTokens(fetchOf(() => new Response(null, { status: 401 })), "http://a/token", "c", "r1")).toBeNull();
    await expect(refreshTokens(fetchOf(() => json({}, 500)), "http://a/token", "c", "r1")).rejects.toBeInstanceOf(ApiError);
  });

  it("a 429 from the token endpoint: waits Retry-After (capped at 30 s, 5 s when absent or unreadable) once, then retries once", async () => {
    for (const [header, waited] of [["2", 2000], ["100", 30_000], [null, 5000], ["soon", 5000]] as const) {
      const slept: number[] = [];
      let calls = 0;
      const f = fetchOf(() => (++calls === 1 ? new Response("{}", { status: 429, headers: header === null ? {} : { "Retry-After": header } }) : json({ access_token: "a", refresh_token: "r" })));
      expect((await refreshTokens(f, "http://a/token", "c", "r1", async (ms) => { slept.push(ms); }))!.access_token).toBe("a");
      expect(slept).toEqual([waited]);
      expect(calls).toBe(2);
    }
  });

  it("limited twice: a clear 429 error with the server's wait; the exchange behaves the same; real sleep by default", async () => {
    const limited = () => fetchOf(() => new Response(null, { status: 429, headers: { "Retry-After": "0" } }));
    await expect(refreshTokens(limited(), "http://a/token", "c", "r1")).rejects.toMatchObject({
      status: 429,
      transient: false,
      retryAfterSeconds: 0,
      message: "429 The login server is limiting requests from this network. Try again in 0 seconds.",
    });
    await expect(exchangeCode(limited(), "http://a/token", { clientId: "c", code: "k", verifier: "v", redirectUri: "r" }, async () => {})).rejects.toMatchObject({ status: 429 });
  });

  it("revocation: true only on 200, never throws", async () => {
    const f = fetchOf(() => new Response(null, { status: 200 }));
    expect(await revokeToken(f, "http://a/revoke", "c", "tok", "refresh_token")).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(String((f.mock.calls[0]![1] as RequestInit).body)))).toEqual({ token: "tok", token_type_hint: "refresh_token", client_id: "c" });
    expect(await revokeToken(fetchOf(() => json({ error: "x" }, 400)), "http://a/revoke", "c", "tok", "access_token")).toBe(false);
    expect(await revokeToken(fetchOf(() => { throw new Error("down"); }), "http://a/revoke", "c", "tok", "access_token")).toBe(false);
  });
});

describe("credentials file", () => {
  it("lives under XDG_CONFIG_HOME, APPDATA on Windows, else ~/.config", () => {
    expect(credentialsPath({ XDG_CONFIG_HOME: "/x" }, "linux", "/home/a")).toBe("/x/pluswithai/credentials.json");
    expect(credentialsPath({ XDG_CONFIG_HOME: "/x", APPDATA: "/w" }, "win32", "/home/a")).toBe("/x/pluswithai/credentials.json");
    expect(credentialsPath({ APPDATA: "/w" }, "win32", "/home/a")).toBe("/w/pluswithai/credentials.json");
    expect(credentialsPath({}, "win32", "/home/a")).toBe("/home/a/AppData/Roaming/pluswithai/credentials.json");
    expect(credentialsPath({}, "darwin", "/Users/a")).toBe("/Users/a/.config/pluswithai/credentials.json");
    expect(credentialsPath({ XDG_CONFIG_HOME: "" }, "linux", "/home/a")).toBe("/home/a/.config/pluswithai/credentials.json");
    // Only an absolute XDG_CONFIG_HOME counts: a relative one would follow the current folder.
    expect(credentialsPath({ XDG_CONFIG_HOME: "cfg" }, "linux", "/home/a")).toBe("/home/a/.config/pluswithai/credentials.json");
    expect(credentialsPath({ XDG_CONFIG_HOME: "cfg", APPDATA: "/w" }, "win32", "/home/a")).toBe("/w/pluswithai/credentials.json");
  });

  it("parses only a complete login of this version", () => {
    const good = creds();
    expect(parseCredentials(JSON.stringify(good))).toEqual(good);
    expect(parseCredentials(null)).toBeNull();
    expect(parseCredentials("{")).toBeNull();
    expect(parseCredentials("null")).toBeNull();
    expect(parseCredentials("5")).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...good, version: 2 }))).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...good, accessToken: "" }))).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...good, account: undefined }))).toBeNull();
    expect(parseCredentials(JSON.stringify({ ...good, expiresAt: "soon" }))).toBeNull();
  });

  it("reads, writes through the private writer, and removes", async () => {
    const { io, disk } = memoryIo();
    const store = credentialStore("/c/credentials.json", io);
    expect(store.path).toBe("/c/credentials.json");
    expect(await store.read()).toBeNull();
    expect(await store.remove()).toBe(false);
    await store.write(creds());
    expect(JSON.parse(disk["/c/credentials.json"]!)).toEqual(creds());
    expect(await store.read()).toEqual(creds());
    expect(await store.remove()).toBe(true);
    expect(disk).toEqual({});
  });
});

describe("LoginSession — refresh", () => {
  function session(c: Credentials, opts: { onDisk?: Credentials | null; now?: number; fetch?: typeof fetch } = {}) {
    const { io, disk } = memoryIo();
    const store = credentialStore("/c.json", io);
    if (opts.onDisk !== null) disk["/c.json"] = JSON.stringify(opts.onDisk ?? c);
    const server = fakeAuthServer();
    const f = opts.fetch ?? fetchOf((url, init) => server.route(init?.method ?? "GET", new URL(url).pathname, init) ?? json({}, 404));
    const s = new LoginSession(c, { fetch: f, now: () => opts.now ?? 0, store });
    return { s, disk, server, f, store };
  }

  it("hands out a fresh token without any request", async () => {
    const h = session(creds());
    expect(await h.s.token()).toBe(creds().accessToken);
    expect(h.f).not.toHaveBeenCalled();
  });

  it("refreshes shortly before expiry, saves the rotated tokens, and refreshes once for concurrent callers", async () => {
    const h = session(creds({ expiresAt: REFRESH_SKEW_MS }));
    // A refresh token the fake server knows.
    const issued = (await (h.server.route("POST", "/oauth/register", { body: JSON.stringify({ redirect_uris: [] }) }))!.json()) as { client_id: string };
    expect(issued.client_id).toBe("pwac_1");
    h.server.st.refresh.set(creds().refreshToken, { clientId: "pwac_1", rotated: false });
    const [a, b] = await Promise.all([h.s.token(), h.s.token()]);
    expect(a).toBe("pwao_access1_xxxxxxxxxxxxxxxxxxxx");
    expect(b).toBe(a);
    expect(h.server.st.refreshes).toBe(1);
    const saved = JSON.parse(h.disk["/c.json"]!) as Credentials;
    expect(saved.refreshToken).toBe("pwar_refresh1_yyyyyyyyyyyyyyyyyyyy");
    expect(saved.expiresAt).toBe(3600 * 1000);
    expect(h.s.credentials.accessToken).toBe(a);
  });

  it("an expired login whose refresh is refused: 401, log in again", async () => {
    const h = session(creds({ expiresAt: 0 }), { now: 1 });
    await expect(h.s.token()).rejects.toMatchObject({ status: 401, message: "401 Your login has expired or was revoked." });
  });

  it("after logout (no file) or a login to another API, the old login is over", async () => {
    expect(await session(creds(), { onDisk: null }).s.renew()).toBe(false);
    expect(await session(creds(), { onDisk: creds({ apiUrl: "http://other.test" }) }).s.renew()).toBe(false);
  });

  it("adopts tokens another process refreshed first, without a request", async () => {
    const newer = creds({ accessToken: "pwao_newer_cccccccccccccccccccc", refreshToken: "pwar_newer_dddddddddddddddddddd" });
    const h = session(creds(), { onDisk: newer });
    expect(await h.s.renew()).toBe(true);
    expect(await h.s.token()).toBe(newer.accessToken);
    expect(h.f).not.toHaveBeenCalled();
  });

  it("adopts another process's refresh token, and refreshes with it when its access token is stale too", async () => {
    const newer = creds({ refreshToken: "pwar_newer_dddddddddddddddddddd", expiresAt: 0 });
    const h = session(creds({ expiresAt: 0 }), { onDisk: newer, now: 1 });
    h.server.st.refresh.set(newer.refreshToken, { clientId: "pwac_1", rotated: false });
    expect(await h.s.token()).toBe("pwao_access1_xxxxxxxxxxxxxxxxxxxx");
    expect(h.server.st.refreshes).toBe(1);
  });
});

describe("loopback listener", () => {
  it("renders the page, escaping the message", () => {
    expect(callbackPage(true, "ok")).toContain("<h1>Logged in</h1>");
    expect(callbackPage(false, `<b>"x" & 'y'</b>`)).toContain("&#60;b&#62;&#34;x&#34; &#38; &#39;y&#39;&#60;/b&#62;");
    expect(callbackPage(false, "no")).toContain("Login did not finish");
  });

  it("the status page takes a language and a script of ours", () => {
    const page = statusPage({ title: "Conectado", message: "Ya puedes cerrar esta ventana.", lang: "es", script: "close()" });
    expect(page).toContain('<html lang="es">');
    expect(page).toContain("<script>close()</script>");
    expect(statusPage({ title: "Connected", message: "" })).not.toContain("<script>");
  });

  it("listens on 127.0.0.1, ignores other paths, answers the callback once and hands over its query", async () => {
    const server = await startCallbackServer();
    expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const waiting = server.wait(10_000, (q) => ({ ok: q.get("code") === "k", message: "done <now>" }));
    const origin = new URL(server.redirectUri).origin;
    expect((await fetch(`${origin}/favicon.ico`)).status).toBe(404);
    const res = await fetch(`${server.redirectUri}?code=k&state=s`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("done &#60;now&#62;");
    expect(Object.fromEntries((await waiting)!)).toEqual({ code: "k", state: "s" });
    await server.close();
    await expect(fetch(server.redirectUri)).rejects.toThrow();
  });

  it("a visit that is not the login's answer gets a page, and the wait goes on", async () => {
    const server = await startCallbackServer();
    const waiting = server.wait(10_000, (q) => (q.get("state") === "mine" ? { ok: true, message: "done" } : { ok: false, message: "not this login", settle: false }));
    const stray = await fetch(`${server.redirectUri}?code=x&state=other`);
    expect(stray.status).toBe(400);
    expect(await stray.text()).toContain("not this login");
    expect((await fetch(`${server.redirectUri}?code=k&state=mine`)).status).toBe(200);
    expect(Object.fromEntries((await waiting)!)).toEqual({ code: "k", state: "mine" });
    await server.close();
  });

  it("a reply with a redirect sends the browser on (302) instead of a page", async () => {
    const server = await startCallbackServer();
    const waiting = server.wait(10_000, () => ({ ok: false, message: "on the waitlist", redirect: "http://app.test/waitlist?email=a%40b.c" }));
    const res = await fetch(`${server.redirectUri}?error=access_denied`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("http://app.test/waitlist?email=a%40b.c");
    await waiting;
    await server.close();
  });

  it("a refused answer gets a 400 page; no visit at all times out with null", async () => {
    const server = await startCallbackServer();
    const waiting = server.wait(10_000, () => ({ ok: false, message: "cancelled" }));
    const res = await fetch(`${server.redirectUri}?error=access_denied`);
    expect(res.status).toBe(400);
    expect((await waiting)!.get("error")).toBe("access_denied");
    await server.close();

    const idle = await startCallbackServer();
    expect(await idle.wait(20, () => ({ ok: true, message: "" }))).toBeNull();
    await idle.close();
  });

  it("opens the browser with $BROWSER, open, the Windows URL handler or xdg-open", () => {
    const url = 'http://a/x?b=1&c=2|(d)<e>^%41!"';
    expect(browserCommand("linux", url, { BROWSER: "firefox" })).toEqual({ command: "firefox", args: [url] });
    expect(browserCommand("darwin", url, {})).toEqual({ command: "open", args: [url] });
    // An absolute program, no shell, the URL untouched.
    expect(browserCommand("win32", url, {})).toEqual({ command: "C:\\Windows\\System32\\rundll32.exe", args: ["url.dll,FileProtocolHandler", url] });
    expect(browserCommand("win32", url, { SystemRoot: "D:\\Win" }).command).toBe("D:\\Win\\System32\\rundll32.exe");
    expect(browserCommand("win32", url, { SystemRoot: "Win" }).command).toBe("C:\\Windows\\System32\\rundll32.exe");
    expect(browserCommand("linux", url, {})).toEqual({ command: "xdg-open", args: [url] });
  });

  it("turns away a request it cannot read, or one its reply fails on, with a 400; the wait goes on", async () => {
    const server = await startCallbackServer();
    let calls = 0;
    const waiting = server.wait(10_000, (q) => {
      calls++;
      if (q.get("boom")) throw new Error("boom");
      return { ok: true, message: "done" };
    });
    const { port } = new URL(server.redirectUri);
    const status = await new Promise<string>((resolve) => {
      const c = connect(Number(port), "127.0.0.1", () => c.write("GET http://[x/callback HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"));
      let got = "";
      c.on("data", (d) => (got += String(d)));
      c.on("close", () => resolve(got.split("\r\n")[0]!));
    });
    expect(status).toBe("HTTP/1.1 400 Bad Request");
    expect((await fetch(`${server.redirectUri}?boom=1`)).status).toBe(400);
    expect((await fetch(`${server.redirectUri}?code=k`)).status).toBe(200);
    expect((await waiting)!.get("code")).toBe("k");
    expect(calls).toBe(2);
    await server.close();
  });

  it("resolves true once the opener starts (detached, unref'd), false when it cannot", async () => {
    const child = (event: "spawn" | "error") => {
      const c = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => c.emit(event, new Error("ENOENT")));
      return c;
    };
    const spawned: unknown[][] = [];
    const ok = await openBrowser("http://a", "darwin", {}, ((...args: unknown[]) => {
      spawned.push(args);
      return child("spawn");
    }) as never);
    expect(ok).toBe(true);
    expect(spawned[0]).toEqual(["open", ["http://a"], { stdio: "ignore", detached: true }]);
    expect(await openBrowser("http://a", "linux", {}, (() => child("error")) as never)).toBe(false);
  });
});
