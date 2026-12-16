/**
 * The CLI's one look, shared by every command:
 *
 * - the two commands a person leaves open (`hunt`, `device connect`) start with the name in block letters, keep a
 *   block redrawn in place at the bottom, and end with a summary box;
 * - the short ones start with the same name in small block letters, the command beside it, and print under it;
 * - the same margin, marks (✓ ✗ ! ●) and colours everywhere.
 *
 * All of it is for a terminal: pipes, CI, NO_COLOR and --json keep the plain text scripts already read.
 */
import { ESC, CLEAR_LINE, type Paint, type Palette } from "./terminal.js";
import { WORDMARK_SMALL_WIDTH, WORDMARK_WIDTH } from "./wordmark.js";

/** Every line starts this far in. */
export const PAD = "  ";

/**
 * How a short command starts: the name in small block letters (`small`, from wordmarkSmallLines) with the command
 * beside its last line. A terminal too narrow for both gets the name as text.
 */
export function brandLines(p: Palette, small: string[], what: string, columns: number): string[] {
  if (columns < PAD.length + WORDMARK_SMALL_WIDTH + 2 + what.length) return [`${PAD}${p.bold(p.green("Pluswithai"))} ${p.dim(`· ${what}`)}`];
  return small.map((line, i) => `${PAD}${line}${i === small.length - 1 ? `  ${p.dim(what)}` : ""}`);
}

/** The name in block letters (`banner`, from wordmarkLines) then an empty line; a terminal too narrow for it gets the name as text. */
export function bannerLines(p: Palette, banner: string[], columns: number): string[] {
  return columns >= PAD.length + WORDMARK_WIDTH ? [...banner.map((line) => `${PAD}${line}`), ""] : [`${PAD}${p.bold(p.green("Pluswithai"))}`];
}

/** A box with its title in the top edge, `w` columns between its sides: the summary a long command ends with. */
export function boxLines(p: Palette, title: string, body: Array<{ text: string; paint?: Paint }>, w: number): string[] {
  const top = PAD + p.green(`╭─ ${title} ${"─".repeat(Math.max(0, w - title.length - 3))}╮`);
  const bottom = PAD + p.green(`╰${"─".repeat(w)}╯`);
  return [top, ...body.map(({ text, paint }) => `${PAD}${p.green("│")} ${(paint ?? ((t: string) => t))(text.padEnd(w - 2))} ${p.green("│")}`), bottom];
}

/** Terminal rows a printed line takes, its escape codes left out and its wrapping counted. */
export function rowsOf(line: string, columns: number): number {
  // eslint-disable-next-line no-control-regex
  const visible = line.replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  return Math.max(1, Math.ceil(visible.length / Math.max(1, columns)));
}

export interface LiveBlock {
  /** Prints `above`, then the block under it. Where nothing is redrawn (`live` false) only `above` is printed. */
  render(above: string[], block: string[]): void;
  /** Removes the block from the screen: what is printed next starts where it was. */
  clear(): void;
  /** The terminal's width now: after a resize the terminal re-wraps the block, so it is measured again. */
  resize(columns: number): void;
}

/** A block of lines kept at the bottom of what a command prints, redrawn in place: cleared, the news printed, drawn again. */
export function liveBlock(out: { write(text: string): void; live: boolean; columns: number }): LiveBlock {
  let w = out.columns;
  let drawn: string[] = [];
  let height = 0;
  const rowsIn = (lines: string[]) => lines.reduce((n, l) => n + rowsOf(l, w), 0);
  return {
    render(above, block) {
      if (!out.live) {
        if (above.length) out.write(above.map((l) => `${l}\n`).join(""));
        return;
      }
      // Nothing new and the block as it is on screen: no write, so an idle terminal does not flicker.
      if (!above.length && height && block.length === drawn.length && block.every((l, i) => l === drawn[i])) return;
      let text = height ? `${ESC}${height}F${ESC}J` : "";
      text += above.map((l) => `${l}\n`).join("");
      text += block.map((l) => `${l}\n`).join("");
      drawn = block;
      height = rowsIn(block);
      if (text) out.write(text);
    },
    clear() {
      if (out.live && height) out.write(`${ESC}${height}F${ESC}J`);
      height = 0;
    },
    resize(columns) {
      if (columns === w) return;
      w = columns;
      height = rowsIn(drawn);
    },
  };
}

/**
 * A short command's lines as a terminal shows them: the mark a line starts with in its colour (✓ green, ✗ red,
 * ! amber) and the level it starts with ("error:" red, "warning:" amber, "note:" dim). The text is not changed.
 */
export function paintLine(p: Palette, text: string): string {
  return text
    .replace(/^(\s*)(✓|✗|!)(?= )/, (_m, lead: string, mark: string) => `${lead}${mark === "✓" ? p.green(mark) : mark === "✗" ? p.red(mark) : p.yellow(mark)}`)
    .replace(/^(error|unexpected error):/, (m) => p.red(m))
    .replace(/^warning:/, (m) => p.yellow(m))
    .replace(/^note:/, (m) => p.dim(m));
}

/**
 * What a short command writes, as a terminal shows it: every line painted (paintLine) and, with `indent`, moved in
 * by the margin. A spinner's frame (it starts by clearing its line) keeps that first, then the margin.
 */
export function styled(p: Palette, indent: boolean): (text: string) => string {
  const pad = indent ? PAD : "";
  return (text) => {
    if (text.startsWith(CLEAR_LINE)) return text.length > CLEAR_LINE.length ? `${CLEAR_LINE}${pad}${text.slice(CLEAR_LINE.length)}` : text;
    return text
      .split("\n")
      .map((l) => (l ? `${pad}${paintLine(p, l)}` : l))
      .join("\n");
  };
}
