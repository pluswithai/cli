/**
 * An in-memory OAuth server shaped like Pluswithai's: discovery,
 * registration, authorize (consent auto-approved by the test), token with
 * PKCE and rotating refresh tokens, optional RFC 7009 revocation, and /me +
 * /projects for pwao_ access tokens. Synchronous, so a test's fetch can route
 * to it.
 */
import { createHash } from "node:crypto";

export const API = "https://api.test";

export interface FakeAuthOptions {
  /** Offer an RFC 7009 revocation endpoint. */
  revocation?: boolean;
  /** Match loopback redirect URIs on any port (the server's RFC 8252 behaviour). */
  anyLoopbackPort?: boolean;
  /** Access token lifetime, seconds. */
  expiresIn?: number;
  /** What /me says the account's email is. */
  email?: string;
  /** Answer this many token requests with 429 (Retry-After: 7) before serving them. */
  tokenLimited?: number;
  /** The scope the server grants; the real one grants what the CLI asks for. */
  scope?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

export function fakeAuthServer(opts: FakeAuthOptions = {}) {
  const st = {
    clients: new Map<string, string[]>(),
    codes: new Map<string, { clientId: string; redirectUri: string; challenge: string }>(),
    /** access token → client id */
    access: new Map<string, string>(),
    refresh: new Map<string, { clientId: string; rotated: boolean }>(),
    registered: [] as Array<Record<string, unknown>>,
    refreshes: 0,
    revoked: [] as Array<Record<string, string>>,
    n: 0,
    /** 429s answered so far. */
    limited: 0,
  };

  const portless = (uri: string) => {
    const u = new URL(uri);
    if (u.protocol === "http:" && u.hostname === "127.0.0.1") u.port = "";
    return u.toString();
  };
  const knows = (clientId: string, uri: string) => {
    const uris = st.clients.get(clientId) ?? [];
    return uris.includes(uri) || (!!opts.anyLoopbackPort && uris.map(portless).includes(portless(uri)));
  };

  const issue = (clientId: string) => {
    st.n++;
    const access = `pwao_access${st.n}_${"x".repeat(20)}`;
    const refresh = `pwar_refresh${st.n}_${"y".repeat(20)}`;
    st.access.set(access, clientId);
    st.refresh.set(refresh, { clientId, rotated: false });
    return json({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: opts.expiresIn ?? 3600, scope: opts.scope ?? "read run write device:connect" });
  };

  /** The browser's side: approve a consent for this authorize URL, as the user would. Returns the code. */
  const approve = (authorize: URL): string => {
    const q = authorize.searchParams;
    const code = `pwacode_${++st.n}`;
    st.codes.set(code, { clientId: q.get("client_id")!, redirectUri: q.get("redirect_uri")!, challenge: q.get("code_challenge")! });
    return code;
  };

  /** Routes one request, or undefined when it is not the auth server's (or a pwao_ read). */
  const route = (method: string, path: string, init?: RequestInit): Response | undefined => {
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    if (path === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: API,
        authorization_endpoint: `${API}/oauth/authorize`,
        token_endpoint: `${API}/oauth/token`,
        registration_endpoint: `${API}/oauth/register`,
        ...(opts.revocation ? { revocation_endpoint: `${API}/oauth/revoke` } : {}),
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (path === "/oauth/register" && method === "POST") {
      const meta = JSON.parse(String(init?.body)) as Record<string, unknown>;
      st.registered.push(meta);
      const id = `pwac_${st.registered.length}`;
      st.clients.set(id, meta.redirect_uris as string[]);
      return json({ client_id: id }, 201);
    }
    if (path === "/oauth/authorize" && method === "GET") return undefined; // needs the query: see authorize()
    if (path === "/oauth/token" && method === "POST" && (opts.tokenLimited ?? 0) > st.limited) {
      st.limited++;
      return new Response(JSON.stringify({ error: "slow_down" }), { status: 429, headers: { "Retry-After": "7" } });
    }
    if (path === "/oauth/token" && method === "POST") {
      const p = Object.fromEntries(new URLSearchParams(String(init?.body)));
      if (p.grant_type === "authorization_code") {
        const code = st.codes.get(p.code!);
        st.codes.delete(p.code!);
        if (!code || code.clientId !== p.client_id || code.redirectUri !== p.redirect_uri || s256(p.code_verifier!) !== code.challenge) {
          return json({ error: "invalid_grant", error_description: "bad code" }, 400);
        }
        return issue(p.client_id!);
      }
      st.refreshes++;
      const r = st.refresh.get(p.refresh_token!);
      if (!r || r.rotated || r.clientId !== p.client_id) return json({ error: "invalid_grant" }, 400);
      r.rotated = true;
      return issue(p.client_id!);
    }
    if (path === "/oauth/revoke" && method === "POST") {
      const p = Object.fromEntries(new URLSearchParams(String(init?.body)));
      st.revoked.push(p);
      // Like the server: a token of this client ends its whole connection (access and refresh).
      const owner = st.access.get(p.token!) ?? st.refresh.get(p.token!)?.clientId;
      if (owner === p.client_id) {
        for (const [t, c] of st.access) if (c === owner) st.access.delete(t);
        for (const [t, r] of st.refresh) if (r.clientId === owner) st.refresh.delete(t);
      }
      return new Response(null, { status: 200 });
    }
    if (auth.startsWith("Bearer pwao_")) {
      // API key wording, which a login must never show: the CLI replaces it.
      if (!st.access.has(auth.slice(7))) return json({ error: "Invalid or revoked API key" }, 401);
      if (path === "/me") return json({ userId: "u-login", email: opts.email ?? null });
      if (path === "/projects") return json({ projects: [{ name: "mine", url: "https://mine.example", createdAt: "2026-01-02T00:00:00Z" }] });
    }
    return undefined;
  };

  /** GET /oauth/authorize: 302 to the consent page when the client and redirect URI are known, else 400. */
  const authorize = (url: URL): Response => {
    const q = url.searchParams;
    if (!knows(q.get("client_id") ?? "", q.get("redirect_uri") ?? "")) return json({ error: "invalid_request" }, 400);
    return new Response(null, { status: 302, headers: { Location: "http://app.test/oauth/consent?request=x" } });
  };

  /** Expire every access token: the next use answers 401. */
  const expireAccess = () => st.access.clear();

  return { st, route, authorize, approve, expireAccess };
}
