/** The real process behind MainDeps: Node's fetch, streams, clock and files. */
import { spawn } from "node:child_process";
import { access, appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { MainDeps } from "./main.js";
import type { Env } from "./config.js";
import { credentialsPath } from "./credentials.js";
import { openBrowser, startCallbackServer } from "./loopback.js";

export function nodeDeps(proc: { argv: string[]; env: Env; stdin?: NodeJS.ReadableStream }): MainDeps {
  return {
    argv: proc.argv.slice(2),
    env: proc.env,
    // Unbound on purpose: Node's fetch must not be called as a method of another object.
    fetch: (input, init) => fetch(input, init),
    stdout: (text) => { process.stdout.write(text); },
    stderr: (text) => { process.stderr.write(text); },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    writeFile: async (path, data) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data, "utf8");
    },
    stdinLines: () => createInterface({ input: proc.stdin ?? process.stdin, crlfDelay: Infinity }),
    appendFile: async (path, data) => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, data, "utf8");
    },
    readText: (path) => readFile(path, "utf8").catch(() => null),
    writeBytes: async (path, bytes) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
    },
    remove: (path) => rm(path, { force: true }),
    credentialsFile: credentialsPath(proc.env, process.platform, homedir()),
    writePrivate: async (path, data) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // Written aside, then renamed: another pluswithai process never reads half a file.
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    },
    openBrowser: (url) => openBrowser(url, process.platform, proc.env),
    callbackServer: startCallbackServer,
    // 0 is "unknown" too (a pseudo-terminal with no size, e.g. `script`): never lay text out in zero columns.
    terminal: () => ({ tty: process.stdout.isTTY === true, columns: process.stdout.columns || 80, rows: process.stdout.rows || 24, errTty: process.stderr.isTTY === true }),
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
    onInterrupt: (handler) => {
      // While a hunt is followed, Ctrl+C stops following instead of killing the process mid-line.
      const listener = () => handler();
      process.on("SIGINT", listener);
      return () => {
        process.off("SIGINT", listener);
      };
    },
    exists: (path) => access(path).then(() => true, () => false),
    spawn: (command, args, opts) =>
      new Promise((resolve, reject) => {
        // npm and npx are .cmd scripts on Windows: they need a shell there.
        const child = spawn(command, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, stdio: "inherit", shell: process.platform === "win32" });
        child.once("error", reject);
        // No code means a signal ended it: a failure.
        child.once("exit", (code) => resolve(code ?? 1));
      }),
  };
}
