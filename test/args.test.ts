import { describe, expect, it } from "vitest";
import { helpText, parseCommand, UsageError } from "../src/args.js";

describe("parseCommand — top level", () => {
  it.each([[[]], [["--help"]], [["-h"]], [["help"]]])("%j → general help", (argv) => {
    expect(parseCommand(argv)).toEqual({ kind: "help" });
  });

  it.each([[["--version"]], [["-v"]]])("%j → version", (argv) => {
    expect(parseCommand(argv)).toEqual({ kind: "version" });
  });

  it("help <command> → that command's help", () => {
    expect(parseCommand(["help", "run"])).toEqual({ kind: "help", topic: "run" });
  });

  it("<command> --help → that command's help, even with missing required flags", () => {
    expect(parseCommand(["run", "--help"])).toEqual({ kind: "help", topic: "run" });
    expect(parseCommand(["runs", "-h"])).toEqual({ kind: "help", topic: "runs" });
  });

  it("rejects an unknown command, naming it", () => {
    expect(() => parseCommand(["deploy"])).toThrow(new UsageError('Unknown command "deploy". Run pluswithai --help.'));
  });

  it("rejects help for an unknown topic", () => {
    expect(() => parseCommand(["help", "deploy"])).toThrow(UsageError);
  });
});

describe("parseCommand — run", () => {
  it("applies the defaults", () => {
    expect(parseCommand(["run", "--project", "shop"])).toEqual({
      kind: "run",
      global: {},
      project: "shop",
      tests: [],
      region: undefined,
      environment: undefined,
      baseUrl: undefined,
      timeoutSec: 1800,
      intervalSec: 5,
      junit: undefined,
      json: false,
      summary: true,
    });
  });

  it("reads every flag, repeated --test included", () => {
    expect(
      parseCommand([
        "run", "-p", "shop", "--test", "a.spec.ts", "-t", "b.spec.ts", "--region", "weur",
        "--timeout", "600", "--interval", "2", "--junit", "out/junit.xml", "--json", "--no-summary",
        "--api-url", "http://localhost:8787", "--app-url", "http://localhost:3000",
      ]),
    ).toEqual({
      kind: "run",
      global: { apiUrl: "http://localhost:8787", appUrl: "http://localhost:3000" },
      project: "shop",
      tests: ["a.spec.ts", "b.spec.ts"],
      region: "weur",
      environment: undefined,
      baseUrl: undefined,
      timeoutSec: 600,
      intervalSec: 2,
      junit: "out/junit.xml",
      json: true,
      summary: false,
    });
  });

  it("takes an environment or a preview base URL, not both", () => {
    expect(parseCommand(["run", "-p", "shop", "--env", "staging"])).toMatchObject({ environment: "staging", baseUrl: undefined });
    expect(parseCommand(["run", "-p", "shop", "--base-url", "https://shop-git-x.vercel.app"])).toMatchObject({ baseUrl: "https://shop-git-x.vercel.app", environment: undefined });
    expect(() => parseCommand(["run", "-p", "shop", "--env", "staging", "--base-url", "https://x.example.com"])).toThrow(
      new UsageError("Pass either --env or --base-url, not both.", "run"),
    );
  });

  it("requires --project", () => {
    expect(() => parseCommand(["run"])).toThrow(new UsageError("Missing --project <name>.", "run"));
  });

  it.each([
    [["--timeout", "0"], "--timeout must be a positive number of seconds."],
    [["--timeout", "abc"], "--timeout must be a positive number of seconds."],
    [["--interval=-1"], "--interval must be a positive number of seconds."],
    [["--interval", "0.5"], "--interval must be at least 1 second."],
  ])("validates numbers %j", (extra, message) => {
    expect(() => parseCommand(["run", "--project", "shop", ...extra])).toThrow(new UsageError(message, "run"));
  });

  it("takes an --interval of 1 second", () => {
    expect(parseCommand(["run", "--project", "shop", "--interval", "1"])).toMatchObject({ intervalSec: 1 });
  });

  it("a dash-led value without = is still a usage error (parseArgs calls it ambiguous)", () => {
    expect(() => parseCommand(["run", "--project", "shop", "--interval", "-1"])).toThrow(UsageError);
  });

  it("rejects unknown flags and stray positionals", () => {
    expect(() => parseCommand(["run", "--project", "shop", "--bogus"])).toThrow(UsageError);
    expect(() => parseCommand(["run", "--project", "shop", "extra"])).toThrow(UsageError);
  });

  it("refuses --api-key: keys come from the environment only", () => {
    expect(() => parseCommand(["run", "--project", "shop", "--api-key", "pwai_x"])).toThrow(
      /PLUSWITHAI_API_KEY/,
    );
  });
});

describe("parseCommand — read commands", () => {
  it("projects", () => {
    expect(parseCommand(["projects"])).toEqual({ kind: "projects", global: {}, json: false });
    expect(parseCommand(["projects", "--json"])).toEqual({ kind: "projects", global: {}, json: true });
  });

  it("tests requires --project", () => {
    expect(parseCommand(["tests", "--project", "shop"])).toEqual({ kind: "tests", global: {}, project: "shop", json: false });
    expect(() => parseCommand(["tests"])).toThrow(UsageError);
  });

  it("runs: --limit defaults to 10 and must be 1–100", () => {
    expect(parseCommand(["runs", "--project", "shop"])).toEqual({
      kind: "runs", global: {}, project: "shop", limit: 10, json: false,
    });
    expect(parseCommand(["runs", "-p", "shop", "--limit", "25", "--json"])).toMatchObject({ limit: 25, json: true });
    expect(() => parseCommand(["runs", "-p", "shop", "--limit", "0"])).toThrow(UsageError);
    expect(() => parseCommand(["runs", "-p", "shop", "--limit", "101"])).toThrow(UsageError);
    expect(() => parseCommand(["runs", "-p", "shop", "--limit", "2.5"])).toThrow(UsageError);
    expect(() => parseCommand(["runs"])).toThrow(UsageError);
  });

  it("mcp takes only the global options", () => {
    expect(parseCommand(["mcp"])).toEqual({ kind: "mcp", global: {} });
    expect(parseCommand(["mcp", "--api-url", "http://localhost:8787"])).toEqual({ kind: "mcp", global: { apiUrl: "http://localhost:8787" } });
    expect(parseCommand(["mcp", "--help"])).toEqual({ kind: "help", topic: "mcp" });
    expect(() => parseCommand(["mcp", "--project", "x"])).toThrow(UsageError);
  });

  it("whoami", () => {
    expect(parseCommand(["whoami", "--api-url", "https://x.example"])).toEqual({
      kind: "whoami", global: { apiUrl: "https://x.example" }, json: false,
    });
  });
  it("login: the browser by default, --no-browser, --api-url; logout takes nothing", () => {
    expect(parseCommand(["login"])).toEqual({ kind: "login", global: {}, browser: true });
    expect(parseCommand(["login", "--no-browser", "--api-url", "http://localhost:8787"])).toEqual({
      kind: "login", global: { apiUrl: "http://localhost:8787" }, browser: false,
    });
    expect(parseCommand(["login", "--help"])).toEqual({ kind: "help", topic: "login" });
    expect(() => parseCommand(["login", "--json"])).toThrow(UsageError);
    expect(parseCommand(["logout"])).toEqual({ kind: "logout" });
    expect(parseCommand(["logout", "-h"])).toEqual({ kind: "help", topic: "logout" });
    expect(() => parseCommand(["logout", "--api-url", "http://x"])).toThrow(UsageError);
  });
});

describe("helpText", () => {
  it("lists every command in the general help", () => {
    const text = helpText();
    for (const cmd of ["run", "projects", "tests", "runs", "login", "logout", "whoami", "mcp"]) expect(text).toContain(cmd);
    expect(text).toContain("PLUSWITHAI_API_KEY");
    expect(text).toContain("pluswithai login");
  });

  it("documents each command's flags and exit codes for run", () => {
    expect(helpText("run")).toContain("--junit");
    expect(helpText("run")).toContain("--env");
    expect(helpText("run")).toContain("--base-url");
    expect(helpText("run")).toMatch(/Exit codes/);
    expect(helpText("runs")).toContain("--limit");
    expect(helpText("tests")).toContain("--project");
    expect(helpText("projects")).toContain("--json");
    expect(helpText("whoami")).toContain("--json");
    expect(helpText("mcp")).toMatch(/stdio/);
    expect(helpText("login")).toContain("--no-browser");
    expect(helpText("login")).toContain("credentials.json");
    expect(helpText("login")).toContain("%APPDATA%\\pluswithai");
    expect(helpText("logout")).toContain("Does not touch PLUSWITHAI_API_KEY");
  });
});

describe("parseCommand — local and pull (a local run)", () => {
  it("local: project, folder, files, base URL, headed, no-pull", () => {
    expect(parseCommand(["local", "-p", "shop", "--dir", "d", "-t", "a", "-t", "b", "--base-url", "http://localhost:3000", "--headed", "--no-pull"])).toEqual({
      kind: "local",
      global: {},
      project: "shop",
      dir: "d",
      tests: ["a", "b"],
      baseUrl: "http://localhost:3000",
      headed: true,
      pull: false,
    });
    expect(parseCommand(["local", "-p", "shop"])).toMatchObject({ dir: undefined, tests: [], baseUrl: undefined, headed: false, pull: true });
    expect(() => parseCommand(["local"])).toThrow(/Missing --project/);
  });

  it("pull: project, folder, json", () => {
    expect(parseCommand(["pull", "-p", "shop", "--dir", "d", "--json"])).toEqual({ kind: "pull", global: {}, project: "shop", dir: "d", json: true });
    expect(() => parseCommand(["pull"])).toThrow(/Missing --project/);
  });

  it("documents both, with the secrets they do not download", () => {
    expect(helpText()).toContain("pull");
    expect(helpText("local")).toContain("--base-url");
    expect(helpText("local")).toContain("PLUSWITHAI_HTTP_USERNAME");
    expect(helpText("pull")).toContain("npx playwright test");
  });
});

describe("parseCommand — hunt", () => {
  const U = "https://staging.example.com";
  const base = { kind: "hunt", global: {}, project: "shop", sessionId: undefined, url: U, agents: undefined, context: undefined, newProject: false, pool: "wait", waitTimeoutSec: 1800, follow: true, json: false };
  const err = (argv: string[]) => () => parseCommand(["hunt", ...argv]);

  it("applies the defaults: wait for the pool 30 minutes, follow", () => {
    expect(parseCommand(["hunt", "shop", "--url", U])).toEqual(base);
    expect(parseCommand(["hunt", "--project", "shop", "--url", U])).toEqual(base);
  });

  it("reads every flag", () => {
    expect(parseCommand(["hunt", "shop-2", "--url", "http://x.test", "--agents", "15", "--context", "user/pass", "--new-project", "--take-available", "--detach", "--json", "--api-url", "https://api.x"])).toEqual({
      ...base, global: { apiUrl: "https://api.x" }, project: "shop-2", url: "http://x.test", agents: 15, context: "user/pass", newProject: true, pool: "available", follow: false, json: true,
    });
    expect(parseCommand(["hunt", "shop", "--url", U, "--no-wait"])).toMatchObject({ pool: "none" });
    expect(parseCommand(["hunt", "shop", "--url", U, "--wait", "--follow"])).toMatchObject({ pool: "wait", follow: true });
  });

  it.each([["90s", 90], ["30m", 1800], ["2h", 7200], ["45", 45], ["1.5m", 90]])("--wait-timeout %s → %i s", (v, s) => {
    expect(parseCommand(["hunt", "shop", "--url", U, "--wait-timeout", v])).toMatchObject({ waitTimeoutSec: s });
  });

  it.each([["0"], ["soon"], ["-5m"], ["5d"]])("rejects --wait-timeout %s", (v) => {
    expect(err(["shop", "--url", U, `--wait-timeout=${v}`])).toThrow("--wait-timeout must be a duration");
  });

  it("follows or stops a hunt that already started", () => {
    expect(parseCommand(["hunt", "shop", "--session", "s1"])).toEqual({ ...base, sessionId: "s1", url: undefined });
    expect(parseCommand(["hunt", "shop", "--session", "s1", "--bug", "c_1", "--json"])).toEqual({ kind: "hunt-bug", global: {}, project: "shop", sessionId: "s1", bugId: "c_1", json: true });
    expect(parseCommand(["hunt", "shop", "--stop", "--session", "s1", "--json"])).toEqual({ kind: "hunt-stop", global: {}, project: "shop", sessionId: "s1", json: true });
  });

  it.each([
    [["a", "b", "--url", U], 'Unexpected argument "b".'],
    [["--url", U], "Missing the project"],
    [["shop", "--project", "shop", "--url", U], "Name the project once"],
    [["shop", "--url", U, "--wait", "--no-wait"], "Pass only one of --wait, --take-available and --no-wait."],
    [["shop", "--url", U, "--follow", "--detach"], "Pass either --follow or --detach"],
    [["shop", "--stop"], "--stop needs --session"],
    [["shop", "--bug", "c_1"], "--bug needs --session"],
    [["shop", "--bug", "c_1", "--session", "s1", "--stop"], "--bug takes only --session: drop --stop."],
    [["shop", "--stop", "--session", "s1", "--url", U], "--stop takes only --session: drop --url."],
    [["shop", "--session", "s1", "--agents", "3"], "drop --agents"],
    [["shop"], "Missing --url"],
    [["Shop_1", "--new-project", "--url", U], "A new project's name"],
    [["shop", "--url", U, "--agents", "0"], "--agents must be a whole number from 1 to 45."],
    [["shop", "--url", U, "--agents", "46"], "--agents must"],
    [["shop", "--url", U, "--agents", "2.5"], "--agents must"],
    [["shop", "--url", "not a url"], "--url must be an http(s) address"],
    [["shop", "--url", "ftp://x.test"], "--url must be an http(s) address"],
  ])("%j → usage error", (argv, message) => {
    expect(err(argv)).toThrow(message);
  });

  it("other commands still take no positionals", () => {
    expect(() => parseCommand(["projects", "extra"])).toThrow(UsageError);
  });

  it("documents hunt", () => {
    expect(helpText()).toContain("hunt");
    for (const flag of ["--url", "--agents", "--wait", "--no-wait", "--take-available", "--wait-timeout", "--detach", "--session", "--stop", "--bug"]) expect(helpText("hunt")).toContain(flag);
  });
});

describe("doctor and device commands", () => {
  const connect = { kind: "device", global: {}, action: "connect", devices: [], all: false, useOpen: false, useUsb: false, yes: false, name: undefined, account: undefined, hostDir: undefined };

  it("parses doctor, with --json", () => {
    expect(parseCommand(["doctor"])).toEqual({ kind: "doctor", global: {}, json: false });
    expect(parseCommand(["doctor", "--json"])).toEqual({ kind: "doctor", global: {}, json: true });
  });

  it("parses device connect with the pick flags", () => {
    expect(parseCommand(["device", "connect", "--all"])).toEqual({ ...connect, all: true });
    expect(parseCommand(["device", "connect", "--device", "a", "--device", "b", "--use-open", "--use-usb", "-y", "--name", "Lab Mac", "--account", "u-team", "--host", "/h", "--api-url", "http://localhost:8080"])).toEqual({
      ...connect,
      global: { apiUrl: "http://localhost:8080" },
      devices: ["a", "b"],
      useOpen: true,
      useUsb: true,
      yes: true,
      name: "Lab Mac",
      account: "u-team",
      hostDir: "/h",
    });
    expect(parseCommand(["device"])).toEqual({ ...connect, action: null });
  });

  it("refuses what device connect does not take", () => {
    expect(() => parseCommand(["device", "nope"])).toThrow(/Try "pluswithai device connect"/);
    expect(() => parseCommand(["device", "connect", "extra"])).toThrow(/Unexpected argument "extra"/);
    expect(() => parseCommand(["device", "--all"])).toThrow(/--all goes with/);
    expect(() => parseCommand(["device", "connect", "--all", "--device", "a"])).toThrow(/not both/);
    expect(() => parseCommand(["device", "connect", "--name", " "])).toThrow(/--name needs a name/);
    expect(() => parseCommand(["device", "connect", "--account", "a b"])).toThrow(/account id/);
    expect(() => parseCommand(["device", "connect", "--json"])).toThrow(UsageError);
    expect(() => parseCommand(["doctor", "extra"])).toThrow(UsageError);
  });

  it("keeps --host out of the help", () => {
    const help = helpText("device");
    expect(help).not.toContain("--host");
    expect(help).toContain("--use-usb");
    expect(helpText("doctor")).toContain("--json");
  });
});
