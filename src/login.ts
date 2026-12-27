/**
 * `pluswithai login` and `pluswithai logout`. Login: discover the server,
 * register the CLI (or reuse the client it registered before), wait on a
 * one-shot loopback listener while the person approves in the browser,
 * check state and issuer, exchange the code with the PKCE verifier, and save
 * the tokens 0600. Logout: revoke when the server can, delete the file.
 */
import { apiKeyAuth, Client } from "./client.js";
import { plain } from "./terminal.js";
import type { CredentialStore, Credentials } from "./credentials.js";
import {
  authorizeAccepted,
  authorizeUrl,
  discover,
  exchangeCode,
  LOOPBACK_REDIRECT,
  pkcePair,
  randomState,
  registerClient,
  revokeToken,
} from "./oauth.js";

export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** The browser's visit to the loopback listener, and the page it gets back. */
export interface CallbackServer {
  /** http://127.0.0.1:<port>/callback */
  readonly redirectUri: string;
  /** The query of the first visit to the callback path; null after timeoutMs. */
  wait(timeoutMs: number, reply: (query: URLSearchParams) => CallbackReply): Promise<URLSearchParams | null>;
  close(): Promise<void>;
}

/** The page the browser gets from the listener, or `redirect`: send it on to that page instead. */
export interface CallbackReply {
  ok: boolean;
  message: string;
  redirect?: string;
  /** False: this visit is not the login's answer (another state): the page is shown and the wait goes on. */
  settle?: boolean;
}

export interface LoginDeps {
  fetch: typeof fetch;
  now(): number;
  log(text: string): void;
  /** Shows `label` while the browser is waited for (a spinner); returns what ends it. Absent: the label is logged. */
  waiting?(label: string): () => void;
  /** Opens the URL in the default browser; false when it could not. */
  openBrowser(url: string): Promise<boolean>;
  callbackServer(): Promise<CallbackServer>;
  store: CredentialStore;
  random?: (n: number) => Uint8Array;
  /** Waits out a token endpoint's 429 (Retry-After); real time when absent. */
  sleep?(ms: number): Promise<void>;
}

/** A login that did not finish; exitCode: 1 refused, 4 timed out. */
export class LoginError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = "LoginError";
  }
}

type Verdict = { code: string } | { error: LoginError; next?: string };

/** Why the server turned a sign-in away (its `pwai_reason`), in the CLI's words. */
export const TURNED_AWAY: Record<string, string> = {
  waitlist: "Your account is on the waitlist; we will email you when it opens.",
  trial_full: "The open trial is full for today. Try again tomorrow.",
  dev_only: "This server only admits invited addresses.",
};

/** An http(s) URL, or undefined. */
function webPage(raw: string | null): string | undefined {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the browser brought back: a code for this very login, or why not.
 * Only an answer that matches this login's state and the server's issuer may
 * send the browser on (`next`: the server's `error_uri`, e.g. the waitlist page).
 */
export function callbackVerdict(q: URLSearchParams, state: string, issuer: string): Verdict {
  const again = 'Run "pluswithai login" again.';
  if (q.get("state") !== state) return { error: new LoginError(`The browser's answer does not belong to this login. ${again}`, 1) };
  const iss = q.get("iss");
  if (iss !== null && iss !== issuer) return { error: new LoginError(`The answer came from ${plain(iss)}, not ${plain(issuer)}. ${again}`, 1) };
  const error = q.get("error");
  const next = webPage(q.get("error_uri"));
  const reason = q.get("pwai_reason");
  const turnedAway = reason !== null && Object.hasOwn(TURNED_AWAY, reason) ? TURNED_AWAY[reason] : undefined;
  if (error === "access_denied" && turnedAway) return { error: new LoginError(turnedAway, 1), next };
  if (error === "access_denied") return { error: new LoginError("Login cancelled in the browser.", 1), next };
  if (error !== null) return { error: new LoginError(`Login failed: ${plain(q.get("error_description") || error).replace(/\.$/, "")}. ${again}`, 1), next };
  const code = q.get("code");
  if (!code) return { error: new LoginError(`The browser came back without a code. ${again}`, 1) };
  return { code };
}

export async function login(deps: LoginDeps, opts: { apiUrl: string; browser: boolean; timeoutMs: number }): Promise<Credentials> {
  const meta = await discover(deps.fetch, opts.apiUrl);
  const server = await deps.callbackServer();
  try {
    const previous = await deps.store.read();
    const { verifier, challenge } = pkcePair(deps.random);
    const state = randomState(deps.random);
    const urlFor = (clientId: string) => authorizeUrl(meta, { clientId, redirectUri: server.redirectUri, challenge, state });
    // Reuse the client this machine registered, if the server still knows it and takes this port; else register.
    let clientId = previous?.apiUrl === opts.apiUrl ? previous.clientId : null;
    if (!clientId || !(await authorizeAccepted(deps.fetch, urlFor(clientId)))) {
      // The exact port too, for servers that match redirect URIs exactly.
      clientId = await registerClient(deps.fetch, meta, [LOOPBACK_REDIRECT, server.redirectUri]);
    }
    const url = urlFor(clientId);
    deps.log(`Open this page to log in:\n\n  ${url}\n`);
    if (opts.browser && !(await deps.openBrowser(url))) deps.log("Could not open a browser: open the page above yourself.");
    const waitingFor = `Waiting for you to approve in the browser (up to ${Math.round(opts.timeoutMs / 60_000)} minutes)…`;
    const stopWaiting = deps.waiting ? deps.waiting(waitingFor) : (deps.log(waitingFor), () => {});
    const query = await server
      .wait(opts.timeoutMs, (q) => {
        // Any page or app on this computer can open the callback: only the answer to this login ends the wait.
        if (q.get("state") !== state) return { ok: false, message: "This page does not belong to the login in progress. You can close this tab.", settle: false };
        const v = callbackVerdict(q, state, meta.issuer);
        if ("code" in v) return { ok: true, message: "You are logged in to the Pluswithai CLI. You can close this tab." };
        return { ok: false, message: `${v.error.message} You can close this tab.`, ...(v.next ? { redirect: v.next } : {}) };
      })
      .finally(stopWaiting);
    if (!query) throw new LoginError('Timed out waiting for the browser. Run "pluswithai login" again.', 4);
    const verdict = callbackVerdict(query, state, meta.issuer);
    if ("error" in verdict) throw verdict.error;

    const tokens = await exchangeCode(deps.fetch, meta.token_endpoint, { clientId, code: verdict.code, verifier, redirectUri: server.redirectUri }, deps.sleep);
    const me = await new Client({ apiUrl: opts.apiUrl, auth: apiKeyAuth(tokens.access_token), fetch: deps.fetch }).me();
    const now = deps.now();
    const credentials: Credentials = {
      version: 1,
      apiUrl: opts.apiUrl,
      clientId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: now + tokens.expires_in * 1000,
      scope: tokens.scope,
      tokenEndpoint: meta.token_endpoint,
      revocationEndpoint: meta.revocation_endpoint ?? null,
      account: { userId: me.userId, email: me.email },
      savedAt: now,
      // The same computer keeps its device id across logins to the same API.
      ...(previous?.apiUrl === opts.apiUrl && previous.machineId ? { machineId: previous.machineId } : {}),
    };
    await deps.store.write(credentials);
    // The login this one replaces is ended on the server too (best effort). Not when the client is the same: a
    // server may end every token of a client at once, the new ones with it.
    if (previous?.apiUrl === opts.apiUrl && previous.revocationEndpoint && previous.clientId !== clientId) {
      await revokeToken(deps.fetch, previous.revocationEndpoint, previous.clientId, previous.refreshToken, "refresh_token");
    }
    return credentials;
  } finally {
    await server.close();
  }
}

export interface LogoutResult {
  /** The login that was removed, null when there was none. */
  removed: Credentials | null;
  /**
   * "revoked": the server confirmed it ended the login (RFC 7009). "failed": it
   * has a revocation endpoint, but the request failed (offline, an error).
   * "unsupported": it has none. The file is deleted in every case.
   */
  revocation: "revoked" | "failed" | "unsupported";
}

export async function logout(deps: { fetch: typeof fetch; store: CredentialStore }): Promise<LogoutResult> {
  const creds = await deps.store.read();
  if (!creds) {
    // A file that is not a login we can read is still removed.
    await deps.store.remove();
    return { removed: null, revocation: "unsupported" };
  }
  let revocation: LogoutResult["revocation"] = "unsupported";
  if (creds.revocationEndpoint) {
    // Revoking the refresh token ends the login; the access token goes too, for servers that keep them apart.
    const refresh = await revokeToken(deps.fetch, creds.revocationEndpoint, creds.clientId, creds.refreshToken, "refresh_token");
    const access = await revokeToken(deps.fetch, creds.revocationEndpoint, creds.clientId, creds.accessToken, "access_token");
    revocation = refresh && access ? "revoked" : "failed";
  }
  // Deleted whatever the server said: offline, the person still wants this computer logged out.
  await deps.store.remove();
  return { removed: creds, revocation };
}
