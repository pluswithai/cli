/** iOS builds approved by the person (approvals.ts): the saved list, the question, and one question at a time. */
import { describe, expect, it, vi } from "vitest";
import { approvedBuildsPath, buildApprover, buildQuestion, NO_TERMINAL, parseApproved, type ApproverDeps } from "../src/devices/approvals.js";
import type { PendingBuild } from "../src/devices/host.js";
import { flush } from "./device-fakes.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const SHOP: PendingBuild = { sha256: A, name: "Shop", version: "2.1", bundleId: "com.example.shop" };
const NEWS: PendingBuild = { sha256: B, name: "News", version: "", bundleId: "" };
const FILE = "/home/t/.pluswithai/approved-builds.json";
const NOW = new Date("2026-12-16T10:00:00Z");

function setup(over: Partial<ApproverDeps> & { pending?: PendingBuild[]; disk?: string | null } = {}) {
  let pending = over.pending ?? [SHOP];
  const answers: Array<[string, boolean]> = [];
  const said: string[] = [];
  const written: Array<[string, string]> = [];
  let disk = over.disk ?? null;
  const deps: ApproverDeps = {
    host: {
      pendingBuilds: vi.fn(async () => pending),
      answerBuild: vi.fn(async (sha: string, yes: boolean) => {
        answers.push([sha, yes]);
        pending = pending.filter((b) => b.sha256 !== sha);
      }),
    },
    file: FILE,
    readText: vi.fn(async () => disk),
    writePrivate: vi.fn(async (path: string, data: string) => {
      written.push([path, data]);
      disk = data;
    }),
    say: (t) => said.push(t),
    now: () => NOW,
    ...over,
  };
  return { deps, approver: buildApprover(deps), answers, said, written, setPending: (list: PendingBuild[]) => (pending = list) };
}

describe("the approved list", () => {
  it("lives in ~/.pluswithai", () => {
    expect(approvedBuildsPath("/home/t")).toBe(FILE);
  });

  it("keeps only entries keyed by a sha256; anything unreadable is empty", () => {
    const entry = { name: "Shop", version: "2.1", bundleId: "com.example.shop", approvedAt: "x" };
    expect(parseApproved(JSON.stringify({ [A]: entry, nope: entry, [B]: null, ["c".repeat(64)]: "text" }))).toEqual({ [A]: entry });
    expect(parseApproved(null)).toEqual({});
    expect(parseApproved("{broken")).toEqual({});
    expect(parseApproved("[1]")).toEqual({});
    expect(parseApproved("null")).toEqual({});
  });
});

describe("the question", () => {
  it("names the app, its version and bundle id, and the hash's ends", () => {
    expect(buildQuestion(SHOP)).toEqual({ question: 'Install "Shop" 2.1 (com.example.shop) on your simulator?', detail: "sha256 aaaa…aaaa" });
    expect(buildQuestion(NEWS).question).toBe('Install "News" on your simulator?');
  });
});

describe("answering the host", () => {
  it("approves a build on the saved list without asking", async () => {
    const ask = vi.fn(async () => false);
    const h = setup({ ask, disk: JSON.stringify({ [A]: { name: "Shop" } }) });
    await h.approver.question(A);
    expect(h.answers).toEqual([[A, true]]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks, saves the approval privately and answers yes", async () => {
    const ask = vi.fn(async () => true);
    const h = setup({ ask, disk: JSON.stringify({ [B]: { name: "News" } }) });
    await h.approver.question(A);
    expect(ask).toHaveBeenCalledWith(SHOP);
    expect(h.answers).toEqual([[A, true]]);
    expect(h.written).toHaveLength(1);
    expect(h.written[0]![0]).toBe(FILE);
    expect(JSON.parse(h.written[0]![1])).toEqual({ [B]: { name: "News" }, [A]: { name: "Shop", version: "2.1", bundleId: "com.example.shop", approvedAt: "2026-12-16T10:00:00.000Z" } });
  });

  it("answers no on Skip, and saves nothing", async () => {
    const h = setup({ ask: async () => false });
    await h.approver.question(A);
    expect(h.answers).toEqual([[A, false]]);
    expect(h.written).toEqual([]);
  });

  it("refuses without a terminal to ask in, and says how to approve", async () => {
    const h = setup();
    await h.approver.question(A);
    expect(h.answers).toEqual([[A, false]]);
    expect(h.said).toEqual([NO_TERMINAL]);
  });

  it("does nothing for a build the host no longer waits for, or when the host cannot be asked", async () => {
    const h = setup({ pending: [], ask: async () => true });
    await h.approver.question(A);
    expect(h.answers).toEqual([]);
    const down = setup({ ask: async () => true });
    vi.mocked(down.deps.host.pendingBuilds).mockRejectedValue(new Error("gone"));
    await down.approver.question(A);
    expect(down.answers).toEqual([]);
  });

  it("still installs this time when the approval cannot be saved", async () => {
    const h = setup({ ask: async () => true, writePrivate: async () => Promise.reject(new Error("read-only")) });
    await h.approver.question(A);
    expect(h.answers).toEqual([[A, true]]);
    expect(h.said).toEqual(["The approval could not be saved (read-only): it holds until this command stops."]);
    const odd = setup({ ask: async () => true, writePrivate: async () => Promise.reject("odd") });
    await odd.approver.question(A);
    expect(odd.said[0]).toContain("(odd)");
  });

  it("answers no when asking fails, and a host that cannot take the answer is no error", async () => {
    const h = setup({ ask: async () => Promise.reject(new Error("terminal gone")) });
    await h.approver.question(A);
    expect(h.answers).toEqual([[A, false]]);
    const deaf = setup({ ask: async () => true });
    vi.mocked(deaf.deps.host.answerBuild).mockRejectedValue(new Error("gone"));
    await expect(deaf.approver.question(A)).resolves.toBeUndefined();
  });

  it("asks one question at a time, and once per build", async () => {
    const open: Array<{ build: PendingBuild; done(yes: boolean): void }> = [];
    const ask = (build: PendingBuild) => new Promise<boolean>((resolve) => open.push({ build, done: resolve }));
    const h = setup({ ask, pending: [SHOP, NEWS] });
    const first = h.approver.question(A);
    const again = h.approver.question(A);
    const second = h.approver.question(B);
    await flush();
    expect(open.map((o) => o.build.sha256)).toEqual([A]);
    open[0]!.done(true);
    await first;
    await again;
    await flush();
    expect(open.map((o) => o.build.sha256)).toEqual([A, B]);
    open[1]!.done(false);
    await second;
    expect(h.answers).toEqual([
      [A, true],
      [B, false],
    ]);
  });

  it("skips a queued question whose build stopped waiting meanwhile", async () => {
    const open: Array<(yes: boolean) => void> = [];
    const h = setup({ ask: () => new Promise<boolean>((resolve) => open.push(resolve)), pending: [SHOP, NEWS] });
    const first = h.approver.question(A);
    const second = h.approver.question(B);
    await flush();
    // The host gave up on the second build while the first question was open.
    h.setPending([SHOP]);
    open[0]!(false);
    await first;
    await second;
    expect(open).toHaveLength(1);
    expect(h.answers).toEqual([[A, false]]);
  });
});
