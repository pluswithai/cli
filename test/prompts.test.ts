/** Questions asked in a terminal (prompts.ts): the step header, the checkbox list, the yes/no selector, the real terminal's keys. */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { cancelOnAbort, checklist, confirm, nodePromptIo, stageLine, type Key, type PromptIo } from "../src/prompts.js";
import { ESC, palette } from "../src/terminal.js";

const p = palette(false);
const color = palette(true);

/** A terminal that records what is written and lets the test press keys. */
function fakeIo(columns = 80) {
  const out: string[] = [];
  let onKey: ((key: Key) => void) | null = null;
  const stop = vi.fn();
  const io: PromptIo = {
    write: (text) => void out.push(text),
    columns,
    readKeys: (fn) => {
      onKey = fn;
      return stop;
    },
  };
  const press = (...names: string[]) => names.forEach((name) => onKey!({ name, ctrl: false }));
  const ctrl = (name: string) => onKey!({ name, ctrl: true });
  return { io, out, stop, press, ctrl, text: () => out.join("") };
}

const choices = () => [
  { label: "Pixel 8", hint: "Android 15", checked: false },
  { label: "iPhone 16", checked: true },
  { label: "Tablet", checked: false },
];

describe("stageLine", () => {
  it("numbers the step with two digits and the title in bold", () => {
    expect(stageLine(p, 1, 3, "Checking this computer")).toBe("  01/03  Checking this computer");
    expect(stageLine(color, 12, 12, "Done\u001b[2J")).toBe(`  ${color.dim("12/12")}  ${color.bold("Done[2J")}`);
  });
});

describe("checklist", () => {
  it("draws the list, hides the cursor and shows the footer", () => {
    const t = fakeIo();
    void checklist(t.io, p, "Which devices?", choices());
    expect(t.out[0]).toBe(`${ESC}?25l`);
    expect(t.out[1]).toBe(
      [
        "  ? Which devices?",
        "  › □ Pixel 8  Android 15",
        "    ■ iPhone 16",
        "    □ Tablet",
        "    1/3 · ↑↓ move · Space select · a all · Enter confirm",
        "",
      ].join("\n"),
    );
  });

  it("moves, toggles and confirms, redrawing in place and leaving a summary", async () => {
    const t = fakeIo();
    const answer = checklist(t.io, p, "Which devices?", choices());
    t.press("down", "space", "j", "space", "k", "up", "up");
    const last = t.out.at(-1)!;
    // Each redraw goes back over the five rows drawn before and clears below.
    expect(last.startsWith(`${ESC}5F${ESC}J`)).toBe(true);
    expect(last).toContain("  › ■ Tablet");
    t.press("x", "return");
    await expect(answer).resolves.toEqual([false, false, true]);
    expect(t.stop).toHaveBeenCalledOnce();
    expect(t.out.at(-1)).toBe(`${ESC}5F${ESC}J  ✓ Which devices? Tablet\n${ESC}?25h`);
    // Keys after the answer change nothing.
    const count = t.out.length;
    t.press("space");
    expect(t.out.length).toBe(count);
  });

  it("'a' picks all, then none; enter with nothing picked gives all false", async () => {
    const t = fakeIo();
    const answer = checklist(t.io, p, "Q", choices());
    t.press("a");
    expect(t.out.at(-1)).toContain("3/3");
    t.press("a", "enter");
    await expect(answer).resolves.toEqual([false, false, false]);
    expect(t.text()).toContain("  ✓ Q none\n");
  });

  it("starts the hints in one column", () => {
    const t = fakeIo();
    void checklist(t.io, p, "Q", [{ label: "Redmi Note 11", hint: "USB", checked: false }, { label: "Pixel_8", hint: "emulator", checked: false }]);
    expect(t.out[1]).toContain("  › □ Redmi Note 11  USB\n    □ Pixel_8        emulator\n");
  });

  it("a list taller than the terminal shows the part around the cursor, one row per choice", async () => {
    const t = fakeIo(40);
    // Through cancelOnAbort, as the devices are asked for.
    const io = cancelOnAbort({ ...t.io, rows: 10 }, new AbortController().signal);
    const list = Array.from({ length: 7 }, (_, i) => ({ label: `iPhone ${i + 1}`, hint: "iOS 26.5 simulator, a model with a long name", checked: false }));
    const answer = checklist(io, p, "Q", list);
    const row = (n: number, here = false) => `  ${here ? "›" : " "} □ iPhone ${n}  iOS 26.5 simulator, a m…`;
    expect(t.out[1]!.split("\n").slice(0, -2)).toEqual(["  ? Q", row(1, true), row(2), row(3), row(4), "    ↓ 3 more"]);
    t.press("down", "down", "down");
    expect(t.out.at(-1)!.split("\n").slice(0, -2)).toEqual([expect.stringContaining("  ? Q"), "    ↑ 1 more", row(2), row(3), row(4, true), row(5), "    ↓ 2 more"]);
    t.press("up", "up", "up", "up");
    expect(t.out.at(-1)!.split("\n").slice(1, -2)).toEqual(["    ↑ 3 more", row(4), row(5), row(6), row(7, true)]);
    t.press("space", "return");
    await expect(answer).resolves.toEqual([false, false, false, false, false, false, true]);
  });

  it("with a text for it, enter with nothing picked keeps the list open and says so until the next key", async () => {
    const t = fakeIo();
    const answer = checklist(t.io, p, "Q", [{ label: "Pixel 8", checked: false }], "Pick one first.");
    t.press("return");
    expect(t.stop).not.toHaveBeenCalled();
    expect(t.out.at(-1)).toContain("    Pick one first.\n");
    t.press("space");
    expect(t.out.at(-1)).toContain("    1/1 · ↑↓ move");
    t.press("return");
    await expect(answer).resolves.toEqual([true]);
  });

  it("paints the cursor row, the picked box and the hint", () => {
    const t = fakeIo();
    void checklist(t.io, color, "Q", choices());
    const drawn = t.out[1]!;
    expect(drawn).toContain(`${color.cyan("›")} ${color.dim("□")} ${color.bold("Pixel 8")}  ${color.dim("Android 15")}`);
    expect(drawn).toContain(`  ${color.green("■")} iPhone 16`);
  });

  it.each([
    ["escape", false],
    ["q", false],
    ["c", true],
  ])("%s (ctrl %s) cancels without a summary", async (name, ctrl) => {
    const t = fakeIo();
    const answer = checklist(t.io, p, "Q", choices());
    if (ctrl) t.ctrl(name);
    else t.press(name);
    await expect(answer).resolves.toBeNull();
    expect(t.out.at(-1)).toBe(`${ESC}5F${ESC}J${ESC}?25h`);
  });

  it("a plain 'c' is not Ctrl+C", () => {
    const t = fakeIo();
    void checklist(t.io, p, "Q", choices());
    t.press("c");
    expect(t.stop).not.toHaveBeenCalled();
  });

  it("counts wrapped rows when it redraws", () => {
    const t = fakeIo(10);
    void checklist(t.io, p, "Q", [{ label: "a long label here", checked: false }]);
    t.press("down");
    // "? Q" 1 row, the 23-wide choice 3 rows, the footer 6 rows.
    expect(t.out.at(-1)!.startsWith(`${ESC}10F${ESC}J`)).toBe(true);
  });

  it("strips control characters and keeps every label on one row", () => {
    const t = fakeIo();
    void checklist(t.io, p, "Pick\n\u001b[31mnow", [{ label: "a\tb\u001b]0;x\u0007", hint: "h\ni", checked: false }]);
    expect(t.out[1]).toBe(["  ? Pick [31mnow", "  › □ a b]0;x  h i", "    0/1 · ↑↓ move · Space select · a all · Enter confirm", ""].join("\n"));
  });

  it("an empty list ignores moves and confirms an empty answer", async () => {
    const t = fakeIo();
    const answer = checklist(t.io, p, "Q", []);
    t.press("down", "space", "a");
    t.press("return");
    await expect(answer).resolves.toEqual([]);
  });
});

describe("confirm", () => {
  const labels = { yes: "Install", no: "Skip" };

  it("starts on yes and confirms it", async () => {
    const t = fakeIo();
    const answer = confirm(t.io, p, "Install the tools?", labels);
    expect(t.out[1]).toBe(["  ? Install the tools?", "  › Install     Skip", "    ←→ choose · Enter confirm", ""].join("\n"));
    t.press("return");
    await expect(answer).resolves.toBe(true);
    expect(t.out.at(-1)).toBe(`${ESC}3F${ESC}J  ✓ Install the tools? Install\n${ESC}?25h`);
  });

  it("switches with right/left, h/l, y/n and tab", async () => {
    const t = fakeIo();
    const answer = confirm(t.io, p, "Q", labels);
    t.press("right");
    expect(t.out.at(-1)).toContain("    Install   › Skip");
    t.press("left", "l", "h", "n", "y", "tab", "x");
    t.press("enter");
    await expect(answer).resolves.toBe(false);
    expect(t.text()).toContain("  ✓ Q Skip\n");
  });

  it("paints the chosen option", () => {
    const t = fakeIo();
    void confirm(t.io, color, "Q", labels);
    expect(t.out[1]).toContain(`${color.cyan("›")} ${color.bold("Install")}     ${color.dim("Skip")}`);
  });

  it("Ctrl+C and Escape cancel; 'q' does not", async () => {
    const a = fakeIo();
    const first = confirm(a.io, p, "Q", labels);
    a.press("q");
    a.ctrl("c");
    await expect(first).resolves.toBeNull();
    expect(a.out.at(-1)).toBe(`${ESC}3F${ESC}J${ESC}?25h`);
    const b = fakeIo();
    const second = confirm(b.io, p, "Q", labels);
    b.press("escape");
    await expect(second).resolves.toBeNull();
  });
});

describe("confirm with a detail line", () => {
  it("shows it dim under the question while open, and only the answer after", async () => {
    const t = fakeIo();
    const answer = confirm(t.io, p, "Install?", { yes: "Install", no: "Skip" }, "sha256 ab\ncd");
    expect(t.out[1]).toBe(["  ? Install?", "    sha256 ab cd", "  › Install     Skip", "    ←→ choose · Enter confirm", ""].join("\n"));
    t.press("return");
    await expect(answer).resolves.toBe(true);
    expect(t.out.at(-1)).toBe(`${ESC}4F${ESC}J  ✓ Install? Install\n${ESC}?25h`);
  });
});

describe("cancelOnAbort", () => {
  it("cancels the open question when the signal aborts, and keeps the terminal's width", async () => {
    const t = fakeIo(120);
    const stopper = new AbortController();
    const io = cancelOnAbort(t.io, stopper.signal);
    expect(io.columns).toBe(120);
    const answer = confirm(io, p, "Q", { yes: "Yes", no: "No" });
    stopper.abort();
    await expect(answer).resolves.toBeNull();
    expect(t.stop).toHaveBeenCalledTimes(1);
  });

  it("cancels at once when the signal has already aborted", async () => {
    const t = fakeIo();
    const answer = confirm(cancelOnAbort(t.io, AbortSignal.abort()), p, "Q", { yes: "Yes", no: "No" });
    await expect(answer).resolves.toBeNull();
  });

  it("lets go of the signal once the question is answered", async () => {
    const t = fakeIo();
    const stopper = new AbortController();
    const answer = confirm(cancelOnAbort(t.io, stopper.signal), p, "Q", { yes: "Yes", no: "No" });
    t.press("return");
    await expect(answer).resolves.toBe(true);
    stopper.abort();
    await Promise.resolve();
    expect(t.stop).toHaveBeenCalledTimes(1);
  });
});

describe("nodePromptIo", () => {
  function fakeStreams(columns: number | undefined, rows?: number) {
    const stdin = Object.assign(new EventEmitter(), { setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn() });
    const stdout = { write: vi.fn(), columns, rows };
    return { stdin, stdout, io: nodePromptIo(stdin as any, stdout as any) };
  }

  it("writes to stdout and reads its width, 80 when unknown, and its height", () => {
    const a = fakeStreams(120, 40);
    expect(a.io.rows).toBe(40);
    expect(fakeStreams(80, 0).io.rows).toBeUndefined();
    a.io.write("hi");
    expect(a.stdout.write).toHaveBeenCalledWith("hi");
    expect(a.io.columns).toBe(120);
    expect(fakeStreams(undefined).io.columns).toBe(80);
  });

  it("reads raw key presses and restores the terminal on stop", () => {
    const { stdin, io } = fakeStreams(80);
    const keys: Key[] = [];
    const stop = io.readKeys((k) => keys.push(k));
    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    expect(stdin.resume).toHaveBeenCalled();
    stdin.emit("keypress", "a", { name: "a", ctrl: false, sequence: "a" });
    stdin.emit("keypress", "c", { name: "c", ctrl: true, sequence: "\u0003" });
    stdin.emit("keypress", "?", { sequence: "?" });
    stdin.emit("keypress", "", {});
    stdin.emit("keypress", "x", undefined);
    expect(keys).toEqual([
      { name: "a", ctrl: false },
      { name: "c", ctrl: true },
      { name: "?", ctrl: false },
      { name: "", ctrl: false },
    ]);
    stop();
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(stdin.pause).toHaveBeenCalled();
    expect(stdin.listenerCount("keypress")).toBe(0);
  });

  it("shows the cursor and leaves raw mode if the process exits while a question is open", () => {
    const { stdin, stdout, io } = fakeStreams(80);
    const before = process.listeners("exit");
    const stop = io.readKeys(() => {});
    const added = process.listeners("exit").filter((l) => !before.includes(l));
    expect(added).toHaveLength(1);
    added[0]!(0);
    expect(stdout.write).toHaveBeenCalledWith(`${ESC}?25h`);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    stop();
    expect(process.listeners("exit")).toEqual(before);
  });

  it("cancels the question when stdin ends", async () => {
    const { stdin, io } = fakeStreams(80);
    const keys: Key[] = [];
    const stop = io.readKeys((k) => keys.push(k));
    stdin.emit("end");
    expect(keys).toEqual([{ name: "escape", ctrl: false }]);
    stop();
    expect(stdin.listenerCount("end")).toBe(0);
    const asked = fakeStreams(80);
    const answer = confirm(asked.io, p, "Go?", { yes: "Yes", no: "No" });
    asked.stdin.emit("end");
    await expect(answer).resolves.toBeNull();
    expect(asked.stdin.listenerCount("end")).toBe(0);
  });
});
