/**
 * Wires args, config, client, run and report together and turns every
 * outcome into an exit code. All I/O arrives through MainDeps,
 * so this whole file is tested without a network or a real process.
 */
import { resolve } from "node:path";
import { helpText, parseCommand, UsageError, type Command } from "./args.js";
import { ApiError, apiKeyAuth, Client, type BearerSource } from "./client.js";
import { ConfigError, hasApiKey, redact, resolveApiUrl, resolveConfig, type Config, type Env } from "./config.js";
import { credentialStore, type CredentialIo, type CredentialStore, type Credentials } from "./credentials.js";
import { login, LOGIN_TIMEOUT_MS, LoginError, logout, type CallbackServer } from "./login.js";
import { LoginSession } from "./session.js";
import { DEVICE_SCOPE } from "./oauth.js";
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
import { colorOn, isCi, palette, plain, richOn, startSpinner, withSpinner } from "./terminal.js";
import { brandLines, styled } from "./style.js";
import { colorDepthOf, wordmarkSmallLines } from "./wordmark.js";
import { runMcpProxy } from "./mcp-proxy.js";
import { defaultDir, LocalSetupError, pullProject, testLocally, type LocalDeps } from "./local.js";
import { VERSION } from "./version.js";
import { updateNews } from "./update.js";
import { doctorText } from "./devices/doctor.js";
import { offerInstall, stage } from "./devices/fix.js";
import type { PromptIo } from "./prompts.js";
import { HOST_DIR } from "./devices/host.js";
import { MACHINE_ID, newMachineId } from "./devices/connect.js";
import { deviceConnect, doctorReport, type DeviceIo } from "./devices/command.js";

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
  /** Whether stdout (stderr: `errTty`, stdin: `inTty`) is a terminal, and how wide it is. */
  terminal(): { tty: boolean; columns: number; rows: number; errTty?: boolean; inTty?: boolean };
  /** Calls `tick` every `ms` until the returned function is called (the spinner). */
  every(ms: number, tick: () => void): () => void;
  /** Registers a Ctrl+C handler; returns the function that removes it. */
  onInterrupt(handler: () => void): () => void;
  /** This computer's devices, processes and terminal, for doctor and device connect. */
  device: DeviceIo;
  /** Key-by-key questions on the terminal (only used when stdin and stdout are terminals). */
  prompt(): PromptIo;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, api: 3, timeout: 4 } as const;

const line = (text: string) => `${text}\n`;
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What a short command's header names beside the wordmark ("run · shop"); null for the commands with a view of their own. */
function shortLook(command: Command): string | null {
  switch (command.kind) {
    case "login":
    case "logout":
    case "doctor":
    case "whoami":
    case "projects":
      return command.kind;
    case "tests":
    case "runs":
    case "run":
    case "pull":
      return `${command.kind} · ${command.project}`;
    case "hunt-stop":
      return `bug hunt · ${command.project}`;
    default:
      return null;
  }
}

/**
 * The look every command shares (style.ts), on a terminal only. A short command starts with its line and prints
 * under it, moved in by the margin, its marks in colour; on stderr the levels ("error:", "warning:") are in colour
 * for every command. Pipes, CI, NO_COLOR and --json get the text as it was.
 */
function withLook(deps: MainDeps, command: Command): MainDeps {
  const term = deps.terminal();
  const short = shortLook(command);
  const rich = short !== null && !("json" in command && command.json) && richOn(term.tty, deps.env);
  const errColor = colorOn(term.errTty === true, deps.env);
  if (!rich && !errColor) return deps;
  const out = styled(palette(colorOn(term.tty, deps.env)), true);
  // `device connect` draws its own lines (devices/view.ts); its errors get the margin those have.
  const live = command.kind === "device" && richOn(term.tty, deps.env);
  const err = styled(palette(errColor), (rich || live) && term.errTty === true);
  if (rich) deps.stdout(`\n${brandLines(palette(true), wordmarkSmallLines(colorDepthOf(deps.env.COLORTERM)), short, term.columns).join("\n")}\n\n`);
  return { ...deps, stdout: rich ? (text) => deps.stdout(out(text)) : deps.stdout, stderr: (text) => deps.stderr(err(text)) };
}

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
  deps = withLook(deps, command);
  // Asked while the command works, said after it. Only a person at a terminal is told: never a pipe, CI or --json.
  const term = deps.terminal();
  const told = term.errTty === true && richOn(term.tty, deps.env) && command.kind !== "mcp" && !("json" in command && command.json);
  const news = told ? updateNews(deps, VERSION) : null;
  const code = await execute(deps, command);
  const text = await news;
  if (text) deps.stderr(line(text));
  return code;
}

async function execute(deps: MainDeps, command: Exclude<Command, { kind: "help" | "version" }>): Promise<number> {
  const store = credentialStore(deps.credentialsFile, deps);
  if (command.kind === "login") return loginCommand(deps, store, command);
  if (command.kind === "logout") return logoutCommand(deps, store);
  // Local checks need no login: doctor looks at this computer, bare "device" prints its help.
  if (command.kind === "doctor") {
    let doc = await doctorReport(deps.device, deps.env);
    const term = deps.terminal();
    const ask = !command.json && term.inTty === true && richOn(term.tty, deps.env);
    const p = palette(colorOn(term.tty, deps.env));
    if (ask) deps.stdout(line(stage(p, 1, "Checking this computer")));
    deps.stdout(line(command.json ? JSON.stringify(doc, null, 2) : doctorText(doc)));
    if (ask) {
      const after = await offerInstall(
        { device: deps.device, prompt: deps.prompt(), palette: p, platform: deps.device.machine().platform, out: (text) => deps.stdout(line(text)), recheck: () => doctorReport(deps.device, deps.env) },
        doc,
      );
      if (after) {
        doc = after;
        deps.stdout(line(doctorText(doc)));
      }
    }
    return doc.ok ? EXIT.ok : EXIT.failed;
  }
  if (command.kind === "device" && command.action === null) {
    deps.stdout(line(helpText("device")));
    return EXIT.ok;
  }

  // The key wins: with it set, the stored login is not even read.
  let stored = hasApiKey(deps.env) ? null : await store.read();
  // A person at a terminal is signed in on the way instead of told to run "pluswithai login".
  const autoLogin = canSignIn(deps, command);
  let config: Config;
  try {
    if (autoLogin && !stored) {
      const signedIn = await autoSignIn(deps, store, resolveApiUrl(command.global, deps.env), "none");
      if (typeof signedIn === "number") return signedIn;
      stored = signedIn;
    }
    config = resolveConfig(command.global, deps.env, stored);
  } catch (e) {
    deps.stderr(line(`error: ${(e as ConfigError).message}`));
    return EXIT.usage;
  }

  let session = config.login ? new LoginSession(config.login, { fetch: deps.fetch, now: deps.now, store, sleep: deps.sleep }) : null;
  let auth: BearerSource = session ?? apiKeyAuth(config.apiKey);
  let client = new Client({ apiUrl: config.apiUrl, auth, fetch: deps.fetch });
  // A login that cannot do this command (expired, revoked, or from before device sharing): signed in again
  // before the command starts anything.
  const why = autoLogin && config.login ? await signInAgain(config.login, command, client) : null;
  if (why) {
    const signedIn = await autoSignIn(deps, store, config.apiUrl, why);
    if (typeof signedIn === "number") return signedIn;
    config = { ...config, login: signedIn };
    session = new LoginSession(signedIn, { fetch: deps.fetch, now: deps.now, store, sleep: deps.sleep });
    auth = session;
    client = new Client({ apiUrl: config.apiUrl, auth, fetch: deps.fetch });
  }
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
        // Named fields only: whatever else the server sends is not printed.
        print(command.json, { userId: me.userId, email: me.email, auth: via, apiUrl: config.apiUrl }, whoamiText(me, config.apiUrl, via));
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
        if (pulled.skipped.length) deps.stderr(line(`warning: skipped ${pulled.skipped.length} file(s) with unsafe paths: ${plain(pulled.skipped.join(", "))}`));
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
          // The project's own code runs here (npm install, the tests): it never gets the API key.
          env: withoutApiKey(deps.env),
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
      case "device":
        return await deviceConnectCommand(deps, config, command, session, store);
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
    deps.stderr(line(`unexpected error: ${redact(plain(describe(e)), config.apiKey)}`));
    return EXIT.api;
  }
}

/** The environment without PLUSWITHAI_API_KEY (any case: Windows names are not case-sensitive). */
const withoutApiKey = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PLUSWITHAI_API_KEY"));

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

/**
 * Whether a command may send the person to the browser to sign in: a terminal on both ends (stdin answers, stderr
 * is read), not CI, no API key, and a command that talks to the API. The MCP proxy's stdin and stdout are the
 * protocol, so it never does.
 */
function canSignIn(deps: MainDeps, command: Command): boolean {
  const term = deps.terminal();
  return term.inTty === true && term.errTty === true && !isCi(deps.env) && !hasApiKey(deps.env) && command.kind !== "mcp";
}

type SignInReason = "none" | "scope" | "expired";

/** Why a saved login must sign in again before this command, or null when it will do. */
async function signInAgain(login: Credentials, command: Command, client: Client): Promise<SignInReason | null> {
  // A login from before device sharing (CLI 0.6.0) lacks its scope: the server would refuse it.
  // A login saved without a scope has none.
  const scopes = typeof login.scope === "string" ? login.scope.split(/\s+/) : [];
  if (command.kind === "device" && !scopes.includes(DEVICE_SCOPE)) return "scope";
  try {
    await client.me();
    return null;
  } catch (e) {
    // Only a refusal (401) signs in again: a network failure is the command's to report.
    return e instanceof ApiError && e.status === 401 ? "expired" : null;
  }
}

const SIGN_IN_LINE: Record<SignInReason, string> = {
  none: "Not logged in: signing in first.",
  scope: "This login cannot share devices: signing in again.",
  expired: "Your login has expired or was revoked: signing in again.",
};

/** Signs in to `apiUrl` on the way, then the command goes on; the exit code when it could not. */
async function autoSignIn(deps: MainDeps, store: CredentialStore, apiUrl: string, why: SignInReason): Promise<Credentials | number> {
  deps.stderr(line(SIGN_IN_LINE[why]));
  const done = await signIn(deps, store, apiUrl, true);
  if (typeof done === "number") return done;
  // An empty line, then the command's own output.
  deps.stderr(line(`✓ ${loginText(done.account, apiUrl)}\n`));
  return done;
}

async function loginCommand(deps: MainDeps, store: CredentialStore, command: Extract<Command, { kind: "login" }>): Promise<number> {
  let apiUrl: string;
  try {
    apiUrl = resolveApiUrl(command.global, deps.env);
  } catch (e) {
    deps.stderr(line(`error: ${(e as ConfigError).message}`));
    return EXIT.usage;
  }
  const creds = await signIn(deps, store, apiUrl, command.browser);
  if (typeof creds === "number") return creds;
  deps.stdout(line(loginText(creds.account, apiUrl)));
  if (hasApiKey(deps.env)) deps.stderr(line("note: PLUSWITHAI_API_KEY is set, and it wins over this login until you unset it."));
  return EXIT.ok;
}

/** The browser login, saved; the exit code when it did not finish. */
async function signIn(deps: MainDeps, store: CredentialStore, apiUrl: string, browser: boolean): Promise<Credentials | number> {
  try {
    return await login(
      {
        fetch: deps.fetch,
        now: deps.now,
        log: (t) => deps.stderr(line(t)),
        // A terminal that is not CI: the wait for the browser is a spinner, as every other wait.
        ...(deps.terminal().errTty === true && !isCi(deps.env) ? { waiting: (label: string) => startSpinner({ write: deps.stderr, every: deps.every }, label) } : {}),
        openBrowser: deps.openBrowser,
        callbackServer: deps.callbackServer,
        store,
        sleep: deps.sleep,
      },
      { apiUrl, browser, timeoutMs: LOGIN_TIMEOUT_MS },
    );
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


const DEVICE_EXIT = { ok: EXIT.ok, failed: EXIT.failed, usage: EXIT.usage, refused: EXIT.api } as const;

/** `pluswithai device connect`: needs the login, which also keeps this computer's id. */
async function deviceConnectCommand(
  deps: MainDeps,
  config: Config,
  command: Extract<Command, { kind: "device" }>,
  session: LoginSession | null,
  store: CredentialStore,
): Promise<number> {
  if (!session) {
    // Only an API key gets here (resolveConfig), and with it set the stored login is never read.
    deps.stderr(
      line('error: sharing devices needs your login, and PLUSWITHAI_API_KEY is set (an API key cannot share devices). Unset it for this command; run "pluswithai login" first if you have not.'),
    );
    return EXIT.usage;
  }
  const login = session.credentials;
  let machineId = login.machineId;
  if (!machineId || !MACHINE_ID.test(machineId)) {
    // Added to the login as it is on disk now: another pluswithai process may have refreshed it since this one
    // read it, and writing the older tokens back would end the whole login (a rotated refresh token used again).
    const onDisk = await store.read();
    const current = onDisk && onDisk.apiUrl === login.apiUrl ? onDisk : login;
    machineId = current.machineId && MACHINE_ID.test(current.machineId) ? current.machineId : newMachineId();
    if (current.machineId !== machineId) await store.write({ ...current, machineId });
  }
  const term = deps.terminal();
  const outcome = await deviceConnect(deps.device, {
    apiUrl: config.apiUrl,
    machineId,
    token: () => session.token(),
    renew: () => session.renew(),
    fetch: deps.fetch,
    env: deps.env,
    devices: command.devices,
    all: command.all,
    useOpen: command.useOpen,
    useUsb: command.useUsb,
    yes: command.yes,
    name: command.name,
    account: command.account,
    // Absolute: the host starts in that folder, where a relative path would point somewhere else.
    hostDir: command.hostDir ? resolve(command.hostDir) : HOST_DIR,
    // Questions are read from stdin and written to stderr: those two decide whether it can ask.
    tty: term.inTty === true && term.errTty === true,
    version: VERSION,
    out: (t) => deps.stdout(line(t)),
    err: (t) => deps.stderr(line(t)),
    readText: deps.readText,
    writePrivate: deps.writePrivate,
    // iOS builds are approved key by key: only where a person can answer.
    ...(term.inTty === true && term.tty && !isCi(deps.env) ? { prompt: { io: deps.prompt, palette: palette(colorOn(term.tty, deps.env), colorDepthOf(deps.env.COLORTERM)) } } : {}),
    // A terminal a person watches: the long command's look. Pipes, CI and NO_COLOR keep one plain line per event.
    ...(richOn(term.tty, deps.env)
      ? { live: { write: deps.stdout, every: deps.every, columns: () => deps.terminal().columns, depth: colorDepthOf(deps.env.COLORTERM), now: deps.now } }
      : {}),
    onInterrupt: deps.onInterrupt,
  });
  return DEVICE_EXIT[outcome];
}
