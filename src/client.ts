/**
 * Client for the public Pluswithai REST API (https://pluswithai.com/docs/integrations-and-api) over
 * an injected fetch. Every failure becomes an ApiError whose message is safe
 * to print: the API key is redacted from it.
 */
import { redact } from "./config.js";
import { VERSION } from "./version.js";
import { plain } from "./terminal.js";

export type RunStatus = "queued" | "running" | "passed" | "failed" | "error";

export interface RunResult {
  id: string;
  project: string;
  testFiles: string[];
  status: RunStatus;
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Milliseconds. */
  duration: number;
  /** Unix ms, when the run was requested. */
  timestamp: number;
  scheduled: boolean;
  timedOut?: boolean;
  environment?: string;
  baseUrl?: string;
}

/** Where a run goes instead of the project URL: a named environment or a preview deploy. */
export interface RunTarget {
  environment?: string;
  baseUrl?: string;
}

export interface Project {
  name: string;
  displayName?: string;
  url: string;
  createdAt: string;
}

/** A project's files as the API exports them (base64), for a local run. */
export interface ExportedFiles {
  headOid: string | null;
  files: Array<{ path: string; base64: string; size: number }>;
}

export interface Me {
  userId: string;
  email: string | null;
}

/** Bug hunts over the API. */
export type HuntPool = "wait" | "available" | "none";
export type HuntStatus = "running" | "done" | "error" | "stopped";
export type Severity = "high" | "medium" | "low";

export interface HuntAgents {
  requested: number;
  granted: number;
  pool?: number;
  inUse?: number;
}

export interface HuntStart {
  sessionId: string;
  jobId: string;
  status: string;
  agents: HuntAgents;
  /** A public, signed page with the team's live browsers; absent from older APIs. */
  watchUrl?: string | null;
}

export interface HuntStartBody {
  url: string;
  agents?: number;
  context?: string;
  pool: HuntPool;
}

export interface HuntTeamMember {
  agent: string;
  area: string | null;
  status: "hunting" | "done" | "waiting" | "error";
  /** The verified bugs of the area the agent is on (of the agent, when it has none), and the worst of them. */
  bugs: number;
  severity?: Severity | null;
}

/**
 * A verified bug: reproduced and confirmed a defect. The API lists no other findings, and says nothing
 * of the area or the agent that found it: they are how the hunt was split, not part of the bug.
 */
export interface HuntBug {
  /** Opaque id. */
  id: string;
  title: string;
  severity: Severity;
  videoUrl: string | null;
  steps?: string[];
  expected?: string;
  actual?: string;
}

export interface HuntEvent {
  seq: number;
  at: number;
  /** "bug": a bug was verified. */
  type: "hunt-started" | "area-started" | "area-finished" | "bug" | "hunt-finished";
  agent?: string;
  area?: string;
  bugs?: number;
  bugId?: string;
  severity?: Severity;
  title?: string;
  status?: HuntStatus;
}

export interface HuntSnapshot {
  sessionId: string;
  status: HuntStatus;
  startedAt: number;
  endedAt: number | null;
  site: string;
  agents: { requested: number; granted: number };
  team: HuntTeamMember[];
  areas: { total: number; done: number; left: number };
  creditsUsed: number;
  bugs: HuntBug[];
  seq: number;
  events: HuntEvent[];
  summary: { text: string; notCovered?: string[] } | null;
  /** Valid while the hunt runs, renewed on each poll. */
  watchUrl?: string | null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got an answer. */
    readonly status: number,
    /** Worth retrying: network failures, 429 and 5xx. */
    readonly transient: boolean,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_TEXT = 200;

/** Where a request's bearer comes from: an API key, or the login `pluswithai login` stored. */
export interface BearerSource {
  /** The bearer for the next request. Throws an ApiError when there is none to give. */
  token(): Promise<string>;
  /** After a 401: get a new token. False when that is not possible (log in again). */
  renew?(): Promise<boolean>;
  /** What a 401 that survived renew() means for this source, shown instead of the server's text. */
  readonly unauthorized?: string;
}

export const apiKeyAuth = (apiKey: string): BearerSource => ({ token: async () => apiKey });

/**
 * One request with the source's bearer; on a 401 the source may renew it once, and the request is sent again.
 * Each send gets `timeoutMs` of its own (reading the answer included): a renew never eats into the retry's time.
 */
export async function fetchWithBearer(
  doFetch: typeof fetch,
  auth: BearerSource,
  url: string,
  init: RequestInit & { headers: Record<string, string> },
  timeoutMs: number,
): Promise<Response> {
  // The API never redirects: a redirect is refused, so the bearer is never sent on to another address (some fetch
  // may keep it on a cross-origin redirect).
  const send = async () => {
    const token = await auth.token();
    return doFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs), headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  };
  const res = await send();
  if (res.status !== 401 || !auth.renew || !(await auth.renew())) return res;
  await res.body?.cancel();
  return send();
}

export interface ClientOptions {
  apiUrl: string;
  auth: BearerSource;
  fetch: typeof fetch;
}

export class Client {
  constructor(private readonly opts: ClientOptions) {}

  me(): Promise<Me> {
    return this.request<Me>("GET", "/me");
  }

  async projects(): Promise<Project[]> {
    return (await this.request<{ projects: Project[] }>("GET", "/projects")).projects;
  }

  /** The files HEAD tracks, portable (no server paths, no secrets). Pro: 402 otherwise. */
  exportFiles(project: string): Promise<ExportedFiles> {
    // Files keep every byte: they are written to disk, never printed.
    return this.request<ExportedFiles>("GET", `/projects/${encodeURIComponent(project)}/export`, undefined, { raw: true });
  }

  async testFiles(project: string): Promise<string[]> {
    return (await this.request<{ files: string[] }>("GET", `/projects/${encodeURIComponent(project)}/test-files`)).files;
  }

  async runs(project: string, limit: number): Promise<RunResult[]> {
    return (await this.request<{ runs: RunResult[] }>("GET", `/projects/${encodeURIComponent(project)}/runs?limit=${limit}`)).runs;
  }

  async run(project: string, id: string): Promise<RunResult> {
    const path = `/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(id)}`;
    return (await this.request<{ run: RunResult }>("GET", path)).run;
  }

  async startRun(project: string, tests: string[], region?: string, target: RunTarget = {}): Promise<RunResult[]> {
    const body = {
      tests,
      ...(region ? { region } : {}),
      ...(target.environment ? { environment: target.environment } : {}),
      ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
    };
    return (await this.request<{ results: RunResult[] }>("POST", `/projects/${encodeURIComponent(project)}/run-tests`, body)).results;
  }

  /** Creates a project. */
  async createProject(name: string, url: string): Promise<void> {
    await this.request<unknown>("POST", "/projects", { name, url });
  }

  startHunt(project: string, body: HuntStartBody): Promise<HuntStart> {
    return this.request<HuntStart>("POST", `/projects/${encodeURIComponent(project)}/agent/hunt`, body);
  }

  hunt(project: string, sessionId: string, since: number): Promise<HuntSnapshot> {
    const path = `/projects/${encodeURIComponent(project)}/agent/hunt/${encodeURIComponent(sessionId)}?since=${since}`;
    return this.request<HuntSnapshot>("GET", path);
  }

  /** Stops the lead and every agent of the hunt. */
  stopHunt(project: string, sessionId: string): Promise<{ sessionId: string; status: string }> {
    const path = `/projects/${encodeURIComponent(project)}/agent/hunt/${encodeURIComponent(sessionId)}/stop`;
    return this.request<{ sessionId: string; status: string }>("POST", path, {});
  }

  /** `raw`: the answer as sent; otherwise every string in it is `plain` (printed in a terminal). */
  private async request<T>(method: string, path: string, body?: unknown, { raw = false }: { raw?: boolean } = {}): Promise<T> {
    const host = new URL(this.opts.apiUrl).host;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `pluswithai-cli/${VERSION}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    // Unbound on purpose: some fetch implementations reject a foreign `this`.
    const doFetch = this.opts.fetch;
    let res: Response;
    try {
      res = await fetchWithBearer(doFetch, this.opts.auth, `${this.opts.apiUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }, REQUEST_TIMEOUT_MS);
    } catch (e) {
      // The login could not give a token (expired, or its refresh failed): already a clean message.
      if (e instanceof ApiError) throw e;
      const name = (e as { name?: unknown } | null)?.name;
      const reason = name === "TimeoutError" || name === "AbortError" ? "timed out" : e instanceof Error ? e.message : String(e);
      throw new ApiError(this.clean(`Could not reach ${host}: ${reason}`), 0, true);
    }

    const text = await res.text();
    if (!res.ok) {
      let message = "";
      let retryAfter: number | undefined;
      try {
        const parsed = JSON.parse(text) as { error?: unknown; retryAfterSeconds?: unknown };
        if (typeof parsed.error === "string") message = parsed.error;
        if (typeof parsed.retryAfterSeconds === "number") retryAfter = parsed.retryAfterSeconds;
      } catch {
        message = text.trim();
      }
      if (retryAfter === undefined) {
        const header = Number(res.headers.get("Retry-After"));
        if (Number.isFinite(header) && header > 0) retryAfter = header;
      }
      message = (message || res.statusText || "Request failed").slice(0, MAX_ERROR_TEXT);
      // A login is not an API key: never let a server's key wording reach someone who logged in.
      if (res.status === 401 && this.opts.auth.unauthorized) message = this.opts.auth.unauthorized;
      const transient = res.status === 429 || res.status >= 500;
      throw new ApiError(this.clean(`${res.status} ${message}`), res.status, transient, retryAfter);
    }
    try {
      return (raw ? JSON.parse(text) : JSON.parse(text, (_key, value: unknown) => (typeof value === "string" ? plain(value) : value))) as T;
    } catch {
      throw new ApiError(`${res.status} Unexpected response from the API`, res.status, false);
    }
  }

  private clean(message: string): string {
    return redact(plain(message));
  }
}
