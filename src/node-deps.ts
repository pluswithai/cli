/** The real process behind MainDeps: Node's fetch, streams, clock and files. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { MainDeps } from "./main.js";
import type { Env } from "./config.js";
import { credentialsPath } from "./credentials.js";
import { openBrowser, startCallbackServer } from "./loopback.js";
import { nodeDeviceIo } from "./devices/node-io.js";
import { nodePromptIo } from "./prompts.js";
import { VERSION } from "./version.js";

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
      const dir = dirname(path);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // A folder that was already there keeps its mode on mkdir: made private here too (Windows has no such bits).
      if (process.platform !== "win32") await chmod(dir, 0o700);
      // Written aside, then renamed: another pluswithai process never reads half a file.
      // A name nobody can guess, created new ("wx"): never a file or link someone put there first.
      const tmp = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      try {
        await chmod(tmp, 0o600);
        await rename(tmp, path);
      } catch (e) {
        // No copy of the login is left behind under another name.
        await rm(tmp, { force: true });
        throw e;
      }
    },
    openBrowser: (url) => openBrowser(url, process.platform, proc.env),
    callbackServer: startCallbackServer,
    // 0 is "unknown" too (a pseudo-terminal with no size, e.g. `script`): never lay text out in zero columns.
    terminal: () => ({ tty: process.stdout.isTTY === true, columns: process.stdout.columns || 80, rows: process.stdout.rows || 24, errTty: process.stderr.isTTY === true, inTty: process.stdin.isTTY === true }),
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
    device: nodeDeviceIo(VERSION),
    prompt: () => nodePromptIo(process.stdin, process.stdout),
    exists: (path) => access(path).then(() => true, () => false),
    spawn: (command, args, opts) =>
      new Promise((resolve, reject) => {
        // npm and npx are .cmd scripts on Windows: they need a shell there, so every argument is quoted for cmd.
        const child = spawn(command, spawnArgs(process.platform, args), { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, stdio: "inherit", shell: process.platform === "win32" });
        child.once("error", reject);
        // No code means a signal ended it: a failure.
        child.once("exit", (code) => resolve(code ?? 1));
      }),
  };
}

/**
 * One argument for cmd.exe, quoted: a file name never runs as a command. cmd expands % and ! even inside quotes,
 * so an argument with them (or a quote) is refused instead.
 */
export const spawnArgs = (platform: string, args: string[]): string[] => (platform === "win32" ? args.map(cmdArg) : args);

export function cmdArg(arg: string): string {
  if (/[%!"\r\n]/.test(arg)) throw new Error(`This argument cannot be passed safely on Windows: ${JSON.stringify(arg)}`);
  return /^[\w@+=:,./\\-]+$/.test(arg) ? arg : `"${arg}"`;
}
