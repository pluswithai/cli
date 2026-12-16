/**
 * One relayed call: a request the server sent, performed against the local
 * host, and its answer. Also the line the terminal shows for it.
 */
import { parse as parseYaml } from "yaml";
import { fit, oneLine } from "../terminal.js";
import { MAX_BODY_BYTES } from "./protocol.js";

/** The local call's time when the server names none; and the bounds of what it may name. */
export const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15 * 60_000;

export const callTimeout = (timeoutMs: number | undefined): number =>
  timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(timeoutMs)));

/** Paths only this CLI may call on its host: the device list, the health check and the answers about iOS builds. */
const LOCAL_ONLY = /^\/(devices|health|approvals)(\/|$)/i;

export interface HostTarget {
  /** The URL to call on the host. */
  url: string;
  /** The path without the query, for timeouts and logs. */
  pathname: string;
}

/**
 * Where a relayed path goes on the host, or a refusal. Only paths on the
 * host itself; never the device list, the health check or the approvals, in any spelling.
 */
export function hostTarget(base: string, path: string): HostTarget | { refused: string } {
  const notOnHost = { refused: "The path is not a path on the host." };
  // A URL parser drops tabs and newlines, so "/\t/elsewhere" would read as "//elsewhere": control characters and
  // backslashes are refused before parsing, and whatever is parsed must still be on the host's origin.
  // eslint-disable-next-line no-control-regex
  if (!path.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(path)) return notOnHost;
  let url: URL;
  let origin: string;
  try {
    url = new URL(path, base);
    origin = new URL(base).origin;
  } catch {
    return notOnHost;
  }
  if (url.origin !== origin) return notOnHost;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return notOnHost;
  }
  if (LOCAL_ONLY.test(decoded) || LOCAL_ONLY.test(url.pathname)) return { refused: "This path is not relayed." };
  return { url: url.href, pathname: url.pathname };
}

/** Headers that belong to one connection, or carry a credential the server must not set. */
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "authorization", "cookie", "x-pwai-host-key", "x-pwai-local-key", "x-pwai-label"]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"]);

const pick = (headers: Record<string, string>, drop: Set<string>) => Object.fromEntries(Object.entries(headers).filter(([k]) => !drop.has(k.toLowerCase())));

export const requestHeaders = (headers: Record<string, string>, hostKey: string): Record<string, string> => ({ ...pick(headers, DROP_REQUEST), "x-pwai-host-key": hostKey });

export interface RelayAnswer {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** No answer from the host: the server is told with an error frame. */
export interface RelayFailure {
  error: string;
}

const refusal = (message: string): RelayAnswer => ({
  status: 403,
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode(JSON.stringify({ error: message })),
});

export interface RelayCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
  timeoutMs?: number;
}

export interface RelayDeps {
  fetch: typeof fetch;
  base: string;
  hostKey: string;
  /** The server gave up on the call, or the CLI is closing. */
  signal: AbortSignal;
}

async function readCapped(res: Response): Promise<Uint8Array | null> {
  if (!res.body) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** Aborts when either one does. */
export const eitherSignal = (a: AbortSignal, b: AbortSignal): AbortSignal => AbortSignal.any([a, b]);

/** Performs one call on the local host. Never throws: an answer, or why there is none. */
export async function relayCall(call: RelayCall, deps: RelayDeps): Promise<RelayAnswer | RelayFailure> {
  const target = hostTarget(deps.base, call.path);
  if ("refused" in target) return refusal(target.refused);
  const timeoutMs = callTimeout(call.timeoutMs);
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await deps.fetch(target.url, {
      method: call.method,
      headers: requestHeaders(call.headers, deps.hostKey),
      ...(call.body && call.body.byteLength ? { body: call.body as Uint8Array<ArrayBuffer> } : {}),
      signal: eitherSignal(deps.signal, timeout),
      redirect: "manual",
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const body = await readCapped(res);
    if (res.body && body === null) return { error: `The local host answered with more than ${MAX_BODY_BYTES / 1024 / 1024} MiB.` };
    return { status: res.status, headers: pick(headers, DROP_RESPONSE), body: body && body.byteLength ? body : null };
  } catch (err) {
    if (timeout.aborted) return { error: `The local host did not answer in ${timeoutMs / 1000} s.` };
    if (deps.signal.aborted) return { error: "The call was cancelled." };
    return { error: `The local host did not answer: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Step keys whose values are typed into the device: never printed. */
const MASKED = new Set(["inputText", "inputRandomText", "inputRandomEmail", "inputRandomPersonName", "setClipboard"]);
export const MASK = "•••";

/** A selector or value in a few words: `"Login"` for text, `#go` for an id, the value itself otherwise. */
function target(value: unknown): string {
  if (typeof value === "string") return `"${value.slice(0, 50)}"`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const v = value as Record<string, unknown>;
  if (typeof v.text === "string") return `"${v.text.slice(0, 50)}"`;
  if (typeof v.id === "string") return `#${v.id.slice(0, 50)}`;
  if (typeof v.point === "string") return `at ${v.point}`;
  if (typeof v.direction === "string") return v.direction.toLowerCase();
  return "";
}

const STEP_VERBS: Record<string, string> = {
  tapOn: "tap",
  doubleTapOn: "double tap",
  longPressOn: "long press",
  assertVisible: "check",
  assertNotVisible: "check not",
  scrollUntilVisible: "scroll to",
  launchApp: "open the app",
  stopApp: "close the app",
  hideKeyboard: "hide the keyboard",
  pressKey: "press",
  eraseText: "erase text",
  takeScreenshot: "screenshot",
  waitForAnimationToEnd: "wait",
};

/** A step's verb in words; an unknown step (even one named like an Object property) as it is. */
const verbOf = (name: string): string => (Object.hasOwn(STEP_VERBS, name) ? STEP_VERBS[name]! : name);

function stepWords(step: unknown): string | null {
  if (typeof step === "string") return verbOf(step).slice(0, 60);
  if (!step || typeof step !== "object" || Array.isArray(step)) return null;
  const entry = Object.entries(step as Record<string, unknown>)[0];
  if (!entry) return null;
  const [name, value] = entry;
  if (MASKED.has(name)) return `type ${MASK}`;
  const verb = verbOf(name);
  if (name === "launchApp" || name === "stopApp" || name === "takeScreenshot") return verb;
  const what = target(value);
  return `${verb}${what ? ` ${what}` : ""}`;
}

/** The steps of an /act body ({ steps: YAML or JSON text, or a list }) in words: the first one, and how many more. */
function actWords(body: Uint8Array): string | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { steps?: unknown };
    const steps = typeof parsed.steps === "string" ? (parseYaml(parsed.steps) as unknown) : parsed.steps;
    const list = Array.isArray(steps) ? steps : steps && typeof steps === "object" ? [steps] : [];
    const first = list.length ? stepWords(list[0]) : null;
    if (!first) return null;
    return list.length > 1 ? `${first} (+${list.length - 1} steps)` : first;
  } catch {
    return null;
  }
}

/** What each host call does, in words; null for the calls that only poll (state, live frames, file reads). */
const CALL_WORDS: Array<[method: string, path: RegExp, words: string | null]> = [
  ["POST", /^\/s\/[^/]+\/device\/start$/, "starts the device"],
  ["POST", /^\/s\/[^/]+\/device\/stop$/, "stops the device"],
  ["POST", /^\/s\/[^/]+\/app\/start$/, "opens the app"],
  ["GET", /^\/s\/[^/]+\/inspect$/, "reads the screen"],
  ["GET", /^\/s\/[^/]+\/screenshot$/, "takes a screenshot"],
  ["GET", /^\/s\/[^/]+\/logs$/, "reads the app log"],
  ["POST", /^\/s\/[^/]+\/record\/begin$/, "starts recording"],
  ["POST", /^\/s\/[^/]+\/record\/clip$/, "saves a clip"],
  ["POST", /^\/s\/[^/]+\/test$/, "replays the steps"],
  ["POST", /^\/s\/[^/]+\/flow\/undo$/, "undoes the last step"],
  ["POST", /^\/runs$/, "runs a saved test"],
  ["PUT", /^\/builds\/[^/]+$/, "receives the app build"],
  ["GET", /^\/s\/[^/]+\/(state|frame|flow|network)$/, null],
  ["HEAD", /^\/builds\/[^/]+$/, null],
  ["GET", /^\/runs\/.+$/, null],
  ["DELETE", /^\/runs\/[^/]+$/, null],
  ["POST", /^\/s\/[^/]+\/network\/begin$/, null],
];

/** Header the server sets to say who sends a call ("agent2", "chat", "run"); shown in the terminal, not forwarded. */
export const LABEL_HEADER = "x-pwai-label";

export interface OrderCall {
  method: string;
  path: string;
  /** Who asked: "agent2", "chat", "run", "app". */
  label?: string;
  /** The device the call's session drives. */
  device?: string;
  body: Uint8Array | null;
  /** The host's status, or null when it did not answer. */
  status: number | null;
}

/**
 * One call in words for the terminal, `12:00:01  agent2 · iPhone 17 · tap "Login"`, typed text masked.
 * Null for a call that only polls and answered: a failed one is always shown.
 */
export function orderLine(call: OrderCall, at: Date): string | null {
  const o = orderParts(call, at);
  return o && orderText(o);
}

export const orderText = (o: OrderParts): string => `${o.stamp}  ${o.who ? `${o.who} · ` : ""}${o.words}${o.failed ? `  ${o.failed}` : ""}`;

/** An order's line in its parts, for a view that paints them (devices/view.ts). */
export interface OrderParts {
  /** "12:00:01". */
  stamp: string;
  /** "agent2 · iPhone 17", or "" when the server named nobody. */
  who: string;
  words: string;
  /** "(409)", "(no answer)", or "" when the host answered well. */
  failed: string;
  /** A saved test's run that the host took (POST /runs, answered well). */
  run: boolean;
}

/** The longest `who` or `words` an order's line shows. */
export const ORDER_TEXT_MAX = 80;

/** Text from the server or the host on one row, cut to ORDER_TEXT_MAX. */
const shown = (text: string): string => fit(oneLine(text), ORDER_TEXT_MAX);

export function orderParts(call: OrderCall, at: Date): OrderParts | null {
  // The time on this computer's clock: the person reads it next to their own.
  const stamp = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  const method = call.method.toUpperCase();
  const pathname = call.path.split("?")[0]!;
  const known = CALL_WORDS.find(([m, re]) => m === method && re.test(pathname));
  const failed = call.status === null ? "(no answer)" : call.status >= 400 ? `(${call.status})` : "";
  if (known && known[2] === null && !failed) return null;
  const isAct = method === "POST" && /^\/s\/[^/]+\/act$/.test(pathname);
  const words = (isAct && call.body ? actWords(call.body) : null) ?? (isAct ? "acts" : known?.[2] ?? `${method} ${pathname}`);
  const who = [call.label, call.device].filter(Boolean).join(" · ");
  return { stamp, who: shown(who), words: shown(words), failed, run: method === "POST" && pathname === "/runs" && !failed };
}
