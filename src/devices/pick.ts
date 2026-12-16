/**
 * Which of this computer's devices to share. By default only emulators and
 * simulators that are not running: a running one, or a phone on USB, may be
 * in use by the person right now. They are offered only when asked for
 * (--use-open, --use-usb) or named one by one (--device).
 */
import type { HostDevice } from "./host.js";

export interface PickOpts {
  /** Ids named with --device: exactly these, no questions. */
  devices: string[];
  /** --all: every offered device, no questions. */
  all: boolean;
  /** Offer emulators and simulators that are running now. */
  useOpen: boolean;
  /** Offer phones on USB. */
  useUsb: boolean;
  /** Whether the terminal can ask. */
  tty: boolean;
  /** Asks one question and returns the answer. */
  ask(question: string): Promise<string>;
  /** Prints one line; "question" marks the one that heads the list to answer. */
  log(text: string, kind?: "question"): void;
}

export class PickError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PickError";
  }
}

/** The devices offered under these options. */
export function offerable(devices: HostDevice[], opts: { useOpen: boolean; useUsb: boolean }): HostDevice[] {
  return devices.filter((d) => (d.usb ? opts.useUsb : !d.booted || opts.useOpen));
}

const kind = (d: HostDevice) => {
  const base = d.platform === "ios" ? "iOS simulator" : d.usb ? "Android phone (USB)" : "Android emulator";
  return d.model && d.model !== d.name ? `${base}, ${d.model}` : base;
};

/** The numbered list the person picks from. */
export function pickLines(devices: HostDevice[]): string[] {
  return devices.map((d, i) => `${String(i + 1).padStart(2)}. ${d.name}  ${kind(d)}${d.booted && !d.usb ? ", running" : ""}  [${d.id}]`);
}

function leftOutHint(devices: HostDevice[], offered: HostDevice[]): string {
  const left = devices.filter((d) => !offered.includes(d));
  const open = left.filter((d) => !d.usb).length;
  const usb = left.length - open;
  const parts = [open ? `${open} running (--use-open)` : "", usb ? `${usb} on USB (--use-usb)` : ""].filter(Boolean);
  return parts.length ? ` Left out: ${parts.join(", ")}.` : "";
}

/**
 * The picked devices. Throws PickError when nothing is picked, or the pick cannot be made. A phone on USB is the
 * person's own: the agent sees and drives its whole screen, not only the app, so that is said before it is shared.
 */
export async function pickDevices(devices: HostDevice[], opts: PickOpts): Promise<HostDevice[]> {
  const picked = await choose(devices, opts);
  const phones = picked.filter((d) => d.usb).map((d) => d.name);
  if (phones.length) {
    opts.log(`Shared: ${phones.join(", ")}. The agent sees and controls the whole screen of a shared phone, not only your app. Close personal apps and notifications on it first.`);
  }
  return picked;
}

async function choose(devices: HostDevice[], opts: PickOpts): Promise<HostDevice[]> {
  if (opts.devices.length) {
    const missing = opts.devices.filter((id) => !devices.some((d) => d.id === id));
    if (missing.length) throw new PickError(`Not a device on this computer: ${missing.join(", ")}. Run without --device to see the list.`);
    return devices.filter((d) => opts.devices.includes(d.id));
  }
  if (!devices.length) throw new PickError("No emulator or simulator found on this computer. Run \"pluswithai doctor\".");
  const offered = offerable(devices, opts);
  if (!offered.length) throw new PickError(`No device to share.${leftOutHint(devices, offered)}`);
  if (opts.all) return offered;
  if (!opts.tty) throw new PickError("No terminal to ask which devices to share: pass --device <id> or --all.");

  opts.log("Which devices do you want to share?", "question");
  for (const row of pickLines(offered)) opts.log(`  ${row}`);
  const hint = leftOutHint(devices, offered);
  if (hint) opts.log(hint.trim());
  const answer = (await opts.ask('Numbers separated by commas, or "all": ')).trim().toLowerCase();
  if (!answer) throw new PickError("No device picked: nothing to share.");
  if (answer === "all") return offered;
  const picked: HostDevice[] = [];
  for (const part of answer.split(",").map((p) => p.trim()).filter(Boolean)) {
    const n = Number(part);
    const row = Number.isInteger(n) ? offered[n - 1] : undefined;
    if (!row) throw new PickError(`"${part}" is not a number from the list.`);
    if (!picked.includes(row)) picked.push(row);
  }
  if (!picked.length) throw new PickError("No device picked: nothing to share.");
  return picked;
}
