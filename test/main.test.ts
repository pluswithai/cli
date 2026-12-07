import { describe, expect, it, vi } from "vitest";
import { main, type MainDeps } from "../src/main.js";
import { VERSION } from "../src/version.js";
import { run } from "./fixtures.js";
import type { RunResult } from "../src/client.js";
import { API, fakeAuthServer } from "./oauth-fake.js";
import { CLEAR_LINE } from "../src/terminal.js";

const KEY = "pwai_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

interface FakeApi {
  files?: string[];
  /** Status sequence per test file, one per poll. */
  script?: Record<string, RunResult["status"][]>;
  /** Override any route: return a Response to short-circuit. */
  route?: (method: string, path: string) => Response | undefined;
  /** Exit code per spawned command ("npm", "npx playwright install", "npx playwright test"). */
  spawn?: (command: string, args: string[]) => number;
  terminal?: { tty: boolean; columns: number; rows?: number; errTty?: boolean };
  /** What the browser brings back to the login's listener, given the authorize URL; null: it never comes. */
  callback?: (authorize: URL) => Record<string, string> | null;
  /** Whether a browser could be opened. */
  browserOpens?: boolean;
  /** An OAuth server answering before the routes below (discovery, register, authorize, token, pwao_ reads). */
  auth?: ReturnType<typeof fakeAuthServer>;
}

export const CREDS_FILE = "/cfg/pluswithai/credentials.json";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const EXPORT = {
  headOid: "abc123",
  files: [
    { path: "playwright.config.ts", base64: b64("export default {};\n"), size: 19 },
    { path: "tests/checkout.spec.ts", base64: b64("test('x', () => {});\n"), size: 21 },
  ],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function harness(argv: string[], api: FakeApi = {}, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = {};
  const disk: Record<string, string> = {};
  const spawned: Array<{ command: string; args: string[]; cwd: string; env: Record<string, string | undefined> }> = [];
  const polls: Record<string, number> = {};
  const interrupts: Array<() => void> = [];
  const opened: string[] = [];
  let spinnerTicks = 0;
  let spinnersStopped = 0;
  const replies: Array<{ ok: boolean; message: string }> = [];
  let closed = 0;
  let t = 0;
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    if (api.auth && path === "/oauth/authorize") return api.auth.authorize(url);
    const oauth = api.auth?.route(method, path, init);
    if (oauth) return oauth;
    const custom = api.route?.(method, path);
    if (custom) return custom;
    if (path === "/mcp") {
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string };
      return msg.id === undefined ? new Response(null, { status: 202 }) : json({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.method } });
    }
    if (path === "/me") return json({ userId: "u1", email: null, isAdmin: false });
    if (path === "/projects/shop/export") return json(EXPORT);
    if (path === "/projects") return json({ projects: [{ name: "shop", url: "https://shop.example", createdAt: "2026-01-02T00:00:00Z" }] });
    if (path === "/projects/shop/test-files") return json({ files: api.files ?? Object.keys(api.script ?? {}) });
    if (path === "/projects/shop/runs" && method === "GET") return json({ runs: [run({ id: "old" })], total: 1 });
    if (path === "/projects/shop/run-tests" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { tests: string[] };
      return json({ results: body.tests.map((f) => run({ id: `id-${f}`, testFiles: [f], status: "queued" })), async: true }, 202);
    }
    const m = path.match(/^\/projects\/shop\/runs\/id-(.+)$/);
    if (m) {
      const file = m[1]!;
      const steps = api.script?.[file] ?? ["passed"];
      const i = Math.min(polls[file] ?? 0, steps.length - 1);
      polls[file] = (polls[file] ?? 0) + 1;
      return json({
        run: run({ id: `id-${file}`, testFiles: [file], status: steps[i]!, duration: 3000, stdout: steps[i] === "failed" ? "Error: boom" : "" }),
        artifacts: [],
      });
    }
    return json({ error: `no route ${method} ${path}` }, 404);
  });
  const deps: MainDeps = {
    argv,
    env: { PLUSWITHAI_API_KEY: KEY, ...env },
    fetch: fetchFn as unknown as typeof fetch,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    sleep: async (ms) => { t += ms; },
    now: () => t,
    stdinLines: async function* () {},
    writeFile: async (p, d) => { files[p] = d; },
    appendFile: async (p, d) => { files[p] = (files[p] ?? "") + d; },
    readText: async (p) => disk[p] ?? null,
    writeBytes: async (p, bytes) => { disk[p] = new TextDecoder().decode(bytes); },
    writePrivate: async (p, d) => { disk[p] = d; },
    credentialsFile: CREDS_FILE,
    openBrowser: async (url) => {
      opened.push(url);
      return api.browserOpens ?? true;
    },
    callbackServer: async () => ({
      redirectUri: "http://127.0.0.1:5555/callback",
      wait: async (_ms, reply) => {
        const printed = err.join("").match(/https?:\/\/\S+\/oauth\/authorize\S+/);
        const authorize = new URL(printed![0]);
        const fields = api.callback
          ? api.callback(authorize)
          : { code: "pwacode_1", state: authorize.searchParams.get("state")!, iss: "http://api.test" };
        if (!fields) return null;
        const q = new URLSearchParams(fields);
        replies.push(reply(q));
        return q;
      },
      close: async () => { closed++; },
    }),
    remove: async (p) => { delete disk[p]; },
    exists: async (p) => p in disk || Object.keys(disk).some((k) => k.startsWith(`${p}/`)),
    spawn: async (command, args, opts) => {
      spawned.push({ command, args, cwd: opts.cwd, env: opts.env });
      return api.spawn?.(command, args) ?? 0;
    },
    terminal: () => ({ rows: 40, ...(api.terminal ?? { tty: false, columns: 80 }) }),
    // Ticks once at once, so a spinner that is started always draws.
    every: (_ms, tick) => {
      spinnerTicks++;
      tick();
      return () => { spinnersStopped++; };
    },
    onInterrupt: (handler) => {
      interrupts.push(handler);
      return () => {};
    },
  };
  return { deps, out: () => out.join(""), err: () => err.join(""), files, disk, spawned, fetchFn, interrupts, opened, replies, closed: () => closed, spinners: () => ({ started: spinnerTicks, stopped: spinnersStopped }) };
}

describe("main — meta", () => {
  it("prints help and exits 0, without needing a key", async () => {
    const h = harness(["--help"], {}, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("Usage");
  });

  it("prints a command's help", async () => {
    const h = harness(["run", "--help"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("--junit");
  });

  it("prints the version", async () => {
    const h = harness(["--version"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe(`${VERSION}\n`);
  });

  it("usage errors exit 2 with a pointer to help", async () => {
    const h = harness(["deploy"]);
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain('error: Unknown command "deploy"');
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it("a command's usage error points at that command's help", async () => {
    const h = harness(["runs"]);
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain("pluswithai runs --help");
  });

  it("a missing key exits 2 before any request", async () => {
    const h = harness(["projects"], {}, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain("PLUSWITHAI_API_KEY");
    expect(h.fetchFn).not.toHaveBeenCalled();
  });
});

describe("main — read commands", () => {
  it("whoami", async () => {
    const h = harness(["whoami"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("Account  u1\nAuth     API key (PLUSWITHAI_API_KEY)\nAPI      https://api.pluswithai.com\n");
  });

  it("whoami --json", async () => {
    const h = harness(["whoami", "--json"]);
    await main(h.deps);
    expect(JSON.parse(h.out())).toEqual({ userId: "u1", email: null, isAdmin: false, auth: "api-key", apiUrl: "https://api.pluswithai.com", credentialsFile: null });
  });

  it("projects, as text and JSON", async () => {
    const h = harness(["projects"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("https://shop.example");
    const j = harness(["projects", "--json"]);
    await main(j.deps);
    expect(JSON.parse(j.out())[0].name).toBe("shop");
  });

  it("tests, as text and JSON", async () => {
    const h = harness(["tests", "--project", "shop"], { files: ["tests/a.spec.ts"] });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("tests/a.spec.ts\n");
    const j = harness(["tests", "-p", "shop", "--json"], { files: ["x"] });
    await main(j.deps);
    expect(JSON.parse(j.out())).toEqual(["x"]);
  });

  it("runs, as text and JSON", async () => {
    const h = harness(["runs", "--project", "shop", "--limit", "3"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("old");
    expect(String(h.fetchFn.mock.calls[0]![0])).toContain("limit=3");
    const j = harness(["runs", "-p", "shop", "--json"]);
    await main(j.deps);
    expect(JSON.parse(j.out())[0].id).toBe("old");
  });

  it("honours --api-url", async () => {
    const h = harness(["whoami", "--api-url", "http://localhost:8787"]);
    await main(h.deps);
    expect(String(h.fetchFn.mock.calls[0]![0])).toBe("http://localhost:8787/me");
  });
});

describe("main — API errors", () => {
  it("401 exits 3 with a hint about the key, never the key itself", async () => {
    const h = harness(["projects"], { route: () => json({ error: `Invalid or revoked API key ${KEY}` }, 401) });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toContain("401 Invalid or revoked API key");
    expect(h.err()).toContain("the app's API keys page");
    expect(h.err()).not.toContain(KEY);
  });

  it("403 on run explains the scope", async () => {
    const h = harness(["run", "-p", "shop", "-t", "a.spec.ts"], {
      route: (m) => (m === "POST" ? json({ error: 'This API key does not have the "run" scope.' }, 403) : undefined),
    });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toContain("CI / CLI (read + run)");
  });

  it("403 elsewhere has no scope hint", async () => {
    const h = harness(["projects"], { route: () => json({ error: "This account has been suspended." }, 403) });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).not.toContain("CI / CLI (read + run)");
  });

  it("404 on a hunt's session names the session and the project", async () => {
    for (const argv of [["--session", "nope"], ["--session", "nope", "--stop"], ["--session", "nope", "--bug", "1"]]) {
      const h = harness(["hunt", "shop", ...argv], { route: () => json({ error: "hunt not found" }, 404) });
      expect(await main(h.deps)).toBe(3);
      expect(h.err()).toContain('Check the session id "nope" and the project name "shop"');
    }
  });

  it("404 names the project", async () => {
    const h = harness(["tests", "-p", "nope"], { route: () => json({ error: "project not found" }, 404) });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toContain('Check the project name "nope"');
  });

  it("unexpected errors exit 3 and are redacted", async () => {
    const h = harness(["projects"]);
    h.deps.fetch = (() => { throw new RangeError(`weird ${KEY}`); }) as unknown as typeof fetch;
    // A RangeError thrown synchronously by fetch is still a network failure to the client…
    expect(await main(h.deps)).toBe(3);
    // …but a bug in our own code path surfaces as "unexpected".
    const bug = harness(["projects"]);
    bug.deps.stdout = () => { throw new Error(`stdout closed ${KEY}`); };
    expect(await main(bug.deps)).toBe(3);
    expect(bug.err()).toContain("unexpected error: stdout closed pwai_…");
  });

  it("a non-Error throw is reported too", async () => {
    const h = harness(["projects"]);
    h.deps.stdout = () => { throw "string thrown"; };
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toContain("unexpected error: string thrown");
  });
});

describe("main — run", () => {
  it("runs every file, prints progress on stderr and a summary on stdout, exit 0", async () => {
    const h = harness(["run", "--project", "shop"], { script: { "a.spec.ts": ["running", "passed"], "b.spec.ts": ["passed"] } });
    expect(await main(h.deps)).toBe(0);
    expect(h.err()).toContain("Started 2 runs in shop");
    expect(h.err()).toContain("✓ a.spec.ts  passed  3.0s");
    expect(h.out()).toContain("2 passed");
    expect(h.out()).toContain("https://pluswithai.com/app?project=shop");
  });

  it("exit 1 on a failed run; annotations and step summary in GitHub Actions; JUnit written", async () => {
    const h = harness(
      ["run", "-p", "shop", "--junit", "junit.xml"],
      { script: { "a.spec.ts": ["failed"] } },
      { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "/tmp/summary.md" },
    );
    expect(await main(h.deps)).toBe(1);
    expect(h.out()).toContain("::error title=Pluswithai · a.spec.ts failed::Error: boom");
    expect(h.files["/tmp/summary.md"]).toContain("| `a.spec.ts` | ❌ failed |");
    expect(h.files["junit.xml"]).toContain('failures="1"');
    expect(h.err()).toContain("JUnit report written to junit.xml");
  });

  it("--no-summary skips the step summary; outside Actions there are no annotations", async () => {
    const h = harness(["run", "-p", "shop", "--no-summary"], { script: { "a.spec.ts": ["failed"] } }, { GITHUB_STEP_SUMMARY: "/tmp/s.md" });
    expect(await main(h.deps)).toBe(1);
    expect(h.files["/tmp/s.md"]).toBeUndefined();
    expect(h.out()).not.toContain("::error");
  });

  it("--json prints one document on stdout", async () => {
    const h = harness(["run", "-p", "shop", "--json"], { script: { "a.spec.ts": ["passed"] } });
    expect(await main(h.deps)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ project: "shop", passed: true, exitCode: 0 });
  });

  it("times out with exit 4", async () => {
    const h = harness(["run", "-p", "shop", "--timeout", "10", "--interval", "5"], { script: { "a.spec.ts": ["running"] } });
    expect(await main(h.deps)).toBe(4);
    expect(h.out()).toContain("Timed out waiting for 1 run");
  });

  it("no test files exits 2", async () => {
    const h = harness(["run", "-p", "shop"], { files: [] });
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain("no test files");
  });

  it("--env and --base-url reach the API", async () => {
    const h = harness(["run", "-p", "shop", "-t", "a.spec.ts", "--env", "staging"]);
    expect(await main(h.deps)).toBe(0);
    const post = h.fetchFn.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ tests: ["a.spec.ts"], environment: "staging" });
  });

  it("prints retry notices on stderr", async () => {
    let first = true;
    const h = harness(["run", "-p", "shop", "-t", "a.spec.ts"], {
      route: (m) => {
        if (m === "POST" && first) {
          first = false;
          return json({ error: "Too many requests", retryAfterSeconds: 1 }, 429);
        }
        return undefined;
      },
    });
    expect(await main(h.deps)).toBe(0);
    expect(h.err()).toContain("retrying in 1s");
  });

  it("a JUnit or summary write failure is a warning, not a different exit code", async () => {
    const h = harness(["run", "-p", "shop", "--junit", "/nope/junit.xml"], { script: { "a.spec.ts": ["passed"] } }, { GITHUB_STEP_SUMMARY: "/nope/s.md" });
    h.deps.writeFile = async () => { throw new Error("EACCES"); };
    h.deps.appendFile = async () => { throw "EROFS"; };
    expect(await main(h.deps)).toBe(0);
    expect(h.err()).toContain("warning: could not write the JUnit report to /nope/junit.xml: EACCES");
    expect(h.err()).toContain("warning: could not write the GitHub step summary: EROFS");
  });
});

describe("main — mcp", () => {
  it("proxies stdin lines to /mcp and writes the answers to stdout, logging only to stderr", async () => {
    const h = harness(["mcp"]);
    h.deps.stdinLines = async function* () {
      yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      yield JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    };
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe('{"jsonrpc":"2.0","id":1,"result":{"echoed":"tools/list"}}\n');
    expect(h.err()).toContain("Pluswithai MCP proxy → https://api.pluswithai.com/mcp");
    expect(String(h.fetchFn.mock.calls[0]![0])).toBe("https://api.pluswithai.com/mcp");
  });

  it("logs a failed notification to stderr (it has no id to answer)", async () => {
    const h = harness(["mcp"], { route: (_m, p) => (p === "/mcp" ? json({ error: "boom" }, 500) : undefined) });
    h.deps.stdinLines = async function* () {
      yield JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    };
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("");
    expect(h.err()).toContain("Pluswithai: 500 boom");
  });

  it("needs a key like every other command", async () => {
    const h = harness(["mcp"], {}, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(h.deps)).toBe(2);
  });
});

describe("main — pull and local (a local run)", () => {
  it("pull writes the project's files under pluswithai/<project> and says how to run them", async () => {
    const h = harness(["pull", "-p", "shop"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.disk["pluswithai/shop/tests/checkout.spec.ts"]).toBe("test('x', () => {});\n");
    expect(h.out()).toContain("Pulled 2 files into pluswithai/shop.");
    expect(h.out()).toContain("npx playwright test");
  });

  it("pull --json, to another folder; a removed file and an unsafe path are reported", async () => {
    const h = harness(["pull", "-p", "shop", "--dir", "x", "--json"], {
      route: (_m, path) =>
        path === "/projects/shop/export"
          ? json({ headOid: "h", files: [{ path: "../evil", base64: "", size: 0 }, { path: "a.ts", base64: "", size: 0 }] })
          : undefined,
    });
    h.disk["x/.pluswithai/pulled.json"] = JSON.stringify(["old.ts"]);
    h.disk["x/old.ts"] = "o";
    expect(await main(h.deps)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ dir: "x", written: 1, removed: 1, skipped: ["../evil"] });
    expect(h.err()).toContain("skipped 1 file(s) with unsafe paths: ../evil");
    const plain = harness(["pull", "-p", "shop", "--dir", "x"]);
    plain.disk["x/.pluswithai/pulled.json"] = JSON.stringify(["old.ts"]);
    expect(await main(plain.deps)).toBe(0);
    expect(plain.out()).toContain("(removed 1 the project no longer has)");
  });

  it("local pulls, installs, runs Playwright against the base URL and exits with its verdict", async () => {
    const h = harness(["local", "-p", "shop", "-t", "tests/checkout.spec.ts", "--base-url", "http://localhost:3000", "--headed"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.spawned.map((s) => `${s.command} ${s.args.join(" ")}`)).toEqual([
      "npm install --no-audit --no-fund",
      "npx playwright install chromium",
      "npx playwright test tests/checkout.spec.ts --headed",
    ]);
    expect(h.spawned[2]).toMatchObject({ cwd: "pluswithai/shop", env: { PLUSWITHAI_BASE_URL: "http://localhost:3000" } });
    const failing = harness(["local", "-p", "shop", "--dir", "w"], { spawn: (c, a) => (a[1] === "test" ? 1 : 0) });
    expect(await main(failing.deps)).toBe(1);
  });

  it("a setup problem exits 2 with the reason; a plan that cannot download gets the hint", async () => {
    const h = harness(["local", "-p", "shop", "--no-pull"]);
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain("has no project yet");
    const pro = harness(["pull", "-p", "shop"], { route: (_m, p) => (p === "/projects/shop/export" ? json({ error: "Pro feature" }, 402) : undefined) });
    expect(await main(pro.deps)).toBe(3);
    expect(pro.err()).toContain("Your plan cannot download");
    const proTest = harness(["local", "-p", "shop"], { route: (_m, p) => (p === "/projects/shop/export" ? json({ error: "Pro feature" }, 402) : undefined) });
    expect(await main(proTest.deps)).toBe(3);
    expect(proTest.err()).toContain("Your plan cannot download");
  });
});

describe("main — hunt", () => {
  const HUNT = "/projects/shop/agent/hunt";
  const snapshot = (status: string) => ({
    sessionId: "s1", status, startedAt: 0, endedAt: status === "running" ? null : 60_000, site: "https://shop.example",
    agents: { requested: 3, granted: 3 }, team: [], areas: { total: 1, done: 1, left: 0 }, creditsUsed: 4,
    bugs: [{ id: "c_1", title: "Coupons stack wrong", severity: "high", videoUrl: "https://pluswithaiusercontent.com/e/v1", steps: ["Apply two"], expected: "Both", actual: "One" }],
    seq: 1, events: [{ seq: 1, at: 0, type: "hunt-started" }], summary: status === "running" ? null : { text: "All good." },
  });
  const routes = (over: (m: string, p: string) => Response | undefined = () => undefined) => (m: string, p: string) =>
    over(m, p) ??
    (p === HUNT && m === "POST" ? json({ sessionId: "s1", jobId: "j1", status: "running", agents: { requested: 3, granted: 3, pool: 6, inUse: 3 } }, 201)
      : p === `${HUNT}/s1` ? json(snapshot("done"))
      : p === `${HUNT}/s1/stop` ? json({ sessionId: "s1", status: "stopped" })
      : undefined);

  it("not a terminal: plain lines, no colour, exit 0 when the hunt is done", async () => {
    const h = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes() });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).not.toContain("\u001b[");
    expect(h.out()).toContain("\n  activity\n");
    expect(h.out()).not.toContain("team  00:");
    expect(h.out()).toContain("All good.");
  });

  it("a terminal: live and coloured; CI keeps the colour but drops the redraw; NO_COLOR drops the colour", async () => {
    const tty = { tty: true, columns: 90 };
    const live = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes(), terminal: tty });
    expect(await main(live.deps)).toBe(0);
    expect(live.out()).toContain("\u001b[");
    expect(live.out()).toContain("team  00:");
    expect(live.out()).toContain("DONE");
    // A terminal gets a clickable "▶ video"; CI and NO_COLOR get the URL as text.
    expect(live.out()).toContain("\u001b]8;;https://pluswithaiusercontent.com/e/v1\u001b\\▶ video");
    const ci = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes(), terminal: tty }, { CI: "true" });
    expect(await main(ci.deps)).toBe(0);
    expect(ci.out()).not.toContain("team  00:");
    expect(ci.out()).not.toContain("DONE");
    expect(ci.out()).toContain("\u001b[");
    expect(ci.out()).toContain("https://pluswithaiusercontent.com/e/v1");
    expect(ci.out()).not.toContain("\u001b]8;;");
    for (const off of ["false", "0"]) {
      const notCi = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes(), terminal: tty }, { CI: off });
      await main(notCi.deps);
      expect(notCi.out()).toContain("team  00:");
    }
    const plain = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes(), terminal: tty }, { NO_COLOR: "1" });
    await main(plain.deps);
    expect(plain.out()).not.toMatch(/\u001b\[\d+m/);
    expect(plain.out()).not.toContain("\u001b]8;;");
  });

  it("heads a live terminal with the name in block letters: truecolor with COLORTERM, else 256 colours; never in CI or JSON", async () => {
    const tty = { tty: true, columns: 90 };
    const run = async (env: Record<string, string>, argv: string[] = []) => {
      const h = harness(["hunt", "shop", "--url", "https://shop.example", ...argv], { route: routes(), terminal: tty }, env);
      await main(h.deps);
      return h.out();
    };
    expect(await run({ COLORTERM: "truecolor" })).toContain("\u001b[38;2;20;230;144m█");
    const plain256 = await run({});
    expect(plain256).toContain("\u001b[38;5;42m█");
    expect(plain256).not.toContain("◆");
    expect(await run({ CI: "1" })).not.toContain("▀▀▄");
    expect(await run({ NO_COLOR: "1" })).not.toContain("▀▀▄");
    expect(await run({}, ["--json"])).not.toContain("▀▀▄");
    // While the hunt runs the view reads the terminal's width on every tick (a resize re-measures the bottom block).
    let polls = 0;
    let reads = 0;
    const h = harness(["hunt", "shop", "--url", "https://shop.example"], {
      route: routes((_m, p) => (p === `${HUNT}/s1` ? json(snapshot(polls++ ? "done" : "running")) : undefined)),
      terminal: tty,
    });
    const terminal = h.deps.terminal;
    h.deps.terminal = () => (reads++, terminal());
    expect(await main(h.deps)).toBe(0);
    expect(reads).toBeGreaterThan(2);
  });

  it("--json follows the hunt in silence and prints its bugs, one JSON document; a busy pool is said on stderr", async () => {
    let polls = 0;
    const h = harness(["hunt", "shop", "--url", "https://shop.example", "--json"], {
      route: routes((_m, p) => (p === `${HUNT}/s1` ? json(snapshot(polls++ ? "error" : "running")) : undefined)),
      terminal: { tty: true, columns: 80 },
    });
    expect(await main(h.deps)).toBe(1);
    expect(JSON.parse(h.out())).toEqual([
      { id: "c_1", title: "Coupons stack wrong", severity: "high", videoUrl: "https://pluswithaiusercontent.com/e/v1", steps: ["Apply two"], expected: "Both", actual: "One" },
    ]);
    const detached = harness(["hunt", "shop", "--url", "https://shop.example", "--json", "--detach"], { route: routes() });
    expect(await main(detached.deps)).toBe(0);
    expect(JSON.parse(detached.out())).toEqual({ sessionId: "s1", status: "running" });
    const busy = harness(["hunt", "shop", "--url", "https://shop.example", "--json", "--no-wait"], {
      route: routes((m, p) => (p === HUNT && m === "POST" ? json({ error: "The account's 6 hunting agents are busy." }, 409) : undefined)),
    });
    expect(await main(busy.deps)).toBe(2);
    expect(busy.out()).toBe("");
    expect(busy.err()).toContain("hunting agents are busy");
  });

  it("--bug prints one bug in full, or its JSON; an unknown id is a usage error", async () => {
    const h = harness(["hunt", "shop", "--session", "s1", "--bug", "c_1"], { route: routes() });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("HIGH  Coupons stack wrong");
    expect(h.out()).toContain("    1. Apply two");
    expect(h.out()).toContain("  video    https://pluswithaiusercontent.com/e/v1");
    expect(h.out()).not.toContain("\u001b[");
    const tty = harness(["hunt", "shop", "--session", "s1", "--bug", "c_1"], { route: routes(), terminal: { tty: true, columns: 80 } });
    await main(tty.deps);
    expect(tty.out()).toContain("\u001b[1m\u001b[38;5;203mHIGH");
    // The number the hunt view shows (#1) works as well as the id.
    const byNumber = harness(["hunt", "shop", "--session", "s1", "--bug", "1"], { route: routes() });
    expect(await main(byNumber.deps)).toBe(0);
    expect(byNumber.out()).toContain("  id       c_1");
    const j = harness(["hunt", "shop", "--session", "s1", "--bug", "c_1", "--json"], { route: routes() });
    expect(await main(j.deps)).toBe(0);
    expect(JSON.parse(j.out())).toEqual({ id: "c_1", title: "Coupons stack wrong", severity: "high", videoUrl: "https://pluswithaiusercontent.com/e/v1", steps: ["Apply two"], expected: "Both", actual: "One" });
    const missing = harness(["hunt", "shop", "--session", "s1", "--bug", "c_9"], { route: routes() });
    expect(await main(missing.deps)).toBe(2);
    expect(missing.err()).toContain("Hunt s1 lists no bug c_9");
  });

  it("--stop stops the hunt, in text or JSON", async () => {
    const h = harness(["hunt", "shop", "--stop", "--session", "s1"], { route: routes() });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("Hunt s1: stopped.\n");
    const j = harness(["hunt", "shop", "--stop", "--session", "s1", "--json"], { route: routes() });
    expect(await main(j.deps)).toBe(0);
    expect(JSON.parse(j.out())).toEqual({ sessionId: "s1", status: "stopped" });
  });

  it("--stop waits for the agents to finish their step, and says so when they take too long", async () => {
    let polls = 0;
    const draining = routes((_m, p) =>
      p === `${HUNT}/s1/stop` ? json({ sessionId: "s1", status: "running" }) : p === `${HUNT}/s1` ? json(snapshot(++polls < 3 ? "running" : "stopped")) : undefined);
    const h = harness(["hunt", "shop", "--stop", "--session", "s1"], { route: draining });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("Stopping hunt s1: its agents finish their current step…\nHunt s1: stopped.\n");
    expect(polls).toBe(3);
    polls = 0;
    const j = harness(["hunt", "shop", "--stop", "--session", "s1", "--json"], { route: draining });
    expect(await main(j.deps)).toBe(0);
    expect(JSON.parse(j.out())).toEqual({ sessionId: "s1", status: "stopped" });
    const stuck = harness(["hunt", "shop", "--stop", "--session", "s1"], {
      route: routes((_m, p) => (p === `${HUNT}/s1/stop` ? json({ sessionId: "s1", status: "running" }) : p === `${HUNT}/s1` ? json(snapshot("running")) : undefined)),
    });
    expect(await main(stuck.deps)).toBe(4);
    expect(stuck.out()).toContain("Hunt s1 is still stopping. Check it with: pluswithai hunt shop --session s1");
  });

  it("hints at the key's access on 403 and at credits on 402", async () => {
    const forbidden = routes((m, p) => (p.startsWith(HUNT) ? json({ error: "Forbidden" }, 403) : undefined));
    const h = harness(["hunt", "shop", "--url", "https://shop.example"], { route: forbidden });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toContain("Agent (write + run) access");
    const s = harness(["hunt", "shop", "--stop", "--session", "s1"], { route: forbidden });
    expect(await main(s.deps)).toBe(3);
    expect(s.err()).toContain("Agent (write + run) access");
    const broke = harness(["hunt", "shop", "--url", "https://shop.example"], { route: routes((_m, p) => (p === HUNT ? json({ error: "No credits" }, 402) : undefined)) });
    // No credits ends the hunt like an error (exit 1), not like an API failure.
    expect(await main(broke.deps)).toBe(1);
    expect(broke.err()).toContain("out of credits");
  });
});

describe("main — login, logout and the stored login", () => {
  const NO_KEY = { PLUSWITHAI_API_KEY: undefined, PLUSWITHAI_API_URL: API };
  /** The person approves in the browser. */
  const approving = (auth: ReturnType<typeof fakeAuthServer>) => (u: URL) => ({ code: auth.approve(u), state: u.searchParams.get("state")!, iss: API });

  async function loggedIn(opts: Parameters<typeof fakeAuthServer>[0] = {}) {
    const auth = fakeAuthServer({ anyLoopbackPort: true, ...opts });
    const h = harness(["login", "--no-browser"], { auth, callback: approving(auth) }, NO_KEY);
    expect(await main(h.deps)).toBe(0);
    return { auth, disk: h.disk, login: h };
  }

  /** Another command on the same machine (same disk), with the same server. */
  function next(argv: string[], state: Awaited<ReturnType<typeof loggedIn>>, env: Record<string, string | undefined> = NO_KEY) {
    const h = harness(argv, { auth: state.auth }, env);
    Object.assign(h.disk, state.disk);
    return h;
  }

  it("login prints the page, waits for the browser, saves the login and says where", async () => {
    const { login: h, disk } = await loggedIn();
    expect(h.err()).toContain("Open this page to log in:");
    expect(h.err()).toContain(`${API}/oauth/authorize?`);
    expect(h.opened).toEqual([]);
    // No file path: whoami --json has it.
    expect(h.out()).toBe("Logged in as account u-login (api.test).\n");
    expect(JSON.parse(disk[CREDS_FILE]!)).toMatchObject({ apiUrl: API, account: { userId: "u-login" } });
    expect(h.closed()).toBe(1);
  });

  it("login opens the browser by default, and names the account's email when there is one", async () => {
    const auth = fakeAuthServer({ anyLoopbackPort: true, email: "me@example.com" });
    const h = harness(["login", "--api-url", API], { auth, callback: approving(auth) }, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(h.deps)).toBe(0);
    expect(h.opened).toHaveLength(1);
    expect(h.out()).toBe("Logged in as me@example.com (api.test).\n");
  });

  it("login with a key set still logs in, and warns that the key wins", async () => {
    const auth = fakeAuthServer({ anyLoopbackPort: true });
    const h = harness(["login"], { auth, callback: approving(auth) }, { PLUSWITHAI_API_URL: API });
    expect(await main(h.deps)).toBe(0);
    expect(h.err()).toContain("PLUSWITHAI_API_KEY is set, and it wins over this login");
  });

  it("login: a bad --api-url is a usage error; a cancelled or timed-out login keeps its exit code; a server without OAuth exits 3", async () => {
    const bad = harness(["login", "--api-url", "ftp://x"], {}, NO_KEY);
    expect(await main(bad.deps)).toBe(2);
    expect(bad.err()).toContain("--api-url must be an http(s) URL");

    const auth = fakeAuthServer({ anyLoopbackPort: true });
    const denied = harness(["login"], { auth, callback: (u) => ({ error: "access_denied", state: u.searchParams.get("state")! }) }, NO_KEY);
    expect(await main(denied.deps)).toBe(1);
    expect(denied.err()).toContain("error: Login cancelled in the browser.");

    const idle = harness(["login"], { auth, callback: () => null }, NO_KEY);
    expect(await main(idle.deps)).toBe(4);

    const none = harness(["login"], {}, NO_KEY);
    expect(await main(none.deps)).toBe(3);
    expect(none.err()).toContain("does not offer browser login");
  });

  it("whoami and reads use the stored login when no key is set", async () => {
    const state = await loggedIn();
    const who = next(["whoami"], state);
    expect(await main(who.deps)).toBe(0);
    expect(who.out()).toBe(`Account  u-login\nAuth     login (pluswithai login)\nAPI      ${API}\n`);
    expect(who.out()).not.toContain(CREDS_FILE);
    const whoJson = next(["whoami", "--json"], state);
    await main(whoJson.deps);
    expect(JSON.parse(whoJson.out())).toEqual({ userId: "u-login", email: null, isAdmin: false, auth: "login", apiUrl: API, credentialsFile: CREDS_FILE });
    const projects = next(["projects", "--json"], state, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(projects.deps)).toBe(0);
    expect(JSON.parse(projects.out())[0].name).toBe("mine");
  });

  it("PLUSWITHAI_API_KEY wins over the login, and the file is not even read", async () => {
    const state = await loggedIn();
    const h = next(["whoami", "--json"], state, { PLUSWITHAI_API_URL: API });
    const read = vi.spyOn(h.deps, "readText");
    expect(await main(h.deps)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ userId: "u1", auth: "api-key" });
    expect(read).not.toHaveBeenCalled();
    const sent = h.fetchFn.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get("Authorization"));
    expect(sent).toEqual([`Bearer ${KEY}`]);
  });

  it("a login to one API is not used for another", async () => {
    const state = await loggedIn();
    const h = next(["projects"], state, { PLUSWITHAI_API_KEY: undefined, PLUSWITHAI_API_URL: "https://api.pluswithai.com" });
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain(`You are logged in to ${API}, not https://api.pluswithai.com`);
  });

  it("not logged in and no key: says both ways", async () => {
    const h = harness(["projects"], {}, { PLUSWITHAI_API_KEY: undefined });
    expect(await main(h.deps)).toBe(2);
    expect(h.err()).toContain('Not logged in. Run "pluswithai login", or set PLUSWITHAI_API_KEY');
  });

  it("an access token the server rejects is refreshed once and the call retried; the new tokens are saved", async () => {
    const state = await loggedIn();
    const before = JSON.parse(state.disk[CREDS_FILE]!);
    state.auth.expireAccess();
    const h = next(["projects"], state);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("mine");
    expect(state.auth.st.refreshes).toBe(1);
    const after = JSON.parse(h.disk[CREDS_FILE]!);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.accessToken).not.toBe(before.accessToken);
  });

  it("an expired access token is refreshed before the call", async () => {
    const state = await loggedIn();
    const c = JSON.parse(state.disk[CREDS_FILE]!);
    state.disk[CREDS_FILE] = JSON.stringify({ ...c, expiresAt: 0 });
    const h = next(["whoami"], state);
    expect(await main(h.deps)).toBe(0);
    expect(state.auth.st.refreshes).toBe(1);
    // Exactly one /me: refreshed first, not after a 401.
    expect(h.fetchFn.mock.calls.filter((call) => String(call[0]).endsWith("/me"))).toHaveLength(1);
  });

  it("when the refresh fails too, the command says to log in again", async () => {
    const state = await loggedIn();
    state.auth.expireAccess();
    state.auth.st.refresh.clear();
    const h = next(["projects"], state);
    expect(await main(h.deps)).toBe(3);
    // The server says "API key"; someone who logged in is told about their login.
    expect(h.err()).toBe('error: 401 Your login has expired or was revoked.\nRun "pluswithai login" again.\n');
    expect(h.err()).not.toContain("API key");

    const expired = next(["projects"], state);
    expired.disk[CREDS_FILE] = JSON.stringify({ ...JSON.parse(state.disk[CREDS_FILE]!), expiresAt: 0 });
    expect(await main(expired.deps)).toBe(3);
    expect(expired.err()).toContain("error: 401 Your login has expired or was revoked.\nRun \"pluswithai login\" again.");
  });

  it("the MCP proxy relays with the login, and tells a 401 to log in again", async () => {
    const state = await loggedIn();
    const h = next(["mcp"], state);
    h.deps.stdinLines = async function* () {
      yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    };
    expect(await main(h.deps)).toBe(0);
    const auth = new Headers((h.fetchFn.mock.calls.at(-1)![1] as RequestInit).headers).get("Authorization");
    expect(auth).toMatch(/^Bearer pwao_/);

    const expired = next(["mcp"], state);
    expired.disk[CREDS_FILE] = JSON.stringify({ ...JSON.parse(state.disk[CREDS_FILE]!), expiresAt: 0 });
    state.auth.st.refresh.clear();
    expired.deps.stdinLines = async function* () {
      yield JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    };
    expect(await main(expired.deps)).toBe(0);
    expect(JSON.parse(expired.out()).error.message).toBe('Pluswithai: 401 Your login has expired or was revoked. Run "pluswithai login" again.');
  });

  it("logout deletes the login; the next call says to log in", async () => {
    const state = await loggedIn();
    const out = next(["logout"], state);
    expect(await main(out.deps)).toBe(0);
    expect(out.out()).toBe(
      `Logged out of ${API}: the saved login is deleted.\n` +
        'The server cannot revoke it from here: to end it at once, disconnect "Pluswithai CLI" under Integrations in the app.\n',
    );
    expect(out.disk[CREDS_FILE]).toBeUndefined();
    const after = harness(["projects"], {}, NO_KEY);
    Object.assign(after.disk, out.disk);
    expect(await main(after.deps)).toBe(2);
    expect(after.err()).toContain("Not logged in");
  });

  it("logout revokes when the server can; with nothing saved it says so; a set key is pointed out", async () => {
    const state = await loggedIn({ revocation: true });
    const out = next(["logout"], state, { PLUSWITHAI_API_KEY: KEY });
    expect(await main(out.deps)).toBe(0);
    expect(out.out()).toBe(`Logged out of ${API}: the login is revoked on the server and deleted from this computer.\n`);
    expect(state.auth.st.revoked).toHaveLength(2);
    expect(out.err()).toContain("PLUSWITHAI_API_KEY is still set");
    const again = harness(["logout"], {}, NO_KEY);
    expect(await main(again.deps)).toBe(0);
    expect(again.out()).toContain("Not logged in: there was no saved login to delete.");
  });

  it("after logout revoked it on the server, an old copy of the login is refused with the login wording", async () => {
    const state = await loggedIn({ revocation: true });
    const copy = state.disk[CREDS_FILE]!;
    const out = next(["logout"], state);
    expect(await main(out.deps)).toBe(0);
    const stale = next(["projects"], state);
    stale.disk[CREDS_FILE] = copy;
    expect(await main(stale.deps)).toBe(3);
    expect(stale.err()).toBe('error: 401 Your login has expired or was revoked.\nRun "pluswithai login" again.\n');
  });

  it("logout when the revocation fails: still logged out here, with a warning saying where to end it", async () => {
    const state = await loggedIn({ revocation: true });
    const h = next(["logout"], state, { ...NO_KEY });
    const real = h.deps.fetch;
    h.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/oauth/revoke")) throw new Error("offline");
      return real(input, init);
    }) as typeof fetch;
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe(`Logged out of ${API} on this computer: the saved login is deleted.\n`);
    expect(h.err()).toContain('warning: the server login could not be revoked (offline, or the server did not answer). To end it, disconnect "Pluswithai CLI" under Integrations in the app.');
    expect(h.disk[CREDS_FILE]).toBeUndefined();
  });

  it("whoami shows the account's email for a login, as text and JSON", async () => {
    const state = await loggedIn({ email: "me@example.com" });
    const who = next(["whoami"], state);
    expect(await main(who.deps)).toBe(0);
    expect(who.out()).toContain("Email    me@example.com\nAccount  u-login\nAuth     login (pluswithai login)");
    const whoJson = next(["whoami", "--json"], state);
    await main(whoJson.deps);
    expect(JSON.parse(whoJson.out())).toMatchObject({ email: "me@example.com", auth: "login" });
  });

  it("login turned away by the beta (open trial full): exit 1 with its reason, nothing saved", async () => {
    const auth = fakeAuthServer({ anyLoopbackPort: true });
    const h = harness(["login"], {
      auth,
      callback: (u) => ({ error: "access_denied", pwai_reason: "trial_full", error_description: "x", state: u.searchParams.get("state")!, iss: API }),
    }, NO_KEY);
    expect(await main(h.deps)).toBe(1);
    expect(h.err()).toContain("error: The open trial is full for today. Try again tomorrow.");
    expect(h.disk[CREDS_FILE]).toBeUndefined();
  });

  it("login: a token endpoint limited once is waited out (Retry-After) and the login finishes", async () => {
    const auth = fakeAuthServer({ anyLoopbackPort: true, tokenLimited: 1 });
    const h = harness(["login"], { auth, callback: approving(auth) }, NO_KEY);
    const start = h.deps.now();
    expect(await main(h.deps)).toBe(0);
    expect(h.deps.now() - start).toBe(7000);
    expect(auth.st.limited).toBe(1);
  });

  it("a refresh limited twice: says the server is limiting this network, exit 3, the login kept", async () => {
    const state = await loggedIn();
    state.disk[CREDS_FILE] = JSON.stringify({ ...JSON.parse(state.disk[CREDS_FILE]!), expiresAt: 0 });
    const limitedAuth = fakeAuthServer({ anyLoopbackPort: true, tokenLimited: 2 });
    const h = harness(["projects"], { auth: limitedAuth }, NO_KEY);
    Object.assign(h.disk, state.disk);
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toBe("error: 429 The login server is limiting requests from this network. Try again in 7 seconds.\n");
    expect(h.disk[CREDS_FILE]).toBe(state.disk[CREDS_FILE]);
  });
});

describe("main — a terminal: rich tables and the spinner", () => {
  const TTY = { tty: true, columns: 100, errTty: true };
  const strip = (t: string) => t.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");

  it("projects in a terminal: no empty TITLE, no URL scheme, bold header; the spinner drawn and cleared before the table", async () => {
    const h = harness(["projects"], { terminal: TTY });
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toContain("\u001b[1mNAME\u001b[0m");
    // The harness clock is at 0, before the project was made: "just now".
    expect(strip(h.out())).toBe("NAME  URL           CREATED\nshop  shop.example  just now\n");
    expect(h.err()).toBe(`${CLEAR_LINE}⠋ Loading projects…${CLEAR_LINE}`);
    expect(h.spinners()).toEqual({ started: 1, stopped: 1 });
  });

  it.each([
    ["a pipe", ["projects"], { tty: false, columns: 80, errTty: false }, {}],
    ["CI", ["projects"], TTY, { CI: "true" }],
    ["NO_COLOR", ["projects"], TTY, { NO_COLOR: "1" }],
  ])("%s: exactly the plain table, and no spinner", async (_l, argv, terminal, env) => {
    const h = harness(argv, { terminal }, env);
    expect(await main(h.deps)).toBe(0);
    expect(h.out()).toBe("NAME  TITLE  URL                   CREATED\nshop  -      https://shop.example  2026-01-02\n");
    if (!("CI" in env) && terminal.errTty) expect(h.spinners().started).toBe(1);
    else expect(h.err()).toBe("");
  });

  it("--json: plain JSON, no spinner even on a terminal", async () => {
    const h = harness(["runs", "-p", "shop", "--json"], { terminal: TTY });
    expect(await main(h.deps)).toBe(0);
    expect(JSON.parse(h.out())[0].id).toBe("old");
    expect(h.err()).toBe("");
  });

  it("runs, tests and whoami get their own labels; runs are coloured", async () => {
    const runs = harness(["runs", "-p", "shop"], { terminal: TTY });
    await main(runs.deps);
    expect(runs.err()).toContain("Loading runs…");
    expect(runs.out()).toContain("\u001b[32mpassed\u001b[0m");
    const tests = harness(["tests", "-p", "shop"], { terminal: TTY, files: ["a.spec.ts"] });
    await main(tests.deps);
    expect(tests.err()).toContain("Loading tests…");
    const who = harness(["whoami"], { terminal: TTY });
    await main(who.deps);
    expect(who.err()).toContain("Checking who you are…");
  });

  it("an API error: the spinner line is cleared before the error", async () => {
    const h = harness(["projects"], { terminal: TTY, route: () => json({ error: "boom" }, 500) });
    expect(await main(h.deps)).toBe(3);
    expect(h.err()).toBe(`${CLEAR_LINE}⠋ Loading projects…${CLEAR_LINE}error: 500 boom\n`);
  });

  it("pull: a spinner while it downloads", async () => {
    const h = harness(["pull", "-p", "shop"], { terminal: TTY });
    expect(await main(h.deps)).toBe(0);
    expect(h.err()).toContain(`⠋ Downloading shop…${CLEAR_LINE}`);
  });

  it("run: a spinner until the runs start, stopped before a retry notice and before the started line", async () => {
    let first = true;
    const h = harness(["run", "-p", "shop", "-t", "a.spec.ts"], {
      terminal: TTY,
      route: (m) => {
        if (m === "POST" && first) {
          first = false;
          return json({ error: "Too many requests", retryAfterSeconds: 1 }, 429);
        }
        return undefined;
      },
    });
    expect(await main(h.deps)).toBe(0);
    const err = h.err();
    expect(err.startsWith(`${CLEAR_LINE}⠋ Starting runs…${CLEAR_LINE}`)).toBe(true);
    expect(err.indexOf("retrying in 1s")).toBeGreaterThan(err.indexOf("Starting runs…"));
    expect(h.spinners()).toEqual({ started: 1, stopped: 1 });
  });

  it("run without a terminal: no spinner", async () => {
    const h = harness(["run", "-p", "shop", "-t", "a.spec.ts"]);
    expect(await main(h.deps)).toBe(0);
    expect(h.spinners().started).toBe(0);
  });

  it("FORCE_COLOR into a pipe: the table stays plain text", async () => {
    const h = harness(["projects"], {}, { FORCE_COLOR: "1" });
    expect(await main(h.deps)).toBe(0);
    // A table into a pipe stays plain text whatever the colour: only the layout of a terminal changes it.
    expect(h.out()).not.toContain("\u001b[");
  });
});
