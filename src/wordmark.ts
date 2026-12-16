/**
 * The brand in a terminal: "PLUSWITHAI" in block letters in the brand's green gradient, in two sizes: 3 lines × 47
 * columns for the commands a person leaves open, 2 lines × 37 columns for the short ones.
 * And the colour helpers the view shares: exact colours where the
 * terminal has them, else the nearest of xterm's 256.
 */
export type ColorDepth = "truecolor" | "256";

/** COLORTERM=truecolor or 24bit: exact colours; any other terminal gets the nearest of the 256. */
export const colorDepthOf = (colorterm: string | undefined): ColorDepth => (colorterm === "truecolor" || colorterm === "24bit" ? "truecolor" : "256");

const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** The nearest colour of xterm's 256: the 6×6×6 cube or the grey ramp, whichever is closer. */
export function to256(hex: string): number {
  const [r, g, b] = rgbOf(hex);
  const steps = [0, 95, 135, 175, 215, 255];
  const nearest = (v: number) => steps.reduce((best, s, i) => (Math.abs(s - v) < Math.abs(steps[best]! - v) ? i : best), 0);
  const [cr, cg, cb] = [nearest(r), nearest(g), nearest(b)];
  const cube = 16 + 36 * cr + 6 * cg + cb;
  const greyIndex = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)));
  const grey = 8 + greyIndex * 10;
  const dist = (x: number, y: number, z: number) => (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2;
  return dist(grey, grey, grey) < dist(steps[cr]!, steps[cg]!, steps[cb]!) ? 232 + greyIndex : cube;
}

/** The SGR parameters for `hex` as foreground (38) or background (48): exact in truecolor, else the nearest of 256. */
export const colorCode = (layer: 38 | 48, hex: string, depth: ColorDepth) =>
  depth === "truecolor" ? `${layer};2;${rgbOf(hex).join(";")}` : `${layer};5;${to256(hex)}`;

/** A 5-row pixel font for the letters of the name; "#" is a lit pixel. */
const FONT: Record<string, readonly string[]> = {
  P: ["###.", "#..#", "###.", "#...", "#..."],
  L: ["#...", "#...", "#...", "#...", "####"],
  U: ["#..#", "#..#", "#..#", "#..#", ".##."],
  S: [".###", "#...", ".##.", "...#", "###."],
  W: ["#...#", "#...#", "#.#.#", "##.##", "#...#"],
  I: ["###", ".#.", ".#.", ".#.", "###"],
  T: ["###", ".#.", ".#.", ".#.", ".#."],
  H: ["#..#", "#..#", "####", "#..#", "#..#"],
  A: [".##.", "#..#", "####", "#..#", "#..#"],
};

/** The same letters in 4 rows: the small wordmark. */
const SMALL_FONT: Record<string, readonly string[]> = {
  P: ["##.", "#.#", "##.", "#.."],
  L: ["#..", "#..", "#..", "###"],
  U: ["#.#", "#.#", "#.#", "###"],
  S: [".##", "#..", ".##", "##."],
  W: ["#...#", "#.#.#", "#.#.#", ".#.#."],
  I: ["#", "#", "#", "#"],
  T: ["###", ".#.", ".#.", ".#."],
  H: ["#.#", "###", "#.#", "#.#"],
  A: [".#.", "#.#", "###", "#.#"],
};

/** The name's pixels in a font: its rows, the letters one column apart. */
const pixelsOf = (font: Record<string, readonly string[]>): string[] => font.P!.map((_, row) => [..."PLUSWITHAI"].map((letter) => font[letter]![row]).join("."));
const PIXELS = pixelsOf(FONT);
const SMALL_PIXELS = pixelsOf(SMALL_FONT);

/** Columns the wordmark takes. */
export const WORDMARK_WIDTH = PIXELS[0]!.length;
/** Columns the small wordmark takes. */
export const WORDMARK_SMALL_WIDTH = SMALL_PIXELS[0]!.length;

/** The brand's gradient, left to right (the favicon's greens). */
const FROM = [0x14, 0xe6, 0x90] as const;
const TO = [0x0a, 0xac, 0xab] as const;
const hex = (n: number) => Math.round(n).toString(16).padStart(2, "0");
const gradientAt = (col: number, width: number) => `#${FROM.map((from, i) => hex(from + ((TO[i]! - from) * col) / (width - 1))).join("")}`;

/**
 * Pixels as terminal lines: half blocks, two rows of pixels per line ("▀" upper, "▄" lower, "█" both), each column
 * in its colour of the gradient.
 */
function blockLines(pixels: string[], depth: ColorDepth): string[] {
  const width = pixels[0]!.length;
  return Array.from({ length: Math.ceil(pixels.length / 2) }, (_, line) => {
    let text = "";
    for (let col = 0; col < width; col++) {
      const upper = pixels[line * 2]?.[col] === "#";
      const lower = pixels[line * 2 + 1]?.[col] === "#";
      text += upper || lower ? `\u001b[${colorCode(38, gradientAt(col, width), depth)}m${upper && lower ? "█" : upper ? "▀" : "▄"}\u001b[0m` : " ";
    }
    return text.trimEnd();
  });
}

/** The wordmark as 3 terminal lines: how `hunt` and `device connect` start. */
export const wordmarkLines = (depth: ColorDepth): string[] => blockLines(PIXELS, depth);

/** The same name and gradient in 2 terminal lines: how a short command starts. */
export const wordmarkSmallLines = (depth: ColorDepth): string[] => blockLines(SMALL_PIXELS, depth);
