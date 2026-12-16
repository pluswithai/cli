import { describe, expect, it } from "vitest";
import { colorDepthOf, to256, WORDMARK_SMALL_WIDTH, WORDMARK_WIDTH, wordmarkLines, wordmarkSmallLines } from "../src/wordmark.js";

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

describe("wordmark", () => {
  it("uses truecolor only where COLORTERM says so", () => {
    expect(colorDepthOf("truecolor")).toBe("truecolor");
    expect(colorDepthOf("24bit")).toBe("truecolor");
    expect(colorDepthOf(undefined)).toBe("256");
    expect(colorDepthOf("yes")).toBe("256");
  });

  it("finds the nearest of the 256 colours, cube or grey", () => {
    expect(to256("#2fe3a4")).toBe(43);
    expect(to256("#ff0000")).toBe(196);
    expect(to256("#4a4a57")).toBe(239);
    expect(to256("#000000")).toBe(16);
  });

  it("writes the name in block letters: 3 lines of half blocks, 47 columns, in the brand's gradient", () => {
    const lines = wordmarkLines("truecolor");
    expect(lines.map(strip)).toEqual([
      "█▀▀▄ █    █  █ ▄▀▀▀ █   █ ▀█▀ ▀█▀ █  █ ▄▀▀▄ ▀█▀",
      "█▀▀  █    █  █  ▀▀▄ █▄▀▄█  █   █  █▀▀█ █▀▀█  █",
      "▀    ▀▀▀▀  ▀▀  ▀▀▀  ▀   ▀ ▀▀▀  ▀  ▀  ▀ ▀  ▀ ▀▀▀",
    ]);
    expect(WORDMARK_WIDTH).toBe(47);
    // From #14e690 at the left to #0aacab at the right.
    expect(lines[0]!.startsWith("\u001b[38;2;20;230;144m█\u001b[0m")).toBe(true);
    expect(lines[2]!.endsWith("\u001b[38;2;10;172;171m▀\u001b[0m")).toBe(true);
    expect(wordmarkLines("256")[0]!.startsWith("\u001b[38;5;42m█")).toBe(true);
  });

  it("writes it small too: 2 lines, 37 columns, the same gradient end to end", () => {
    const lines = wordmarkSmallLines("truecolor");
    expect(lines.map(strip)).toEqual([
      "█▀▄ █   █ █ ▄▀▀ █ ▄ █ █ ▀█▀ █▄█ ▄▀▄ █",
      "█▀  █▄▄ █▄█ ▄█▀ ▀▄▀▄▀ █  █  █ █ █▀█ █",
    ]);
    expect(WORDMARK_SMALL_WIDTH).toBe(37);
    expect(lines[0]!.startsWith("\u001b[38;2;20;230;144m█\u001b[0m")).toBe(true);
    expect(lines[1]!.endsWith("\u001b[38;2;10;172;171m█\u001b[0m")).toBe(true);
  });
});
