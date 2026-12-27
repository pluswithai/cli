/**
 * How `pluswithai device connect` looks.
 *
 * - plain (a pipe, CI, NO_COLOR): one line per thing that happens, the text scripts and logs already read.
 * - live (a terminal): the CLI's look for a command a person leaves open (style.ts). The name in block letters;
 *   each start-up step with a spinner until it is done; the orders as they come; at the bottom, redrawn in
 *   place, what is under way now and one status line; a summary box when it stops.
 *
 * Both print what the link and errors carry only once it is safe: a link's text on one row, an error without
 * control characters (its new lines stay, for a process's last lines of output).
 */
import { clock } from "../hunt-view.js";
import { bannerLines, boxLines, liveBlock, paintLine, PAD } from "../style.js";
import { oneLine, palette, plain, SPINNER } from "../terminal.js";
import { wordmarkLines, type ColorDepth } from "../wordmark.js";
import { doctorText, type DoctorResult } from "./doctor.js";
import { linkText, type LinkEvent } from "./connect.js";
import type { PhoneNews } from "./phones.js";

export interface DeviceView {
  /** A question's text as it is asked, after anything redrawn in place is put away. */
  question(text: string): string;
  /** Runs a key-by-key question: nothing is drawn while it is open, and what came meanwhile is printed after. */
  pause<T>(ask: () => Promise<T>): Promise<T>;
  /** The command starts, on the computer people know by this name. */
  header(computer: string): void;
  /** A start-up step is under way ("Checking this computer…"). */
  step(label: string): void;
  /** Nothing here can be shared: the doctor's report says what is missing. */
  notReady(doctor: DoctorResult): void;
  ready(doctor: DoctorResult): void;
  /** A line as it is (the list to pick from, an install's progress); "question" heads a list to answer. */
  info(text: string, kind?: "question"): void;
  sharing(names: string[], computer: string): void;
  /** Something that happens on the link to the server. */
  link(event: LinkEvent): void;
  /** A shared phone was unplugged or locked, or can be used again. */
  phone(news: PhoneNews): void;
  error(text: string): void;
  /** Ctrl+C: the sessions end and the devices this CLI started are shut down. */
  stopping(): void;
  /** One thing shut down or removed on the way out. */
  cleaned(text: string, what: "device" | "copy"): void;
  stopped(): void;
  /** The command is over, however it ended: nothing is redrawn after this. */
  close(): void;
}

const lowMemory = (gb: number) => `This computer has ${gb} GB of memory: 16 GB or more is recommended, so hunts may be slow.`;
const STOPPING = "Stopping: ending the sessions and shutting down the devices this CLI started…";
/** The step shown while the host stops and what this CLI started is shut down. */
export const STOPPING_STEP = "Stopping the devices this CLI started…";

export function plainDeviceView(out: (text: string) => void, err: (text: string) => void): DeviceView {
  return {
    question: (text) => text,
    pause: (ask) => ask(),
    header: () => {},
    step: () => {},
    notReady: (doctor) => out(doctorText(doctor)),
    ready: (doctor) => {
      if (doctor.ramGb < 16) out(lowMemory(doctor.ramGb));
    },
    info: (text) => out(text),
    sharing: (names, computer) => out(`Sharing ${names.join(", ")} as "${computer}".`),
    link: (event) => {
      const text = linkText(event);
      if (text) out(oneLine(text));
    },
    phone: (news) => {
      out(news.text);
      if (news.tip) out(news.tip);
    },
    error: (text) => err(`error: ${plain(text)}`),
    stopping: () => out(STOPPING),
    cleaned: (text) => out(text),
    stopped: () => out("Stopped."),
    close: () => {},
  };
}

export interface LiveTerminal {
  write(text: string): void;
  /** Calls `tick` every `ms` until the returned function is called. */
  every(ms: number, tick: () => void): () => void;
  columns(): number;
  /** Exact colours (truecolor) or the nearest of 256, for the name in block letters. */
  depth: ColorDepth;
  now(): number;
}

/** A call under way is shown at the bottom once it has lasted this long: most answer sooner. */
export const BUSY_AFTER_MS = 1000;
/** Calls under way listed at the bottom; the rest are counted on one line. */
export const BUSY_ROWS = 4;
export const TICK_MS = 100;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "under a minute", "42 min", "1 h 05 min". */
export function sharedFor(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export function liveDeviceView(term: LiveTerminal, err: (text: string) => void): DeviceView {
  const p = palette(true, term.depth);
  const block = liveBlock({ write: term.write, live: true, columns: term.columns() });
  let frame = 0;
  let step: string | null = null;
  let stopTicking: (() => void) | null = null;
  /** When the server first took this computer; null until then. */
  let connectedAt: number | null = null;
  let online = false;
  let shared = 0;
  /** Of the shared devices, the phones that are unplugged now. */
  let away = 0;
  /** After an error that ends the command: only a step is drawn from then on. */
  let over = false;
  /** While a question is open: lines to print once it is answered. */
  let held: string[] | null = null;
  const busy = new Map<string, { who: string; words: string; since: number }>();
  const done = { actions: 0, runs: 0, devices: 0, copies: 0 };

  const spin = () => p.cyan(SPINNER[frame % SPINNER.length]!);
  const bottom = (): string[] => {
    if (step) return [`${PAD}${spin()} ${p.dim(step)}`];
    if (connectedAt === null || over) return [];
    const now = term.now();
    const slow = [...busy.values()].filter((b) => now - b.since >= BUSY_AFTER_MS);
    const rows = slow.slice(0, BUSY_ROWS).map((b) => `${PAD}${spin()} ${b.who ? `${b.who} ${p.dim("·")} ` : ""}${p.dim(`${b.words}…`)}`);
    if (slow.length > BUSY_ROWS) rows.push(`${PAD}${p.dim(`  and ${slow.length - BUSY_ROWS} more`)}`);
    const status = online
      ? shared && away === shared
        ? `${p.yellow("●")} ${p.bold(p.yellow("NO DEVICE"))} ${p.dim(`· plug the phone in again · ${clock(now - connectedAt)} · Ctrl+C to stop`)}`
        : `${p.green("●")} ${p.bold(p.green("SHARING"))} ${p.dim(`· ${plural(shared - away, "device")} · ${clock(now - connectedAt)} · Ctrl+C to stop`)}`
      : `${p.yellow("●")} ${p.bold(p.yellow("RECONNECTING"))} ${p.dim("· your devices stay as they are · Ctrl+C to stop")}`;
    return ["", ...rows, PAD + status];
  };
  const print = (above: string[]) => {
    if (held) held.push(...above);
    else block.render(above, bottom());
  };
  const mark = { ok: p.green("✓"), warn: p.yellow("!"), ask: p.cyan("?") };

  return {
    question: (text) => {
      step = null;
      block.clear();
      return PAD + text;
    },
    pause: async (ask) => {
      // The step that led to the question is over, as with question().
      step = null;
      held = [];
      block.clear();
      try {
        return await ask();
      } finally {
        const above = held;
        held = null;
        print(above);
      }
    },
    header: (computer) => {
      print(["", ...bannerLines(p, wordmarkLines(term.depth), term.columns()), `${PAD}${p.dim(`device connect · ${computer}`)}`, ""]);
      stopTicking = term.every(TICK_MS, () => {
        // A question is open: the terminal is its own until it is answered.
        if (held) return;
        frame++;
        block.resize(term.columns());
        print([]);
      });
    },
    step: (label) => {
      step = label;
      print([]);
    },
    notReady: (doctor) => {
      step = null;
      print(doctorText(doctor).split("\n").map((l) => (l ? PAD + paintLine(p, l) : l)));
    },
    ready: (doctor) => {
      const platforms = [doctor.platforms.android ? "Android" : "", doctor.platforms.ios ? "iOS" : ""].filter(Boolean).join(", ");
      print([`${PAD}${mark.ok} Computer ready ${p.dim(`· ${platforms} · ${doctor.ramGb} GB`)}`, ...(doctor.ramGb < 16 ? [`${PAD}${mark.warn} ${lowMemory(doctor.ramGb)}`] : [])]);
    },
    info: (text, kind) => {
      if (kind === "question") step = null;
      print([kind === "question" ? `${PAD}${mark.ask} ${text}` : PAD + text]);
    },
    sharing: (names) => {
      shared = names.length;
      print([`${PAD}${mark.ok} Sharing ${names.join(", ")}`]);
    },
    link: (event) => {
      switch (event.type) {
        case "connected":
          step = null;
          online = true;
          connectedAt ??= term.now();
          return print([`${PAD}${mark.ok} ${event.again ? "Connected again" : `Connected ${p.dim("· your devices are ready for tests and hunts")}`}`]);
        case "lost":
          step = null;
          online = false;
          busy.clear();
          return print([`${PAD}${mark.warn} ${event.ever ? "Connection lost" : "Could not connect"}: ${oneLine(event.trouble)}. Trying again in ${event.seconds} s…`]);
        case "server":
          return print([`${PAD}${p.dim(`Server: ${oneLine(event.message)}`)}`]);
        case "order": {
          const o = event.order;
          done.actions++;
          if (o.run) done.runs++;
          const who = o.who ? `${oneLine(o.who).split(" · ").join(` ${p.dim("·")} `)} ${p.dim("·")} ` : "";
          return print([`${PAD}${p.dim(o.stamp)}  ${who}${oneLine(o.words)}${o.failed ? `  ${p.red(o.failed)}` : ""}${oneLine(event.suffix)}`]);
        }
        case "busy":
          return void busy.set(event.id, { who: oneLine(event.who), words: oneLine(event.words), since: term.now() });
        case "idle":
          return void busy.delete(event.id);
      }
    },
    phone: (news) => {
      away = news.away;
      print([`${PAD}${news.good ? mark.ok : mark.warn} ${news.text}`, ...(news.tip ? [`${PAD}  ${p.dim(news.tip)}`] : [])]);
    },
    error: (text) => {
      step = null;
      over = true;
      block.clear();
      err(`error: ${plain(text)}`);
    },
    stopping: () => {
      busy.clear();
      step = STOPPING_STEP;
      print([]);
    },
    cleaned: (_text, what) => {
      if (what === "copy") done.copies++;
      else done.devices++;
    },
    stopped: () => {
      step = null;
      block.clear();
      if (connectedAt === null) return term.write(`${PAD}Stopped.\n`);
      const rows = [
        `Shared for ${sharedFor(term.now() - connectedAt)}`,
        `${plural(done.actions, "action")} · ${plural(done.runs, "saved test run")}`,
        ...(done.devices || done.copies
          ? [[done.devices ? `Shut down ${plural(done.devices, "device")}` : "", done.copies ? `removed ${plural(done.copies, "simulator copy", "simulator copies")}` : ""].filter(Boolean).join(" · ")]
          : []),
      ];
      const w = Math.max(...rows.map((r) => r.length), "Summary".length + 4) + 2;
      term.write(`\n${boxLines(p, "Summary", rows.map((text) => ({ text })), w).join("\n")}\n`);
    },
    close: () => {
      stopTicking?.();
      stopTicking = null;
      step = null;
      block.clear();
    },
  };
}
