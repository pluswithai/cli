/**
 * What a terminal gets that a log does not, in one place for every command:
 * ANSI colours, the spinner, cutting text to a width, and the rules that say
 * when to use them. No dependency.
 *
 * - colour: never with NO_COLOR; with FORCE_COLOR (not "0"/"false"), even
 *   into a pipe; otherwise only on a terminal.
 * - rich output (relative dates, cut-down URLs, hidden empty columns): a
 *   terminal that is not CI, without NO_COLOR. Pipes, CI and NO_COLOR get the
 *   plain text scripts already read.
 */
import { colorCode, type ColorDepth } from "./wordmark.js";
import type { Severity } from "./client.js";
import { loopbackHost, type Env } from "./config.js";

export const ESC = "\u001b[";

/**
 * Text from the server or a device, safe to print: no control characters (escape sequences that could move the
 * cursor, rewrite the screen, set the window title or a hyperlink) and no bidirectional overrides. Tabs and new
 * lines stay.
 */
export const plain = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");

/** Text safe to print on one row: plain(), with tabs and new lines as spaces. */
export const oneLine = (text: string): string => plain(text).replace(/[\t\n]/g, " ");

/** A link from the server, only when it is https (or http on this computer): anything else is not shown as a link. */
export function webLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || (u.protocol === "http:" && loopbackHost(u.hostname))) return plain(u.toString());
  } catch {
    // not a URL
  }
  return null;
}
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export type Paint = (text: string) => string;
type SeverityPaint = Record<Severity, Paint>;
export interface Palette {
  bold: Paint;
  dim: Paint;
  green: Paint;
  red: Paint;
  yellow: Paint;
  blue: Paint;
  link: Paint;
  cyan: Paint;
  /** The severities' own colours: high red, medium amber, low yellow. */
  sev: SeverityPaint;
}

/** high #ef4444, medium #f59e0b, low #eab308. */
export const SEVERITY_HEX: Record<Severity, string> = { high: "#ef4444", medium: "#f59e0b", low: "#eab308" };

export function palette(color: boolean, depth: ColorDepth = "256"): Palette {
  const wrap = (open: string) => (text: string) => (color ? `${ESC}${open}m${text}${ESC}0m` : text);
  const bySev = (paint: (hex: string) => Paint): SeverityPaint => ({
    high: paint(SEVERITY_HEX.high),
    medium: paint(SEVERITY_HEX.medium),
    low: paint(SEVERITY_HEX.low),
  });
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    green: wrap("32"),
    red: wrap("31"),
    yellow: wrap("33"),
    blue: wrap("34"),
    link: wrap("4;36"),
    cyan: wrap("36"),
    sev: bySev((hex) => wrap(colorCode(38, hex, depth))),
  };
}

/** `text` cut to `max` characters, with an ellipsis when it was longer. */
export function fit(text: string, max: number): string {
  if (max < 2) return "";
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const off = (value: string | undefined) => value === undefined || value === "" || value === "0" || value === "false";

/** A CI log (CI set to anything but "", "0" or "false"). */
export const isCi = (env: Env): boolean => !off(env.CI);

/** Whether to paint: NO_COLOR wins, FORCE_COLOR forces, else only a terminal. */
export const colorOn = (tty: boolean, env: Env): boolean => env.NO_COLOR === undefined && (tty || !off(env.FORCE_COLOR));

/** Terminal-only layout (relative dates, cut-down URLs, hidden empty columns): never in CI or with NO_COLOR. */
export const richOn = (tty: boolean, env: Env): boolean => tty && !isCi(env) && env.NO_COLOR === undefined;

/** Clears the current line (the spinner's). */
export const CLEAR_LINE = `\r${ESC}2K`;

export interface SpinnerOut {
  write(text: string): void;
  /** Calls `tick` every `ms` until the returned function is called. */
  every(ms: number, tick: () => void): () => void;
}

/**
 * A spinner with a label on one line of stderr. It draws from its first tick
 * on, so an answer that comes at once never shows it; stop() clears its line
 * (only if it drew) and can be called more than once.
 */
export function startSpinner(out: SpinnerOut, label: string): () => void {
  let frame = 0;
  let cancel: (() => void) | null = out.every(80, () => out.write(`${CLEAR_LINE}${SPINNER[frame++ % SPINNER.length]} ${label}`));
  return () => {
    if (!cancel) return;
    cancel();
    cancel = null;
    if (frame > 0) out.write(CLEAR_LINE);
  };
}

/** The spinner while `work` runs, cleared before anything else is printed, result or error. */
export async function withSpinner<T>(out: SpinnerOut, label: string, work: () => Promise<T>): Promise<T> {
  const stop = startSpinner(out, label);
  try {
    return await work();
  } finally {
    stop();
  }
}

const UNITS: Array<[string, number]> = [
  ["year", 365.25 * 86400],
  ["month", 30.44 * 86400],
  ["week", 7 * 86400],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/** "just now", "5 minutes ago", "2 weeks ago", "3 years ago": the largest whole unit. */
export function relativeTime(at: number, now: number): string {
  const s = Math.floor((now - at) / 1000);
  if (s < 45) return "just now";
  const [unit, size] = UNITS.find(([, seconds]) => s >= seconds)!;
  const n = Math.floor(s / size);
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}
