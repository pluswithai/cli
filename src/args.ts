/**
 * argv → command. Pure: no environment, no I/O. Built on
 * node:util parseArgs, with no dependency.
 */
import { parseArgs, type ParseArgsConfig } from "node:util";

export type CommandName = "run" | "hunt" | "local" | "pull" | "projects" | "tests" | "runs" | "login" | "logout" | "whoami" | "mcp" | "doctor" | "device";
const COMMANDS: readonly CommandName[] = ["run", "hunt", "local", "pull", "projects", "tests", "runs", "login", "logout", "whoami", "mcp", "doctor", "device"];

export interface GlobalFlags {
  apiUrl?: string;
  appUrl?: string;
}

export type Command =
  | { kind: "help"; topic?: CommandName }
  | { kind: "version" }
  | {
      kind: "run";
      global: GlobalFlags;
      project: string;
      tests: string[];
      region: string | undefined;
      environment: string | undefined;
      baseUrl: string | undefined;
      timeoutSec: number;
      intervalSec: number;
      junit: string | undefined;
      json: boolean;
      summary: boolean;
    }
  | {
      kind: "hunt";
      global: GlobalFlags;
      project: string;
      /** Follow this hunt instead of starting one. */
      sessionId: string | undefined;
      url: string | undefined;
      agents: number | undefined;
      context: string | undefined;
      newProject: boolean;
      pool: "wait" | "available" | "none";
      waitTimeoutSec: number;
      follow: boolean;
      json: boolean;
    }
  | { kind: "hunt-stop"; global: GlobalFlags; project: string; sessionId: string; json: boolean }
  | { kind: "hunt-bug"; global: GlobalFlags; project: string; sessionId: string; bugId: string; json: boolean }
  | {
      kind: "local";
      global: GlobalFlags;
      project: string;
      dir: string | undefined;
      tests: string[];
      baseUrl: string | undefined;
      headed: boolean;
      pull: boolean;
    }
  | { kind: "pull"; global: GlobalFlags; project: string; dir: string | undefined; json: boolean }
  | { kind: "projects"; global: GlobalFlags; json: boolean }
  | { kind: "tests"; global: GlobalFlags; project: string; json: boolean }
  | { kind: "runs"; global: GlobalFlags; project: string; limit: number; json: boolean }
  | { kind: "login"; global: GlobalFlags; browser: boolean }
  | { kind: "logout" }
  | { kind: "whoami"; global: GlobalFlags; json: boolean }
  | { kind: "mcp"; global: GlobalFlags }
  | { kind: "doctor"; global: GlobalFlags; json: boolean }
  | {
      kind: "device";
      global: GlobalFlags;
      /** null = bare "pluswithai device" (help). */
      action: "connect" | null;
      /** Device ids to share (--device, repeatable). */
      devices: string[];
      /** Every offered device, no questions. */
      all: boolean;
      /** Offer emulators and simulators that are running now. */
      useOpen: boolean;
      /** Offer phones on USB. */
      useUsb: boolean;
      /** Install maestro-runner without asking. */
      yes: boolean;
      /** The name this computer shows in the app. */
      name: string | undefined;
      /** A team account to share with, instead of the login's own. */
      account: string | undefined;
      /** A different mobile host folder (not in --help). */
      hostDir: string | undefined;
    };

export class UsageError extends Error {
  constructor(
    message: string,
    readonly topic?: CommandName,
  ) {
    super(message);
    this.name = "UsageError";
  }
}

type Options = NonNullable<ParseArgsConfig["options"]>;

const GLOBAL: Options = {
  "api-url": { type: "string" },
  "app-url": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};
const PROJECT: Options = { project: { type: "string", short: "p" } };

const OPTIONS: Record<CommandName, Options> = {
  run: {
    ...GLOBAL,
    ...PROJECT,
    test: { type: "string", short: "t", multiple: true },
    region: { type: "string" },
    env: { type: "string", short: "e" },
    "base-url": { type: "string" },
    timeout: { type: "string" },
    interval: { type: "string" },
    junit: { type: "string" },
    "no-summary": { type: "boolean" },
  },
  hunt: {
    ...GLOBAL,
    ...PROJECT,
    url: { type: "string" },
    agents: { type: "string" },
    context: { type: "string" },
    "new-project": { type: "boolean" },
    wait: { type: "boolean" },
    "take-available": { type: "boolean" },
    "no-wait": { type: "boolean" },
    "wait-timeout": { type: "string" },
    follow: { type: "boolean" },
    detach: { type: "boolean" },
    session: { type: "string" },
    stop: { type: "boolean" },
    bug: { type: "string" },
  },
  local: {
    ...GLOBAL,
    ...PROJECT,
    dir: { type: "string" },
    test: { type: "string", short: "t", multiple: true },
    "base-url": { type: "string" },
    headed: { type: "boolean" },
    "no-pull": { type: "boolean" },
  },
  pull: { ...GLOBAL, ...PROJECT, dir: { type: "string" } },
  projects: GLOBAL,
  tests: { ...GLOBAL, ...PROJECT },
  runs: { ...GLOBAL, ...PROJECT, limit: { type: "string" } },
  login: { "api-url": GLOBAL["api-url"]!, help: GLOBAL.help!, "no-browser": { type: "boolean" } },
  logout: { help: GLOBAL.help! },
  whoami: GLOBAL,
  mcp: { "api-url": GLOBAL["api-url"]!, help: GLOBAL.help! },
  doctor: { json: GLOBAL.json!, help: GLOBAL.help! },
  device: {
    "api-url": GLOBAL["api-url"]!,
    help: GLOBAL.help!,
    device: { type: "string", multiple: true },
    all: { type: "boolean" },
    "use-open": { type: "boolean" },
    "use-usb": { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    name: { type: "string" },
    account: { type: "string" },
    // A different mobile host folder (not in --help).
    host: { type: "string" },
  },
};

const isCommand = (value: string | undefined): value is CommandName => COMMANDS.includes(value as CommandName);

/** Project names as the API takes them: lowercase letters, digits and single hyphens. */
const PROJECT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** "30m", "90s", "1h" or a number of seconds. */
export function duration(value: string | undefined, fallbackSec: number, flag: string, topic: CommandName): number {
  if (value === undefined) return fallbackSec;
  const m = /^(\d+(?:\.\d+)?)([smh]?)$/.exec(value.trim());
  const n = m ? Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2]!]! : NaN;
  if (!(n > 0)) throw new UsageError(`${flag} must be a duration like 90s, 30m or 2h.`, topic);
  return n;
}

function httpUrlFlag(value: string, topic: CommandName): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError("--url must be an http(s) address, e.g. https://staging.example.com.", topic);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--url must be an http(s) address, e.g. https://staging.example.com.", topic);
  return value;
}

function huntCommand(values: Record<string, unknown>, positionals: string[], global: GlobalFlags, json: boolean, topic: CommandName): Command {
  if (positionals.length > 1) throw new UsageError(`Unexpected argument "${positionals[1]}".`, topic);
  const project = (values.project as string | undefined) ?? positionals[0];
  if (!project) throw new UsageError("Missing the project: pluswithai hunt <project> --url <site>.", topic);
  if (values.project !== undefined && positionals[0] !== undefined) throw new UsageError("Name the project once, either as the first argument or with --project.", topic);
  const policies = (["wait", "take-available", "no-wait"] as const).filter((f) => values[f] === true);
  if (policies.length > 1) throw new UsageError("Pass only one of --wait, --take-available and --no-wait.", topic);
  if (values.follow === true && values.detach === true) throw new UsageError("Pass either --follow or --detach, not both.", topic);
  const sessionId = values.session as string | undefined;
  const newProject = values["new-project"] === true;
  if (values.bug !== undefined) {
    if (sessionId === undefined) throw new UsageError("--bug needs --session <id>: the hunt that found it.", topic);
    const extra = ["url", "agents", "context", "new-project", "wait", "take-available", "no-wait", "wait-timeout", "follow", "detach", "stop"].find((f) => values[f] !== undefined);
    if (extra) throw new UsageError(`--bug takes only --session: drop --${extra}.`, topic);
    return { kind: "hunt-bug", global, project, sessionId, bugId: values.bug as string, json };
  }
  if (values.stop === true) {
    if (sessionId === undefined) throw new UsageError("--stop needs --session <id>: the hunt to stop.", topic);
    const extra = ["url", "agents", "context", "new-project", "wait", "take-available", "no-wait", "wait-timeout", "follow", "detach"].find((f) => values[f] !== undefined);
    if (extra) throw new UsageError(`--stop takes only --session: drop --${extra}.`, topic);
    return { kind: "hunt-stop", global, project, sessionId, json };
  }
  if (sessionId !== undefined) {
    const starting = ["url", "agents", "context", "new-project", "wait", "take-available", "no-wait", "wait-timeout", "detach"].filter((f) => values[f] !== undefined);
    if (starting.length) throw new UsageError(`--session follows a hunt that already started: drop --${starting[0]}.`, topic);
  } else if (values.url === undefined) {
    throw new UsageError("Missing --url <site> (the site to hunt).", topic);
  }
  if (newProject && !PROJECT_NAME.test(project)) {
    throw new UsageError("A new project's name takes lowercase letters, digits and single hyphens, e.g. checkout-smoke-1.", topic);
  }
  let agents: number | undefined;
  if (values.agents !== undefined) {
    agents = Number(values.agents);
    if (!Number.isInteger(agents) || agents < 1 || agents > 45) throw new UsageError("--agents must be a whole number from 1 to 45.", topic);
  }
  const pool = policies[0] === "take-available" ? "available" : policies[0] === "no-wait" ? "none" : "wait";
  return {
    kind: "hunt",
    global,
    project,
    sessionId,
    url: values.url === undefined ? undefined : httpUrlFlag(values.url as string, topic),
    agents,
    context: values.context as string | undefined,
    newProject,
    pool,
    waitTimeoutSec: duration(values["wait-timeout"] as string | undefined, 1800, "--wait-timeout", topic),
    follow: values.detach !== true,
    json,
  };
}

function seconds(value: string | undefined, fallback: number, flag: string, topic: CommandName): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${flag} must be a positive number of seconds.`, topic);
  return n;
}

/** --interval: not faster than once a second, so the API is never polled in a tight loop. */
function interval(value: string | undefined, topic: CommandName): number {
  const n = seconds(value, 5, "--interval", topic);
  if (n < 1) throw new UsageError("--interval must be at least 1 second.", topic);
  return n;
}

export function parseCommand(argv: string[]): Command {
  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h") return { kind: "help" };
  if (first === "--version" || first === "-v") return { kind: "version" };
  if (first === "help") {
    if (rest[0] === undefined) return { kind: "help" };
    if (!isCommand(rest[0])) throw new UsageError(`Unknown command "${rest[0]}". Run pluswithai --help.`);
    return { kind: "help", topic: rest[0] };
  }
  if (!isCommand(first)) throw new UsageError(`Unknown command "${first}". Run pluswithai --help.`);
  const topic = first;

  if (rest.some((a) => a === "--api-key" || a.startsWith("--api-key="))) {
    throw new UsageError("There is no --api-key flag: set PLUSWITHAI_API_KEY in the environment instead.", topic);
  }

  let values: Record<string, string | boolean | Array<string | boolean> | undefined>;
  let positionals: string[];
  try {
    // Positionals: hunt's project (pluswithai hunt <project> --url …), device's action (pluswithai device connect).
    ({ values, positionals } = parseArgs({ args: rest, options: OPTIONS[topic], strict: true, allowPositionals: topic === "hunt" || topic === "device" }));
  } catch (e) {
    throw new UsageError((e as Error).message, topic);
  }
  if (values.help) return { kind: "help", topic };

  const global: GlobalFlags = {};
  if (typeof values["api-url"] === "string") global.apiUrl = values["api-url"];
  if (typeof values["app-url"] === "string") global.appUrl = values["app-url"];
  const json = values.json === true;
  const project = typeof values.project === "string" ? values.project : undefined;
  const needProject = () => {
    if (!project) throw new UsageError("Missing --project <name>.", topic);
    return project;
  };

  switch (topic) {
    case "hunt":
      return huntCommand(values, positionals, global, json, topic);
    case "run":
      if (values.env !== undefined && values["base-url"] !== undefined) {
        throw new UsageError("Pass either --env or --base-url, not both.", topic);
      }
      return {
        kind: "run",
        global,
        project: needProject(),
        tests: (values.test as string[] | undefined) ?? [],
        region: values.region as string | undefined,
        environment: values.env as string | undefined,
        baseUrl: values["base-url"] as string | undefined,
        timeoutSec: seconds(values.timeout as string | undefined, 1800, "--timeout", topic),
        intervalSec: interval(values.interval as string | undefined, topic),
        junit: values.junit as string | undefined,
        json,
        summary: values["no-summary"] !== true,
      };
    case "local":
      return {
        kind: "local",
        global,
        project: needProject(),
        dir: values.dir as string | undefined,
        tests: (values.test as string[] | undefined) ?? [],
        baseUrl: values["base-url"] as string | undefined,
        headed: values.headed === true,
        pull: values["no-pull"] !== true,
      };
    case "pull":
      return { kind: "pull", global, project: needProject(), dir: values.dir as string | undefined, json };
    case "projects":
      return { kind: "projects", global, json };
    case "tests":
      return { kind: "tests", global, project: needProject(), json };
    case "runs": {
      const raw = values.limit as string | undefined;
      const limit = raw === undefined ? 10 : Number(raw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new UsageError("--limit must be a whole number from 1 to 100.", topic);
      }
      return { kind: "runs", global, project: needProject(), limit, json };
    }
    case "login":
      return { kind: "login", global, browser: values["no-browser"] !== true };
    case "logout":
      return { kind: "logout" };
    case "whoami":
      return { kind: "whoami", global, json };
    case "mcp":
      return { kind: "mcp", global };
    case "doctor":
      return { kind: "doctor", global, json };
    case "device": {
      if (positionals.length > 1) throw new UsageError(`Unexpected argument "${positionals[1]}".`, topic);
      if (positionals[0] === undefined) {
        const extras = ["device", "all", "use-open", "use-usb", "yes", "name", "account", "host"].filter((f) => values[f] !== undefined);
        if (extras.length) throw new UsageError(`--${extras[0]} goes with "pluswithai device connect".`, topic);
        return { kind: "device", global, action: null, devices: [], all: false, useOpen: false, useUsb: false, yes: false, name: undefined, account: undefined, hostDir: undefined };
      }
      if (positionals[0] !== "connect") throw new UsageError(`Unknown "pluswithai device ${positionals[0]}". Try "pluswithai device connect".`, topic);
      const devices = (values.device as string[] | undefined) ?? [];
      if (devices.length && values.all === true) throw new UsageError("Use --device or --all, not both.", topic);
      const name = values.name as string | undefined;
      if (name !== undefined && !name.trim()) throw new UsageError("--name needs a name.", topic);
      const account = values.account as string | undefined;
      if (account !== undefined && !/^[A-Za-z0-9._:-]{1,200}$/.test(account)) throw new UsageError("--account takes an account id.", topic);
      return {
        kind: "device",
        global,
        action: "connect",
        devices,
        all: values.all === true,
        useOpen: values["use-open"] === true,
        useUsb: values["use-usb"] === true,
        yes: values.yes === true,
        name,
        account,
        hostDir: values.host as string | undefined,
      };
    }
  }
}

const GLOBAL_HELP = `Global options:
  --api-url <url>   API base URL (env PLUSWITHAI_API_URL, default https://api.pluswithai.com)
  --app-url <url>   App URL for links (env PLUSWITHAI_APP_URL, default https://pluswithai.com)
  --json            Machine-readable output
  -h, --help        Show help`;

const HELP: Record<CommandName, string> = {
  run: `Usage: pluswithai run --project <name> [options]

Start runs, wait for them and exit with their verdict.

Options:
  -p, --project <name>   Project to run (required)
  -t, --test <file>      Test file to run; repeat for several (default: every test file)
  --region <id>          Run region (default: the project's)
  -e, --env <name>       Environment from the project's Settings, e.g. staging (default: production)
  --base-url <url>       Preview deploy to test, e.g. a pull request's Vercel URL (its host must
                         match a preview host declared in the project's Settings)
  --timeout <seconds>    Give up waiting after this long (default 1800)
  --interval <seconds>   Time between status checks (default 5)
  --junit <path>         Also write a JUnit XML report
  --no-summary           Do not write the GitHub step summary

${GLOBAL_HELP}

Exit codes:
  0  every run passed        1  a run failed
  2  usage or configuration  3  Pluswithai or network error
  4  timed out waiting`,
  hunt: `Usage: pluswithai hunt <project> --url <site> [options]

Start a bug hunt: a team of agents explores the site, each in its own
browser, and reports the bugs it finds with a video of each. Follows the hunt
until it ends and prints every bug and the final summary.

Options:
  --url <site>           The site to hunt (required unless --session)
  --agents <n>           How many agents (default: your plan's default size)
  --context <text>       What the agents should know about the app
  --new-project          Create <project> first
  --wait                 Wait for free agents when the account's pool is busy (default)
  --take-available       Start at once with the agents that are free
  --no-wait              Stop with exit code 2 when the pool is busy
  --wait-timeout <time>  Give up waiting after this long, e.g. 30m (default 30m)
  --follow               Follow the hunt until it ends (default)
  --detach               Start it and exit; follow later with --session
  --session <id>         Follow a hunt that already started
  --stop                 Stop the hunt --session names: its lead and every agent;
                         waits up to 2 minutes for their current steps to end
  --bug <id|n>           Print one bug of the hunt --session names in full:
                         steps, expected, actual and video. n is the bug's
                         number (#3 in the hunt's view: the third it found)
  -p, --project <name>   The project, instead of the first argument

Ctrl+C stops following; the hunt keeps running.

${GLOBAL_HELP}

Exit codes:
  0  the hunt finished, was stopped, or detached
  1  the hunt ended in error, or no credits
  2  usage, or the pool was busy (--no-wait)
  3  Pluswithai or network error       4  gave up waiting for free agents
                                          (--stop: the agents are still stopping)`,
  local: `Usage: pluswithai local --project <name> [options]

Run a project's tests on this machine: pull its files, install Playwright the
first time, run "npx playwright test". Needs Node.js 20.9+.

Options:
  -p, --project <name>   Project (required)
  --dir <path>           Where the project's files go (default pluswithai/<project>)
  -t, --test <file>      Test file to run; repeat for several (default: every test)
  --base-url <url>       Test another address, e.g. http://localhost:3000
                         (sets PLUSWITHAI_BASE_URL, which the config reads)
  --headed               Show the browser
  --no-pull              Run what is already in --dir

Secrets the project's Settings hold (HTTP auth, extra headers) are not
downloaded: set PLUSWITHAI_HTTP_USERNAME, PLUSWITHAI_HTTP_PASSWORD and
PLUSWITHAI_EXTRA_HEADERS (a JSON object) when the site needs them.

${GLOBAL_HELP}

Exit codes:
  0  Playwright passed   1  a test failed
  2  usage, configuration or local setup (npm, npx)   3  Pluswithai or network error`,
  pull: `Usage: pluswithai pull --project <name> [--dir <path>] [--json]

Download a project's files (tests, Playwright config, fixtures) to run them
yourself: "npm install && npx playwright install chromium && npx playwright test".
Files the project no longer has are removed from the folder.

Options:
  -p, --project <name>   Project (required)
  --dir <path>           Destination (default pluswithai/<project>)

${GLOBAL_HELP}`,
  projects: `Usage: pluswithai projects [--json]

List the projects of the account.

${GLOBAL_HELP}`,
  tests: `Usage: pluswithai tests --project <name> [--json]

List a project's test files.

${GLOBAL_HELP}`,
  runs: `Usage: pluswithai runs --project <name> [--limit <n>] [--json]

Show a project's recent runs.

Options:
  -p, --project <name>   Project (required)
  --limit <n>            How many (1–100, default 10)

${GLOBAL_HELP}`,
  mcp: `Usage: pluswithai mcp [--api-url <url>]

Run a local MCP server over stdio that relays to Pluswithai's MCP endpoint,
for agents that only start local servers. Configure your client with:

  { "command": "npx", "args": ["-y", "@pluswithai/cli", "mcp"],
    "env": { "PLUSWITHAI_API_KEY": "pwai_…" } }

Use a key with Agent access to get every tool. Logs go to stderr.

Options:
  --api-url <url>   API base URL (env PLUSWITHAI_API_URL)
  -h, --help        Show help`,
  login: `Usage: pluswithai login [--no-browser] [--api-url <url>]

Log in with your browser, so commands run as you without an API key. Opens
the app, where you approve "Pluswithai CLI"; the CLI waits up to 5 minutes.
The login is saved, readable by you only, in
$XDG_CONFIG_HOME/pluswithai/credentials.json (default ~/.config/pluswithai;
%APPDATA%\\pluswithai on Windows) and refreshes itself.

PLUSWITHAI_API_KEY, when set, always wins over the login (CI keeps using it).

Options:
  --no-browser      Only print the page to open (e.g. over SSH; the browser
                    must run on this machine, it returns to 127.0.0.1)
  --api-url <url>   API to log in to (env PLUSWITHAI_API_URL, default https://api.pluswithai.com)
  -h, --help        Show help

Exit codes:
  0  logged in   1  cancelled or refused in the browser
  3  Pluswithai or network error   4  timed out waiting for the browser`,
  logout: `Usage: pluswithai logout

Revoke the login "pluswithai login" saved on this machine on the server,
and delete it here. If the server cannot be reached the login is still
deleted here, and the CLI says where to end it in the app.
Does not touch PLUSWITHAI_API_KEY.

Options:
  -h, --help   Show help`,
  whoami: `Usage: pluswithai whoami [--json]

Show which account the CLI acts as (email and account id), and how it is
authenticated: PLUSWITHAI_API_KEY, or the login from "pluswithai login".

${GLOBAL_HELP}`,
  doctor: `Usage: pluswithai doctor [--json]

Check what this computer needs to share its devices with Pluswithai, and
print the command that installs anything missing. In a terminal you can pick
the missing tools and install them with Homebrew, winget or apt; nothing runs
before you confirm. One platform is enough:

  Android   adb, and an Android emulator (Android Studio) or a phone on USB
  iOS       Xcode's simulators (macOS)
  Both      maestro-runner, which drives the devices
  Optional  scrcpy (Android videos), ffmpeg (shorter bug videos)

16 GB of memory or more is recommended. Exits with 1 when neither platform
is ready, or when maestro-runner is missing ("pluswithai device connect"
offers to install it). "device connect" runs the same checks first.

Options:
  --json       Print the checks as JSON
  -h, --help   Show help`,
  device: `Usage: pluswithai device connect [options]

Share this computer's Android emulators and iOS simulators with your
Pluswithai account, so tests and bug hunts can run on them. Keep the
terminal open while they are in use; Ctrl+C stops sharing, ends the
sessions and recordings, and shuts down the devices it started.

The CLI checks this computer (see "pluswithai doctor"), lists the devices
and asks which to share. Android phones on USB are in the list, and only
shared if you pick them; emulators and simulators that are running now are
not offered unless you ask for them. Nothing on this computer listens to
the network: the CLI opens one outgoing connection to Pluswithai and every
request comes back through it.

Needs your login (an API key cannot share devices): at a terminal it signs
you in first when you are not.

Options:
  --device <id>    Share this device, no questions (repeatable; an id that is
                   not here prints the ones that are)
  --all            Share every emulator and simulator offered, no questions
  --use-open       Also offer emulators and simulators that are running now
  --use-usb        With --all, share the Android phones on USB too
  --name <name>    How this computer appears in the app (default: its name)
  --account <id>   Share with a team you belong to (its account id) instead
                   of your own account
  -y, --yes        Install maestro-runner without asking, if it is missing
  --api-url <url>  API base URL (env PLUSWITHAI_API_URL)
  -h, --help       Show help

Examples:
  pluswithai device connect
  pluswithai device connect --all --use-open
  pluswithai device connect --device Pixel_8_API_35 --yes

Exit codes:
  0  stopped with Ctrl+C   1  this computer is not ready, or the connection ended
  2  usage, or no device picked   3  refused by Pluswithai (login, access, CLI version)`,
};

export function helpText(topic?: CommandName): string {
  if (topic) return HELP[topic];
  return `Usage: pluswithai <command> [options]

Run Pluswithai tests from CI and the terminal.

Commands:
  run        Start runs in the cloud, wait for the results, exit non-zero on failure
  hunt       Start a bug hunt on a site and follow it as the bugs arrive
  local      Run a project's tests on this machine (e.g. against localhost)
  pull       Download a project's files to run them yourself
  projects   List your projects
  tests      List a project's test files
  runs       Show a project's recent runs
  login      Log in with your browser (no API key needed)
  logout     Delete the saved login
  whoami     Show the account and how the CLI is authenticated
  mcp        Serve Pluswithai's MCP tools over stdio (for AI agents)
  doctor     Check what this computer needs to share its devices
  device     Share this computer's emulators and simulators (device connect)

Authentication:
  On your machine: pluswithai login (opens the browser). Any command run at
  a terminal signs you in first when you are not, or when the login expired.
  In CI and scripts: set PLUSWITHAI_API_KEY to a key from the app's API keys
  page. When set, the key always wins over a login.

Run "pluswithai <command> --help" for a command's options.`;
}
