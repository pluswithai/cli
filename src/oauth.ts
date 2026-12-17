/**
 * The OAuth 2.1 client side of `pluswithai login`: the same authorization
 * server MCP clients use. Discovery (RFC 8414), dynamic
 * registration of a public client (RFC 7591), PKCE S256 (RFC 7636), a
 * loopback redirect (RFC 8252), refresh, and revocation (RFC 7009) when the
 * server offers it. Every failure is an ApiError, safe to print.
 */
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "./client.js";
import { loopbackHost, redact } from "./config.js";
import { plain } from "./terminal.js";
import { VERSION } from "./version.js";

export const CLI_CLIENT_NAME = "Pluswithai CLI";
/** Registered without a port: the server accepts it on any loopback port (RFC 8252 §7.3). */
export const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";
/** What sharing devices needs (pluswithai device connect); a login from before it lacks it. */
export const DEVICE_SCOPE = "device:connect";
export const LOGIN_SCOPE = `read run write ${DEVICE_SCOPE}`;
const REQUEST_TIMEOUT_MS = 30_000;
/** At most this much of a server's error text is shown. */
const MAX_DETAIL = 200;

export interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
}

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}

export const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** BASE64URL(SHA-256(verifier)). */
export const pkceChallenge = (verifier: string): string => base64url(createHash("sha256").update(verifier).digest());

/** A 43-character verifier (32 random bytes) and its S256 challenge. */
export function pkcePair(random: (n: number) => Uint8Array = randomBytes): { verifier: string; challenge: string } {
  const verifier = base64url(random(32));
  return { verifier, challenge: pkceChallenge(verifier) };
}

export const randomState = (random: (n: number) => Uint8Array = randomBytes): string => base64url(random(16));

type Fetch = typeof fetch;

async function call(doFetch: Fetch, url: string, init: RequestInit): Promise<Response> {
  const host = new URL(url).host;
  try {
    return await doFetch(url, {
      // Codes and tokens travel in these bodies: a redirect never carries them on to another address.
      redirect: "error",
      ...init,
      headers: { Accept: "application/json", "User-Agent": `pluswithai-cli/${VERSION}`, ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as { name?: unknown } | null)?.name;
    const reason = name === "TimeoutError" || name === "AbortError" ? "timed out" : e instanceof Error ? e.message : String(e);
    throw new ApiError(redact(`Could not reach ${host}: ${reason}`), 0, true);
  }
}

/** The body as JSON, or an ApiError naming the OAuth error the server sent. */
async function readJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok || !body || typeof body !== "object") {
    const detail = body ? redact(plain(String(body.error_description ?? body.error ?? ""))).slice(0, MAX_DETAIL) : "";
    throw new ApiError(redact(`${res.status} ${what} failed${detail ? `: ${detail}` : ""}`), res.status, res.status === 429 || res.status >= 500);
  }
  return body as T;
}

/** At most this long is waited for a 429's Retry-After before the one retry. */
export const TOKEN_RETRY_CAP_SECONDS = 30;
const DEFAULT_RETRY_SECONDS = 5;
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryAfterSeconds(res: Response): number {
  const raw = res.headers.get("Retry-After");
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETRY_SECONDS;
}

/**
 * A token request; on a 429 it waits the server's Retry-After (capped) and
 * tries once more. Limited twice: an ApiError that says so.
 */
async function postToken(doFetch: Fetch, url: string, fields: Record<string, string>, sleep: Sleep): Promise<Response> {
  const first = await call(doFetch, url, form(fields));
  if (first.status !== 429) return first;
  await first.body?.cancel();
  await sleep(Math.min(retryAfterSeconds(first), TOKEN_RETRY_CAP_SECONDS) * 1000);
  const second = await call(doFetch, url, form(fields));
  if (second.status !== 429) return second;
  await second.body?.cancel();
  throw new ApiError(
    `429 The login server is limiting requests from this network. Try again in ${retryAfterSeconds(second)} seconds.`,
    429,
    false,
    retryAfterSeconds(second),
  );
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** An https address, or http on this computer (local development). */
function secureEndpoint(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && loopbackHost(url.hostname));
  } catch {
    return false;
  }
}

/** The authorization server's metadata, at the API's root (RFC 8414). */
export async function discover(doFetch: Fetch, apiUrl: string): Promise<ServerMetadata> {
  const res = await call(doFetch, `${apiUrl}/.well-known/oauth-authorization-server`, { method: "GET" });
  if (res.status === 404) throw new ApiError(`${apiUrl} does not offer browser login. Use PLUSWITHAI_API_KEY instead.`, 404, false);
  const meta = await readJson<ServerMetadata & { code_challenge_methods_supported?: unknown }>(res, "Reading the login settings");
  const methods = meta.code_challenge_methods_supported;
  // The browser's answer is checked against the issuer: a server that names none cannot be checked.
  if (typeof meta.issuer !== "string" || !meta.issuer) {
    throw new ApiError(`${apiUrl} gave login settings without an issuer. Use PLUSWITHAI_API_KEY instead.`, res.status, false);
  }
  if (typeof meta.authorization_endpoint !== "string" || typeof meta.token_endpoint !== "string" || !Array.isArray(methods) || !methods.includes("S256")) {
    throw new ApiError(`${apiUrl} does not offer browser login with PKCE. Use PLUSWITHAI_API_KEY instead.`, res.status, false);
  }
  // Codes, tokens and refresh tokens go to these: never in clear text, never to something that is not a web address.
  const endpoints = [meta.authorization_endpoint, meta.token_endpoint, meta.registration_endpoint, meta.revocation_endpoint];
  if (!endpoints.every((e) => e === undefined || e === null || secureEndpoint(e))) {
    throw new ApiError(`${apiUrl} gave login addresses that are not https. Use PLUSWITHAI_API_KEY instead.`, res.status, false);
  }
  return meta;
}

/** Registers this CLI as a public client; returns its client_id. */
export async function registerClient(doFetch: Fetch, meta: ServerMetadata, redirectUris: string[]): Promise<string> {
  if (!meta.registration_endpoint) throw new ApiError("The server does not let the CLI register for browser login. Use PLUSWITHAI_API_KEY instead.", 0, false);
  const res = await call(doFetch, meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: CLI_CLIENT_NAME,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const body = await readJson<{ client_id?: unknown }>(res, "Registering the CLI");
  if (typeof body.client_id !== "string") throw new ApiError(`${res.status} Registering the CLI failed: no client_id`, res.status, false);
  return body.client_id;
}

export function authorizeUrl(meta: ServerMetadata, p: { clientId: string; redirectUri: string; challenge: string; state: string }): string {
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    state: p.state,
    scope: LOGIN_SCOPE,
  }).toString();
  return url.toString();
}

/**
 * Whether the server takes this authorization request: a redirect (to the
 * consent page) means yes; a 400 means the client or its redirect URI is not
 * known there (a deleted client, or a server that wants the exact port).
 */
export async function authorizeAccepted(doFetch: Fetch, url: string): Promise<boolean> {
  const res = await call(doFetch, url, { method: "GET", redirect: "manual" });
  await res.body?.cancel();
  if (res.status >= 300 && res.status < 400) return true;
  if (res.status === 400) return false;
  throw new ApiError(`${res.status} Starting the login failed`, res.status, res.status === 429 || res.status >= 500);
}

function tokenSet(body: Partial<TokenSet>, status: number): TokenSet {
  if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") {
    throw new ApiError(`${status} The server's token answer has no tokens`, status, false);
  }
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: typeof body.expires_in === "number" ? body.expires_in : 3600,
    scope: typeof body.scope === "string" ? body.scope : LOGIN_SCOPE,
  };
}

export async function exchangeCode(
  doFetch: Fetch,
  tokenEndpoint: string,
  p: { clientId: string; code: string; verifier: string; redirectUri: string },
  sleep: Sleep = realSleep,
): Promise<TokenSet> {
  const res = await postToken(doFetch, tokenEndpoint, {
    grant_type: "authorization_code",
    code: p.code,
    code_verifier: p.verifier,
    redirect_uri: p.redirectUri,
    client_id: p.clientId,
  }, sleep);
  return tokenSet(await readJson<Partial<TokenSet>>(res, "Finishing the login"), res.status);
}

/** New tokens, or null when the login is over (refresh token expired, revoked or rotated away). */
export async function refreshTokens(
  doFetch: Fetch,
  tokenEndpoint: string,
  clientId: string,
  refreshToken: string,
  sleep: Sleep = realSleep,
): Promise<TokenSet | null> {
  const res = await postToken(doFetch, tokenEndpoint, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }, sleep);
  if (res.status === 400 || res.status === 401) {
    await res.body?.cancel();
    return null;
  }
  return tokenSet(await readJson<Partial<TokenSet>>(res, "Refreshing the login"), res.status);
}

/** RFC 7009: true when the server confirmed it (200). Never throws: logging out goes on regardless. */
export async function revokeToken(doFetch: Fetch, endpoint: string, clientId: string, token: string, hint: "refresh_token" | "access_token"): Promise<boolean> {
  try {
    const res = await call(doFetch, endpoint, form({ token, token_type_hint: hint, client_id: clientId }));
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}
