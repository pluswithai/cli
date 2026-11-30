import { describe, expect, it, vi } from "vitest";
import { ApiError, type HuntEvent, type HuntSnapshot, type HuntStart } from "../src/client.js";
import { executeHunt, HUNT_EXIT, MAX_POLL_FAILURES, MAX_START_RETRIES, type HuntClient, type HuntOptions, type HuntView } from "../src/hunt.js";
import { START, bug, ev, snap } from "./hunt-fixtures.js";

/** A view that records every call. */
function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const view: HuntView = {
    projectCreated: (...a) => calls.push(["projectCreated", ...a]),
    started: (...a) => calls.push(["started", ...a]),
    waiting: (...a) => calls.push(["waiting", ...a]),
    update: (...a) => calls.push(["update", ...a]),
    tick: () => calls.push(["tick"]),
    finished: (...a) => calls.push(["finished", ...a]),
    detached: (...a) => calls.push(["detached", ...a]),
    notice: (...a) => calls.push(["notice", ...a]),
  };
  return { view, calls, names: () => calls.map((c) => c[0]) };
}

interface Script {
  start?: Array<HuntStart | Error>;
  polls?: Array<HuntSnapshot | Error>;
  interruptAfterSleeps?: number;
}

function setup(script: Script, opts: Partial<HuntOptions> = {}) {
  const r = recorder();
  let t = 0;
  let sleeps = 0;
  let onInt: (() => void) | null = null;
  const removed = vi.fn();
  const starts = [...(script.start ?? [START])];
  const polls = [...(script.polls ?? [snap({ status: "done" })])];
  const client: HuntClient = {
    createProject: vi.fn(async () => {}),
    startHunt: vi.fn(async () => {
      const next = starts.length > 1 ? starts.shift()! : starts[0]!;
      if (next instanceof Error) throw next;
      return next;
    }),
    hunt: vi.fn(async () => {
      const next = polls.length > 1 ? polls.shift()! : polls[0]!;
      if (next instanceof Error) throw next;
      return next;
    }),
  };
  const deps = {
    client,
    view: r.view,
    sleep: vi.fn(async (ms: number) => {
      t += ms;
      sleeps++;
      if (script.interruptAfterSleeps !== undefined && sleeps >= script.interruptAfterSleeps) onInt?.();
    }),
    now: () => t,
    onInterrupt: (h: () => void) => {
      onInt = h;
      return removed;
    },
  };
  const options: HuntOptions = {
    project: "shop",
    url: "https://shop.example",
    newProject: false,
    pool: "wait",
    waitTimeoutMs: 60_000,
    follow: true,
    intervalMs: 1000,
    tickMs: 400,
    ...opts,
  };
  return { deps, options, r, client, removed, run: () => executeHunt(deps, options) };
}

describe("executeHunt — starting", () => {
  it("starts with the body the options ask for, follows to the end and exits 0", async () => {
    const s = setup({ polls: [snap({ seq: 1, events: [ev({ seq: 1 })] }), snap({ status: "done", seq: 2, events: [ev({ seq: 1 }), ev({ seq: 2, type: "hunt-finished", status: "done" })] })] }, { agents: 3, context: "staging" });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.client.startHunt).toHaveBeenCalledWith("shop", { url: "https://shop.example", pool: "wait", agents: 3, context: "staging" });
    expect(s.client.hunt).toHaveBeenNthCalledWith(1, "shop", "s1", 0);
    expect(s.client.hunt).toHaveBeenNthCalledWith(2, "shop", "s1", 1);
    // The second poll repeats event 1: the view gets only event 2.
    const updates = s.r.calls.filter((c) => c[0] === "update");
    expect((updates[1]![2] as HuntEvent[]).map((e) => e.seq)).toEqual([2]);
    expect(s.r.names()).toEqual(["started", "update", "tick", "tick", "tick", "update", "finished"]);
    expect(s.removed).toHaveBeenCalled();
  });

  it("sends neither agents nor context when the options have none, and maps the pool policy", async () => {
    const s = setup({}, { pool: "available" });
    await s.run();
    expect(s.client.startHunt).toHaveBeenCalledWith("shop", { url: "https://shop.example", pool: "available" });
  });

  it("creates the project first with --new-project", async () => {
    const s = setup({}, { newProject: true });
    await s.run();
    expect(s.client.createProject).toHaveBeenCalledWith("shop", "https://shop.example");
    expect(s.r.names()[0]).toBe("projectCreated");
  });

  it("--detach: starts and exits, the hunt keeps running", async () => {
    const s = setup({}, { follow: false });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.r.calls.at(-1)).toEqual(["detached", "s1", false]);
    expect(s.client.hunt).not.toHaveBeenCalled();
  });

  it("--session follows without starting", async () => {
    const s = setup({}, { sessionId: "old" });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.client.startHunt).not.toHaveBeenCalled();
    expect(s.client.hunt).toHaveBeenCalledWith("shop", "old", 0);
  });

  it("a hunt that ends in error exits 1; one that was stopped exits 0", async () => {
    expect(await setup({ polls: [snap({ status: "error" })] }).run()).toBe(HUNT_EXIT.failed);
    expect(await setup({ polls: [snap({ status: "stopped" })] }).run()).toBe(HUNT_EXIT.done);
  });
});

describe("executeHunt — a busy pool", () => {
  const busy = (retry?: number) => new ApiError("409 The account's 6 hunting agents are busy", 409, false, retry);

  it("--no-wait and --take-available stop at once with exit 2", async () => {
    const s = setup({ start: [busy(5)] }, { pool: "none" });
    expect(await s.run()).toBe(HUNT_EXIT.busy);
    expect(s.r.calls).toEqual([["notice", "The account's 6 hunting agents are busy"]]);
    expect(await setup({ start: [busy(5)] }, { pool: "available" }).run()).toBe(HUNT_EXIT.busy);
  });

  it("--wait retries after the API's delay until agents are free", async () => {
    const s = setup({ start: [busy(5), busy(), busy(600), START] }, { waitTimeoutMs: 600_000 });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    // 5 s as asked, 30 s when the API names none, at most 60 s.
    expect(s.deps.sleep.mock.calls.slice(0, 3).map((c) => c[0])).toEqual([5000, 30_000, 60_000]);
    expect(s.r.calls.filter((c) => c[0] === "waiting").map((c) => c[2])).toEqual([5, 30, 60]);
  });

  it("gives up with exit 4 when the next try would pass --wait-timeout", async () => {
    const s = setup({ start: [busy(40)] }, { waitTimeoutMs: 60_000 });
    expect(await s.run()).toBe(HUNT_EXIT.timeout);
    expect(String(s.r.calls.at(-1)![1])).toContain("Gave up waiting for free agents");
  });

  it("Ctrl+C while waiting starts nothing", async () => {
    const s = setup({ start: [busy(5), START], interruptAfterSleeps: 1 });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.r.calls.at(-1)).toEqual(["notice", "Stopped waiting: no hunt was started."]);
    expect(s.client.startHunt).toHaveBeenCalledTimes(1);
  });
});

describe("executeHunt — failures", () => {
  it("retries a start that failed on the network or a 5xx", async () => {
    const s = setup({ start: [new ApiError("503 busy", 503, true), new ApiError("Could not reach", 0, true, 2), START] });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.deps.sleep.mock.calls.slice(0, 2).map((c) => c[0])).toEqual([5000, 2000]);
  });

  it("gives up on a start after the retries, and at once on a client error", async () => {
    const transient = Array.from({ length: MAX_START_RETRIES + 1 }, () => new ApiError("503", 503, true));
    await expect(setup({ start: transient }).run()).rejects.toThrow("503");
    await expect(setup({ start: [new ApiError("400 bad url", 400, false)] }).run()).rejects.toThrow("400 bad url");
    await expect(setup({ start: [new Error("boom")] }).run()).rejects.toThrow("boom");
  });

  it("keeps polling through brief failures, and gives up after too many in a row", async () => {
    const s = setup({ polls: [new ApiError("502", 502, true), snap({ status: "done" })] });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.r.calls.some((c) => c[0] === "notice" && String(c[1]).includes("retrying"))).toBe(true);
    const many = Array.from({ length: MAX_POLL_FAILURES + 1 }, () => new ApiError("502", 502, true));
    await expect(setup({ polls: many }).run()).rejects.toThrow("502");
    await expect(setup({ polls: [new ApiError("404 gone", 404, false)] }).run()).rejects.toThrow("404 gone");
    await expect(setup({ polls: [new Error("boom")] }).run()).rejects.toThrow("boom");
  });

  it("Ctrl+C while following detaches with exit 0", async () => {
    const s = setup({ polls: [snap()], interruptAfterSleeps: 1 });
    expect(await s.run()).toBe(HUNT_EXIT.done);
    expect(s.r.calls.at(-1)).toEqual(["detached", "s1", true]);
    expect(s.removed).toHaveBeenCalled();
  });
});
