/** How `device connect` looks (devices/view.ts): one plain line per event for scripts, the drawn view for a terminal. */
import { describe, expect, it } from "vitest";
import { doctorReport } from "../src/devices/command.js";
import type { LinkEvent } from "../src/devices/connect.js";
import type { OrderParts } from "../src/devices/relay.js";
import { BUSY_AFTER_MS, BUSY_ROWS, liveDeviceView, plainDeviceView, sharedFor, STOPPING_STEP, TICK_MS } from "../src/devices/view.js";
import { ESC } from "../src/terminal.js";
import { fakeIo, GB, READY_TOOLS } from "./device-fakes.js";

const ready = () => doctorReport(fakeIo(READY_TOOLS), {});
const machine = (ramGb: number) => ({ machine: () => ({ platform: "darwin", arch: "arm64", ramBytes: ramGb * GB, home: "/home/t", pid: 1, node: "24.14.0" }) });
const order = (over: Partial<OrderParts> = {}): OrderParts => ({ stamp: "12:00:01", who: "agent1 · Pixel_8", words: 'tap "Login"', failed: "", run: false, ...over });
const connected: LinkEvent = { type: "connected", again: false };

describe("device connect: plain lines", () => {
  it("prints one line per event, the text scripts already read", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const view = plainDeviceView((t) => out.push(t), (t) => err.push(t));
    expect(view.question("Pick: ")).toBe("Pick: ");
    view.header("Ana's Mac");
    view.step("Checking this computer…");
    view.ready(await ready());
    view.ready(await doctorReport(fakeIo(READY_TOOLS, machine(8)), {}));
    view.info("Which devices do you want to share?", "question");
    view.sharing(["Pixel_8", "iPhone 16"], "Ana's Mac");
    view.link(connected);
    view.link({ type: "busy", id: "a", who: "agent1", words: "reads the screen" });
    view.link({ type: "idle", id: "a" });
    view.link({ type: "order", order: order(), suffix: "" });
    view.error("the server said no");
    view.phone({ text: "Redmi is locked.", tip: "Stay awake.", good: false, away: 0 });
    view.phone({ text: "Redmi is unplugged.", good: false, away: 1 });
    view.stopping();
    view.cleaned("Stopping emulator emulator-5554…", "device");
    view.stopped();
    view.close();
    expect(out).toEqual([
      "This computer has 8 GB of memory: 16 GB or more is recommended, so hunts may be slow.",
      "Which devices do you want to share?",
      'Sharing Pixel_8, iPhone 16 as "Ana\'s Mac".',
      "Connected. Your devices are ready for tests and hunts. Press Ctrl+C to stop sharing them.",
      '12:00:01  agent1 · Pixel_8 · tap "Login"',
      "Redmi is locked.",
      "Stay awake.",
      "Redmi is unplugged.",
      "Stopping: ending the sessions and shutting down the devices this CLI started…",
      "Stopping emulator emulator-5554…",
      "Stopped.",
    ]);
    expect(err).toEqual(["error: the server said no"]);
    await expect(view.pause(async () => 7)).resolves.toBe(7);
    view.notReady(await doctorReport(fakeIo({}), {}));
    expect(out.at(-1)).toContain("Not ready: set up Android or iOS");
  });

  it("prints the link's text on one row and an error without control characters", () => {
    const out: string[] = [];
    const err: string[] = [];
    const view = plainDeviceView((t) => out.push(t), (t) => err.push(t));
    view.link({ type: "server", message: "fake\nerror: signed out\u001b]0;x\u0007" });
    view.link({ type: "lost", ever: true, trouble: "closed\r\n(1006)", seconds: 1 });
    view.error("The host stopped.\n\u001b[31mlast line\u001b[0m");
    expect(out).toEqual(["Server: fake error: signed out]0;x", "Connection lost: closed (1006). Trying again in 1 s."]);
    expect(err).toEqual(["error: The host stopped.\n[31mlast line[0m"]);
  });
});

/** A terminal in memory: what is written is replayed into the lines a person would see. */
function terminal(columns = 100) {
  const lines: string[] = [];
  const raw: string[] = [];
  const err: string[] = [];
  let writes = 0;
  let tick: (() => void) | null = null;
  let cancelled = 0;
  const t = { now: 1_000_000, columns };
  const write = (text: string) => {
    writes++;
    raw.push(text);
     
    for (const part of text.replace(/\u001b\[[0-9;]*m/g, "").split(/(\u001b\[\d+F\u001b\[J)/)) {
       
      const up = part.match(/^\u001b\[(\d+)F/);
      if (up) lines.splice(lines.length - Number(up[1]));
      else if (part) lines.push(...part.slice(0, -1).split("\n"));
    }
  };
  const view = liveDeviceView(
    {
      write,
      every: (ms, fn) => {
        expect(ms).toBe(TICK_MS);
        tick = fn;
        return () => {
          cancelled++;
          tick = null;
        };
      },
      columns: () => t.columns,
      depth: "256",
      now: () => t.now,
    },
    (text) => err.push(text),
  );
  return { view, lines, raw, err, t, tick: () => tick?.(), ticking: () => tick !== null, cancelled: () => cancelled, writes: () => writes };
}

describe("device connect: on a terminal", () => {
  it("starts with the name in block letters and shows each step with a spinner until it is done", async () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    expect(h.lines[0]).toBe("");
    expect(h.lines.slice(1, 4).every((l) => /^ {2}[█▀▄ ]+$/.test(l))).toBe(true);
    expect(h.lines.slice(4)).toEqual(["", "  device connect · Ana's Mac", ""]);

    h.view.step("Checking this computer…");
    expect(h.lines.at(-1)).toBe("  ⠋ Checking this computer…");
    h.tick();
    expect(h.lines.at(-1)).toBe("  ⠙ Checking this computer…");

    h.view.ready(await ready());
    expect(h.lines.slice(-2)).toEqual(["  ✓ Computer ready · Android, iOS · 32 GB", "  ⠙ Checking this computer…"]);
    h.view.step("Looking for your devices…");
    h.view.sharing(["Pixel_8", "iPhone 16"], "Ana's Mac");
    h.view.step("Connecting…");
    expect(h.lines.slice(-3)).toEqual(["  ✓ Computer ready · Android, iOS · 32 GB", "  ✓ Sharing Pixel_8, iPhone 16", "  ⠙ Connecting…"]);

    h.view.link(connected);
    expect(h.lines.slice(-3)).toEqual(["  ✓ Connected · your devices are ready for tests and hunts", "", "  ● SHARING · 2 devices · 00:00 · Ctrl+C to stop"]);
    h.view.close();
  });

  it("a narrow terminal gets the name as text; one platform and little memory are said", async () => {
    const h = terminal(30);
    h.view.header("Ana's Mac");
    expect(h.lines).toEqual(["", "  Pluswithai", "  device connect · Ana's Mac", ""]);
    const androidOnly = { ...READY_TOOLS, xcrun: { code: null, stdout: "", stderr: "" } };
    h.view.ready(await doctorReport(fakeIo(androidOnly, machine(8)), {}));
    expect(h.lines.slice(-2)).toEqual(["  ✓ Computer ready · Android · 8 GB", "  ! This computer has 8 GB of memory: 16 GB or more is recommended, so hunts may be slow."]);
    const iosOnly = { ...READY_TOOLS, adb: { code: null, stdout: "", stderr: "" }, emulator: { code: null, stdout: "", stderr: "" } };
    h.view.ready(await doctorReport(fakeIo(iosOnly), {}));
    expect(h.lines.at(-1)).toBe("  ✓ Computer ready · iOS · 32 GB");
    h.view.close();
  });

  it("a computer that is not ready gets the checks, each mark in its place", async () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.step("Checking this computer…");
    h.view.notReady(await doctorReport(fakeIo({}), {}));
    expect(h.lines.some((l) => l.includes("Checking"))).toBe(false);
    expect(h.lines.some((l) => /^ {2,}✗ /.test(l))).toBe(true);
    expect(h.lines.join("\n")).toContain("  Not ready: set up Android or iOS");
    h.view.close();
  });

  it("puts the spinner away before a question, and moves the question in", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.step("Looking for your devices…");
    h.view.info("Which devices do you want to share?", "question");
    h.view.info("   1. Pixel_8  Android emulator  [Pixel_8]");
    expect(h.lines.slice(-2)).toEqual(["  ? Which devices do you want to share?", "     1. Pixel_8  Android emulator  [Pixel_8]"]);
    h.view.step("Installing…");
    expect(h.view.question('Numbers separated by commas, or "all": ')).toBe('  Numbers separated by commas, or "all": ');
    expect(h.lines.at(-1)).toBe("     1. Pixel_8  Android emulator  [Pixel_8]");
    h.view.close();
  });

  it("draws nothing while a question is open, then prints what came meanwhile and the status again", async () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    expect(h.lines.at(-1)).toContain("SHARING");
    let writesWhileOpen = 0;
    const answer = await h.view.pause(async () => {
      expect(h.lines.at(-1)).toBe("  ✓ Connected · your devices are ready for tests and hunts");
      const before = h.writes();
      h.t.now += 5000;
      h.tick();
      h.view.link({ type: "order", order: order(), suffix: "" });
      writesWhileOpen = h.writes() - before;
      return "yes";
    });
    expect(answer).toBe("yes");
    expect(writesWhileOpen).toBe(0);
    expect(h.lines.slice(-3)).toEqual(['  12:00:01  agent1 · Pixel_8 · tap "Login"', "", expect.stringContaining("SHARING")]);
    // A question that fails still gives the terminal back.
    await expect(h.view.pause(async () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect(h.lines.at(-1)).toContain("SHARING");
    h.view.close();
  });

  it("lists the orders as they come, with what failed in red's place", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    h.view.link({ type: "order", order: order(), suffix: "" });
    h.view.link({ type: "order", order: order({ who: "", words: "runs a saved test", run: true }), suffix: "" });
    h.view.link({ type: "order", order: order({ who: "run", words: "opens the app", failed: "(no answer)" }), suffix: ": The local host did not answer" });
    h.view.link({ type: "server", message: "maintenance at 3 am" });
    expect(h.lines.slice(-6)).toEqual([
      '  12:00:01  agent1 · Pixel_8 · tap "Login"',
      "  12:00:01  runs a saved test",
      "  12:00:01  run · opens the app  (no answer): The local host did not answer",
      "  Server: maintenance at 3 am",
      "",
      "  ● SHARING · 1 device · 00:00 · Ctrl+C to stop",
    ]);
    h.view.close();
  });

  it("keeps what the link carries on one row, without control characters", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    h.view.link({ type: "order", order: order({ who: "agent\n1 · Pixel\u001b[2J", words: "tap\r\nnow" }), suffix: ": no\nanswer" });
    h.view.link({ type: "server", message: "a\nb\u0007" });
    h.view.link({ type: "lost", ever: true, trouble: "x\ny", seconds: 1 });
    expect(h.raw.join("")).not.toMatch(/\u0007|\u001b\[2J/);
    expect(h.lines.slice(-5, -2)).toEqual(["  12:00:01  agent 1 · Pixel[2J · tap now: no answer", "  Server: a b", "  ! Connection lost: x y. Trying again in 1 s…"]);
    h.view.link(connected);
    h.view.link({ type: "busy", id: "r1", who: "run\nx", words: "reads\tthe screen" });
    h.t.now += BUSY_AFTER_MS;
    h.tick();
    expect(h.lines.at(-2)).toBe("  ⠙ run x · reads the screen…");
    h.view.error("gone\u001b[2J\nlast line");
    expect(h.err).toEqual(["error: gone[2J\nlast line"]);
    h.view.close();
  });

  it("shows at the bottom the calls that take long, and counts the ones that do not fit", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    h.view.link({ type: "busy", id: "r1", who: "run · Pixel_8", words: "runs a saved test" });
    h.view.link({ type: "busy", id: "r2", who: "", words: "receives the app build" });
    h.tick();
    expect(h.lines.at(-2)).toBe("");
    h.t.now += BUSY_AFTER_MS;
    h.tick();
    expect(h.lines.slice(-4)).toEqual(["", "  ⠹ run · Pixel_8 · runs a saved test…", "  ⠹ receives the app build…", "  ● SHARING · 1 device · 00:01 · Ctrl+C to stop"]);
    for (let i = 0; i < BUSY_ROWS; i++) h.view.link({ type: "busy", id: `x${i}`, who: `agent${i}`, words: "reads the screen" });
    h.t.now += BUSY_AFTER_MS;
    h.tick();
    expect(h.lines.at(-2)).toBe("    and 2 more");
    expect(h.lines.slice(-(BUSY_ROWS + 3))[0]).toBe("");
    h.view.link({ type: "idle", id: "r1" });
    h.view.link({ type: "idle", id: "r2" });
    h.view.link({ type: "idle", id: "x0" });
    h.tick();
    expect(h.lines.slice(-5)).toEqual(["", "  ⠼ agent1 · reads the screen…", "  ⠼ agent2 · reads the screen…", "  ⠼ agent3 · reads the screen…", "  ● SHARING · 1 device · 00:02 · Ctrl+C to stop"]);
    h.view.close();
  });

  it("an idle terminal is written to only when the clock moves", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    const before = h.writes();
    h.tick();
    h.tick();
    expect(h.writes()).toBe(before);
    h.t.now += 1000;
    h.t.columns = 80;
    h.tick();
    expect(h.writes()).toBe(before + 1);
    h.view.close();
  });

  it("says when the connection is lost and when it is back, and keeps the first time for the clock", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.step("Connecting…");
    h.view.link({ type: "lost", ever: false, trouble: "fetch failed", seconds: 2 });
    expect(h.lines.at(-1)).toBe("  ! Could not connect: fetch failed. Trying again in 2 s…");
    h.view.link(connected);
    h.view.link({ type: "busy", id: "r1", who: "run", words: "runs a saved test" });
    h.t.now += 60_000;
    h.view.link({ type: "lost", ever: true, trouble: "closed (1006)", seconds: 1 });
    expect(h.lines.slice(-3)).toEqual(["  ! Connection lost: closed (1006). Trying again in 1 s…", "", "  ● RECONNECTING · your devices stay as they are · Ctrl+C to stop"]);
    h.view.link({ type: "connected", again: true });
    expect(h.lines.slice(-3)).toEqual(["  ✓ Connected again", "", "  ● SHARING · 0 devices · 01:00 · Ctrl+C to stop"]);
    h.view.close();
  });

  it("says when a shared phone cannot be used, and never counts an unplugged one as shared", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Redmi", "Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    h.view.phone({ text: "Redmi is locked.", tip: "Stay awake.", good: false, away: 0 });
    expect(h.lines.slice(-4)).toEqual(["  ! Redmi is locked.", "    Stay awake.", "", "  ● SHARING · 2 devices · 00:00 · Ctrl+C to stop"]);
    h.view.phone({ text: "Redmi is unplugged.", good: false, away: 1 });
    expect(h.lines.slice(-3)).toEqual(["  ! Redmi is unplugged.", "", "  ● SHARING · 1 device · 00:00 · Ctrl+C to stop"]);
    h.view.phone({ text: "Galaxy is unplugged.", good: false, away: 2 });
    expect(h.lines.at(-1)).toBe("  ● NO DEVICE · plug the phone in again · 00:00 · Ctrl+C to stop");
    h.view.phone({ text: "Redmi is back.", good: true, away: 0 });
    expect(h.lines.slice(-3)).toEqual(["  ✓ Redmi is back.", "", "  ● SHARING · 2 devices · 00:00 · Ctrl+C to stop"]);
    h.view.close();
  });

  it("an error ends the drawing: only the step while things are shut down, then nothing", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8"], "Ana's Mac");
    h.view.link(connected);
    h.view.error("Another pluswithai took over this computer.");
    expect(h.err).toEqual(["error: Another pluswithai took over this computer."]);
    expect(h.lines.at(-1)).toBe("  ✓ Connected · your devices are ready for tests and hunts");
    h.tick();
    expect(h.lines.at(-1)).toBe("  ✓ Connected · your devices are ready for tests and hunts");
    h.view.step(STOPPING_STEP);
    expect(h.lines.at(-1)).toBe("  ⠙ Stopping the devices this CLI started…");
    h.view.close();
    expect(h.lines.at(-1)).toBe("  ✓ Connected · your devices are ready for tests and hunts");
    expect(h.ticking()).toBe(false);
    expect(h.cancelled()).toBe(1);
  });

  it("on Ctrl+C: a spinner while it stops, then the summary", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.sharing(["Pixel_8", "iPhone 16"], "Ana's Mac");
    h.view.link(connected);
    h.view.link({ type: "order", order: order(), suffix: "" });
    h.view.link({ type: "order", order: order({ run: true, words: "runs a saved test" }), suffix: "" });
    h.view.link({ type: "busy", id: "r1", who: "run", words: "runs a saved test" });
    h.t.now += 42 * 60_000;
    h.view.stopping();
    expect(h.lines.at(-1)).toBe("  ⠋ Stopping the devices this CLI started…");
    h.view.cleaned("Stopping emulator emulator-5554…", "device");
    h.view.cleaned("Stopping simulator UDID-1…", "device");
    h.view.cleaned("Removing simulator copy UDID-2…", "copy");
    h.view.stopped();
    expect(h.lines.slice(-6)).toEqual([
      "",
      "  ╭─ Summary ──────────────────────────────────────╮",
      "  │ Shared for 42 min                              │",
      "  │ 2 actions · 1 saved test run                   │",
      "  │ Shut down 2 devices · removed 1 simulator copy │",
      "  ╰────────────────────────────────────────────────╯",
    ]);
    h.view.close();
  });

  it("the summary says only what happened", () => {
    const rows = (run: (h: ReturnType<typeof terminal>) => void) => {
      const h = terminal();
      h.view.header("Ana's Mac");
      h.view.link(connected);
      run(h);
      h.view.stopped();
      h.view.close();
      return h.lines.slice(h.lines.findIndex((l) => l.includes("Summary")) + 1, -1).map((l) => l.replace(/^ {2}│ | +│$/g, ""));
    };
    expect(rows(() => {})).toEqual(["Shared for under a minute", "0 actions · 0 saved test runs"]);
    expect(rows((h) => h.view.link({ type: "order", order: order(), suffix: "" }))).toEqual(["Shared for under a minute", "1 action · 0 saved test runs"]);
    expect(rows((h) => h.view.cleaned("…", "device"))[2]).toBe("Shut down 1 device");
    expect(
      rows((h) => {
        h.view.cleaned("…", "copy");
        h.view.cleaned("…", "copy");
      })[2],
    ).toBe("removed 2 simulator copies");
  });

  it("stopped before it ever connected: one line, no summary; closing twice is fine", () => {
    const h = terminal();
    h.view.close();
    h.view.header("Ana's Mac");
    h.view.step("Checking this computer…");
    h.view.stopping();
    h.view.stopped();
    expect(h.lines.at(-1)).toBe("  Stopped.");
    h.view.close();
    h.view.close();
    expect(h.cancelled()).toBe(1);
  });

  it("colours what matters: the marks, what failed, the state", () => {
    const h = terminal();
    h.view.header("Ana's Mac");
    h.view.link(connected);
    h.view.link({ type: "order", order: order({ failed: "(409)" }), suffix: "" });
    h.view.link({ type: "lost", ever: true, trouble: "closed (1006)", seconds: 1 });
    const text = h.raw.join("");
    expect(text).toContain(`${ESC}32m✓${ESC}0m Connected`);
    expect(text).toContain(`${ESC}2m12:00:01${ESC}0m  agent1 ${ESC}2m·${ESC}0m Pixel_8 ${ESC}2m·${ESC}0m tap "Login"  ${ESC}31m(409)${ESC}0m`);
    expect(text).toContain(`${ESC}33m!${ESC}0m Connection lost`);
    expect(text).toContain(`${ESC}1m${ESC}33mRECONNECTING${ESC}0m${ESC}0m`);
    h.view.close();
  });
});

describe("sharedFor", () => {
  it("says how long in words", () => {
    expect(sharedFor(59_000)).toBe("under a minute");
    expect(sharedFor(42 * 60_000)).toBe("42 min");
    expect(sharedFor(65 * 60_000)).toBe("1 h 05 min");
  });
});
