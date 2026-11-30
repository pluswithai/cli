import type { HuntBug, HuntEvent, HuntSnapshot, HuntStart } from "../src/client.js";

export const START: HuntStart = { sessionId: "s1", jobId: "j1", status: "running", agents: { requested: 3, granted: 3, pool: 6, inUse: 3 } };

export function snap(over: Partial<HuntSnapshot> = {}): HuntSnapshot {
  return {
    sessionId: "s1",
    status: "running",
    startedAt: 0,
    endedAt: null,
    site: "https://shop.example",
    agents: { requested: 3, granted: 3 },
    team: [{ agent: "agent1", area: "Checkout", status: "hunting", bugs: 0 }],
    areas: { total: 4, done: 0, left: 4 },
    creditsUsed: 12,
    bugs: [],
    seq: 0,
    events: [],
    summary: null,
    ...over,
  };
}

export const bug = (over: Partial<HuntBug> = {}): HuntBug => ({
  id: "b1",
  title: "Two coupons charge the full price",
  severity: "high",
  videoUrl: "https://pluswithaiusercontent.com/e/abc",
  ...over,
});

export const ev = (over: Partial<HuntEvent>): HuntEvent => ({ seq: 1, at: 61_000, type: "hunt-started", ...over });
