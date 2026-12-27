// Generated from the Pluswithai mobile host: do not edit by hand.
// The personal-host guard: what the mobile host
// refuses when it runs on the person's own computer (MY_DEVICES=1). Pure
// functions: every rejection here is unit-tested.
//
// The threat model: the server may be compromised, the agent may be tricked.
// This file is the last wall around the person's machine.

import { timingSafeEqual } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The host runs as the person's own when the CLI says so. */
export const personalHost = (env) => env.MY_DEVICES === "1" || env.MY_DEVICES === "true";

/** The cloud image says so itself: without either flag the host does not start. */
export const cloudHost = (env) => env.MOBILE_CLOUD_HOST === "1";

/** Where the host keeps its builds, runs and logs. */
export const HOST_DATA_DIR = process.env.MOBILE_HOST_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), ".data");

/** The host's two keys, taken out of `env` so no program it starts inherits them. */
export function takeKeys(env) {
  const keys = { host: env.MOBILE_HOST_KEY ?? "", local: env.MOBILE_LOCAL_KEY ?? "" };
  delete env.MOBILE_HOST_KEY;
  delete env.MOBILE_LOCAL_KEY;
  return keys;
}

// ---------- closed list of routes ----------

/** Routes only the CLI calls on its own computer, with MOBILE_LOCAL_KEY; never relayed. */
const LOCAL_ROUTES = [
  ["GET", /^\/health$/],
  ["GET", /^\/devices$/],
  ["POST", /^\/devices$/],
  ["GET", /^\/approvals$/],
  ["POST", /^\/approvals$/],
];

/** Routes the relay may call, with MOBILE_HOST_KEY: what the agent uses. */
const RELAYED_ROUTES = [
  ["HEAD", /^\/builds\/[^/]+$/],
  ["PUT", /^\/builds\/[^/]+$/],
  ["GET", /^\/s\/[^/]+\/(state|inspect|screenshot|frame|logs|network|flow)$/],
  ["POST", /^\/s\/[^/]+\/(device\/start|device\/stop|app\/start|act|record\/begin|network\/begin|record\/clip|flow\/undo|test)$/],
  ["POST", /^\/runs$/],
  ["DELETE", /^\/runs\/[^/]+$/],
  ["GET", /^\/runs\/[^/]+\/.+$/],
];

const safeDecode = (path) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const matches = (routes, method, pathname) => routes.some(([m, re]) => m === method && re.test(pathname));

/**
 * Which key a method + path needs: "local" (the CLI's own calls), "relay"
 * (the agent's, through the CLI), or null when it is not on the closed list
 * — unknown paths, known paths with other methods, extra segments, and any
 * path that travels, even encoded.
 */
export function routeKind(method, pathname) {
  if (pathname.includes("..") || safeDecode(pathname).includes("..")) return null;
  if (matches(LOCAL_ROUTES, method, pathname)) return "local";
  if (matches(RELAYED_ROUTES, method, pathname)) return "relay";
  return null;
}

/** Compares two keys in constant time. */
function sameKey(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Whether a method + path is on the closed list at all. */
export const allowedRoute = (method, pathname) => routeKind(method, pathname) !== null;

/**
 * Whether a request carries the key its route needs. The relay's key never
 * opens a local route, and the local key never opens a relayed one.
 */
export function keyFits(kind, headers, keys) {
  const presented = kind === "local" ? headers["x-pwai-local-key"] : headers["x-pwai-host-key"];
  const wanted = kind === "local" ? keys.local : keys.host;
  return !!wanted && typeof presented === "string" && sameKey(presented, wanted);
}

// ---------- filtered Maestro steps ----------

/**
 * The commands a step may be on the person's computer. It is an allow-list, so a command a new runner version adds
 * is refused until it is reviewed here. Not allowed: commands that run code or a shell (runScript, evalScript,
 * runShell, assertTrue), read or write files on the computer (addMedia, uploadFile, saveAuthState,
 * assertScreenshot), reach the computer's clipboard (setClipboard), wipe device-wide data (clearKeychain), or send
 * the screen elsewhere (the *WithAI commands).
 */
export const ALLOWED_COMMANDS = new Set([
  "tapOn", "doubleTapOn", "longPressOn",
  "inputText", "inputRandomEmail", "inputRandomPersonName", "inputRandomNumber", "inputRandomText", "eraseText", "copyTextFrom", "pasteText",
  "swipe", "scroll", "scrollUntilVisible", "back", "hideKeyboard", "pressKey",
  "assertVisible", "assertNotVisible",
  "extendedWaitUntil", "waitForAnimationToEnd", "waitUntil",
  "launchApp", "stopApp", "killApp", "clearState", "setPermissions", "openLink",
  "takeScreenshot", "startRecording", "stopRecording",
  "setOrientation", "setLocation", "travel", "setAirplaneMode", "toggleAirplaneMode",
  "repeat", "retry", "runFlow",
]);
/** Commands refused wherever they appear, also nested inside another command's value. */
const NEVER = new Set([
  "runScript", "evalScript", "runShell", "assertTrue", "addMedia", "uploadFile", "saveAuthState", "assertScreenshot",
  "setClipboard", "clearKeychain", "assertWithAI", "assertNoDefectsWithAI", "extractTextWithAI",
]);
/**
 * Commands refused on a real phone only. A session that ends between turning airplane mode on and off leaves the
 * phone without calls or messages, and nobody would know why. An emulator is nobody's phone: there they stay.
 */
const NOT_ON_A_PHONE = new Set(["setAirplaneMode", "toggleAirplaneMode"]);
/** Keys whose value names a file: only these are path-checked, free text never is. */
const FILE_KEYS = new Set(["takeScreenshot", "startRecording", "path", "output"]);
/** Commands that name an app: only the session's own. */
const APP_COMMANDS = new Set(["launchApp", "stopApp", "clearState", "killApp", "setPermissions"]);
/** Maestro evaluates `${…}` as JavaScript, in any string. */
const MAESTRO_JS = /\$\{/;
/** A condition evaluated as JavaScript even without `${…}` (`when: { true: … }`, `while: { true: … }`). */
const JS_KEYS = new Set(["true", "script"]);
/** Link schemes that open the device's files, code or other apps' components, not a page or the app's own deep link. */
const LINK_REFUSED = new Set([
  "file", "content", "intent", "javascript", "vbscript", "data", "android-app", "android.resource", "blob", "about",
  "chrome", "chrome-extension", "view-source", "filesystem", "jar", "resource", "prefs", "app-prefs",
]);
/** Control characters: never part of a link, and a way to hide its scheme. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** An app id is a bundle id or a package name, nothing else. */
export const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** A file name that leaves the session's folder: absolute, home, a Windows drive or share, or a `..` segment. */
export const pathEscapes = (value) =>
  typeof value === "string" && (/^[/~\\]/.test(value) || /^[A-Za-z]:/.test(value) || /(^|[/\\])\.\.([/\\]|$)/.test(value));

const refusal = (what, at) => ({ what, at: at.join(".") || "(step)" });

/** The app a command names, when it names one: `launchApp: com.x` or `launchApp: { appId: com.x }`. */
function appIdOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value) && typeof value.appId === "string") return value.appId;
  return null;
}

/** The link an openLink step opens: `openLink: url` or `openLink: { link: url }`. */
function linkOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value) && typeof value.link === "string") return value.link;
  return null;
}

/** The scheme of a link, lower case, or null when it is not an absolute URL. */
function schemeOf(link) {
  try {
    return new URL(link.trim()).protocol.slice(0, -1).toLowerCase();
  } catch {
    return null;
  }
}

/** Every string inside a value, at any depth. */
const stringsIn = (value) =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];

/**
 * Whether an openLink value is refused: its link must be an absolute http(s) URL or an app's own scheme, and no
 * string in it may name a refused scheme or carry a control character.
 */
function openLinkRefused(value) {
  const link = linkOf(value);
  if (link === null) return true;
  for (const s of [link, ...stringsIn(value)]) {
    if (CONTROL.test(s)) return true;
    const scheme = schemeOf(s);
    if (scheme !== null && LINK_REFUSED.has(scheme)) return true;
  }
  return schemeOf(link) === null;
}

const phoneRefusal = (command, at) => refusal(`the "${command}" command on a real phone, which could be left without calls,`, at);

/** A step is one allowed command: `- back`, or `- tapOn: …` (one key). */
function stepRefused(step, at, ctx) {
  if (ctx.phone && NOT_ON_A_PHONE.has(step)) return phoneRefusal(step, at);
  // A string step is a command name alone (`- back`); a one-line command with a value is not taken.
  if (typeof step === "string") return ALLOWED_COMMANDS.has(step) ? null : refusal(`the "${step.slice(0, 40)}" step`, at);
  if (!step || typeof step !== "object" || Array.isArray(step)) return refusal("a step that is not a command", at);
  const keys = Object.keys(step);
  if (keys.length !== 1) return refusal("a step with more than one command", at);
  return ALLOWED_COMMANDS.has(keys[0]) ? null : refusal(`the "${keys[0]}" command`, [...at, keys[0]]);
}

/** The first refused step of a list, its commands checked as steps too, or null. */
function stepsRefused(steps, at, ctx) {
  if (!Array.isArray(steps)) return refusal("steps must be a list", at);
  for (let i = 0; i < steps.length; i++) {
    const here = [...at, String(i)];
    const found = refused(steps[i], here, ctx) ?? stepRefused(steps[i], here, ctx);
    if (found) return found;
  }
  return null;
}

/** The first refused thing in a value, or null. */
function refused(value, at, ctx) {
  if (typeof value === "string") return MAESTRO_JS.test(value) ? refusal("Maestro JavaScript (${…})", at) : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = refused(value[i], [...at, String(i)], ctx);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  for (const [key, inner] of Object.entries(value)) {
    const here = [...at, key];
    if (MAESTRO_JS.test(key)) return refusal("Maestro JavaScript (${…})", here);
    if (NEVER.has(key)) return refusal(`the "${key}" command`, here);
    if (ctx.phone && NOT_ON_A_PHONE.has(key)) return phoneRefusal(key, here);
    if (JS_KEYS.has(key)) return refusal(`a JavaScript condition (${key})`, here);
    // Nested commands (repeat, retry, runFlow) are steps: the same allow-list.
    if (key === "commands") {
      const found = stepsRefused(inner, here, ctx);
      if (found) return found;
      continue;
    }
    // A subflow from a file reads the computer's disk; inline commands are checked like any step.
    if (key === "runFlow") {
      if (typeof inner === "string" || (inner && typeof inner === "object" && "file" in inner)) return refusal("a subflow from a file (runFlow)", here);
    }
    // A file named under any command is read from the computer's disk.
    if (key === "file") return refusal("a file of this computer (file)", here);
    if (key === "openLink" && openLinkRefused(inner)) return refusal("a link that is not a web page or the app's own link (openLink)", here);
    if (APP_COMMANDS.has(key) && ctx.appId !== undefined) {
      const app = appIdOf(inner);
      if (app !== null && app !== ctx.appId) return refusal(`another app than the one under test (${key})`, here);
    }
    if (FILE_KEYS.has(key) && pathEscapes(inner)) return refusal("a file path outside the session", here);
    const nested = refused(inner, here, ctx);
    if (nested) return nested;
  }
  return null;
}

/**
 * The steps of one `act` or one run, checked after tidySteps and before
 * they reach Maestro. `appId`: the session's app; a command naming another
 * is refused. `phone`: they run on a real phone, not on an emulator or a simulator.
 * `{ ok: true }`, or `{ ok: false, error }` naming what was refused.
 */
export function checkSteps(steps, { appId, phone = false } = {}) {
  if (!Array.isArray(steps)) return { ok: false, error: "steps must be a list" };
  const found = stepsRefused(steps, [], { appId: appId ?? undefined, phone });
  if (!found) return { ok: true };
  return { ok: false, error: `${found.what} is not allowed on this computer (at ${found.at}).` };
}

/** Header keys a saved flow may have; its hooks are steps. */
const HEADER_KEYS = new Set(["appId", "name", "tags", "env", "jsEngine", "onFlowStart", "onFlowComplete"]);

/** A saved flow: its header (appId, name, tags, env, onFlowStart, onFlowComplete) and its steps, by the same rules. */
export function checkFlow(header, steps, { phone = false } = {}) {
  const head = header && typeof header === "object" && !Array.isArray(header) ? header : {};
  const appId = typeof head.appId === "string" ? head.appId : undefined;
  if (appId !== undefined && !APP_ID.test(appId)) return { ok: false, error: "the flow's appId is not an app id." };
  for (const [key, value] of Object.entries(head)) {
    if (!HEADER_KEYS.has(key)) return { ok: false, error: `the flow header key "${key}" is not allowed on this computer.` };
    const found = key === "onFlowStart" || key === "onFlowComplete" ? stepsRefused(value, [key], { appId, phone }) : refused(value, [key], { appId, phone });
    if (found) return { ok: false, error: `${found.what} is not allowed on this computer (at ${found.at}).` };
  }
  return checkSteps(steps, { appId, phone });
}

// ---------- the runner's environment ----------

/** What maestro-runner, adb, simctl and Java need to find their tools: nothing else of the person's shell. */
const RUNNER_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_AVD_HOME", "ANDROID_USER_HOME", "ANDROID_EMULATOR_HOME", "ANDROID_ADB_SERVER_PORT",
  "JAVA_HOME", "DEVELOPER_DIR",
  "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC",
]);

/** A MAESTRO_* name that holds a credential, not a runner setting. */
const CREDENTIAL_NAME = /PASSWORD|SECRET|TOKEN|KEY|CREDENTIAL/i;
const HOST_KEYS = new Set(["MOBILE_HOST_KEY", "MOBILE_LOCAL_KEY"]);

/**
 * The environment maestro-runner gets. On the person's computer only the tool paths above and the runner's own
 * MAESTRO_* settings, none of them a credential. Elsewhere all of it. Never the host's keys.
 */
export function runnerEnv(env, personal) {
  const keep = ([k]) => !HOST_KEYS.has(k) && (!personal || RUNNER_ENV_KEYS.has(k) || (k.startsWith("MAESTRO_") && !CREDENTIAL_NAME.test(k)));
  return { ...Object.fromEntries(Object.entries(env).filter(keep)), MAESTRO_RUNNER_NO_TELEMETRY: "1" };
}

// ---------- what leaves the computer ----------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The computer's own names: its home folder and the host's data folder, and the user name. */
function localNames() {
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {
    /* no user name */
  }
  return { paths: [os.homedir(), HOST_DATA_DIR], user };
}

/** Text that leaves the computer, without its paths, its home folder, the host's data folder or the user name. */
export function scrubLocal(text, { paths = [], user = "" } = localNames()) {
  let out = String(text ?? "")
    .replace(/(?:\/(?:Users|home|private|var|tmp|opt)\/|~\/)[^\s'"`)\]]*/g, "")
    .replace(/\b[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\s'"`)\]]*/gi, "");
  for (const p of [...paths].filter((x) => x && x.length > 1).sort((x, y) => y.length - x.length)) out = out.split(p).join("");
  if (user.length > 1) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRe(user)}(?![A-Za-z0-9])`, "gi"), "");
  return out;
}

// ---------- builds ----------

export const MAX_BUILD_BYTES = 100 * 1024 * 1024;

/** A build id is a file name the server pushed; only these kinds exist. A device of this computer installs no .tar.gz. */
export function buildAllowed(id, bytes, { local = false } = {}) {
  const kinds = local ? /\.(apk|zip)$/i : /\.(apk|zip|tar\.gz)$/i;
  if (!kinds.test(String(id ?? ""))) return { ok: false, error: "A build is an .apk for Android, or an iOS simulator build zipped (.app.zip)." };
  if (bytes > MAX_BUILD_BYTES) return { ok: false, error: `A build can be up to ${MAX_BUILD_BYTES / 1024 / 1024} MB.` };
  return { ok: true };
}

/** At most this many builds, and this many bytes of them, stay on the person's computer. */
export const MAX_KEPT_BUILDS = 10;
export const MAX_KEPT_BUILD_BYTES = 2 * 1024 ** 3;

/**
 * The builds to delete: past the newest MAX_KEPT_BUILDS, or past MAX_KEPT_BUILD_BYTES in all, newest kept first.
 * A build a session is using (`inUse`, by name) is never deleted. `files`: `{ name, size, mtimeMs }`.
 */
export function buildsToDrop(files, inUse = new Set()) {
  const drop = [];
  let kept = 0;
  let bytes = 0;
  for (const f of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (inUse.has(f.name)) {
      kept += 1;
      bytes += f.size;
      continue;
    }
    if (kept >= MAX_KEPT_BUILDS || bytes + f.size > MAX_KEPT_BUILD_BYTES) drop.push(f.name);
    else {
      kept += 1;
      bytes += f.size;
    }
  }
  return drop;
}

/** A name for a file or folder from an id the server sent: safe characters only, and never `.` or `..`. */
export function safeId(s) {
  const id = String(s ?? "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120);
  return /^\.+$/.test(id) ? `_${id}` : id;
}

// ---------- approving iOS builds ----------

/** The line the host prints when an iOS build waits for the person's approval; the CLI reads it. */
export const APPROVAL_LINE = "PWAI_APPROVE";
/** How long an iOS build waits for the person's answer before it is refused. */
export const APPROVAL_TIMEOUT_MS = 3 * 60_000;
export const SHA256 = /^[0-9a-f]{64}$/;
export const NOT_APPROVED = "The person sharing this computer did not approve this build.";

/** Text read from a build, as it is shown to the person: one line, no control or direction characters, at most `max` characters. */
export function shownText(value, max) {
  const one = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * The person's approval of iOS builds: a simulator app is native code that runs on this computer, so the person
 * sharing it approves each build first. `ask(build)` prints one APPROVAL_LINE for the CLI and resolves true once
 * the CLI answers yes (`answer`), false on no or after `timeoutMs`. Approved builds (by sha256) are not asked
 * again while the host runs; the same build asked twice at once shares one question.
 */
export function buildApprovals({ write, timeoutMs = APPROVAL_TIMEOUT_MS }) {
  const approved = new Set();
  /** sha256 → { build, settle } */
  const waiting = new Map();
  return {
    ask(build) {
      const sha256 = String(build?.sha256 ?? "");
      if (!SHA256.test(sha256)) return Promise.resolve(false);
      if (approved.has(sha256)) return Promise.resolve(true);
      const open = waiting.get(sha256);
      if (open) return open.promise;
      const shown = { sha256, name: shownText(build.name, 80), version: shownText(build.version, 40), bundleId: shownText(build.bundleId, 200) };
      let settle;
      const promise = new Promise((resolve) => {
        const timer = setTimeout(() => settle(false), timeoutMs);
        timer.unref?.();
        settle = (yes) => {
          clearTimeout(timer);
          waiting.delete(sha256);
          if (yes) approved.add(sha256);
          resolve(yes);
        };
      });
      waiting.set(sha256, { build: shown, settle, promise });
      write(`${APPROVAL_LINE} ${JSON.stringify(shown)}\n`);
      return promise;
    },
    /** The builds waiting for an answer, as they were shown. */
    pending: () => [...waiting.values()].map((w) => w.build),
    /** The CLI's answer; false when no question about this build is waiting. */
    answer(sha256, yes) {
      const open = waiting.get(String(sha256));
      if (!open) return false;
      open.settle(yes === true);
      return true;
    },
  };
}

// ---------- device picking ----------

/**
 * The ids the person picked at connect (adb serials, simulator UDIDs, AVD
 * names to boot), as LOCAL_DEVICE_IDS. Empty = nothing may be used.
 */
export function parseDeviceAllowlist(raw) {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Whether this device may be claimed or booted. Deny by default. */
export function deviceAllowed(id, allowed) {
  return !!id && !!allowed?.has(String(id));
}

/**
 * The devices a session may take, in the order to take them: only picked
 * ones, the ones not running first (a running one may be in the person's
 * hands), then the rest in the order given.
 */
export function pickOrder(devices, allowed) {
  const picked = devices.filter((d) => deviceAllowed(d.id, allowed));
  return [...picked.filter((d) => !d.booted), ...picked.filter((d) => d.booted)];
}

// ---------- limits ----------

/** One JSON request body at most this large. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Devices the host boots or copies itself, in use at once on the person's computer. */
export const MAX_HOST_BOOTED = 4;

/** Steps a session records at most. */
export const MAX_RECORDED_STEPS = 2000;

/** An iOS build unpacked takes at most this much disk. */
export const MAX_UNPACKED_BUILD_BYTES = 2 * 1024 ** 3;

/** Runs one call at a time; a call that comes meanwhile throws `busy()` instead of waiting. */
export function oneAtATime(busy) {
  let running = false;
  return async (fn) => {
    if (running) throw busy();
    running = true;
    try {
      return await fn();
    } finally {
      running = false;
    }
  };
}

/**
 * What a phone on USB is called: the name it is sold under ("Redmi Note 11") when it says it, else its maker and
 * model ("Samsung SM-S911B"); null when it says neither. Never the name its owner gave it: that is personal.
 */
export function phoneName({ market, maker, model }) {
  if (market) return market;
  if (!model) return null;
  if (!maker || model.toLowerCase().startsWith(maker.toLowerCase())) return model;
  return `${maker[0].toUpperCase()}${maker.slice(1)} ${model}`;
}

/**
 * Whether a phone's screen is locked or off, from what `dumpsys trust` and `dumpsys power` say; null when they say
 * neither. Only the person's own user counts: a work profile has a lock of its own.
 */
export function screenLocked(text) {
  const lock = String(text).match(/\(current\).*?\bdeviceLocked=([01])/)?.[1];
  const wake = String(text).match(/\bmWakefulness=(\w+)/)?.[1];
  if (!lock && !wake) return null;
  return lock === "1" || (!!wake && wake !== "Awake");
}

/**
 * A chosen simulator (udid `id`) for a session: `{ sim }` when free, `{ copyOf }` when in use (a copy of the same
 * model and iOS version is made), `{ busy }` when in use and it cannot be copied, `{ notShared }` when the person
 * no longer shares it. `isBusy(udid)` says whether another session holds it.
 */
export function chosenOrCopy(list, id, allowed, isBusy) {
  const sim = list.find((d) => d.udid === id);
  if (!sim || (allowed && !allowed.has(id))) return { notShared: sim ? `${sim.name}, ${id}` : id };
  if (!isBusy(sim.udid)) return { sim, copyOf: null };
  return sim.deviceTypeIdentifier && sim.runtime ? { sim: null, copyOf: sim } : { busy: sim };
}

/** Below 16 GB hunts get slow: a warning, never a refusal. How many devices run at once is the person's call. */
export function lowRamWarning(totalMemBytes) {
  return totalMemBytes < 16 * 1024 ** 3;
}

/** A screenshot per session at most this often (the live view is /frame, already coalesced). */
export const SCREENSHOT_MIN_MS = 500;

// ---------- the app a session drives ----------

/**
 * The app a session or a run drives. On the person's computer only the app of
 * its build, read when the build was installed: a request naming another app,
 * or a build whose app could not be read, is refused, so no other app on the
 * device is launched, cleared or tested. Elsewhere the caller may name it.
 */
export function drivenAppId({ personal, built, asked }) {
  const want = typeof asked === "string" && asked ? asked : null;
  if (!personal) return want || built ? { appId: want || built } : { error: "the build's app id could not be read: pass appId" };
  if (!built) return { error: "the app of this build could not be read, and on this computer only the build's own app is driven" };
  if (!APP_ID.test(built)) return { error: "the app id of this build is not a bundle id or a package name" };
  if (want && want !== built) return { error: `only ${built}, the app of this build, may be driven here, not ${want}` };
  return { appId: built };
}

// ---------- the app's own errors ----------

/** A logcat line in its default (threadtime) format → its process id. */
const LOGCAT_PID = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+[VDIWEFA]\s/;

/**
 * The tested app's errors on Android, from the crash buffer and the error
 * lines: only lines of the app's own processes (its running ones, and the ones
 * its crashes name) and the system's "ANR in <app>". A line that cannot be
 * tied to the app is left out: other apps' errors never leave the device.
 * The last crash first when there is one.
 */
export function androidAppErrors({ app, crash = "", errors = "", pids = [], lines = 60 }) {
  if (!app) return [];
  const name = escapeRe(app);
  const own = new Set(pids.map(String));
  const crashOf = new RegExp(`Process: ${name}(?::[\\w.]+)?, PID: (\\d+)`);
  for (const l of crash.split("\n")) {
    const m = crashOf.exec(l);
    if (m) own.add(m[1]);
  }
  const anr = new RegExp(`ANR in ${name}(?::[\\w.]+)?(?:\\s|$)`);
  const mine = (l) => own.has(LOGCAT_PID.exec(l)?.[1] ?? "") || anr.test(l);
  const all = [...new Set(`${crash}\n${errors}`.split("\n").map((l) => l.trim()).filter((l) => l && mine(l)))];
  const start = all.map((l, i) => (/FATAL EXCEPTION/.test(l) ? i : -1)).filter((i) => i >= 0).at(-1);
  return (start === undefined ? all.slice(-lines) : all.slice(start, start + lines)).slice(0, lines);
}

/**
 * The `log show` predicate for the tested app's errors on a simulator: its
 * subsystem, or a process run from its own .app folder. Null without the app:
 * nothing is read.
 */
export function iosAppErrorPredicate(appId, appPath) {
  if (!appId) return null;
  const q = (s) => String(s).replace(/["\\]/g, "");
  const own = [`subsystem == "${q(appId)}"`, `subsystem BEGINSWITH "${q(appId)}."`];
  if (appPath) own.push(`processImagePath BEGINSWITH "${q(appPath).replace(/\/+$/, "")}/"`);
  return `(messageType == error OR messageType == fault) AND (${own.join(" OR ")})`;
}

/**
 * A call on a device of this computer whose adb stopped answering inside it.
 * After `checkAfterMs` the device is asked something trivial (`alive`); while it answers the call is only slow and
 * goes on. When it does not, `onStuck` starts what makes it usable again and returns the error the caller gets now,
 * instead of an answer that never comes.
 */
export async function watchDevice(op, { checkAfterMs, alive, onStuck, wait = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()) }) {
  const work = op().then((value) => ({ value }), (error) => ({ error }));
  for (;;) {
    const tick = {};
    const first = await Promise.race([work, wait(checkAfterMs).then(() => tick)]);
    if (first !== tick) {
      if ("error" in first) throw first.error;
      return first.value;
    }
    if (!(await alive())) throw await onStuck();
  }
}
