/**
 * Questions asked in a terminal, with no dependency: a numbered step header, a checkbox list and a yes/no
 * selector. Each one is drawn under what was printed before, redrawn in place on every key, and replaced by a
 * one-line answer when it is confirmed.
 */
import { emitKeypressEvents } from "node:readline";
import { ESC, fit, oneLine, type Palette } from "./terminal.js";
import { PAD, rowsOf } from "./style.js";

export interface Key {
  name: string;
  ctrl: boolean;
}

export interface PromptIo {
  write(text: string): void;
  columns: number;
  /** The terminal's height; absent when it is not known. */
  rows?: number | undefined;
  /** Starts raw key reading; calls onKey per key press; returns stop(), which restores the terminal. */
  readKeys(onKey: (key: Key) => void): () => void;
}

export interface Choice {
  label: string;
  hint?: string;
  checked: boolean;
}

const HIDE_CURSOR = `${ESC}?25l`;
const SHOW_CURSOR = `${ESC}?25h`;

/** Numbered step header, e.g. "01/03  Checking this computer". Returns the line (no trailing newline). */
export function stageLine(p: Palette, n: number, total: number, title: string): string {
  const two = (v: number) => String(v).padStart(2, "0");
  return `${PAD}${p.dim(`${two(n)}/${two(total)}`)}  ${p.bold(oneLine(title))}`;
}

const isCancel = (key: Key): boolean => (key.ctrl && key.name === "c") || key.name === "escape";
const isEnter = (key: Key): boolean => key.name === "return" || key.name === "enter";

/**
 * Draws `lines()` and redraws it on every key until `onKey` returns a result (`undefined` keeps it open). The
 * block is then removed, `summary(result)` is printed in its place and the cursor is shown again.
 */
function ask<T>(io: PromptIo, lines: () => string[], onKey: (key: Key) => T | undefined, summary: (result: T) => string | null): Promise<T> {
  return new Promise((resolve) => {
    let height = 0;
    const erase = () => (height ? `${ESC}${height}F${ESC}J` : "");
    const draw = () => {
      const block = lines();
      io.write(erase() + block.map((l) => `${l}\n`).join(""));
      height = block.reduce((n, l) => n + rowsOf(l, io.columns), 0);
    };
    io.write(HIDE_CURSOR);
    draw();
    let done = false;
    const stop = io.readKeys((key) => {
      if (done) return;
      const result = onKey(key);
      if (result === undefined) return draw();
      done = true;
      stop();
      const line = summary(result);
      io.write(erase() + (line === null ? "" : `${line}\n`) + SHOW_CURSOR);
      resolve(result);
    });
  });
}

/**
 * Checkbox list: up/down (and k/j) move, space toggles, "a" toggles all, enter confirms. Resolves the picked flags,
 * or null on Ctrl+C / Escape / "q". Enter with nothing picked resolves an all-false array, or, with `pickFirst`,
 * keeps the list open and shows that text in the footer. A list taller than the terminal shows the part around the
 * cursor: what has scrolled off the screen cannot be redrawn.
 */
export function checklist(io: PromptIo, p: Palette, question: string, choices: Choice[], pickFirst?: string): Promise<boolean[] | null> {
  const picked = choices.map((c) => c.checked);
  const labels = choices.map((c) => oneLine(c.label));
  const title = oneLine(question);
  // The hints start in one column.
  const width = Math.max(0, ...labels.filter((_l, i) => choices[i]!.hint).map((l) => l.length));
  const size = Math.max(3, (io.rows ?? Infinity) - 6);
  const scrolls = choices.length > size;
  let cursor = 0;
  let refused = false;

  const lines = (): string[] => {
    const rows = choices.map((c, i) => {
      const here = i === cursor;
      const box = picked[i] ? p.green("■") : p.dim("□");
      const about = oneLine(c.hint ?? "");
      // A list that scrolls has one row per choice: the margin, the cursor and the box take 6 columns, the gap 2.
      const hint = about ? `${" ".repeat(width - labels[i]!.length)}  ${p.dim(scrolls ? fit(about, io.columns - width - 8) : about)}` : "";
      return `${PAD}${here ? p.cyan("›") : " "} ${box} ${here ? p.bold(labels[i]!) : labels[i]}${hint}`;
    });
    const count = picked.filter(Boolean).length;
    const footer = refused && pickFirst ? p.yellow(pickFirst) : p.dim(`${count}/${choices.length} · ↑↓ move · Space select · a all · Enter confirm`);
    const top = Math.max(0, Math.min(cursor - Math.floor(size / 2), rows.length - size));
    const below = rows.length - top - size;
    const more = (arrow: string, n: number) => (n > 0 ? [`${PAD}  ${p.dim(`${arrow} ${n} more`)}`] : []);
    return [`${PAD}${p.cyan("?")} ${p.bold(title)}`, ...more("↑", top), ...rows.slice(top, top + size), ...more("↓", below), `${PAD}  ${footer}`];
  };

  const onKey = (key: Key): boolean[] | null | undefined => {
    if (isCancel(key) || key.name === "q") return null;
    refused = isEnter(key) && !!pickFirst && !picked.some(Boolean);
    if (refused) return undefined;
    if (isEnter(key)) return [...picked];
    const n = choices.length;
    if (!n) return undefined;
    if (key.name === "up" || key.name === "k") cursor = (cursor - 1 + n) % n;
    else if (key.name === "down" || key.name === "j") cursor = (cursor + 1) % n;
    else if (key.name === "space") picked[cursor] = !picked[cursor];
    else if (key.name === "a") picked.fill(!picked.every(Boolean));
    return undefined;
  };

  const summary = (result: boolean[] | null): string | null => {
    if (!result) return null;
    const names = labels.filter((_l, i) => result[i]);
    return `${PAD}${p.green("✓")} ${title} ${p.dim(names.length ? names.join(", ") : "none")}`;
  };

  return ask(io, lines, onKey, summary);
}

/**
 * Yes/No selector: left/right, h/l, y/n, tab switch; enter confirms. Yes is chosen at first. Null on Ctrl+C / Escape.
 * `detail`: a dim line under the question while it is open.
 */
export function confirm(io: PromptIo, p: Palette, question: string, labels: { yes: string; no: string }, detail?: string): Promise<boolean | null> {
  const title = oneLine(question);
  const yes = oneLine(labels.yes);
  const no = oneLine(labels.no);
  const under = detail === undefined ? [] : [`${PAD}  ${p.dim(oneLine(detail))}`];
  let value = true;

  const option = (text: string, on: boolean) => (on ? `${p.cyan("›")} ${p.bold(text)}` : `  ${p.dim(text)}`);
  const lines = (): string[] => [
    `${PAD}${p.cyan("?")} ${p.bold(title)}`,
    ...under,
    `${PAD}${option(yes, value)}   ${option(no, !value)}`,
    `${PAD}  ${p.dim("←→ choose · Enter confirm")}`,
  ];

  const onKey = (key: Key): boolean | null | undefined => {
    if (isCancel(key)) return null;
    if (isEnter(key)) return value;
    if (key.name === "left" || key.name === "h" || key.name === "y") value = true;
    else if (key.name === "right" || key.name === "l" || key.name === "n") value = false;
    else if (key.name === "tab") value = !value;
    return undefined;
  };

  const summary = (result: boolean | null): string | null => (result === null ? null : `${PAD}${p.green("✓")} ${title} ${p.dim(result ? yes : no)}`);

  return ask(io, lines, onKey, summary);
}

/** The same terminal, where an open question is cancelled (as with Escape) once `signal` aborts. */
export function cancelOnAbort(io: PromptIo, signal: AbortSignal): PromptIo {
  return {
    write: (text) => io.write(text),
    get columns() {
      return io.columns;
    },
    get rows() {
      return io.rows;
    },
    readKeys(onKey) {
      const stop = io.readKeys(onKey);
      // Later, never inside readKeys: the question has its stop() only once readKeys returns.
      const onAbort = () => queueMicrotask(() => onKey({ name: "escape", ctrl: false }));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        signal.removeEventListener("abort", onAbort);
        stop();
      };
    },
  };
}

/**
 * The PromptIo for a real terminal: raw key presses from `stdin`, drawing on `stdout`. While keys are read, an exit
 * of the process shows the cursor again and leaves raw mode; the end of `stdin` cancels the question.
 */
export function nodePromptIo(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): PromptIo {
  return {
    write: (text) => void stdout.write(text),
    get columns() {
      return stdout.columns || 80;
    },
    get rows() {
      return stdout.rows || undefined;
    },
    readKeys(onKey) {
      emitKeypressEvents(stdin);
      const listener = (_text: string | undefined, key: { name?: string; ctrl?: boolean; sequence?: string } | undefined) => {
        if (key) onKey({ name: key.name ?? key.sequence ?? "", ctrl: key.ctrl === true });
      };
      const onEnd = () => onKey({ name: "escape", ctrl: false });
      const onExit = () => {
        stdout.write(SHOW_CURSOR);
        stdin.setRawMode(false);
      };
      stdin.on("keypress", listener);
      stdin.once("end", onEnd);
      process.once("exit", onExit);
      stdin.setRawMode(true);
      stdin.resume();
      return () => {
        stdin.off("keypress", listener);
        stdin.off("end", onEnd);
        process.off("exit", onExit);
        stdin.setRawMode(false);
        stdin.pause();
      };
    },
  };
}
