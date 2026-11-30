/**
 * `pluswithai hunt`: start a bug hunt, wait for the account's pool when asked,
 * follow it and end with its verdict. Time,
 * sleeping and Ctrl+C are injected so the loop runs instantly under test;
 * what it prints is the view's business (hunt-view.ts).
 */
import { ApiError, type HuntEvent, type HuntPool, type HuntSnapshot, type HuntStart, type HuntStartBody } from "./client.js";

export const HUNT_EXIT = { done: 0, failed: 1, busy: 2, api: 3, timeout: 4 } as const;
/** How long to wait between two tries when the pool is busy and the API names no delay. */
export const DEFAULT_POOL_RETRY_SECONDS = 30;
export const MAX_POOL_RETRY_SECONDS = 60;
/** Polls of a running hunt that may fail in a row before the CLI gives up. */
export const MAX_POLL_FAILURES = 5;
/** Starts that may fail on a network error or a 5xx before the CLI gives up. */
export const MAX_START_RETRIES = 3;

export interface HuntClient {
  createProject(name: string, url: string): Promise<void>;
  startHunt(project: string, body: HuntStartBody): Promise<HuntStart>;
  hunt(project: string, sessionId: string, since: number): Promise<HuntSnapshot>;
}

/** What the person sees; json and text views implement it (hunt-view.ts). */
export interface HuntView {
  projectCreated(project: string): void;
  started(start: HuntStart): void;
  /** The pool is busy and the CLI waits (--wait). */
  waiting(message: string, retryInSeconds: number): void;
  /** Every poll: the latest snapshot and the events it brought. */
  update(snapshot: HuntSnapshot, events: HuntEvent[]): void;
  /** Between polls, for the spinner and the elapsed time. */
  tick(): void;
  /** The hunt ended (done, error or stopped). */
  finished(snapshot: HuntSnapshot): void;
  /** --detach, or Ctrl+C while following: the hunt keeps running. */
  detached(sessionId: string, interrupted: boolean): void;
  /** Any message that is not part of the hunt itself (a retry, a refusal). */
  notice(message: string): void;
}

export interface HuntDeps {
  client: HuntClient;
  view: HuntView;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Registers a Ctrl+C handler; returns the function that removes it. */
  onInterrupt(handler: () => void): () => void;
}

export type PoolPolicy = "wait" | "available" | "none";

export interface HuntOptions {
  project: string;
  /** Follow this hunt instead of starting one. */
  sessionId?: string;
  url?: string;
  agents?: number;
  context?: string;
  newProject: boolean;
  pool: PoolPolicy;
  waitTimeoutMs: number;
  follow: boolean;
  intervalMs: number;
  /** How often the view's spinner moves while waiting for the next poll. */
  tickMs: number;
}

/** --wait sends "wait" and retries on 409; --no-wait sends "none" and stops; --take-available starts with what is free. */
const POOL_BODY: Record<PoolPolicy, HuntPool> = { wait: "wait", none: "none", available: "available" };

/** The API's message without its status code ("409 The account's…" → "The account's…"). */
const plainMessage = (e: ApiError) => e.message.replace(/^\d{3} /, "");

const retrySeconds = (e: ApiError) => Math.min(Math.max(1, e.retryAfterSeconds ?? DEFAULT_POOL_RETRY_SECONDS), MAX_POOL_RETRY_SECONDS);

export async function executeHunt(deps: HuntDeps, opts: HuntOptions): Promise<number> {
  let interrupted = false;
  const stopListening = deps.onInterrupt(() => {
    interrupted = true;
  });
  try {
    let sessionId = opts.sessionId;
    if (!sessionId) {
      if (opts.newProject) {
        await deps.client.createProject(opts.project, opts.url!);
        deps.view.projectCreated(opts.project);
      }
      const started = await start(deps, opts, () => interrupted);
      if (typeof started === "number") return started;
      deps.view.started(started);
      sessionId = started.sessionId;
      if (!opts.follow) {
        deps.view.detached(sessionId, false);
        return HUNT_EXIT.done;
      }
    }
    return await follow(deps, opts, sessionId, () => interrupted);
  } finally {
    stopListening();
  }
}

/** Starts the hunt, waiting on a busy pool when the policy says so. A number is an exit code. */
async function start(deps: HuntDeps, opts: HuntOptions, interrupted: () => boolean): Promise<HuntStart | number> {
  const body: HuntStartBody = {
    url: opts.url!,
    pool: POOL_BODY[opts.pool],
    ...(opts.agents !== undefined ? { agents: opts.agents } : {}),
    ...(opts.context ? { context: opts.context } : {}),
  };
  const deadline = deps.now() + opts.waitTimeoutMs;
  let failures = 0;
  for (;;) {
    try {
      return await deps.client.startHunt(opts.project, body);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 409) {
        if (opts.pool !== "wait") {
          deps.view.notice(plainMessage(e));
          return HUNT_EXIT.busy;
        }
        const wait = retrySeconds(e);
        if (deps.now() + wait * 1000 > deadline) {
          deps.view.notice(`Gave up waiting for free agents: ${plainMessage(e)}`);
          return HUNT_EXIT.timeout;
        }
        deps.view.waiting(plainMessage(e), wait);
        await deps.sleep(wait * 1000);
        if (interrupted()) {
          deps.view.notice("Stopped waiting: no hunt was started.");
          return HUNT_EXIT.done;
        }
        continue;
      }
      if (!e.transient || ++failures > MAX_START_RETRIES) throw e;
      deps.view.notice(`${e.message} — retrying`);
      await deps.sleep(Math.min(e.retryAfterSeconds ?? 5, MAX_POOL_RETRY_SECONDS) * 1000);
    }
  }
}

/** Polls the hunt until it ends or the person presses Ctrl+C. */
async function follow(deps: HuntDeps, opts: HuntOptions, sessionId: string, interrupted: () => boolean): Promise<number> {
  let since = 0;
  let failures = 0;
  for (;;) {
    let snapshot: HuntSnapshot | null = null;
    try {
      snapshot = await deps.client.hunt(opts.project, sessionId, since);
      failures = 0;
    } catch (e) {
      if (!(e instanceof ApiError) || !e.transient || ++failures > MAX_POLL_FAILURES) throw e;
      deps.view.notice(`${e.message} — retrying`);
    }
    if (snapshot) {
      // Only events not seen yet: a repeated `since` must not print one twice.
      const fresh = snapshot.events.filter((ev) => ev.seq > since);
      deps.view.update(snapshot, fresh);
      since = Math.max(since, snapshot.seq);
      if (snapshot.status !== "running") {
        deps.view.finished(snapshot);
        // Stopped (by a person, or a harness's time limit) is an end like done; only an error fails.
        return snapshot.status === "error" ? HUNT_EXIT.failed : HUNT_EXIT.done;
      }
    }
    for (let waited = 0; waited < opts.intervalMs; waited += opts.tickMs) {
      if (interrupted()) {
        deps.view.detached(sessionId, true);
        return HUNT_EXIT.done;
      }
      deps.view.tick();
      await deps.sleep(Math.min(opts.tickMs, opts.intervalMs - waited));
    }
  }
}
