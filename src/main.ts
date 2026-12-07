/**
 * Wires args, config, client, run and report together and turns every
 * outcome into an exit code (SPEC.md §3). All I/O arrives through MainDeps,
 * so this whole file is tested without a network or a real process.
 */
import { helpText, parseCommand, UsageError, type Command } from "./args.js";
import { ApiError, apiKeyAuth, Client, type BearerSource } from "./client.js";
import { ConfigError, hasApiKey, redact, resolveApiUrl, resolveConfig, type Config, type Env } from "./config.js";
import { credentialStore, type CredentialIo, type CredentialStore } from "./credentials.js";
import { login, LOGIN_TIMEOUT_MS, LoginError, logout, type CallbackServer } from "./login.js";
import { LoginSession } from "./session.js";
import {
  annotations,
  junitXml,
  markdownSummary,
  progressLine,
  projectsText,
  runJson,
  runsText,
  startedLine,
  summaryText,
  testsText,
  whoamiText,
  loginText,
} from "./report.js";
import { executeRun, NoTestsError } from "./run.js";
import { executeHunt, HUNT_EXIT } from "./hunt.js";
import { bugDetail, createHuntView, findBug } from "./hunt-view.js";
import { colorOn, isCi, palette, richOn, startSpinner, withSpinner } from "./terminal.js";
import { colorDepthOf } from "./wordmark.js";
import { runMcpProxy } from "./mcp-proxy.js";
import { defaultDir, LocalSetupError, pullProject, testLocally, type LocalDeps } from "./local.js";
import { VERSION } from "./version.js";

export interface MainDeps extends Omit<LocalDeps, "log">, CredentialIo {
  /** Where "pluswithai login" keeps its login (credentialsPath). */
  credentialsFile: string;
  openBrowser(url: string): Promise<boolean>;
  callbackServer(): Promise<CallbackServer>;
  argv: string[];
  env: Env;
  fetch: typeof fetch;
  stdout(text: string): void;
  stderr(text: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  writeFile(path: string, data: string): Promise<void>;
  appendFile(path: string, data: string): Promise<void>;
  /** stdin, one line at a time — the MCP stdio transport. */
  stdinLines(): AsyncIterable<string>;
  /** Whether stdout (and stderr: `errTty`) is a terminal, and how wide it is. */
  terminal(): { tty: boolean; columns: number; rows: number; errTty?: boolean };
  /** Calls `tick` every `ms` until the returned function is called (the spinner). */
  every(ms: number, tick: () => void): () => void;
  /** Registers a Ctrl+C handler; returns the function that removes it. */
  onInterrupt(handler: () => void): () => void;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, api: 3, timeout: 4 } as const;

const line = (text: string) => `${text}\n`;
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function main(deps: MainDeps): Promise<number> {
  let command: Command;
  try {
    command = parseCommand(deps.argv);
  } catch (e) {
    const err = e as UsageError;
    deps.stderr(line(`error: ${err.message}`));
    deps.stderr(line(`Run "pluswithai ${err.topic ? `${err.topic} ` : ""}--help" for usage.`));
    return EXIT.usage;
  }

  if (command.kind === "help") {
    deps.stdout(line(helpText(command.topic)));
    return EXIT.ok;
  }
  if (command.kind === "version") {
    deps.stdout(line(VERSION));
    return EXIT.ok;
  }

  const store = credentialStore(deps.credentialsFile, deps);
  if (command.kind === "login") return loginCommand(deps, store, command);
  if (command.kind === "logout") return logoutCommand(deps, store);

  let config: Config;
  try {
    // The key wins: with it set, the stored login is not even read.
    config = resolveConfig(command.global, deps.env, hasApiKey(deps.env) ? null : await store.read());
  } catch (e) {
    deps.stderr(line(`error: ${(e as ConfigError).message}`));
    return EXIT.usage;
  }

  const auth: BearerSource = config.login ? new LoginSession(config.login, { fetch: deps.fetch, now: deps.now, store, sleep: deps.sleep }) : apiKeyAuth(config.apiKey);
  const client = new Client({ apiUrl: config.apiUrl, auth, fetch: deps.fetch });
  const print = (json: boolean, value: unknown, text: string) => deps.stdout(line(json ? JSON.stringify(value, null, 2) : text));
  const json = "json" in command && command.json;
  const term = deps.terminal();
  // Terminal-only table layout; pipes, CI, NO_COLOR and --json keep the plain text.
  const view = !json && richOn(term.tty, deps.env) ? { palette: palette(colorOn(term.tty, deps.env)), columns: term.columns, now: deps.now() } : undefined;
  // A spinner on stderr while the API answers: a terminal, not CI, not --json.
  const spinning = term.errTty === true && !isCi(deps.env) && !json;
  const spinnerOut = { write: deps.stderr, every: deps.every };
  const loading = <T>(label: string, work: () => Promise<T>) => (spinning ? withSpinner(spinnerOut, label, work) : work());

  try {
    switch (command.kind) {
      case "whoami": {
        const me = await loading("Checking who you are…", () => client.me());
        const via = config.login ? "login" : "api-key";
        print(command.json, { ...me, auth: via, apiUrl: config.apiUrl, credentialsFile: config.login ? store.path : null }, whoamiText(me, config.apiUrl, via));
        return EXIT.ok;
      }
      case "projects": {
        const projects = await loading("Loading projects…", () => client.projects());
        print(command.json, projects, projectsText(projects, config.appUrl, view));
        return EXIT.ok;
      }
      case "tests": {
        const files = await loading("Loading tests…", () => client.testFiles(command.project));
        print(command.json, files, testsText(command.project, files));
        return EXIT.ok;
      }
      case "runs": {
        const runs = await loading("Loading runs…", () => client.runs(command.project, command.limit));
        print(command.json, runs, runsText(command.project, runs, view));
        return EXIT.ok;
      }
      case "run":
        return await runCommand(deps, config, client, command, spinning ? () => startSpinner(spinnerOut, "Starting runs…") : () => () => {});
      case "hunt":
        return await huntCommand(deps, client, command);
      case "hunt-bug": {
        const snap = await client.hunt(command.project, command.sessionId, 0);
        // An id, or the bug's number in order of arrival (#3, as the hunt view shows it).
        const bug = findBug(snap.bugs, command.bugId);
        if (!bug) {
          deps.stderr(line(`error: Hunt ${command.sessionId} lists no bug ${command.bugId}. Its bugs and their ids: pluswithai hunt ${command.project} --session ${command.sessionId} --json`));
          return EXIT.usage;
        }
        print(command.json, bug, bugDetail(palette(colorOn(term.tty, deps.env), colorDepthOf(deps.env.COLORTERM)), bug).join("\n"));
        return EXIT.ok;
      }
      case "hunt-stop": {
        const stopped = await stopHunt(deps, client, command);
        print(command.json, stopped.state, stopped.text);
        return stopped.exitCode;
      }
      case "pull": {
        const dir = command.dir ?? defaultDir(command.project);
        const pulled = await loading(`Downloading ${command.project}…`, () => pullProject(deps, client, command.project, dir));
        print(
          command.json,
          pulled,
          `Pulled ${pulled.written} files into ${pulled.dir}${pulled.removed ? ` (removed ${pulled.removed} the project no longer has)` : ""}.\n` +
            `Run them: cd ${pulled.dir} && npm install && npx playwright install chromium && npx playwright test`,
        );
        if (pulled.skipped.length) deps.stderr(line(`warning: skipped ${pulled.skipped.length} file(s) with unsafe paths: ${pulled.skipped.join(", ")}`));
        return EXIT.ok;
      }
      case "local":
        return await testLocally({ ...deps, log: (t) => deps.stderr(line(t)) }, client, {
          project: command.project,
          dir: command.dir ?? defaultDir(command.project),
          tests: command.tests,
          baseUrl: command.baseUrl,
          headed: command.headed,
          pull: command.pull,
          env: deps.env,
        });
      case "mcp":
        deps.stderr(line(`Pluswithai MCP proxy → ${config.apiUrl}/mcp`));
        return await runMcpProxy({
          apiUrl: config.apiUrl,
          auth,
          unauthorizedHint: unauthorizedHint(config),
          fetch: deps.fetch,
          write: (text) => deps.stdout(line(text)),
          log: (text) => deps.stderr(line(text)),
          lines: deps.stdinLines(),
        });
    }
  } catch (e) {
    if (e instanceof LocalSetupError) {
      deps.stderr(line(`error: ${e.message}`));
      return EXIT.usage;
    }
    if (e instanceof NoTestsError) {
      deps.stderr(line(`error: ${e.message}`));
      return EXIT.usage;
    }
    if (e instanceof ApiError) {
      deps.stderr(line(`error: ${e.message}`));
      const hint = hintFor(e, command, config);
      if (hint) deps.stderr(line(hint));
      // No credits is the hunt's own failure, not the API's: the same exit as a hunt that ended in error.
      return e.status === 402 && command.kind === "hunt" ? HUNT_EXIT.failed : EXIT.api;
    }
    deps.stderr(line(`unexpected error: ${redact(describe(e), config.apiKey)}`));
    return EXIT.api;
  }
}

const unauthorizedHint = (config: Config) =>
  config.login ? 'Run "pluswithai login" again.' : "Check PLUSWITHAI_API_KEY (create one on the app's API keys page).";

function hintFor(e: ApiError, command: Command, config: Config): string | null {
  if (e.status === 401) return unauthorizedHint(config);
  if (e.status === 403 && (command.kind === "hunt" || command.kind === "hunt-stop" || command.kind === "hunt-bug")) return "Starting a hunt needs a key with Agent (write + run) access, and a plan with bug hunts.";
  if (e.status === 402 && command.kind === "hunt") return "The account is out of credits.";
  if (e.status === 403 && command.kind === "run") return "Starting runs needs a key with CI / CLI (read + run) access.";
  if (e.status === 402 && (command.kind === "pull" || command.kind === "local")) return "Your plan cannot download this project's files.";
  // A hunt followed, stopped or read by its session: either name may be the wrong one.
  if (e.status === 404 && "sessionId" in command && command.sessionId) return `Check the session id "${command.sessionId}" and the project name "${command.project}": the hunt is looked up in that project.`;
  if (e.status === 404 && "project" in command) return `Check the project name "${command.project}" (pluswithai projects lists them).`;
  return null;
}

async function runCommand(
  deps: MainDeps,
  config: Config,
  client: Client,
  command: Extract<Command, { kind: "run" }>,
  spinner: () => () => void,
): Promise<number> {
  // Until the runs start (finding the tests, starting them): the spinner. Any line printed stops it first.
  const stop = spinner();
  const outcome = await executeRun(
    {
      client,
      sleep: deps.sleep,
      now: deps.now,
      onStarted: (runs) => {
        stop();
        deps.stderr(line(startedLine(command.project, runs.length)));
      },
      onFinished: (r) => deps.stderr(line(progressLine(r))),
      onNotice: (message) => {
        stop();
        deps.stderr(line(message));
      },
    },
    {
      project: command.project,
      tests: command.tests,
      region: command.region,
      environment: command.environment,
      baseUrl: command.baseUrl,
      timeoutMs: command.timeoutSec * 1000,
      intervalMs: command.intervalSec * 1000,
    },
  ).finally(stop);

  if (command.json) deps.stdout(line(JSON.stringify(runJson(outcome, command.project, config.appUrl), null, 2)));
  else deps.stdout(line(summaryText(outcome, command.project, config.appUrl)));

  if (deps.env.GITHUB_ACTIONS === "true") for (const a of annotations(outcome)) deps.stdout(line(a));

  const summaryPath = deps.env.GITHUB_STEP_SUMMARY;
  if (command.summary && summaryPath) {
    await deps
      .appendFile(summaryPath, markdownSummary(outcome, command.project, config.appUrl))
      .catch((e: unknown) => deps.stderr(line(`warning: could not write the GitHub step summary: ${describe(e)}`)));
  }

  if (command.junit) {
    const path = command.junit;
    await deps.writeFile(path, junitXml(outcome, command.project)).then(
      () => deps.stderr(line(`JUnit report written to ${path}`)),
      (e: unknown) => deps.stderr(line(`warning: could not write the JUnit report to ${path}: ${describe(e)}`)),
    );
  }
  return outcome.exitCode;
}

async function loginCommand(deps: MainDeps, store: CredentialStore, command: Extract<Command, { kind: "login" }>): Promise<number> {
  let apiUrl: string;
  try {
    apiUrl = resolveApiUrl(command.global, deps.env);
  } catch (e) {
    deps.stderr(line(`error: ${(e as ConfigError).message}`));
    return EXIT.usage;
  }
  try {
    const creds = await login(
      { fetch: deps.fetch, now: deps.now, log: (t) => deps.stderr(line(t)), openBrowser: deps.openBrowser, callbackServer: deps.callbackServer, store, sleep: deps.sleep },
      { apiUrl, browser: command.browser, timeoutMs: LOGIN_TIMEOUT_MS },
    );
    deps.stdout(line(loginText(creds.account, apiUrl)));
    if (hasApiKey(deps.env)) deps.stderr(line("note: PLUSWITHAI_API_KEY is set, and it wins over this login until you unset it."));
    return EXIT.ok;
  } catch (e) {
    if (e instanceof LoginError) {
      deps.stderr(line(`error: ${e.message}`));
      return e.exitCode;
    }
    deps.stderr(line(`error: ${redact(describe(e))}`));
    return EXIT.api;
  }
}

async function logoutCommand(deps: MainDeps, store: CredentialStore): Promise<number> {
  const { removed, revocation } = await logout({ fetch: deps.fetch, store });
  const disconnect = 'disconnect "Pluswithai CLI" under Integrations in the app';
  if (!removed) deps.stdout(line("Not logged in: there was no saved login to delete."));
  else if (revocation === "revoked") {
    deps.stdout(line(`Logged out of ${removed.apiUrl}: the login is revoked on the server and deleted from this computer.`));
  } else if (revocation === "failed") {
    deps.stdout(line(`Logged out of ${removed.apiUrl} on this computer: the saved login is deleted.`));
    deps.stderr(line(`warning: the server login could not be revoked (offline, or the server did not answer). To end it, ${disconnect}.`));
  } else {
    deps.stdout(line(`Logged out of ${removed.apiUrl}: the saved login is deleted.`));
    deps.stdout(line(`The server cannot revoke it from here: to end it at once, ${disconnect}.`));
  }
  if (hasApiKey(deps.env)) deps.stderr(line("note: PLUSWITHAI_API_KEY is still set: commands keep using it."));
  return EXIT.ok;
}

/** After --stop, the hunt reads "running" until its agents' current steps end: wait this long for "stopped". */
export const HUNT_STOP_WAIT_MS = 120_000;

async function stopHunt(deps: MainDeps, client: Client, command: Extract<Command, { kind: "hunt-stop" }>) {
  let state = await client.stopHunt(command.project, command.sessionId);
  const deadline = deps.now() + HUNT_STOP_WAIT_MS;
  if (state.status === "running" && !command.json) deps.stdout(line(`Stopping hunt ${state.sessionId}: its agents finish their current step…`));
  while (state.status === "running" && deps.now() < deadline) {
    await deps.sleep(HUNT_POLL_MS);
    const snap = await client.hunt(command.project, command.sessionId, 0);
    state = { sessionId: snap.sessionId, status: snap.status };
  }
  const stillRunning = state.status === "running";
  const text = stillRunning
    ? `Hunt ${state.sessionId} is still stopping. Check it with: pluswithai hunt ${command.project} --session ${state.sessionId}`
    : `Hunt ${state.sessionId}: ${state.status}.`;
  return { state, text, exitCode: stillRunning ? HUNT_EXIT.timeout : EXIT.ok };
}

/** Polls a running hunt this often; the spinner moves in between. */
export const HUNT_POLL_MS = 3000;
export const HUNT_TICK_MS = 250;

async function huntCommand(deps: MainDeps, client: Client, command: Extract<Command, { kind: "hunt" }>): Promise<number> {
  const terminal = deps.terminal();
  // CI logs keep every line: no redrawing there, and no colour unless it is a terminal.
  const ci = isCi(deps.env);
  const rich = richOn(terminal.tty, deps.env);
  const view = createHuntView({
    write: deps.stdout,
    project: command.project,
    json: command.json,
    live: terminal.tty && !ci,
    color: colorOn(terminal.tty, deps.env),
    // Clickable "▶ video" only where a terminal likely renders OSC 8; CI logs and NO_COLOR get the URL as text.
    links: rich,
    // The name in block letters: a live, coloured terminal only; truecolor where COLORTERM says so.
    banner: rich && !command.json ? colorDepthOf(deps.env.COLORTERM) : null,
    depth: colorDepthOf(deps.env.COLORTERM),
    // Not a terminal (a CI log): lines are not wrapped by anyone, so the view may use its full width.
    columns: terminal.tty ? terminal.columns : 100,
    now: deps.now,
    warn: (text) => deps.stderr(line(text)),
    ...(terminal.tty ? { size: () => deps.terminal() } : {}),
  });
  return executeHunt(
    { client, view, sleep: deps.sleep, now: deps.now, onInterrupt: deps.onInterrupt },
    {
      project: command.project,
      sessionId: command.sessionId,
      url: command.url,
      agents: command.agents,
      context: command.context,
      newProject: command.newProject,
      pool: command.pool,
      waitTimeoutMs: command.waitTimeoutSec * 1000,
      follow: command.follow,
      intervalMs: HUNT_POLL_MS,
      tickMs: terminal.tty && !ci && !command.json ? HUNT_TICK_MS : HUNT_POLL_MS,
    },
  );
}

