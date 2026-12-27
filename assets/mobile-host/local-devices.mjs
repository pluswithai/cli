// Generated from the Pluswithai mobile host: do not edit by hand.
// Local devices: the Android emulators and iOS simulators of the computer the
// host runs on (DEVICE_SOURCE=local). A session borrows a running device, or
// boots one, and gives it back when it ends. Devices this host booted keep
// running after it: booting again costs minutes.
//
// Android needs adb (and the SDK's emulator to boot one); iOS needs Xcode's
// simulators (xcrun simctl). Both are driven by Maestro on this computer.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { openSync, closeSync, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import os from "node:os";
import { chosenOrCopy, iosAppErrorPredicate, phoneName, pickOrder, personalHost, screenLocked, HOST_DATA_DIR, MAX_HOST_BOOTED, MAX_UNPACKED_BUILD_BYTES, NOT_APPROVED } from "./host-guard.mjs";

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
const EMULATOR = process.env.EMULATOR_BIN || path.join(SDK, "emulator/emulator");
const BOOT_TIMEOUT_MS = Number(process.env.LOCAL_BOOT_TIMEOUT_MS ?? 240_000);
const MY = personalHost(process.env);
/** The emulators' logs: in the host's own folder, readable by this user only. */
export const EMULATOR_LOG_DIR = path.join(HOST_DATA_DIR, "logs");

export class DeviceError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Device id (adb serial or simulator UDID) → the session using it. */
const claimed = new Map();
/** Emulators this host booted itself (their serials): its own to take again, picked or not by serial. */
const hostBooted = new Set();
/** Claims and boots go one at a time: two sessions never take the same device. */
let lock = Promise.resolve();
function exclusive(fn) {
  const next = lock.then(fn);
  lock = next.catch(() => {});
  return next;
}

// ---------- Android ----------
async function adbDevices() {
  const { stdout } = await run("adb", ["devices"]).catch(() => ({ stdout: "" }));
  return stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter(([serial, st]) => serial && st === "device")
    .map(([serial]) => serial);
}

/** Whether an adb serial is a phone's: an emulator's always starts the same way. */
const isPhone = (serial) => !String(serial).startsWith("emulator-");

/** Whether a session's device is a real phone. The iOS ones are always simulators, whose ids look like a phone's. */
export const onRealPhone = (inst) => !!inst?.local && inst.platform === "android" && isPhone(inst.serial);

/** An Android device as the person knows it: an emulator by its AVD and the model it plays, a phone by its own name. */
async function androidShown(serial) {
  const prop = async (name) => (await run("adb", ["-s", serial, "shell", "getprop", name], { timeout: 10_000 }).catch(() => ({ stdout: "" }))).stdout.trim() || null;
  const [model, os] = await Promise.all([prop("ro.product.model"), prop("ro.build.version.release")]);
  if (!isPhone(serial)) return { name: (await avdName(serial)) || null, model, os };
  const [market, maker] = await Promise.all([prop("ro.product.marketname"), prop("ro.product.manufacturer")]);
  return { name: phoneName({ market, maker, model }), model: null, os };
}

/** The phones plugged in and what they are called, read once each: the CLI lists the devices every few seconds. */
const phones = new Map();
async function phoneShown(serial) {
  if (phones.has(serial)) return phones.get(serial);
  const shown = await androidShown(serial);
  // A phone that did not answer is asked again the next time.
  if (shown.name) phones.set(serial, shown);
  return shown;
}

/** Whether a phone's screen is locked or off now; null when it does not say. Filtered on the phone: both reports are long, and one has its owner's name. */
async function phoneLocked(serial) {
  const { stdout } = await run("adb", ["-s", serial, "shell", "dumpsys trust | grep -o '(current).*deviceLocked=[01]'; dumpsys power | grep mWakefulness="], { timeout: 5_000 }).catch(() => ({ stdout: "" }));
  return screenLocked(stdout);
}

async function avdName(serial) {
  const { stdout } = await run("adb", ["-s", serial, "emu", "avd", "name"], { timeout: 10_000 }).catch(() => ({ stdout: "" }));
  return stdout.split("\n")[0].trim();
}

async function bootCompleted(serial) {
  const { stdout } = await run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], { timeout: 10_000 }).catch(() => ({ stdout: "" }));
  return stdout.trim() === "1";
}

async function listAvds() {
  const { stdout } = await run(EMULATOR, ["-list-avds"]).catch(() => ({ stdout: "" }));
  return stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !/^(INFO|WARNING|ERROR)\b/.test(s));
}

/** On the person's computer: refused when MAX_HOST_BOOTED devices the host booted or copied are in use. */
function roomToBoot() {
  if (!MY) return;
  const inUse = [...claimed.keys()].filter((id) => hostBooted.has(id) || copies.has(id)).length;
  if (inUse >= MAX_HOST_BOOTED) throw new DeviceError(429, `${inUse} devices this computer started are in use. Stop a session first.`, "too-many-devices");
}

/** Boots an emulator: an AVD not running yet, or a second copy (read-only) of one that is. `avdsToBoot`: only these. */
async function bootAndroid(avdsToBoot = null) {
  roomToBoot();
  const avds = (await listAvds()).filter((a) => !avdsToBoot || avdsToBoot.includes(a));
  if (!avds.length) throw new DeviceError(409, "There is no Android emulator on this computer. Create one in Android Studio (Device Manager), then try again.", "no-local-device");
  const before = await adbDevices();
  const running = new Set(await Promise.all(before.filter((s) => s.startsWith("emulator-")).map(avdName)));
  const avd = avds.find((a) => !running.has(a)) ?? avds[0];
  // Read-only: several copies of one AVD run at once only when every copy is read-only (and nothing is saved).
  const args = ["-avd", avd, "-read-only", "-no-snapshot-save", "-no-boot-anim", "-no-audio"];
  log("local: booting Android emulator", avd, running.has(avd) ? "(another copy)" : "");
  // Its output goes to a file, not a pipe: the emulator outlives this host, and a closed pipe would end it.
  await fs.mkdir(EMULATOR_LOG_DIR, { recursive: true, mode: 0o700 });
  const logFile = path.join(EMULATOR_LOG_DIR, `emulator-${avd.replace(/[^A-Za-z0-9._-]+/g, "_")}-${Date.now()}.log`);
  const fd = openSync(logFile, "a", 0o600);
  const p = spawn(EMULATOR, args, { detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  p.unref();
  let exited = null;
  p.on("exit", (code) => (exited = code));
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== null) {
      const out = await fs.readFile(logFile, "utf8").catch(() => "");
      if (/Another emulator instance is running/i.test(out)) {
        throw new DeviceError(409, `The emulator ${avd} is already open without -read-only (from Android Studio?), so no second copy can start. Close it and let pluswithai open the emulators, or create another emulator in Android Studio.`, "local-busy");
      }
      const why = out.split("\n").filter((l) => /ERROR|FATAL/.test(l)).slice(-2).join(" ").slice(0, 300);
      throw new DeviceError(502, `The Android emulator ${avd} stopped while booting (exit ${exited})${why ? `: ${why}` : "."}`, "local-boot");
    }
    const fresh = (await adbDevices()).find((s) => s.startsWith("emulator-") && !before.includes(s));
    if (fresh && (await bootCompleted(fresh))) {
      hostBooted.add(fresh);
      return fresh;
    }
    await sleep(2000);
  }
  throw new DeviceError(504, `The Android emulator ${avd} did not finish booting in ${BOOT_TIMEOUT_MS / 1000} s.`, "local-boot");
}

/** The package an APK installs, read with the SDK's aapt; null without one. */
async function apkPackage(apk) {
  const dir = path.join(SDK, "build-tools");
  const versions = (await fs.readdir(dir).catch(() => [])).sort().reverse();
  for (const v of versions) {
    const aapt = path.join(dir, v, "aapt");
    const out = await run(aapt, ["dump", "badging", apk], { maxBuffer: 16 * 1024 * 1024 }).then((r) => r.stdout, () => null);
    const m = out?.match(/package: name='([^']+)'/);
    if (m) return m[1];
  }
  return null;
}

async function installAndroid(serial, apk, { fresh }) {
  const pkg = await apkPackage(apk);
  if (fresh && pkg) await run("adb", ["-s", serial, "uninstall", pkg]).catch(() => {});
  try {
    await run("adb", ["-s", serial, "install", "-r", "-d", apk], { timeout: 180_000 });
  } catch (e) {
    // A build signed with another key: the installed one goes first.
    if (!pkg || !/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(`${e.stderr ?? ""}${e.stdout ?? ""}`)) throw new DeviceError(502, `The APK could not be installed: ${String(e.stderr || e.message).trim().slice(-300)}`, "local-install");
    await run("adb", ["-s", serial, "uninstall", pkg]).catch(() => {});
    await run("adb", ["-s", serial, "install", apk], { timeout: 180_000 });
  }
  return pkg;
}

// ---------- iOS ----------
async function simulators() {
  const { stdout } = await run("xcrun", ["simctl", "list", "devices", "available", "-j"]).catch(() => ({ stdout: "{}" }));
  const doc = JSON.parse(stdout || "{}");
  return Object.entries(doc.devices ?? {})
    .filter(([runtime]) => /SimRuntime\.iOS-/.test(runtime))
    .flatMap(([runtime, list]) =>
      list.map((d) => {
        const v = runtime.match(/iOS-(\d+)(?:-(\d+))?/) ?? [];
        // os: the major version, what a session asks for; osFull ("26.5") and model ("iPhone 17 Pro") to show.
        return { ...d, runtime, os: v[1] ?? null, osFull: v[1] ? [v[1], v[2]].filter(Boolean).join(".") : null, model: simModel(d) };
      }),
    );
}

/** "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" → "iPhone 17 Pro"; null when Xcode gave none. */
function simModel(d) {
  const id = String(d.deviceTypeIdentifier ?? "").split(".").pop();
  return id ? id.replace(/-/g, " ") : null;
}

/**
 * The wanted iOS version first, then the newest one; booted first on the
 * host's own computer (faster). On the person's computer (`allowed`) only a
 * picked simulator is taken, and one that is not running before one that is.
 */
function pickSimulator(list, { kind, os: wantOs, allowed }) {
  // By its device type, not its name: a simulator can be named anything ("QA golden").
  const type = (d) => `${d.deviceTypeIdentifier ?? ""} ${d.name}`;
  const fits = list.filter((d) => (kind === "tablet" ? /iPad/.test(type(d)) : /iPhone/.test(type(d))) && !claimed.has(d.udid));
  const score = (d) => (wantOs && d.os === String(wantOs) ? 100 : 0) + Number(d.os ?? 0);
  if (allowed) {
    const ranked = [...fits].sort((a, b) => score(b) - score(a)).map((d) => ({ id: d.udid, booted: d.state === "Booted", sim: d }));
    return pickOrder(ranked, allowed)[0]?.sim ?? null;
  }
  return fits.sort((a, b) => score(b) + (b.state === "Booted" ? 1000 : 0) - score(a) - (a.state === "Booted" ? 1000 : 0))[0] ?? null;
}

/**
 * An Android device on the person's computer: a picked AVD that is not
 * running is booted first; else a picked running emulator (by serial), or
 * one this host booted. A device nobody picked is never taken.
 */
async function pickAndroid(allowed) {
  const running = (await adbDevices()).filter((s) => !claimed.has(s));
  const runningAvds = new Set(await Promise.all(running.filter((s) => s.startsWith("emulator-")).map(avdName)));
  const offAvds = (await listAvds()).filter((a) => !runningAvds.has(a)).map((a) => ({ id: a, booted: false }));
  const candidates = [...offAvds, ...running.map((s) => ({ id: s, booted: true }))];
  const first = pickOrder(candidates, allowed)[0];
  if (first && !first.booted) return bootAndroid([first.id]);
  if (first) return first.id;
  // An emulator this host booted, while its AVD is still one the person shares.
  for (const s of running.filter((x) => hostBooted.has(x))) if (allowed.has(await avdName(s))) return s;
  throw new DeviceError(409, "None of the Android devices you shared is free. Share another one with pluswithai device connect, or stop a session.", "no-local-device");
}

/**
 * The device the person chose for this session or run: that model and version or none. No longer
 * shared is an error that says so; another model is never taken instead (the model and version are the test). A
 * busy chosen simulator is copied (same model and iOS version), so a team's agents each get one.
 */
function notShared(id) {
  return new DeviceError(409, `The device you chose (${id}) is not shared from this computer any more. Share it again with pluswithai device connect, or choose another device.`, "device-not-shared");
}
function chosenSimulator(list, id, allowed) {
  const pick = chosenOrCopy(list, id, allowed, (udid) => claimed.has(udid));
  if (pick.notShared) throw notShared(pick.notShared);
  if (pick.busy) throw new DeviceError(409, `The device you chose, ${pick.busy.name}, is in use by another session or run, and a copy of it cannot be made. Try again when it is free, or choose another device.`, "device-busy");
  return pick;
}
/** An AVD runs again as a read-only copy, so a chosen emulator is busy only when it is a phone on USB. */
async function chosenAndroid(id, allowed) {
  if (allowed && !allowed.has(id)) throw notShared(id);
  const running = await adbDevices();
  if (running.includes(id)) {
    if (claimed.has(id)) throw new DeviceError(409, `The device you chose (${id}) is in use by another session or run. Try again when it is free, or choose another device.`, "device-busy");
    return id;
  }
  if (!(await listAvds()).includes(id)) throw notShared(id);
  for (const s of running.filter((x) => x.startsWith("emulator-") && !claimed.has(x))) if ((await avdName(s)) === id) return s;
  return bootAndroid([id]);
}

/**
 * Copies of a shared simulator: Android runs one AVD several times (read-only), a simulator
 * runs once. When every shared iPhone (or iPad) is in use, a new simulator of the same model and iOS version is
 * made for the session and deleted after it. Apple will not clone a booted simulator, so it is a new one, without
 * the shared one's apps or data. Its name ends in "(pluswithai copy <host pid>-<n>)", so one left behind by a host
 * that is gone is found and deleted (deleteStaleCopies, and the CLI when it stops).
 */
const copies = new Set();
let copyCount = 0;
const COPY_NAME = / \(pluswithai copy (\d+)-\d+\)$/;
export const copyOwnerPid = (name) => Number(COPY_NAME.exec(String(name ?? ""))?.[1] ?? 0) || null;

/** The shared simulator of this kind a copy is made of: the wanted iOS version first, then the newest. */
function copyBase(list, { kind, os: wantOs, allowed }) {
  const type = (d) => `${d.deviceTypeIdentifier ?? ""} ${d.name}`;
  const score = (d) => (wantOs && d.os === String(wantOs) ? 100 : 0) + Number(d.os ?? 0);
  return list
    .filter((d) => allowed.has(d.udid) && !copyOwnerPid(d.name) && d.deviceTypeIdentifier && (kind === "tablet" ? /iPad/.test(type(d)) : /iPhone/.test(type(d))))
    .sort((a, b) => score(b) - score(a))[0] ?? null;
}

async function copySimulator(base) {
  roomToBoot();
  const name = `${base.name} (pluswithai copy ${process.pid}-${++copyCount})`;
  log("local: copying iOS simulator", base.name, base.osFull ?? base.os ?? "");
  const { stdout } = await run("xcrun", ["simctl", "create", name, base.deviceTypeIdentifier, base.runtime], { timeout: 60_000 }).catch((e) => {
    throw new DeviceError(502, `Every ${base.name} you shared is in use, and a copy of it could not be made: ${String(e.stderr || e.message).trim().slice(-200)}`, "local-boot");
  });
  const udid = stdout.trim();
  copies.add(udid);
  return { ...base, udid, name, state: "Shutdown" };
}

/** Deletions under way, so the host waits for them before it exits. */
const deleting = new Set();
function dropCopy(udid) {
  if (!copies.delete(udid)) return;
  const p = run("xcrun", ["simctl", "shutdown", udid])
    .catch(() => {})
    .then(() => run("xcrun", ["simctl", "delete", udid]))
    .then(() => log("local: simulator copy deleted", udid), (e) => log("local: simulator copy not deleted", udid, String(e.stderr || e.message).trim().slice(-200)))
    .finally(() => deleting.delete(p));
  deleting.add(p);
}

/** On exit: every copy this host made is deleted. */
export async function deleteCopies() {
  for (const udid of [...copies]) dropCopy(udid);
  await Promise.allSettled([...deleting]);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** On start: copies left by a host that is gone (killed, or the computer slept through its end). */
export async function deleteStaleCopies() {
  const { stdout } = await run("xcrun", ["simctl", "list", "devices", "-j"]).catch(() => ({ stdout: "{}" }));
  const all = Object.values(JSON.parse(stdout || "{}").devices ?? {}).flat();
  for (const d of all) {
    const pid = copyOwnerPid(d.name);
    if (pid && pid !== process.pid && !alive(pid)) {
      copies.add(d.udid);
      dropCopy(d.udid);
    }
  }
  await Promise.allSettled([...deleting]);
}

async function bootIos(sim) {
  if (sim.state !== "Booted") {
    log("local: booting iOS simulator", sim.name, sim.os ?? "");
    await run("xcrun", ["simctl", "boot", sim.udid]).catch((e) => {
      if (!/current state: Booted/i.test(String(e.stderr))) throw new DeviceError(502, `The simulator ${sim.name} would not boot: ${String(e.stderr || e.message).trim().slice(-200)}`, "local-boot");
    });
  }
  await run("xcrun", ["simctl", "bootstatus", sim.udid, "-b"], { timeout: BOOT_TIMEOUT_MS }).catch(() => {});
  // The Simulator app shows it on this computer too; the host does not need it.
  if (process.env.LOCAL_SHOW_SIMULATOR !== "false") run("open", ["-g", "-a", "Simulator"]).catch(() => {});
}

/** The SHA-256 of a file, in hex. */
async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** One value of an app's Info.plist, or "" when it has none. */
const plistValue = (app, key) => run("plutil", ["-extract", key, "raw", path.join(app, "Info.plist")]).then((r) => r.stdout.trim(), () => "");

let prepared = 0;

/**
 * A zipped simulator build (.app at the root or in Payload/) made ready to install, before any simulator is claimed
 * or booted: copied aside, unpacked, checked and, on the person's computer, approved by them (`approve`), since a
 * simulator app runs as native code on this computer. The copy is what is hashed, unpacked and installed, so the
 * file approved is the file installed. Returns `{ app, bundle, cleanup }`; on an error nothing is left behind.
 */
async function prepareIos(zip, { tmpDir, approve }) {
  const dir = path.join(tmpDir, `app-${process.pid}-${++prepared}-${Date.now()}`);
  const own = `${dir}.zip`;
  const cleanup = async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(own, { force: true });
  };
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.copyFile(zip, own);
    await run("ditto", ["-x", "-k", own, dir]);
    if ((await unpackedBytes(dir)) > MAX_UNPACKED_BUILD_BYTES) {
      throw new DeviceError(400, `The build takes more than ${MAX_UNPACKED_BUILD_BYTES / 1024 ** 3} GB unpacked.`, "local-install");
    }
    await refuseOutsideLinks(dir);
    const app = await findApp(dir);
    if (!app) throw new DeviceError(400, "The build has no .app inside: an iOS build is a zipped simulator .app.", "local-install");
    const { stdout } = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Info.plist")]);
    const bundle = stdout.trim();
    if (MY || approve) {
      const [sha256, name, version] = await Promise.all([sha256Of(own), plistValue(app, "CFBundleDisplayName"), plistValue(app, "CFBundleShortVersionString")]);
      const build = {
        sha256,
        name: name || (await plistValue(app, "CFBundleName")) || path.basename(app, ".app"),
        version: version || (await plistValue(app, "CFBundleVersion")),
        bundleId: bundle,
      };
      if (!approve || !(await approve(build))) throw new DeviceError(403, NOT_APPROVED, "build-not-approved");
    }
    return { app, bundle, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/** Installs a build prepareIos made ready on a simulator; returns its bundle id. */
async function installIos(udid, { app, bundle }, { fresh }) {
  if (fresh) await run("xcrun", ["simctl", "uninstall", udid, bundle]).catch(() => {});
  await run("xcrun", ["simctl", "install", udid, app], { timeout: 180_000 }).catch((e) => {
    throw new DeviceError(502, `The app could not be installed on the simulator: ${String(e.stderr || e.message).trim().slice(-300)}`, "local-install");
  });
  return bundle;
}

/** The bytes of the files under a folder, links not followed. */
async function unpackedBytes(dir) {
  let total = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) total += (await fs.lstat(path.join(e.parentPath ?? e.path, e.name)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

/**
 * A build is an app, not a way into the computer's files: a link inside the zip that points outside it (to the
 * person's home, a key, another app) refuses the build before anything is installed.
 */
async function refuseOutsideLinks(dir) {
  const root = await fs.realpath(dir);
  for (const e of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isSymbolicLink()) continue;
    const at = path.join(e.parentPath ?? e.path, e.name);
    const target = await fs.realpath(at).catch(() => null);
    if (!target || (target !== root && !target.startsWith(root + path.sep))) {
      throw new DeviceError(400, "The build has a link to a file outside it. An iOS build is a zipped simulator .app, with nothing that points outside it.", "local-install");
    }
  }
}

async function findApp(dir, depth = 0) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === "__MACOSX") continue;
    const p = path.join(dir, e.name);
    if (e.name.endsWith(".app")) return p;
    if (depth < 2) {
      const found = await findApp(p, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// ---------- public ----------
/**
 * A device for a session: borrowed (booted if none is free) and with the build installed.
 * The instance has the same shape as a cloud device's, plus `local: true` and the app id.
 * `allowed`: the ids the person picked (null = all, as in local development). `approve(build)`: the person's
 * answer before an iOS build is installed (buildApprovals in host-guard.mjs).
 */
export async function createLocal(platform, buildFile, opts) {
  // An iOS build is ready and approved before a simulator is claimed, copied or booted: the person's answer and the
  // boot do not add up, and no simulator is held while they decide.
  const ios = platform === "ios" && buildFile ? await prepareIos(buildFile, opts) : null;
  try {
    return await claimAndInstall(platform, buildFile, ios, opts);
  } finally {
    await ios?.cleanup();
  }
}

function claimAndInstall(platform, buildFile, ios, { owner, hardTimeout, os: wantOs, device: kind, deviceId = null, fresh = false, allowed = null }) {
  const started = Date.now();
  return exclusive(async () => {
    let serial;
    /** An iOS simulator still to boot, once it is this session's. */
    let boot = null;
    /** What the person sees of the device: its name, model and system version. */
    let shown = { name: null, model: null, os: null };
    if (platform === "android") {
      serial = deviceId ? await chosenAndroid(String(deviceId), allowed) : allowed ? await pickAndroid(allowed) : ((await adbDevices()).find((s) => !claimed.has(s)) ?? (await bootAndroid()));
      shown = await androidShown(serial);
    } else {
      const list = await simulators();
      const chosen = deviceId ? chosenSimulator(list, String(deviceId), allowed) : null;
      let sim = deviceId ? chosen.sim : pickSimulator(list, { kind, os: wantOs, allowed });
      // Every shared one in use: a copy of one; a chosen one in use: a copy of that one.
      const base = deviceId ? chosen.copyOf : !sim && allowed ? copyBase(list, { kind, os: wantOs, allowed }) : null;
      if (base) sim = await copySimulator(base);
      if (!sim) throw new DeviceError(409, `Every ${kind === "tablet" ? "iPad" : "iPhone"} simulator on this computer is in use, or Xcode has none. Add one in Xcode (Window, Devices and Simulators).`, "no-local-device");
      if (allowed && sim.state !== "Booted") hostBooted.add(sim.udid);
      serial = sim.udid;
      shown = { name: (base ? base.name : sim.name) ?? null, model: sim.model ?? null, os: sim.osFull ?? sim.os ?? null };
      boot = sim;
    }
    claimed.set(serial, owner);
    return { serial, shown, boot };
  }).then(async ({ serial, shown, boot }) => {
    try {
      // Claimed above, booted here: a team's simulators boot side by side, not one after another.
      if (boot) await bootIos(boot);
      const appId = buildFile ? (platform === "android" ? await installAndroid(serial, buildFile, { fresh }) : await installIos(serial, ios, { fresh })) : null;
      const inst = {
        id: serial,
        platform,
        local: true,
        region: "local",
        stream: null,
        live: "frames",
        bootMs: Date.now() - started,
        // Its time limit counts from now: waiting for the lock or a boot is not time on the device.
        createdAt: Date.now(),
        hardTimeout,
        os: shown.os ?? wantOs ?? null,
        device: kind === "tablet" ? "tablet" : "phone",
        // The person's own device: shown by its name and model ("My iPhone", "iPhone 17 Pro").
        deviceName: shown.name,
        deviceModel: shown.model,
        // The AVD an emulator runs, read now: a stuck one restarts as this AVD, never another.
        avd: platform === "android" && !isPhone(serial) ? shown.name : null,
        tunnel: null,
        serial,
        appId,
      };
      log("local", platform, serial, `ready in ${(inst.bootMs / 1000).toFixed(1)} s`, appId ? `(${appId})` : "");
      return inst;
    } catch (e) {
      claimed.delete(serial);
      dropCopy(serial);
      throw e;
    }
  });
}

/** Whether adb still reaches inside a device: the trivial command answers within a few seconds. */
export async function androidAlive(serial) {
  // Two tries: one slow answer while the device works hard is not a stuck emulator, and a restart loses its state.
  for (let i = 0; i < 2; i++) {
    if (await run("adb", ["-s", serial, "shell", "echo", "ok"], { timeout: 8_000 }).then((r) => r.stdout.trim() === "ok", () => false)) return true;
  }
  return false;
}

/**
 * A session's emulator whose adb stopped answering inside (watchDevice in host-guard.mjs): its console still
 * answers, so it is shut down and another copy of the same AVD boots for the same session, with the build installed
 * fresh. The instance keeps its identity for the session; only its serial changes. A phone on USB cannot be
 * restarted from here: the person has to.
 */
export async function reviveLocal(inst, buildFile) {
  const old = inst.serial;
  if (inst.platform !== "android" || isPhone(old)) {
    throw new DeviceError(503, "The phone stopped answering over USB. Ask the person to unlock it or plug it in again; do not call the device again in this turn.", "device-stuck");
  }
  // Only the AVD the person shared: unknown, nothing boots in its place.
  const avd = inst.avd || (await avdName(old));
  if (!avd) throw new DeviceError(503, "The emulator stopped answering and which one it was could not be read. Ask the person to restart it; do not call the device again in this turn.", "device-stuck");
  const owner = claimed.get(old);
  log("local: emulator stopped answering, restarting", old, avd || "");
  await run("adb", ["-s", old, "emu", "kill"], { timeout: 10_000 }).catch(() => {});
  claimed.delete(old);
  hostBooted.delete(old);
  // Gone from adb before another copy boots: a new emulator may take the same port, and so the same serial.
  for (let i = 0; i < 15 && (await adbDevices()).includes(old); i++) await sleep(1000);
  const serial = await exclusive(async () => {
    const s = await bootAndroid([avd]);
    claimed.set(s, owner);
    return s;
  });
  const appId = buildFile ? await installAndroid(serial, buildFile, { fresh: true }) : null;
  Object.assign(inst, { id: serial, serial, avd, appId: appId ?? inst.appId });
  log("local: emulator restarted", old, "→", serial);
  return inst;
}

/** Gives a device back: it keeps running for the next session. */
export function releaseLocal(inst) {
  if (!inst?.local) return;
  claimed.delete(inst.serial);
  log("local device released", inst.serial);
  dropCopy(inst.serial);
}

/**
 * The computer's devices, for `pluswithai device connect` to list:
 * running Android devices
 * and AVDs not running, iOS simulators. USB phones are marked, so the CLI
 * never picks one for the person, and say whether their screen is locked;
 * `state: "booted"` is one open now.
 */
export async function listLocalDevices() {
  const serials = await adbDevices();
  for (const serial of phones.keys()) if (!serials.includes(serial)) phones.delete(serial);
  const android = await Promise.all(
    serials.map(async (serial) => {
      if (isPhone(serial)) {
        const [{ name, os }, locked] = await Promise.all([phoneShown(serial), phoneLocked(serial)]);
        return { id: serial, name: name ?? serial, platform: "android", ...(os ? { os } : {}), state: "booted", usb: true, ...(locked === null ? {} : { locked }), avd: "" };
      }
      const avd = await avdName(serial);
      return { id: serial, name: avd || serial, platform: "android", state: "booted", avd };
    }),
  );
  const off = (await listAvds())
    .filter((name) => !android.some((d) => d.avd === name))
    .map((name) => ({ id: name, name, platform: "android", state: "off" }));
  const ios = (await simulators()).filter((d) => !copyOwnerPid(d.name)).map((d) => ({
    id: d.udid,
    name: d.name,
    platform: "ios",
    model: d.model || undefined,
    os: d.osFull || undefined,
    state: d.state === "Booted" ? "booted" : "off",
  }));
  return [...android.map(({ avd, ...d }) => d), ...off, ...ios];
}

/** The screen as an image (PNG on Android, JPEG on iOS). */
export async function localFrame(inst, tmpDir) {
  if (inst.platform === "android") {
    const { stdout } = await run("adb", ["-s", inst.serial, "exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 15_000 });
    return stdout;
  }
  await fs.mkdir(tmpDir, { recursive: true });
  const file = path.join(tmpDir, `frame-${inst.serial}-${Date.now()}.jpg`);
  try {
    await run("xcrun", ["simctl", "io", inst.serial, "screenshot", "--type=jpeg", file], { timeout: 15_000 });
    return await fs.readFile(file);
  } finally {
    await fs.rm(file, { force: true });
  }
}

/** The tested app's recent errors on a simulator: its own log and its own processes, never another app's. */
export async function localIosErrors(inst, appId, lines = 60) {
  const appPath = appId ? await run("xcrun", ["simctl", "get_app_container", inst.serial, appId, "app"]).then((r) => r.stdout.trim(), () => null) : null;
  const predicate = iosAppErrorPredicate(appId, appPath);
  if (!predicate) return [];
  const { stdout } = await run("xcrun", ["simctl", "spawn", inst.serial, "log", "show", "--last", "3m", "--style", "compact", "--predicate", predicate], { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((l) => l.trim()).filter((l) => l && !/^(Timestamp|Filtering the log)/.test(l)).slice(-lines);
}

/**
 * Records the screen until stop(): simctl on iOS, scrcpy on Android (adb's own
 * screenrecord stops after 3 minutes). stop() resolves when the file is complete.
 */
export async function startLocalRecording(inst, file) {
  let proc;
  if (inst.platform === "ios") {
    proc = spawn("xcrun", ["simctl", "io", inst.serial, "recordVideo", "--codec=h264", "--force", file], { stdio: ["ignore", "pipe", "pipe"] });
  } else {
    const has = await run("scrcpy", ["--version"]).then(() => true, () => false);
    if (!has) throw new DeviceError(501, "Recording a local Android device needs scrcpy (brew install scrcpy).", "no-scrcpy");
    proc = spawn("scrcpy", ["-s", inst.serial, "--no-playback", "--no-window", "--no-audio", "--no-control", "--record", file], { stdio: ["ignore", "pipe", "pipe"] });
  }
  let out = "";
  proc.stdout.on("data", (d) => (out = (out + d).slice(-2000)));
  proc.stderr.on("data", (d) => (out = (out + d).slice(-2000)));
  const exited = new Promise((resolve) => proc.on("exit", resolve));
  // A recorder that dies at once (no device, bad flags) says so here.
  const early = await Promise.race([exited.then((c) => ({ c })), sleep(1500).then(() => null)]);
  if (early) throw new DeviceError(502, `The recording would not start: ${out.trim().slice(-300)}`, "local-record");
  return {
    async stop() {
      proc.kill("SIGINT");
      const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
      if (!done) proc.kill("SIGKILL");
    },
  };
}
