import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { nodeDeps } from "../src/node-deps.js";
import { VERSION } from "../src/version.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("nodeDeps — the real process wiring", () => {
  it("takes argv after the script and the environment", () => {
    const deps = nodeDeps({ argv: ["node", "pluswithai", "run", "-p", "x"], env: { A: "1" } });
    expect(deps.argv).toEqual(["run", "-p", "x"]);
    expect(deps.env).toEqual({ A: "1" });
  });

  it("calls the global fetch unbound (workerd and undici dislike a foreign `this`)", async () => {
    const seen: unknown[] = [];
    vi.stubGlobal("fetch", function (this: unknown) {
      seen.push(this);
      return Promise.resolve(new Response("ok"));
    });
    const deps = nodeDeps({ argv: [], env: {} });
    await deps.fetch("https://x.example");
    expect(seen[0]).toBeUndefined();
  });

  it("writes to stdout and stderr", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const deps = nodeDeps({ argv: [], env: {} });
    deps.stdout("a");
    deps.stderr("b");
    expect(out).toHaveBeenCalledWith("a");
    expect(err).toHaveBeenCalledWith("b");
  });

  it("sleeps and tells the time", async () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const before = deps.now();
    await deps.sleep(5);
    expect(deps.now()).toBeGreaterThanOrEqual(before + 4);
  });

  it("reads stdin line by line", async () => {
    const deps = nodeDeps({ argv: [], env: {}, stdin: Readable.from(["a\nb", "\nc\n"]) });
    const lines: string[] = [];
    for await (const line of deps.stdinLines()) lines.push(line);
    expect(lines).toEqual(["a", "b", "c"]);
  });

  it("defaults to the process's stdin", () => {
    expect(() => nodeDeps({ argv: [], env: {} }).stdinLines()).not.toThrow();
  });

  it("writes and appends files, creating the folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pluswithai-cli-"));
    const deps = nodeDeps({ argv: [], env: {} });
    const file = join(dir, "nested", "out.txt");
    await deps.writeFile(file, "a");
    await deps.appendFile(file, "b");
    expect(readFileSync(file, "utf8")).toBe("ab");
  });
});

describe("bin", () => {
  it("runs main with the real process and sets the exit code", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const argv = process.argv;
    process.argv = ["node", "pluswithai", "--version"];
    try {
      await import("../src/bin.js");
    } finally {
      process.argv = argv;
    }
    expect(out).toHaveBeenCalledWith(`${VERSION}\n`);
    expect(process.exitCode).toBe(0);
    process.exitCode = undefined;
  });
});

describe("version", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});

describe("nodeDeps — files and processes for a local run", () => {
  it("writes bytes (making folders), reads text back, removes, and tells whether a path exists", async () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const dir = mkdtempSync(join(tmpdir(), "pwai-local-"));
    const file = join(dir, "a", "b.txt");
    expect(await deps.exists(file)).toBe(false);
    expect(await deps.readText(file)).toBeNull();
    await deps.writeBytes(file, new TextEncoder().encode("hi"));
    expect(await deps.exists(file)).toBe(true);
    expect(await deps.readText(file)).toBe("hi");
    await deps.remove(file);
    await deps.remove(file);
    expect(await deps.exists(file)).toBe(false);
  });

  it("runs a command in a folder with an environment and resolves its exit code", async () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const dir = mkdtempSync(join(tmpdir(), "pwai-spawn-"));
    const out = join(dir, "seen.txt");
    const code = await deps.spawn(
      process.execPath,
      ["-e", `require('fs').writeFileSync(${JSON.stringify(out)}, process.cwd() + '|' + process.env.PWAI_X); process.exit(3)`],
      { cwd: dir, env: { ...process.env, PWAI_X: "y" } },
    );
    expect(code).toBe(3);
    expect(readFileSync(out, "utf8")).toMatch(/\|y$/);
  });

  it("a process killed by a signal counts as a failure; a missing command rejects", async () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const killed = await deps.spawn(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], { cwd: tmpdir(), env: process.env });
    expect(killed).toBe(1);
    await expect(deps.spawn("pwai-no-such-command-xyz", [], { cwd: tmpdir(), env: process.env })).rejects.toThrow();
  });
});

describe("nodeDeps — hunt wiring", () => {
  it("reads the terminal's size, 80×24 when unknown", () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const cols = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: 50, configurable: true });
      expect(deps.terminal()).toMatchObject({ tty: true, columns: 120, rows: 50 });
      expect(typeof deps.terminal().errTty).toBe("boolean");
      Object.defineProperty(process.stdout, "isTTY", { value: undefined, configurable: true });
      Object.defineProperty(process.stdout, "columns", { value: undefined, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: undefined, configurable: true });
      expect(deps.terminal()).toMatchObject({ tty: false, columns: 80, rows: 24 });
      Object.defineProperty(process.stdout, "columns", { value: 0, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: 0, configurable: true });
      expect(deps.terminal()).toMatchObject({ columns: 80, rows: 24 });
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      if (cols) Object.defineProperty(process.stdout, "columns", cols);
      else delete (process.stdout as { columns?: number }).columns;
      if (rows) Object.defineProperty(process.stdout, "rows", rows);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });

  it("listens for Ctrl+C until told to stop", () => {
    const deps = nodeDeps({ argv: [], env: {} });
    const handler = vi.fn();
    const before = process.listenerCount("SIGINT");
    const stop = deps.onInterrupt(handler);
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    process.emit("SIGINT");
    expect(handler).toHaveBeenCalledTimes(1);
    stop();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("nodeDeps — spinner clock", () => {
  it("ticks every few milliseconds until stopped", async () => {
    const deps = nodeDeps({ argv: [], env: {} });
    let n = 0;
    const stop = deps.every(5, () => n++);
    await new Promise((r) => setTimeout(r, 40));
    stop();
    const seen = n;
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toBeGreaterThan(1);
    expect(n).toBe(seen);
  });
});

describe("nodeDeps — login", () => {
  it("keeps the login under XDG_CONFIG_HOME", () => {
    expect(nodeDeps({ argv: [], env: { XDG_CONFIG_HOME: "/xdg" } }).credentialsFile).toBe("/xdg/pluswithai/credentials.json");
  });

  it("writes the login readable by its owner only (0600, folder 0700), replacing the file whole", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pwai-creds-"));
    const file = join(dir, "pluswithai", "credentials.json");
    const deps = nodeDeps({ argv: [], env: {} });
    await deps.writePrivate(file, "{}");
    await deps.writePrivate(file, '{"a":1}');
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "pluswithai")).mode & 0o777).toBe(0o700);
    }
  });

  it("opens the browser with $BROWSER (here a command that does nothing), false when it cannot start", async () => {
    expect(await nodeDeps({ argv: [], env: { BROWSER: "true" } }).openBrowser("http://127.0.0.1:1/x")).toBe(true);
    expect(await nodeDeps({ argv: [], env: { BROWSER: "pwai-no-such-browser-xyz" } }).openBrowser("http://x")).toBe(false);
  });

  it("starts the loopback listener", async () => {
    const server = await nodeDeps({ argv: [], env: {} }).callbackServer();
    expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    await server.close();
  });
});
