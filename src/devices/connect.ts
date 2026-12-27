/**
 * The device link: one WebSocket from this computer to the Pluswithai
 * server, kept open until Ctrl+C. Each connection starts with a single-use
 * ticket (the login token never travels on the socket), says hello, waits
 * for the server's welcome, then relays the server's requests to the local
 * host and their answers back.
 *
 * A lost connection is opened again with a growing, jittered wait (1 s up
 * to 30 s), forever. The server's refusals end it: an outdated CLI (4400),
 * a login that is gone (4401), an account not admitted (4403), or this
 * computer connected again from another terminal (4409).
 */
import { randomBytes } from "node:crypto";
import { ApiError } from "../client.js";
import { UPDATE_COMMAND, VERSION } from "../version.js";
import { oneLine } from "../terminal.js";
import {
  BodyAssembler,
  BodyError,
  bodyFields,
  chunkFrames,
  encodeFrame,
  inlineBody,
  parseChunk,
  parseServerFrame,
  PROTOCOL,
  type DeviceInfo,
  type LinkHello,
  type LinkRequest,
} from "./protocol.js";
import { eitherSignal, LABEL_HEADER, orderParts, orderText, relayCall, type OrderParts } from "./relay.js";

/** This computer's identity: random once, kept with the login. */
export const newMachineId = () => `m-${randomBytes(9).toString("hex")}`;
export const MACHINE_ID = /^[A-Za-z0-9._-]{8,64}$/;

export const CLOSE = { version: 4400, auth: 4401, notAdmitted: 4403, replaced: 4409 } as const;
export const PING_MS = 25_000;
export const PONG_TIMEOUT_MS = 60_000;
export const WELCOME_TIMEOUT_MS = 20_000;
export const DEVICE_POLL_MS = 15_000;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
const TICKET_TIMEOUT_MS = 30_000;
export const UPDATE_HINT = `Update the CLI: ${UPDATE_COMMAND}`;

export interface LinkSocket {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  onMessage(fn: (data: string | Uint8Array) => void): void;
  onClose(fn: (code: number, reason: string) => void): void;
}

/** The server refused the connection itself (an HTTP status instead of an upgrade). */
export class LinkRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LinkRefused";
  }
}

/** Why the link ended. */
export type LinkEnd =
  | { kind: "interrupted" }
  /** The server said no: nothing to retry. */
  | { kind: "refused"; message: string }
  /** Another terminal took this computer's place. */
  | { kind: "replaced"; message: string }
  /** The local host stopped on its own. */
  | { kind: "host-stopped"; message: string };

export interface LinkDeps {
  apiUrl: string;
  machineId: string;
  /** The login's access token, refreshed when needed. */
  token(): Promise<string>;
  /** After a 401: get a new token; false when that is not possible. Absent = the 401 is final. */
  renew?(): Promise<boolean>;
  /** A team account to share with (its id); absent = the login's own account. */
  account?: string;
  fetch: typeof fetch;
  /** Calls to the local host (relayCall): node:http, so a long call is not cut at 5 minutes. */
  hostFetch: typeof fetch;
  /** Opens the WebSocket; rejects when the signal aborts first. */
  openSocket(url: string, signal: AbortSignal): Promise<LinkSocket>;
  host: { base: string; key: string };
  /** Resolves with a message when the local host stops. */
  hostStopped: Promise<string>;
  hello: Omit<LinkHello, "type" | "protocol" | "devices" | "acks">;
  /** The picked devices as they are now. */
  devices(): Promise<DeviceInfo[]>;
  /** What happens on the link, as it happens (LinkEvent); linkText gives its line. */
  on(event: LinkEvent): void;
  random(): number;
  now(): Date;
  /** Ctrl+C. */
  signal: AbortSignal;
}

/** What the link tells whoever shows it (devices/view.ts). */
export type LinkEvent =
  /** The server took this computer; `again` after a lost connection. */
  | { type: "connected"; again: boolean }
  /** No connection (`ever`: there was one before); the next try comes in `seconds`. */
  | { type: "lost"; ever: boolean; trouble: string; seconds: number }
  /** A notice from the server. */
  | { type: "server"; message: string }
  /** A call the server sent was carried out; `suffix` is what went wrong, when the host did not answer. */
  | { type: "order"; order: OrderParts; suffix: string }
  /** A call worth showing is being carried out, until "idle" with the same id. */
  | { type: "busy"; id: string; who: string; words: string }
  | { type: "idle"; id: string };

/** An event's line in plain text; null for the ones that are no news on their own (busy, idle). */
export function linkText(event: LinkEvent): string | null {
  switch (event.type) {
    case "connected":
      return event.again ? "Connected again." : "Connected. Your devices are ready for tests and hunts. Press Ctrl+C to stop sharing them.";
    case "lost":
      return `${event.ever ? "Connection lost" : "Could not connect"}: ${event.trouble}. Trying again in ${event.seconds} s.`;
    case "server":
      return `Server: ${event.message}`;
    case "order":
      return `${orderText(event.order)}${event.suffix}`;
    default:
      return null;
  }
}

/** A fatal answer: the loop ends with it. */
class Fatal extends Error {}

export const backoffMs = (attempt: number, random: number): number => {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return Math.round(Math.min(BACKOFF_MAX_MS, base * (0.75 + random * 0.5)));
};

const oneLineOrNone = (text: string | undefined): string | undefined => (text === undefined ? undefined : oneLine(text));

const messageOf = async (res: Response): Promise<{ message: string | null; code: string | null }> => {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown; code?: unknown };
    const raw = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : null;
    const message = raw === null ? null : oneLine(raw);
    return { message, code: typeof body.code === "string" ? body.code : null };
  } catch {
    return { message: null, code: null };
  }
};

/** Request bodies being received at once, at most (each up to MAX_BODY_BYTES). */
export const MAX_ASSEMBLING = 4;
/** A request body that gets no chunk for this long is dropped. */
export const ASSEMBLY_IDLE_MS = 60_000;
/** Calls carried out on the local host at once, at most; more are answered busy. */
export const MAX_INFLIGHT = 32;

export const SIGNED_OUT = 'Signed out: run "pluswithai login".';
const RELOGIN = 'This login cannot connect devices. Run "pluswithai login" again.';
const NOT_ADMITTED = "Your account cannot connect its own devices yet.";

/** A single-use connect ticket for this login. Throws Fatal when retrying cannot help. */
export async function requestTicket(deps: Pick<LinkDeps, "apiUrl" | "token" | "renew" | "fetch" | "signal" | "account">): Promise<string> {
  const send = async () => {
    let token: string;
    try {
      token = await deps.token();
    } catch (e) {
      if (e instanceof ApiError && !e.transient) throw new Fatal(e.message);
      throw e;
    }
    return deps.fetch(`${deps.apiUrl}/devices/ticket`, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json", "User-Agent": `pluswithai-cli/${VERSION}` },
      body: JSON.stringify(deps.account ? { account: deps.account } : {}),
      signal: eitherSignal(deps.signal, AbortSignal.timeout(TICKET_TIMEOUT_MS)),
    });
  };
  let res = await send();
  // Like every other call (fetchWithBearer): a 401 on a token that still looked good gets one refresh, then one more try.
  if (res.status === 401 && deps.renew && (await deps.renew().catch(() => false))) {
    await res.body?.cancel();
    res = await send();
  }
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as { ticket?: unknown } | null;
    if (typeof body?.ticket === "string" && body.ticket) return body.ticket;
    throw new Error("the server sent no ticket");
  }
  const { message, code } = await messageOf(res);
  if (res.status === 401) throw new Fatal(message ?? SIGNED_OUT);
  if (res.status === 403) throw new Fatal(message ?? (code === "scope" ? RELOGIN : NOT_ADMITTED));
  // A 503 that says why (no device support on this server) will not change by retrying; a bare one may.
  if (res.status === 503 && message) throw new Fatal(message);
  if (res.status === 429 || res.status >= 500) throw new Error(`the server answered ${res.status}`);
  throw new Fatal(message ?? `The server refused to connect this computer (${res.status}).`);
}

export const connectUrl = (apiUrl: string, ticket: string, machineId: string) =>
  `${apiUrl.replace(/^http/, "ws")}/devices/connect?ticket=${encodeURIComponent(ticket)}&machineId=${encodeURIComponent(machineId)}`;

/** How one connection ended. */
interface SessionEnd {
  code: number;
  reason: string;
  welcomed: boolean;
  /** Set when the end is final. */
  end?: LinkEnd;
}

const sameDevices = (a: DeviceInfo[], b: DeviceInfo[]) => JSON.stringify(a) === JSON.stringify(b);

/** One open socket: hello, welcome, requests, pings, until it closes. */
function session(socket: LinkSocket, deps: LinkDeps, devices: DeviceInfo[], on: { devices(list: DeviceInfo[]): void; welcome(): void }): Promise<SessionEnd> {
  return new Promise<SessionEnd>((resolve) => {
    let welcomed = false;
    let done = false;
    /** When the server was last heard: a pong, or anything else. A big body holds the pong back behind it. */
    let lastHeard = Date.now();
    let shared = devices;
    const inflight = new Map<string, AbortController>();
    const assembling = new Map<string, { request: LinkRequest; assembler: BodyAssembler; timer: ReturnType<typeof setTimeout> }>();
    const drop = (id: string) => {
      clearTimeout(assembling.get(id)?.timer);
      assembling.delete(id);
    };
    const idleTimer = (id: string) =>
      setTimeout(() => {
        assembling.delete(id);
        fail(id, `no part of the request body arrived in ${ASSEMBLY_IDLE_MS / 1000} s`);
      }, ASSEMBLY_IDLE_MS);

    const finish = (result: SessionEnd, close?: { code: number; reason: string }) => {
      if (done) return;
      done = true;
      clearInterval(ping);
      clearInterval(poll);
      clearTimeout(welcomeTimer);
      deps.signal.removeEventListener("abort", onAbort);
      for (const c of inflight.values()) c.abort();
      inflight.clear();
      for (const id of [...assembling.keys()]) drop(id);
      if (close) socket.close(close.code, close.reason);
      resolve({ ...result, welcomed });
    };

    const send = (data: string | Uint8Array) => socket.send(data);

    const respond = (id: string, status: number, headers: Record<string, string>, body: Uint8Array | null) => {
      const fields = bodyFields(body, headers["content-type"]);
      send(encodeFrame({ type: "response", id, status, headers, ...fields }));
      if (fields.size && body) for (const chunk of chunkFrames(id, body)) send(chunk);
    };

    // The device each host session drives, by its name in the person's list: learnt from device/start answers.
    const sessionDevice = new Map<string, string>();
    const deviceOf = (path: string) => {
      const session = path.match(/^\/s\/([^/?]+)\//)?.[1];
      return session ? sessionDevice.get(session) : undefined;
    };
    const learnDevice = (path: string, body: Uint8Array | null) => {
      const session = path.match(/^\/s\/([^/?]+)\/device\/start/)?.[1];
      if (!session || !body) return;
      try {
        const id = (JSON.parse(new TextDecoder().decode(body)) as { instanceId?: unknown }).instanceId;
        const known = devices.find((d) => d.id === id);
        if (typeof id === "string") sessionDevice.set(session, known?.name ?? (id.length <= 24 ? id : `${id.slice(0, 8)}…`));
      } catch {
        // not JSON: the line goes without a device name
      }
    };
    const parts = (request: LinkRequest, body: Uint8Array | null, status: number | null) =>
      orderParts({ method: request.method, path: oneLine(request.path), label: oneLineOrNone(request.headers[LABEL_HEADER]), device: deviceOf(request.path), body, status }, deps.now());
    const log = (request: LinkRequest, body: Uint8Array | null, status: number | null, suffix = "") => {
      const order = parts(request, body, status);
      if (order) deps.on({ type: "order", order, suffix });
    };

    const perform = async (request: LinkRequest, body: Uint8Array | null) => {
      const controller = new AbortController();
      inflight.set(request.id, controller);
      const shown = parts(request, body, 200);
      if (shown) deps.on({ type: "busy", id: request.id, who: shown.who, words: shown.words });
      const answer = await relayCall(
        { method: request.method, path: request.path, headers: request.headers, body, ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}) },
        { fetch: deps.hostFetch, base: deps.host.base, hostKey: deps.host.key, signal: controller.signal },
      );
      if (shown) deps.on({ type: "idle", id: request.id });
      if (inflight.get(request.id) !== controller) return; // cancelled by the server, or the connection ended
      inflight.delete(request.id);
      if ("error" in answer) {
        log(request, body, null, `: ${answer.error}`);
        return fail(request.id, answer.error);
      }
      if (answer.status < 400) learnDevice(request.path, answer.body);
      log(request, body, answer.status);
      respond(request.id, answer.status, answer.headers, answer.body);
    };

    const fail = (id: string, message: string) => send(encodeFrame({ type: "error", id, message }));

    const onText = (text: string) => {
      const frame = parseServerFrame(text);
      if (!frame) return;
      switch (frame.type) {
        case "welcome":
          if (frame.protocol !== PROTOCOL) return finish({ code: CLOSE.version, reason: UPDATE_HINT, welcomed, end: { kind: "refused", message: UPDATE_HINT } }, { code: 1000, reason: "protocol" });
          welcomed = true;
          clearTimeout(welcomeTimer);
          on.welcome();
          return;
        case "pong":
          return;
        case "error":
          if (frame.id) {
            inflight.get(frame.id)?.abort();
            inflight.delete(frame.id);
            drop(frame.id);
          } else {
            deps.on({ type: "server", message: oneLine(frame.message) });
          }
          return;
        case "request": {
          if (!welcomed || inflight.has(frame.id) || assembling.has(frame.id)) return;
          if (inflight.size >= MAX_INFLIGHT) return fail(frame.id, `busy: at most ${MAX_INFLIGHT} calls at once`);
          if (frame.size) {
            // Each body waits in memory until its last chunk: a few at once, not as many as the server sends.
            if (assembling.size >= MAX_ASSEMBLING) return fail(frame.id, `at most ${MAX_ASSEMBLING} request bodies at once`);
            try {
              const assembler = new BodyAssembler(frame.size);
              assembling.set(frame.id, { request: frame, assembler, timer: idleTimer(frame.id) });
            } catch (e) {
              fail(frame.id, (e as BodyError).message);
            }
            return;
          }
          void perform(frame, inlineBody(frame));
          return;
        }
      }
    };

    const onBinary = (data: Uint8Array) => {
      const chunk = parseChunk(data);
      const pending = chunk && assembling.get(chunk.id);
      if (!chunk || !pending) return;
      try {
        const body = pending.assembler.push(chunk);
        clearTimeout(pending.timer);
        if (!body) {
          pending.timer = idleTimer(chunk.id);
          send(encodeFrame({ type: "ack", id: chunk.id, chunks: chunk.index + 1 }));
          return;
        }
        assembling.delete(chunk.id);
        void perform(pending.request, body);
      } catch (e) {
        drop(chunk.id);
        fail(chunk.id, (e as BodyError).message);
      }
    };

    const onAbort = () => finish({ code: 1000, reason: "stopped", welcomed }, { code: 1000, reason: "Stopped on this computer" });
    deps.signal.addEventListener("abort", onAbort, { once: true });

    const ping = setInterval(() => {
      if (Date.now() - lastHeard > PONG_TIMEOUT_MS) return finish({ code: 4000, reason: "no answer to pings", welcomed }, { code: 4000, reason: "no pong" });
      send(encodeFrame({ type: "ping" }));
    }, PING_MS);

    const poll = setInterval(() => {
      if (!welcomed) return;
      void deps.devices().then(
        (list) => {
          if (done || sameDevices(list, shared)) return;
          shared = list;
          on.devices(list);
          send(encodeFrame({ type: "devices", devices: list }));
        },
        () => {
          // The host is busy or gone: the next poll, or its exit, says so.
        },
      );
    }, DEVICE_POLL_MS);

    const welcomeTimer = setTimeout(() => finish({ code: 4000, reason: "no welcome from the server", welcomed }, { code: 4000, reason: "no welcome" }), WELCOME_TIMEOUT_MS);

    socket.onMessage((data) => {
      // A socket that ended (replaced, timed out) may still deliver: nothing it says counts.
      if (done) return;
      lastHeard = Date.now();
      if (typeof data === "string") onText(data);
      else onBinary(data);
    });
    socket.onClose((code, reason) => finish({ code, reason, welcomed }));
    send(encodeFrame({ type: "hello", protocol: PROTOCOL, ...deps.hello, devices: shared, acks: true }));
  });
}

/** The final end a close code means, or null when it is worth connecting again. */
export function endOfClose(code: number, reason: string): LinkEnd | null {
  switch (code) {
    case CLOSE.version:
      return { kind: "refused", message: reason || UPDATE_HINT };
    case CLOSE.auth:
      return { kind: "refused", message: reason || SIGNED_OUT };
    case CLOSE.notAdmitted:
      return { kind: "refused", message: reason || NOT_ADMITTED };
    case CLOSE.replaced:
      return { kind: "replaced", message: "This computer connected again from another terminal." };
    default:
      return null;
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Connects, and connects again, until Ctrl+C, a refusal, or the host stops. */
export async function runLink(deps: LinkDeps): Promise<LinkEnd> {
  let hostEnd: LinkEnd | null = null;
  const stopAll = new AbortController();
  const onUserAbort = () => stopAll.abort();
  deps.signal.addEventListener("abort", onUserAbort, { once: true });
  void deps.hostStopped.then((message) => {
    hostEnd = { kind: "host-stopped", message };
    stopAll.abort();
  });
  const signal = stopAll.signal;
  const linkDeps: LinkDeps = { ...deps, signal };
  const ended = (): LinkEnd | null => (deps.signal.aborted ? { kind: "interrupted" } : hostEnd);

  let devices = await deps.devices().catch(() => [] as DeviceInfo[]);
  let attempt = 0;
  let everConnected = false;
  try {
    for (;;) {
      let trouble: string;
      try {
        const ticket = await requestTicket(linkDeps);
        const socket = await deps.openSocket(connectUrl(deps.apiUrl, ticket, deps.machineId), signal);
        if (signal.aborted) {
          socket.close(1000, "Stopped on this computer");
          return ended()!;
        }
        const result = await session(socket, linkDeps, devices, {
          devices: (list) => (devices = list),
          welcome: () => deps.on({ type: "connected", again: everConnected }),
        });
        if (result.end) return result.end;
        const final = ended() ?? endOfClose(result.code, result.reason);
        if (final) return final;
        if (result.welcomed) {
          attempt = 0;
          everConnected = true;
        }
        trouble = result.reason ? `${result.reason} (${result.code})` : `closed (${result.code})`;
      } catch (e) {
        const final = ended();
        if (final) return final;
        if (e instanceof Fatal) return { kind: "refused", message: e.message };
        if (e instanceof LinkRefused && (e.status === 401 || e.status === 403 || e.status === 400 || e.status === 404)) {
          return { kind: "refused", message: e.message };
        }
        trouble = errorText(e);
      }
      const wait = backoffMs(attempt++, deps.random());
      deps.on({ type: "lost", ever: everConnected, trouble, seconds: Math.ceil(wait / 1000) });
      await sleep(wait, signal);
      const final = ended();
      if (final) return final;
    }
  } finally {
    deps.signal.removeEventListener("abort", onUserAbort);
  }
}
