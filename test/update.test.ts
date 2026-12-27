/** The notice about a newer version (update.ts): once a day at most, never in the way, never an error. */
import { describe, expect, it, vi } from "vitest";
import { CHECK_EVERY_MS, isNewer, LATEST_URL, updateFile, updateNews } from "../src/update.js";

const NOW = 1_800_000_000_000;
const FILE = "/cfg/pluswithai/update-check.json";

function setup(answer: () => Response | Promise<Response>, over: { disk?: string; env?: Record<string, string>; write?: () => Promise<void> } = {}) {
  const disk: Record<string, string> = over.disk === undefined ? {} : { [FILE]: over.disk };
  const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => answer());
  const deps = {
    env: over.env ?? {},
    fetch: fetchFn as unknown as typeof fetch,
    now: () => NOW,
    readText: async (p: string) => disk[p] ?? null,
    writePrivate: over.write ?? (async (p: string, d: string) => void (disk[p] = d)),
    credentialsFile: "/cfg/pluswithai/credentials.json",
  };
  return { deps, disk, fetchFn };
}
const latest = (version: unknown) => () => new Response(JSON.stringify({ latest: version }));

describe("isNewer", () => {
  it.each([
    ["0.9.0", "0.8.0", true],
    ["0.8.10", "0.8.9", true],
    ["1.0.0", "0.99.99", true],
    ["0.8.0", "0.8.0", false],
    ["0.7.9", "0.8.0", false],
    ["0.8.9", "1.0.0", false],
    ["0.9.0-beta.1", "0.8.0", false],
    ["0.9.0", "dev", false],
  ])("%s after %s: %s", (a, b, expected) => expect(isNewer(a, b)).toBe(expected));
});

describe("updateNews", () => {
  it("says the newer version and how to get it, and keeps when it asked next to the login", async () => {
    const h = setup(latest("0.9.0"));
    expect(await updateNews(h.deps, "0.8.0")).toBe("! Version 0.9.0 is available (you have 0.8.0). Update: npm i -g @pluswithai/cli");
    expect(updateFile("/cfg/pluswithai/credentials.json")).toBe(FILE);
    expect(JSON.parse(h.disk[FILE]!)).toEqual({ checkedAt: NOW });
    const [url, init] = h.fetchFn.mock.calls[0]!;
    expect(url).toBe(LATEST_URL);
    // Nothing about the person, the account or this version goes to npm.
    expect(init.headers).toEqual({ Accept: "application/json" });
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // The same day: npm is not asked again.
    expect(await updateNews(h.deps, "0.8.0")).toBeNull();
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a day later", JSON.stringify({ checkedAt: NOW - CHECK_EVERY_MS }), 1],
    ["less than a day later", JSON.stringify({ checkedAt: NOW - CHECK_EVERY_MS + 1 }), 0],
    ["after the clock was set back", JSON.stringify({ checkedAt: NOW + 5 }), 1],
    ["with a file that is not ours", "null", 1],
    ["with a broken file", "{", 1],
  ])("%s", async (_when, disk, asked) => {
    const h = setup(latest("0.8.0"), { disk });
    expect(await updateNews(h.deps, "0.8.0")).toBeNull();
    expect(h.fetchFn).toHaveBeenCalledTimes(asked);
  });

  it("without a connection it says nothing, and does not ask again that day", async () => {
    const h = setup(() => Promise.reject(new TypeError("fetch failed")));
    expect(await updateNews(h.deps, "0.8.0")).toBeNull();
    expect(await updateNews(h.deps, "0.8.0")).toBeNull();
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["npm refuses", () => new Response("", { status: 503 })],
    ["the answer is not JSON", () => new Response("<html>")],
    ["the answer is empty", () => new Response("null")],
    ["the version is not text", latest(9)],
    ["the version is not a version", latest("9.9.9\u001b[2J")],
  ])("says nothing when %s", async (_what, answer) => {
    expect(await updateNews(setup(answer).deps, "0.8.0")).toBeNull();
  });

  it("does not ask when it is turned off, nor when the time cannot be kept (it would ask on every command)", async () => {
    const off = setup(latest("0.9.0"), { env: { NO_UPDATE_NOTIFIER: "1" } });
    expect(await updateNews(off.deps, "0.8.0")).toBeNull();
    expect(off.fetchFn).not.toHaveBeenCalled();
    const readOnly = setup(latest("0.9.0"), { write: () => Promise.reject(new Error("EROFS")) });
    expect(await updateNews(readOnly.deps, "0.8.0")).toBeNull();
    expect(readOnly.fetchFn).not.toHaveBeenCalled();
  });
});
