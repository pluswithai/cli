import { describe, expect, it } from "vitest";
import { CLEAR_LINE, colorOn, fit, isCi, oneLine, palette, plain, relativeTime, richOn, SPINNER, startSpinner, webLink, withSpinner } from "../src/terminal.js";

function clock() {
  const written: string[] = [];
  const ticks: Array<() => void> = [];
  let cancelled = 0;
  const out = {
    write: (t: string) => written.push(t),
    every: (_ms: number, tick: () => void) => {
      ticks.push(tick);
      return () => { cancelled++; };
    },
  };
  return { out, written, tick: () => ticks.forEach((t) => t()), cancelled: () => cancelled };
}

describe("when to colour and when to lay out for a terminal", () => {
  it("colour: NO_COLOR always wins; FORCE_COLOR forces it into a pipe; otherwise a terminal only", () => {
    expect(colorOn(true, {})).toBe(true);
    expect(colorOn(false, {})).toBe(false);
    expect(colorOn(true, { NO_COLOR: "" })).toBe(false);
    expect(colorOn(true, { NO_COLOR: "1", FORCE_COLOR: "1" })).toBe(false);
    expect(colorOn(false, { FORCE_COLOR: "1" })).toBe(true);
    expect(colorOn(false, { FORCE_COLOR: "0" })).toBe(false);
    expect(colorOn(false, { FORCE_COLOR: "false" })).toBe(false);
    expect(colorOn(false, { FORCE_COLOR: "" })).toBe(false);
  });

  it("CI: anything but empty, 0 or false", () => {
    expect(isCi({})).toBe(false);
    expect(isCi({ CI: "true" })).toBe(true);
    expect(isCi({ CI: "1" })).toBe(true);
    expect(isCi({ CI: "0" })).toBe(false);
    expect(isCi({ CI: "false" })).toBe(false);
  });

  it("rich layout: a terminal, not CI, no NO_COLOR", () => {
    expect(richOn(true, {})).toBe(true);
    expect(richOn(false, {})).toBe(false);
    expect(richOn(true, { CI: "1" })).toBe(false);
    expect(richOn(true, { NO_COLOR: "1" })).toBe(false);
  });

  it("palette: yellow for statuses that are still going", () => {
    expect(palette(true).yellow("x")).toBe("\u001b[33mx\u001b[0m");
    expect(palette(false).yellow("x")).toBe("x");
    expect(fit("abcdef", 4)).toBe("abc…");
  });
});

describe("spinner", () => {
  it("draws only from its first tick, cycles the frames, and clears its line once when stopped", () => {
    const c = clock();
    const stop = startSpinner(c.out, "Loading projects…");
    expect(c.written).toEqual([]);
    c.tick();
    c.tick();
    expect(c.written).toEqual([`${CLEAR_LINE}${SPINNER[0]} Loading projects…`, `${CLEAR_LINE}${SPINNER[1]} Loading projects…`]);
    stop();
    stop();
    expect(c.written.at(-1)).toBe(CLEAR_LINE);
    expect(c.written.filter((w) => w === CLEAR_LINE)).toHaveLength(1);
    expect(c.cancelled()).toBe(1);
  });

  it("an answer before the first tick leaves nothing on the screen", async () => {
    const c = clock();
    expect(await withSpinner(c.out, "x", async () => 42)).toBe(42);
    expect(c.written).toEqual([]);
    expect(c.cancelled()).toBe(1);
  });

  it("is cleared before an error goes on", async () => {
    const c = clock();
    await expect(
      withSpinner(c.out, "x", async () => {
        c.tick();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(c.written.at(-1)).toBe(CLEAR_LINE);
  });
});

describe("relativeTime (English, the largest whole unit)", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const ago = (seconds: number) => relativeTime(now - seconds * 1000, now);
  it.each([
    [0, "just now"],
    [44, "just now"],
    [-30, "just now"],
    [45, "45 seconds ago"],
    [60, "1 minute ago"],
    [125, "2 minutes ago"],
    [3600, "1 hour ago"],
    [5 * 3600, "5 hours ago"],
    [86400, "1 day ago"],
    [6 * 86400, "6 days ago"],
    [14 * 86400, "2 weeks ago"],
    [45 * 86400, "1 month ago"],
    [300 * 86400, "9 months ago"],
    [800 * 86400, "2 years ago"],
  ])("%i s → %s", (s, text) => {
    expect(ago(s)).toBe(text);
  });
});

describe("text from the server", () => {
  it("drops control characters and direction overrides, keeps tabs and new lines", () => {
    expect(plain("a\u001b[2J\u001b]0;pwned\u0007b")).toBe("a[2J]0;pwnedb");
    expect(plain("x\u009b31my\u202Ez\u2066w")).toBe("x31myzw");
    expect(plain("line\tone\nline two\r")).toBe("line\tone\nline two");
  });

  it("keeps one row: tabs and new lines become spaces, control characters go", () => {
    expect(oneLine("a\tb\nc\r\nd\u001b[2Je")).toBe("a b c d[2Je");
  });

  it("shows only https links, or http on this computer", () => {
    expect(webLink("https://pluswithai.com/v/1")).toBe("https://pluswithai.com/v/1");
    expect(webLink("http://localhost:3000/v")).toBe("http://localhost:3000/v");
    expect(webLink("http://example.com/v")).toBeNull();
    expect(webLink("javascript:alert(1)")).toBeNull();
    expect(webLink("file:///etc/passwd")).toBeNull();
    expect(webLink("not a url")).toBeNull();
    expect(webLink("")).toBeNull();
    expect(webLink(null)).toBeNull();
    expect(webLink(undefined)).toBeNull();
  });
});
