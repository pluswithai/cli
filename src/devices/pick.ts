/**
 * Which of this computer's devices to share. A running emulator or simulator
 * may be in use by the person right now: it is offered only when asked for
 * (--use-open) or named (--device). A phone on USB is the person's own: it is
 * in the list to pick from, never picked for them, and "every device" leaves
 * it out unless they ask for it (--use-usb).
 */
import type { Choice } from "../prompts.js";
import type { HostDevice } from "./host.js";

export interface PickOpts {
  /** Ids named with --device: exactly these, no questions. */
  devices: string[];
  /** --all: every offered device, no questions. */
  all: boolean;
  /** Offer emulators and simulators that are running now. */
  useOpen: boolean;
  /** "Every device" (--all, or "all" as an answer) takes the phones on USB too. */
  useUsb: boolean;
  /** Whether the terminal can ask. */
  tty: boolean;
  /** Asks one question and returns the answer. */
  ask(question: string): Promise<string>;
  /** Asks with a checkbox list and returns the picked flags; absent where keys cannot be read one by one. */
  check?(question: string, choices: Choice[]): Promise<boolean[]>;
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
const runningNow = (d: HostDevice) => (d.booted && !d.usb ? ", running" : "");

/** The numbered list the person picks from. */
export function pickLines(devices: HostDevice[]): string[] {
  return devices.map((d, i) => `${String(i + 1).padStart(2)}. ${d.name}  ${kind(d)}${runningNow(d)}  [${d.id}]`);
}

/** The checkbox list: nothing is picked at first. */
export function pickChoices(devices: HostDevice[]): Choice[] {
  const rows = devices.map((d) => ({
    id: d.id,
    label: d.name,
    // Simulators of one name are told apart by their iOS; a phone says what sharing it means.
    hint: d.usb ? [d.os && `Android ${d.os}`, "USB", "one agent, sees the whole screen"].filter(Boolean).join(" · ") : `${d.os ? kind(d).replace("iOS", `iOS ${d.os}`) : kind(d)}${runningNow(d)}`,
  }));
  return rows.map(({ id, label, hint }) => {
    const twins = rows.filter((r) => r.label === label && r.hint === hint).length > 1;
    return { label, hint: twins ? `${hint}  [${id}]` : hint, checked: false };
  });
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
    if (missing.length) {
      const here = devices.map((d) => `\n  ${d.id}${d.name === d.id ? "" : `  ${d.name}`}  ${kind(d)}`).join("");
      throw new PickError(`Not a device on this computer: ${missing.join(", ")}.${here ? ` Its devices, by id:${here}` : ' Run "pluswithai doctor".'}`);
    }
    return devices.filter((d) => opts.devices.includes(d.id));
  }
  if (!devices.length) throw new PickError("No emulator, simulator or phone found on this computer. Run \"pluswithai doctor\".");
  const asks = !opts.all && opts.tty;
  const offered = offerable(devices, { useOpen: opts.useOpen, useUsb: opts.useUsb || asks });
  const leftOut = leftOutHint(devices, offered);
  if (!offered.length) throw new PickError(`No device to share.${leftOut}`);
  if (opts.all) return offered;
  if (!opts.tty) throw new PickError("No terminal to ask which devices to share: pass --device <id> or --all.");

  const question = "Which devices do you want to share?";
  if (opts.check) {
    if (leftOut) opts.log(leftOut.trim());
    const flags = await opts.check(question, pickChoices(offered));
    return offered.filter((_d, i) => flags[i]);
  }
  opts.log(question, "question");
  for (const row of pickLines(offered)) opts.log(`  ${row}`);
  if (leftOut) opts.log(leftOut.trim());
  // One word never shares the person's own phone, unless they said so with --use-usb.
  const every = offerable(offered, { useOpen: true, useUsb: opts.useUsb });
  const orAll = every.length === offered.length ? ', or "all"' : every.length ? ', or "all" but the phones on USB' : "";
  const answer = (await opts.ask(`Numbers separated by commas${orAll}: `)).trim().toLowerCase();
  if (!answer) throw new PickError("No device picked: nothing to share.");
  if (answer === "all" && every.length) return every;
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
