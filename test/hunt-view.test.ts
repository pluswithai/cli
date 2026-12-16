import { describe, expect, it } from "vitest";
import type { HuntEvent } from "../src/client.js";
import {
  bugDetail,
  hunterName,
  bugLine,
  bySeverity,
  clock,
  createHuntView,
  eventLine,
  findBug,
  headerLines,
  HIGHLIGHT_MS,
  hyperlink,
  rowsOf,
  section,
  statusLine,
  summaryBox,
  teamBlock,
  uniqueBugs,
  wrapText,
  type ViewOptions,
} from "../src/hunt-view.js";
import { START, bug, ev, snap } from "./hunt-fixtures.js";
import { fit, palette } from "../src/terminal.js";

const p = palette(false);
const c = palette(true, "truecolor");
const strip = (s: string) => s.replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
const URL_ = "https://pluswithaiusercontent.com/e/abc";

describe("hunt-view — pieces", () => {
  it("paints only with colour on; severities in their own colours, truecolor or 256", () => {
    expect(c.red("x")).toBe("\u001b[31mx\u001b[0m");
    expect(p.red("x")).toBe("x");
    expect(c.sev.high("x")).toBe("\u001b[38;2;239;68;68mx\u001b[0m");
    expect(c.sev.medium("x")).toBe("\u001b[38;2;245;158;11mx\u001b[0m");
    expect(c.sev.low("x")).toBe("\u001b[38;2;234;179;8mx\u001b[0m");
    expect(palette(true).sev.high("x")).toMatch(/^\u001b\[38;5;\d+mx/);
    expect(c.cyan("x")).toBe("\u001b[36mx\u001b[0m");
  });

  it("formats elapsed time", () => {
    expect(clock(61_000)).toBe("01:01");
    expect(clock(3_725_000)).toBe("1:02:05");
    expect(clock(-5)).toBe("00:00");
  });

  it("titles a section on its own dim line, no rules", () => {
    expect(section(p, "team", "01:00 elapsed")).toBe("  team  01:00 elapsed");
    expect(section(p, "activity")).toBe("  activity");
    expect(section(c, "bugs")).toBe("  \u001b[2mbugs\u001b[0m");
  });

  it("wraps text, cutting a word longer than the line", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapText("abcdefghij", 4)).toEqual(["abcd"]);
    expect(wrapText("a\n\nb", 10)).toEqual(["a", "", "b"]);
  });

  it("fits text with an ellipsis", () => {
    expect(fit("hello", 10)).toBe("hello");
    expect(fit("hello world", 6)).toBe("hello…");
    expect(fit("hello", 1)).toBe("");
  });

  it("sorts bugs high first, keeping the API's order within a severity", () => {
    const list = [bug({ id: "1", severity: "low" }), bug({ id: "2", severity: "high" }), bug({ id: "3", severity: "x" as never }), bug({ id: "4", severity: "high" })];
    expect(bySeverity(list).map((b) => b.id)).toEqual(["2", "4", "1", "3"]);
  });

  it("keeps one bug per id, the latest copy, in the API's order", () => {
    const list = uniqueBugs([bug({ id: "a" }), bug({ id: "b" }), bug({ id: "a", title: "newer copy" })]);
    expect(list.map((b) => b.id)).toEqual(["a", "b"]);
    expect(list[0]!.title).toBe("newer copy");
  });

  it("finds a bug by its id or its number in order of arrival", () => {
    const bugs = [bug({ id: "c_1" }), bug({ id: "c_2" }), bug({ id: "3" }), bug({ id: "c_1" })];
    expect(findBug(bugs, "c_2")!.id).toBe("c_2");
    expect(findBug(bugs, "2")!.id).toBe("c_2");
    expect(findBug(bugs, "#1")!.id).toBe("c_1");
    // An id that looks like a number wins over the number.
    expect(findBug(bugs, "3")!.id).toBe("3");
    expect(findBug(bugs, "9")).toBeUndefined();
    expect(findBug(bugs, "nope")).toBeUndefined();
  });

  it("puts a bug on one line: bar, number, bold severity, title, video; no area", () => {
    expect(hyperlink(URL_, "▶ video")).toBe(`\u001b]8;;${URL_}\u001b\\▶ video\u001b]8;;\u001b\\`);
    expect(bugLine(p, bug(), 3, 80, true)).toBe(`  ▌ #3   HIGH  Two coupons charge the full price  ${hyperlink(URL_, "▶ video")}`);
    expect(bugLine(p, bug(), 12, 100, false)).toBe(`  ▌ #12  HIGH  Two coupons charge the full price  video ${URL_}`);
    const long = strip(bugLine(p, bug({ title: "word ".repeat(30).trim() }), 1, 80, true));
    expect(long.length).toBeLessThan(80);
    expect(long).toContain("…  ");
    // At least 12 characters of the title stay; with the URL as text, the title and the URL stay whole.
    expect(strip(bugLine(p, bug(), 1, 20, true))).toContain("Two coupons charge the full price");
    expect(bugLine(p, bug({ title: "t".repeat(90) }), 1, 60, true)).toContain(`${"t".repeat(34)}…`);
    expect(bugLine(p, bug({ videoUrl: `${URL_}/${"x".repeat(90)}` }), 1, 60, false)).toContain(`Two coupons charge the full price  video ${URL_}/${"x".repeat(90)}`);
    expect(bugLine(p, bug({ videoUrl: null, severity: "unknown" as never }), 1, 80, true)).toBe("  ▌ #1   LOW   Two coupons charge the full price");
    expect(bugLine(c, bug(), 1, 80, true)).toContain("\u001b[1m\u001b[38;2;239;68;68mHIGH");
  });

  it("prints one bug in full", () => {
    expect(bugDetail(p, bug({ steps: ["Apply A", "Apply B"], expected: "Both", actual: "Full price" }))).toEqual([
      "HIGH  Two coupons charge the full price",
      "",
      "  id       b1",
      `  video    ${URL_}`,
      "",
      "  steps",
      "    1. Apply A",
      "    2. Apply B",
      "",
      "  expected Both",
      "  actual   Full price",
    ]);
    expect(bugDetail(p, bug({ videoUrl: null }))).toEqual(["HIGH  Two coupons charge the full price", "", "  id       b1"]);
  });

  it("turns each event into one padded line, a new bug with its bar and number", () => {
    const at = (e: Partial<HuntEvent>, n?: number) => eventLine(p, ev(e), 1000, 80, n);
    expect(at({})).toBe("  01:00  hunt started");
    expect(at({ type: "area-started", agent: "agent1", area: "Checkout" })).toBe("  01:00  started  Checkout");
    expect(at({ type: "area-started", agent: "agent1" })).toBe("  01:00  started  an area");
    expect(at({ type: "area-finished", agent: "agent1", area: "Checkout", bugs: 1 })).toBe("  01:00  finished Checkout: 1 bug");
    expect(at({ type: "area-finished", agent: "agent1" })).toBe("  01:00  finished an area: 0 bugs");
    expect(at({ type: "bug", severity: "medium", title: "Coupons" }, 3)).toBe("  01:00  ▌ #3 new bug (med): Coupons");
    expect(at({ type: "bug", severity: "high", title: "t".repeat(200) }, 1)!.length).toBeLessThanOrEqual(80);
    expect(at({ type: "bug" })).toBe("  01:00  ▌ new bug (low)");
    expect(at({ type: "area-started", agent: "agent1", area: "x".repeat(200) })!.length).toBeLessThanOrEqual(80);
    expect(at({ type: "hunt-finished", status: "done" })).toBe("  01:00  hunt done");
    expect(at({ type: "bug-checked" as never })).toBeNull();
    expect(eventLine(c, ev({ type: "bug", severity: "high" }), 0, 80, 1)).toContain("\u001b[38;2;239;68;68m▌");
  });

  it("lists the team in fixed columns: mark, the agent by its area (as in the app), status, bugs by worst severity, time in the area", () => {
    const team = [
      // The API counts on a row the bugs of its area and gives the worst of them.
      { agent: "agent1", area: "Checkout", status: "hunting" as const, bugs: 2, severity: "medium" as const },
      { agent: "agent2", area: "Cart & coupons, the very long area name", status: "waiting" as const, bugs: 0 },
      { agent: "agent3", area: null, status: "done" as const, bugs: 1 },
      { agent: "agent4", area: "Search", status: "error" as const, bugs: 0 },
      { agent: "agent5", area: "Wishlist", status: "paused" as never, bugs: 1 },
      { agent: "agent6", area: null, status: "hunting" as const, bugs: 0 },
      { agent: "agent7", area: "y", status: "hunting" as const, bugs: 0 },
    ];
    const bugs = [bug({ id: "1", severity: "low" }), bug({ id: "2", severity: "medium" }), bug({ id: "3", severity: "high" })];
    const lines = teamBlock(p, snap({ team, bugs }), 61_000, { spinner: "⠹", areaSince: new Map([["agent1", 1_000], ["agent3", 0]]) });
    expect(lines[0]).toBe("  team  01:01 elapsed");
    // Only the agents hunting, and any in error; the others counted on one line.
    expect(lines.slice(1)).toEqual([
      "  ⠹ Checkout                        hunting   2 bugs   01:00",
      "  ✗ Search                          error     0 bugs",
      "  ⠹ Hunter 6                        hunting   0 bugs",
      "  ⠹ y                               hunting   0 bugs",
      "    … 3 more agents · 1 done · 2 bugs",
    ]);
    const painted = teamBlock(c, snap({ team, bugs }), 0);
    // "hunting" turns green once the agent found a bug; its count takes its worst severity's colour.
    expect(painted[1]).toContain("\u001b[32mhunting");
    expect(painted[1]).toContain("\u001b[38;2;245;158;11m2 bugs");
    expect(painted[3]).toContain("\u001b[36mhunting");
    expect(painted[3]).toContain("\u001b[36m●");
    expect(painted[3]).toContain("\u001b[2m0 bugs");
    expect(painted[2]).toContain("\u001b[31m✗");
    // A count the API gave no severity for: bold.
    const unlisted = teamBlock(c, snap({ team: [{ agent: "agent9", area: null, status: "hunting", bugs: 1 }], bugs: [] }), 0);
    expect(unlisted[1]).toContain("\u001b[1m1 bug");
    // At most TEAM_ROWS listed, the rest counted.
    const many = Array.from({ length: 8 }, (_, k) => ({ agent: `a${k}`, area: "x", status: "hunting" as const, bugs: 0 }));
    expect(teamBlock(p, snap({ team: many }), 0).at(-1)).toBe("    … 3 more agents · 0 done · 0 bugs");
    expect(teamBlock(p, snap({ team: many.slice(0, 2) }), 0)).toHaveLength(3);
  });

  it("gives a hunt with no team one lead row", () => {
    expect(teamBlock(p, snap({ team: [], bugs: [bug()] }), 0)[1]).toBe("  ● Whole site                      hunting   1 bug");
    expect(teamBlock(p, snap({ team: [], status: "done" }), 0)[1]).toBe("    … 1 more agent · 1 done · 0 bugs");
    expect(teamBlock(p, snap({ team: [], status: "stopped" }), 0)[1]).toContain("error");
    expect(teamBlock(p, snap({ team: [] }), 0)).toHaveLength(2);
    expect(hunterName("agent12")).toBe("Hunter 12");
    expect(hunterName("helper")).toBe("Hunter");
  });

  it("states the hunt in one line: LIVE (pulsing), DONE, STOPPED, ERROR", () => {
    const s = snap({ bugs: [bug(), bug({ id: "2" })], agents: { requested: 15, granted: 15 }, areas: { total: 12, done: 3, left: 9 } });
    expect(statusLine(p, s)).toBe("● LIVE · 2 bugs · 15 agents · 3/12 areas");
    expect(statusLine(c, s)).toContain("\u001b[32m●");
    expect(statusLine(c, s, true)).toContain("\u001b[2m\u001b[32m●");
    expect(statusLine(p, snap({ status: "done" }))).toMatch(/^● DONE · 0 bugs · 3 agents · 0\/4 areas$/);
    expect(statusLine(c, snap({ status: "stopped" }))).toContain("\u001b[2m●");
    expect(statusLine(p, snap({ status: "stopped" }), true)).toMatch(/^● STOPPED/);
    expect(statusLine(c, snap({ status: "error" }))).toContain("\u001b[31m●");
    expect(statusLine(p, snap({ status: "weird" as never }))).toMatch(/^● ERROR/);
  });

  it("boxes the summary, padded, with what was not covered and an unusual end", () => {
    const box = summaryBox(p, snap({ status: "done", bugs: [bug(), bug({ id: "2", severity: "low" })], areas: { total: 2, done: 2, left: 0 }, summary: { text: "Checkout is weak.", notCovered: ["Admin"] } }), 80);
    expect(box[0]).toMatch(/^ {2}╭─ Summary ─+╮$/);
    expect(box.at(-1)).toMatch(/^ {2}╰─+╯$/);
    expect(box.join("\n")).toContain("2 bugs in 2 areas · 1 high · 0 medium · 1 low · 12 credits");
    expect(box.join("\n")).toContain("Checkout is weak.");
    expect(box.join("\n")).toContain("Not covered: Admin");
    for (const line of box) expect(line.length).toBe(box[0]!.length);
    expect(summaryBox(p, snap({ status: "stopped" }), 80).join("\n")).toContain("The hunt was stopped before it finished.");
    expect(summaryBox(p, snap({ status: "error" }), 80).join("\n")).toContain('The hunt ended with status "error".');
    expect(summaryBox(p, snap({ status: "done", summary: { text: "" } }), 80).join("\n")).not.toContain("Not covered");
  });

  it("heads the output: plain with a ◆, or the name in block letters over the details and the watch link", () => {
    expect(headerLines(p, "shop", snap())).toEqual(["  ◆ Pluswithai · bug hunt", "  project  shop", "  site     https://shop.example", "  agents   3", "  session  s1", ""]);
    expect(headerLines(p, "shop", snap({ agents: { requested: 6, granted: 4 }, watchUrl: "https://pluswithai.com/watch/t" })).join("\n")).toContain("4 of 6 asked for");
    expect(headerLines(p, "shop", snap({ watchUrl: null })).join("\n")).not.toContain("watch");
    const banner = ["AAA", "BBB", "CCC"];
    // With the banner: the wordmark, one dim line (project · site · session) and the watch link. No counts: the
    // header is printed once and scrolls away.
    expect(headerLines(p, "shop", snap({ site: "https://staging.acme.example/", watchUrl: "https://pluswithai.com/watch/t" }), banner)).toEqual([
      "  AAA",
      "  BBB",
      "  CCC",
      "",
      "  bug hunt  shop · staging.acme.example · s1",
      "  watch  https://pluswithai.com/watch/t",
      "",
    ]);
    expect(headerLines(p, "shop", snap(), banner)).toHaveLength(6);
    // Too narrow for the wordmark: the name as text, the details cut to the width.
    expect(headerLines(p, "shop", snap({ site: "https://a-very-long-staging-host.example.com" }), banner, 40)).toEqual(["  Pluswithai", "  bug hunt  shop · a-very-long-staging-…", ""]);
  });

  it("shows the watch link only when it is a web link", () => {
    const banner = ["AAA"];
    for (const watchUrl of ["javascript:alert(1)", "http://example.com/w", "file:///etc/passwd", "not a url"]) {
      expect(headerLines(p, "shop", snap({ watchUrl })).join("\n")).not.toContain("watch");
      expect(headerLines(p, "shop", snap({ watchUrl }), banner).join("\n")).not.toContain("watch");
    }
    expect(headerLines(p, "shop", snap({ watchUrl: "http://localhost:3000/w" })).join("\n")).toContain("watch    http://localhost:3000/w");
  });

  it("keeps the fields of a row on one row", () => {
    const at = (e: Partial<HuntEvent>, n?: number) => eventLine(p, ev(e), 1000, 80, n);
    expect(at({ type: "area-started", agent: "agent1", area: "Check\nout" })).toBe("  01:00  started  Check out");
    expect(at({ type: "area-finished", agent: "agent1", area: "Check\tout", bugs: 1 })).toBe("  01:00  finished Check out: 1 bug");
    expect(at({ type: "bug", severity: "medium", title: "Two\nlines" }, 3)).toBe("  01:00  ▌ #3 new bug (med): Two lines");
    expect(bugLine(p, bug({ title: "Two\ncoupons", videoUrl: null }), 1, 80, true)).toBe("  ▌ #1   HIGH  Two coupons");
    expect(bugDetail(p, bug({ title: "Two\ncoupons", videoUrl: null }))[0]).toBe("HIGH  Two coupons");
    const team = [{ agent: "agent1", area: "Cart\nnext", status: "hunting" as const, bugs: 0 }];
    expect(teamBlock(p, snap({ team }), 0)[1]).toBe("  ● Cart next                       hunting   0 bugs");
    expect(headerLines(p, "shop", snap({ site: "https://a.example\n/b" }))[2]).toBe("  site     https://a.example /b");
    expect(headerLines(p, "sh\nop", snap(), ["AAA"])[2]).toBe("  bug hunt  sh op · shop.example · s1");
  });

  it("counts the rows a line takes, escapes left out", () => {
    expect(rowsOf("", 80)).toBe(1);
    expect(rowsOf(`\u001b[31m${"x".repeat(81)}\u001b[0m`, 80)).toBe(2);
    expect(rowsOf(hyperlink("https://x", "▶ video"), 80)).toBe(1);
    expect(rowsOf("abc", 0)).toBe(3);
  });
});

describe("hunt-view — json", () => {
  it("writes one JSON document: the hunt's bugs when it ended, nothing while it runs; notes go to warn", () => {
    const out: string[] = [];
    const warned: string[] = [];
    const view = createHuntView(options({ write: (t) => out.push(t), json: true, warn: (t) => warned.push(t) }));
    view.projectCreated("shop");
    view.started(START);
    view.waiting("busy.", 5);
    view.update(snap({ events: [ev({})] }), [ev({})]);
    view.tick();
    view.notice("hm");
    expect(out).toEqual([]);
    expect(warned).toEqual(["busy. Trying again in 5s…", "hm"]);
    // Each bug once, as the API gives it.
    view.finished(snap({ status: "done", bugs: [bug(), bug({ steps: ["Apply A"], expected: "Both", actual: "Full price" })] }));
    expect(JSON.parse(out.join(""))).toEqual([{ id: "b1", title: "Two coupons charge the full price", severity: "high", videoUrl: URL_, steps: ["Apply A"], expected: "Both", actual: "Full price" }]);
  });

  it("a hunt left running answers its session id; without warn, notes are dropped", () => {
    const out: string[] = [];
    const view = createHuntView(options({ write: (t) => out.push(t), json: true }));
    view.waiting("busy.", 5);
    view.notice("hm");
    view.detached("s1", true);
    expect(JSON.parse(out.join(""))).toEqual({ sessionId: "s1", status: "running" });
  });
});

function options(over: Partial<ViewOptions> = {}): ViewOptions {
  return { write: () => {}, project: "shop", json: false, live: false, color: false, depth: "truecolor", columns: 80, banner: null, links: false, now: () => 0, ...over };
}

function harness(over: Partial<ViewOptions> = {}) {
  let out = "";
  let t = 0;
  const v = createHuntView(options({ write: (s) => (out += s), now: () => t, ...over }));
  return { v, out: () => out, clear: () => (out = ""), setNow: (n: number) => (t = n) };
}

describe("hunt-view — plain text (CI, pipes)", () => {
  it("appends the header, the activity with numbered bugs, the bugs list and the summary; nothing redrawn", () => {
    const h = harness();
    h.v.projectCreated("shop");
    h.v.started(START);
    h.v.started({ ...START, agents: { requested: 6, granted: 3 } });
    h.v.waiting("busy", 5);
    h.v.update(snap({ bugs: [bug({ id: "b0", severity: "low" }), bug()] }), [ev({}), ev({ seq: 2, type: "bug", bugId: "b1", severity: "high", area: "Cart" }), ev({ seq: 3, type: "unknown" as never })]);
    h.v.update(snap(), []);
    h.v.tick();
    h.v.notice("note");
    h.v.finished(snap({ status: "done", endedAt: 120_000, bugs: [bug({ id: "b0", severity: "low" }), bug(), bug({ id: "b2", severity: "medium" })] }));
    const text = h.out();
    expect(text).not.toContain("\u001b[");
    expect(text).toContain("  Created project shop.");
    expect(text).toContain("  Started a bug hunt with 3 agents.");
    expect(text).toContain("(6 asked for; the rest of the pool is busy)");
    expect(text).toContain("  busy Trying again in 5s…");
    expect(text.match(/◆ Pluswithai/g)).toHaveLength(1);
    expect(text).not.toContain("LIVE");
    expect(text).toContain("\n  activity\n");
    // Numbers follow the snapshot's order: b0 is #1, b1 #2, b2 (seen at the end) #3.
    expect(text).toContain("  01:01  ▌ #2 new bug (high)\n");
    expect(text).toContain("  ▌ #2   HIGH  Two coupons");
    expect(text.indexOf("▌ #2   HIGH")).toBeLessThan(text.indexOf("▌ #3   MED"));
    expect(text.indexOf("▌ #3   MED")).toBeLessThan(text.indexOf("▌ #1   LOW"));
    expect(text).toContain(`video ${URL_}`);
    expect(text).toContain("\n  done  02:00 elapsed\n");
    expect(text).toContain("02:00 elapsed");
    expect(text).toContain("pluswithai hunt shop --session s1 --json");
    expect(text).toContain("pluswithai hunt shop --session s1 --bug 2");
    expect(text).not.toContain("  team  ");
    expect(text).not.toContain("NEW");
  });

  it("says when no bug was found, and detaches with the command to follow again", () => {
    const h = harness();
    h.v.update(snap(), []);
    h.v.finished(snap({ status: "done" }));
    expect(h.out()).toContain("  No bugs found.");
    expect(h.out()).not.toContain("--bug");
    h.clear();
    h.v.detached("s1", false);
    expect(h.out()).toBe("  Started. The hunt keeps running. Follow it with: pluswithai hunt shop --session s1\n");
  });
});

describe("hunt-view — live terminal", () => {
  it("redraws the team and the footer in place; nothing redrawn in the header", () => {
    const h = harness({ live: true });
    h.v.notice("before anything");
    expect(h.out()).toBe("  before anything\n");
    // A terminal goes straight to the header: no "Created project" or "Started" lines.
    h.v.projectCreated("shop");
    h.v.started(START);
    expect(h.out()).toBe("  before anything\n");
    h.v.update(snap({ bugs: [bug()], creditsUsed: 645 }), [ev({ type: "bug", bugId: "b1", severity: "high", area: "Cart" })]);
    const first = h.out();
    expect(first).toContain("\n  activity\n");
    expect(first).toContain("  01:01  ▌ #1 new bug (high)\n");
    expect(first).not.toContain("NEW");
    expect(first).toContain("\n\n  team  00:00 elapsed\n");
    // The state and counts are in this block, redrawn on every tick, never in the header.
    expect(first).toContain("  ● LIVE · 1 bug · 3 agents · 0/4 areas  ·  645 credits  ·  Ctrl+C to detach");
    h.clear();
    h.setNow(5000);
    h.v.tick();
    // Up over the block, clear, draw it again: the spinner moved.
    expect(h.out()).toMatch(/^\u001b\[\d+F\u001b\[J\n {2}team {2}00:05 elapsed/);
    expect(h.out()).toContain("00:05 elapsed");
    expect(h.out()).toContain("⠙");
    expect(h.out()).not.toContain("\u001b7");
    h.clear();
    h.v.finished(snap({ status: "done" }));
    expect(h.out()).toMatch(/^\u001b\[\d+F\u001b\[J/);
    expect(h.out()).toContain("No bugs found.");
  });

  it("detaches clearing the live block; a tick before any snapshot draws nothing", () => {
    const fresh = harness({ live: true });
    fresh.v.tick();
    expect(fresh.out()).toBe("");
    fresh.v.update(snap(), []);
    fresh.clear();
    fresh.v.detached("s1", true);
    expect(fresh.out()).toMatch(/^\u001b\[\d+F\u001b\[J {2}Detached\. The hunt keeps running/);
  });
});

describe("hunt-view — live terminal with the banner", () => {
  const live = () => harness({ live: true, color: true, banner: "256", depth: "256", links: true });

  it("heads the hunt with the name in block letters, then the details and the watch link", () => {
    const h = live();
    h.v.update(snap({ watchUrl: "https://pluswithai.com/watch/t" }), [ev({ at: 0 })]);
    const lines = strip(h.out()).split("\n");
    expect(lines[0]).toBe("  █▀▀▄ █    █  █ ▄▀▀▀ █   █ ▀█▀ ▀█▀ █  █ ▄▀▀▄ ▀█▀");
    expect(lines[2]).toBe("  ▀    ▀▀▀▀  ▀▀  ▀▀▀  ▀   ▀ ▀▀▀  ▀  ▀  ▀ ▀  ▀ ▀▀▀");
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("  bug hunt  shop · shop.example · s1");
    expect(lines[5]).toBe("  watch  https://pluswithai.com/watch/t");
    expect(lines[6]).toBe("");
    expect(lines[7]).toBe("  activity");
    expect(h.out()).toContain("\u001b[38;5;42m█");
  });

  it("highlights a new bug above the team for a few seconds, then drops it", () => {
    const h = live();
    h.v.update(snap({ bugs: [bug()] }), [ev({ type: "bug", bugId: "b1", severity: "high", area: "Cart" }), ev({ seq: 2, type: "bug", bugId: "gone" })]);
    expect(strip(h.out())).toContain("\n  ▌ NEW  #1  Two coupons charge the full price\n");
    // No background: the bar and "NEW #1" in the severity's colour, the title plain.
    expect(h.out()).not.toContain("48;5;");
    expect(h.out()).toContain("  Two coupons charge the full price\n");
    h.v.update(snap({ bugs: [bug(), bug({ id: "b2", title: "Two\nlines" })] }), [ev({ seq: 3, type: "bug", bugId: "b2", severity: "high" })]);
    expect(strip(h.out())).toContain("  ▌ NEW  #3  Two lines\n");
    h.clear();
    h.setNow(HIGHLIGHT_MS - 1);
    h.v.tick();
    expect(h.out()).toContain("NEW  #1");
    h.clear();
    h.setNow(HIGHLIGHT_MS);
    h.v.tick();
    expect(h.out()).not.toContain("NEW");
  });

  it("never writes in the header again: ticks and the end touch only the bottom block", () => {
    const h = live();
    h.v.update(snap(), [ev({ at: 0 })]);
    h.clear();
    h.setNow(3500);
    h.v.tick();
    h.v.tick();
    h.v.finished(snap({ status: "done" }));
    // No cursor save/restore, no moving up past the block.
    expect(h.out()).not.toContain("\u001b7");
    expect(h.out()).not.toMatch(/\u001b\[\d+A/);
    expect(strip(h.out())).not.toContain("█▀▀▄");
  });

  it("after the terminal is resized, the bottom block is cleared by its rows at the new width", () => {
    let size = { columns: 100 };
    const h = harness({ live: true, color: true, banner: "256", depth: "256", columns: 100, links: true, size: () => size });
    h.v.update(snap(), [ev({ at: 0 })]);
    h.clear();
    h.v.tick();
    const before = Number(/\u001b\[(\d+)F/.exec(h.out())![1]);
    // Narrower: the status line (about 70 columns) now takes two rows of 40.
    size = { columns: 40 };
    h.clear();
    h.v.tick();
    const cleared = Number(/\u001b\[(\d+)F/.exec(h.out())![1]);
    expect(cleared).toBeGreaterThan(before);
    // Same size again: the block keeps its new height.
    h.clear();
    h.v.tick();
    expect(Number(/\u001b\[(\d+)F/.exec(h.out())![1])).toBe(cleared);
  });

  it("is not drawn without a live terminal", () => {
    const h = harness({ live: false, color: true, banner: "256" });
    h.v.update(snap(), []);
    h.v.tick();
    expect(h.out()).toContain("◆");
    expect(h.out()).not.toContain("LIVE");
  });
});

describe("hunt-view — time in the area, status row with a watch link", () => {
  it("times each agent from its area-started event until its area-finished", () => {
    let t = 0;
    let out = "";
    const v = createHuntView(options({ write: (s) => (out += s), live: true, now: () => t }));
    const team = [{ agent: "agent1", area: "Checkout", status: "hunting" as const, bugs: 0 }];
    v.update(snap({ team }), [ev({ type: "area-started", agent: "agent1", area: "Checkout", at: 2_000 }), ev({ seq: 2, type: "area-started", area: "Nobody's" })]);
    out = "";
    t = 75_000;
    v.tick();
    expect(out).toContain("hunting   0 bugs   01:13");
    v.update(snap({ team }), [ev({ seq: 3, type: "area-finished", agent: "agent1", area: "Checkout" }), ev({ seq: 4, type: "area-finished" })]);
    out = "";
    v.tick();
    expect(out).toContain("hunting   0 bugs\n");
  });

});
