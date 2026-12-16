/** The look every command shares (style.ts): the brand line, the box, the block redrawn in place, the painted lines. */
import { describe, expect, it } from "vitest";
import { bannerLines, boxLines, brandLines, liveBlock, PAD, paintLine, rowsOf, styled } from "../src/style.js";
import { CLEAR_LINE, ESC, palette } from "../src/terminal.js";
import { WORDMARK_SMALL_WIDTH, WORDMARK_WIDTH } from "../src/wordmark.js";

const plain = palette(false);
const color = palette(true);

describe("style", () => {
  it("a short command starts with the name in small block letters, the command beside it", () => {
    const room = PAD.length + WORDMARK_SMALL_WIDTH + 2 + "doctor".length;
    expect(brandLines(plain, ["AAA", "BBB"], "doctor", room)).toEqual(["  AAA", "  BBB  doctor"]);
    expect(brandLines(color, ["AAA", "BBB"], "doctor", room)[1]).toBe(`  BBB  ${color.dim("doctor")}`);
    // Too narrow for the letters and the command: the name as text.
    expect(brandLines(plain, ["AAA", "BBB"], "doctor", room - 1)).toEqual(["  Pluswithai · doctor"]);
    expect(brandLines(color, ["AAA", "BBB"], "doctor", 20)).toEqual([`  ${color.bold(color.green("Pluswithai"))} ${color.dim("· doctor")}`]);
  });

  it("the name in block letters where it fits, as text where it does not", () => {
    expect(bannerLines(plain, ["AAA", "BBB"], PAD.length + WORDMARK_WIDTH)).toEqual(["  AAA", "  BBB", ""]);
    expect(bannerLines(plain, ["AAA", "BBB"], PAD.length + WORDMARK_WIDTH - 1)).toEqual(["  Pluswithai"]);
  });

  it("a box carries its title in the top edge and pads every row to its width", () => {
    expect(boxLines(plain, "Summary", [{ text: "one" }, { text: "two", paint: (t) => `<${t}>` }], 12)).toEqual([
      "  ╭─ Summary ──╮",
      "  │ one        │",
      "  │ <two       > │",
      "  ╰────────────╯",
    ]);
    // A title wider than the box: no filler, never a negative count.
    expect(boxLines(plain, "A long title", [], 4)[0]).toBe("  ╭─ A long title ╮");
  });

  it("counts the rows a line takes, without its escape codes", () => {
    expect(rowsOf("", 10)).toBe(1);
    expect(rowsOf("x".repeat(25), 10)).toBe(3);
    expect(rowsOf(color.green("x".repeat(10)), 10)).toBe(1);
    expect(rowsOf(`${ESC.slice(0, 1)}]8;;https://a.example${ESC.slice(0, 1)}\\link${ESC.slice(0, 1)}]8;;${ESC.slice(0, 1)}\\`, 4)).toBe(1);
    expect(rowsOf("abc", 0)).toBe(3);
  });

  it("paints the mark or the level a line starts with, and nothing else", () => {
    expect(paintLine(color, "✓ adb")).toBe(`${color.green("✓")} adb`);
    expect(paintLine(color, "  ✗ scrcpy")).toBe(`  ${color.red("✗")} scrcpy`);
    expect(paintLine(color, "! memory")).toBe(`${color.yellow("!")} memory`);
    expect(paintLine(color, "error: no")).toBe(`${color.red("error:")} no`);
    expect(paintLine(color, "unexpected error: no")).toBe(`${color.red("unexpected error:")} no`);
    expect(paintLine(color, "warning: careful")).toBe(`${color.yellow("warning:")} careful`);
    expect(paintLine(color, "note: fyi")).toBe(`${color.dim("note:")} fyi`);
    expect(paintLine(color, "a ✓ in the middle, an error: too")).toBe("a ✓ in the middle, an error: too");
    expect(paintLine(color, "✓no space")).toBe("✓no space");
  });

  it("a short command's text: every line painted and moved in; a spinner frame keeps its clear first", () => {
    const moved = styled(plain, true);
    expect(moved("one\n\ntwo\n")).toBe("  one\n\n  two\n");
    expect(moved(`${CLEAR_LINE}⠋ Loading…`)).toBe(`${CLEAR_LINE}  ⠋ Loading…`);
    expect(moved(CLEAR_LINE)).toBe(CLEAR_LINE);
    const inPlace = styled(color, false);
    expect(inPlace("error: no\n")).toBe(`${color.red("error:")} no\n`);
    expect(inPlace(`${CLEAR_LINE}⠋ Loading…`)).toBe(`${CLEAR_LINE}⠋ Loading…`);
  });
});

describe("liveBlock", () => {
  const setup = (live: boolean, columns = 40) => {
    const written: string[] = [];
    return { written, block: liveBlock({ write: (t) => written.push(t), live, columns }) };
  };
  const UP = (n: number) => `${ESC}${n}F${ESC}J`;

  it("where nothing is redrawn, prints only the news", () => {
    const { written, block } = setup(false);
    block.render(["news"], ["status"]);
    block.render([], ["status"]);
    block.clear();
    expect(written).toEqual(["news\n"]);
  });

  it("clears the block, prints the news, draws the block again", () => {
    const { written, block } = setup(true);
    block.render(["first"], ["a", "b"]);
    block.render(["second"], ["a", "b"]);
    expect(written).toEqual(["first\na\nb\n", `${UP(2)}second\na\nb\n`]);
  });

  it("writes nothing when there is no news and the block is as it is on screen", () => {
    const { written, block } = setup(true);
    block.render([], ["a", "b"]);
    block.render([], ["a", "b"]);
    expect(written).toHaveLength(1);
    block.render([], ["a", "c"]);
    block.render([], ["a"]);
    expect(written.slice(1)).toEqual([`${UP(2)}a\nc\n`, `${UP(2)}a\n`]);
  });

  it("clear removes the block once; the next render starts fresh", () => {
    const { written, block } = setup(true);
    block.clear();
    block.render([], []);
    expect(written).toEqual([]);
    block.render([], ["a"]);
    block.clear();
    block.clear();
    block.render([], ["a"]);
    expect(written).toEqual(["a\n", UP(1), "a\n"]);
  });

  it("measures the block again after a resize, since the terminal wraps it anew", () => {
    const { written, block } = setup(true, 40);
    block.render([], ["x".repeat(30)]);
    block.resize(40);
    block.resize(10);
    block.render(["news"], ["y"]);
    expect(written[1]).toBe(`${UP(3)}news\ny\n`);
  });
});
