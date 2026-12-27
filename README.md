[![Pluswithai CLI — Run tests. Hunt bugs with AI.](https://raw.githubusercontent.com/pluswithai/cli/main/docs/cli-banner.png)](https://pluswithai.com)

Run Playwright tests locally or in CI. Send AI agents to explore your site and follow the hunt live. Each reported bug comes with a video of the reproduction. Share your own Android emulators and iOS simulators so tests and hunts run on them.

[Quick start](#quick-start) · [Commands](#commands) · [Bug hunts](#bug-hunts) · [Your own devices](#use-your-own-devices) · [GitHub Actions](#github-actions) · [MCP](#ai-agents-mcp) · [Reference](#reference)

## Quick start

Node.js 20.9 or later. Two runtime dependencies (`ws`, `yaml`), plus `sharp` as an optional one for `device connect`. Sign in with your browser and list your projects:

```sh
npm install -g @pluswithai/cli
pluswithai login
pluswithai projects
```

Replace `shop` with your project name:

```sh
pluswithai run --project shop
```

### Log in on your machine

No key needed on your own computer. `pluswithai login` opens the app, where
you approve **Pluswithai CLI**, and waits up to 5 minutes. With no browser, use `--no-browser` and open the page it prints in
a browser on the same machine. The login refreshes itself and is saved on
your computer, readable by you only.

```sh
pluswithai whoami    # which account, and whether a key or the login is used
pluswithai logout    # revoke the login on the server, delete it here
```

`PLUSWITHAI_API_KEY`, when set, always wins over the login, so CI and scripts
behave the same on every machine. To end a login at once on every device,
disconnect **Pluswithai CLI** under **Integrations** in the app.

### In CI

1. In the app, open **API keys** in the sidebar, choose **Create key**, then pick **CI / CLI**.
2. Export the key, then run your project's tests:

```sh
export PLUSWITHAI_API_KEY=pwai_…
npx @pluswithai/cli run --project shop
```

```
Started 2 runs in shop. Waiting for results…
✓ tests/home.spec.ts  passed  8.4s
✗ tests/checkout.spec.ts  failed  21.0s
Pluswithai · shop: 1 passed, 1 failed
  ✗ tests/checkout.spec.ts  failed  21.0s
Details: https://pluswithai.com/app?project=shop
```

## Commands

| Command | What it does |
|---|---|
| `pluswithai run --project <name>` | Start runs in the cloud, wait for them, exit with their verdict |
| `pluswithai hunt <project> --url <site>` | Start a bug hunt by a team of agents and follow it live |
| `pluswithai local --project <name>` | Run the project's tests on this machine, e.g. against `localhost` |
| `pluswithai pull --project <name>` | Download the project's files to run them yourself |
| `pluswithai projects` | List your projects |
| `pluswithai tests --project <name>` | List a project's test files |
| `pluswithai runs --project <name>` | Show recent runs (`--limit`, 1–100) |
| `pluswithai login` | Log in with the browser (`--no-browser` only prints the page) |
| `pluswithai logout` | Revoke the login on the server and delete it here |
| `pluswithai whoami` | Show the account, and whether the key or the login is used |
| `pluswithai mcp` | Serve Pluswithai's MCP tools over stdio, for AI agents |
| `pluswithai doctor` | Check what this computer needs to share its devices, and install what is missing |
| `pluswithai device connect` | Share this computer's emulators and simulators with Pluswithai |

Every command takes `--help`, and every command except `login`, `logout`, `mcp` and `device` takes `--json`.

In a terminal every command has one look. A short command starts with the
name in small block letters and prints under it, with coloured marks (✓ ✗ !)
and a spinner on stderr while it waits. The two commands you leave open,
`hunt` and `device connect`, start with the same name in bigger letters, keep a
status line at the bottom, and end with a summary box. Tables have a bold
header, coloured run statuses and relative
dates ("2 weeks ago"), hide columns that are empty in every row, and cut long
URLs to fit. Piped, in CI,
with `NO_COLOR` or with `--json`, the output is the plain text scripts read
(ISO dates, every column, no colour). `FORCE_COLOR=1` colours piped output.

## Bug hunts

![pluswithai hunt following a real bug hunt on Gitea's issues: the areas each agent started and finished, and each verified bug as it arrived](https://raw.githubusercontent.com/pluswithai/cli/main/docs/hunt-live.png)

`pluswithai hunt` starts a bug hunt: a team of agents explores the site, each
in its own browser, and lists every bug it verified (reproduced and confirmed
a defect), one line each with a signed video link (clickable in a terminal,
the URL in CI). In a terminal it follows the hunt live;
in CI (`CI=1`) or a pipe it prints plain lines; `--json` waits for the hunt
to end and prints its bugs as one JSON array (id, title, severity, videoUrl,
steps, expected, actual).

```bash
pluswithai hunt shop --url https://staging.example.com --agents 6
pluswithai hunt shop-run-7 --new-project --url https://staging.example.com --detach
pluswithai hunt shop --session s8kq2           # follow a hunt again
pluswithai hunt shop --session s8kq2 --bug 3      # bug #3 (or its id): steps, expected, actual
pluswithai hunt shop --stop --session s8kq2    # stop the lead and every agent
```

Each agent works in its own browser. The `watch` link opens a live view of
them, with nothing else on the page:

![The live view of a bug hunt: fifteen agents, each in its own browser, testing Gitea's issues](https://raw.githubusercontent.com/pluswithai/cli/main/docs/agents-live.gif)

When it ends, every bug is listed with its severity and a link to its video:

![The end of the same hunt: twelve verified bugs by severity, each with its video, and the summary](https://raw.githubusercontent.com/pluswithai/cli/main/docs/hunt-done.png)

When the account's agents are busy, `--wait` (the default) retries until
`--wait-timeout` (30m), `--take-available` starts with the free ones and
`--no-wait` exits 2. Ctrl+C stops following; the hunt keeps running. The
`watch` line is a public live view of the agents' browsers. The key needs
Agent (write + run) access. Exit codes: 0 finished, stopped or detached, 1 ended
in error or out of credits, 2 usage or busy pool (`--no-wait`), 3 Pluswithai or
network error, 4 gave up waiting for agents (or, with `--stop`, the agents
are still stopping).

## Use your own devices

`pluswithai device connect` shares this computer's Android emulators and iOS
simulators with your Pluswithai account, so tests, sessions and bug hunts can
run on them. Keep the terminal open while they are in use. Ctrl+C stops
sharing: the sessions and recordings end, and the devices the CLI started are
shut down.

A shared emulator or simulator is controlled remotely, like a person at the
screen: keep private data and copied secrets (the clipboard) off it, and only
install builds you trust (an iOS simulator build runs on your Mac). The first
time an iOS build arrives, the CLI asks you to approve it.

```sh
pluswithai doctor           # optional: see what is missing and pick what to install
pluswithai device connect   # checks, lists the devices, asks which to share
```

```
Which devices do you want to share?
   1. Pixel_8  Android emulator  [Pixel_8]
   2. iPhone 16  iOS simulator  [6A1F…]
Left out: 1 running (--use-open).
Numbers separated by commas, or "all": 1,2
Sharing Pixel_8, iPhone 16 as "Ana's MacBook Pro".
Connected. Your devices are ready for tests and hunts. Press Ctrl+C to stop sharing them.
12:00:01  agent1 · Pixel_8 · tap "Login"
12:00:04  agent1 · Pixel_8 · type •••
```

That is the plain text, as a pipe or CI gets it. A terminal shows the same
steps drawn: each one with a ✓ when it is done, the requests as they come
(the time is this computer's), what is under way now, a status line
(`● SHARING · 2 devices · 04:12 · Ctrl+C to stop`), and a summary when you stop.

### Requirements

One platform is enough:

| | Needs |
|---|---|
| Android | `adb`, and at least one virtual device (Android Studio → Device Manager) or an Android phone on USB |
| iOS | macOS with Xcode and at least one iPhone or iPad simulator |
| Both | [maestro-runner](https://github.com/devicelab-dev/maestro-runner), which drives the devices. If it is missing, `device connect` offers to download version 1.1.31 from its GitHub release into `~/.maestro-runner`, and checks the download against a SHA-256 checksum pinned in the CLI. `--yes` installs it without asking. |
| Optional | `scrcpy` (videos of Android bugs), `ffmpeg` (shorter bug videos) |

16 GB of memory or more is recommended; each device you run at once needs
its share of it. macOS and Linux are supported; on Windows, use WSL.

### Which devices are shared

The list has the emulators and simulators that are not running (one that is
open now may be in use by you) and the Android phones on USB. Pick with the
arrow keys and Space; nothing is picked at first.

A phone on USB is yours, so nothing shares it for you: pick it in the list, or
name it with `--device` or `--use-usb`. While it is shared, the terminal says
when it is unplugged or its screen is locked. To keep the screen on while it
charges, turn on **Stay awake** in the phone's Developer options.

A team hunt gives each agent its own copy of an emulator or simulator. A phone
on USB cannot be copied: a hunt on it runs with one agent.

| Option | Shares |
|---|---|
| (none) | The devices you pick from the list |
| `--device <id>` | Exactly these (repeatable), without asking |
| `--all` | Every emulator and simulator offered, without asking |
| `--use-open` | Also offer emulators and simulators that are running now |
| `--use-usb` | With `--all`: the Android phones on USB too |
| `--name <name>` | How this computer appears in the app (default: its name) |
| `--account <id>` | Share with a team you belong to instead of your own account |

```sh
pluswithai device connect --all --use-open --yes   # unattended: every emulator and simulator, and maestro-runner if missing
pluswithai device connect --device Pixel_8_API_35  # one device, no questions
```

### What runs on your computer

- Nothing listens to the network. The CLI starts a small host on `127.0.0.1`
  (a random port and two random keys), opens one outgoing WebSocket to
  Pluswithai, and relays Pluswithai's requests to the host. Your login never
  travels on that connection: each connection uses a one-time ticket.
- The host only drives the devices you picked, and only the app of the build
  it installed. Maestro steps are checked against a list of known commands
  (taps, typing, swipes, asserts, waits, launching the app…): anything else is
  refused, such as shell commands, scripts, `${…}` JavaScript, file uploads,
  subflows from files, the clipboard, or steps that start another app.
  On a real phone, airplane mode is refused too: it could stay without calls.
- maestro-runner gets only the paths of your Android and Xcode tools, never
  the host's keys or the rest of your environment.
- The agent sees and controls the whole screen of a shared device: with a
  phone on USB, close personal apps and notifications first.
- The terminal shows one line per request. Text typed into the app is shown as `•••`.
- A lost connection is opened again by itself, waiting a little longer each
  time (up to 30 s). It stops for good when the login is gone (run
  `pluswithai login`), when the account cannot use your own devices, when the
  CLI is too old, or when the same computer connects from another terminal.
- Builds, recordings and other files of a session live in
  `~/.pluswithai/mobile-host` and are deleted when the CLI stops.

`device connect` needs your login (it signs you in first at a terminal): an API key cannot share devices.
It exits with 0 after Ctrl+C, 1 when this computer is not ready or the
connection ended (another terminal took over, the host stopped), 2 when no
device was picked, and 3 when Pluswithai refused it (login, access, CLI version).
`sharp` is an optional dependency used only by `device connect`; in CI,
`npm install --omit=optional` leaves it out.

## GitHub Actions

Store the key as the repository secret `PLUSWITHAI_API_KEY` and use the action:

```yaml
name: Pluswithai tests
on: [push, workflow_dispatch]

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: pluswithai/cli@v0
        with:
          api-key: ${{ secrets.PLUSWITHAI_API_KEY }}
          project: shop
          environment: staging   # optional; default is production (the project URL)
```

To test every pull request's **preview deploy** (Vercel, Netlify, Cloudflare Pages)
and block the merge when a test fails:

```yaml
on: deployment_status
jobs:
  e2e:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: pluswithai/cli@v0
        with:
          api-key: ${{ secrets.PLUSWITHAI_API_KEY }}
          project: shop
          base-url: ${{ github.event.deployment_status.environment_url }}
```

The preview's host must match a preview host pattern declared in the project's
Settings, e.g. `myapp-*.vercel.app`. See
[Environments and PR checks](https://pluswithai.com/docs/environments-and-pr-checks).

Other inputs:

| Input | Default | |
|---|---|---|
| `tests` | every test file | Test files to run, one per line |
| `region` | the project's region | Where the browser runs |
| `timeout` | 1800 | Seconds to wait for results |
| `junit` | — | Also write a JUnit XML report to this path |
| `api-url` | `https://api.pluswithai.com` | The Pluswithai API URL |
| `version` | 0 | The CLI version to run; set it, e.g. `0.8.0`, to pin one |

Inside GitHub Actions, the CLI also:

- writes a table of the results to the job's summary page (turn it off with `--no-summary`);
- adds an error annotation for every failed test.

## Run tests on your machine

`pluswithai local` downloads the project's tests, installs Playwright the first
time and runs them here — useful against a local server before you deploy:

```bash
pluswithai local --project shop --base-url http://localhost:3000
pluswithai local --project shop -t tests/checkout.spec.ts --headed
```

The files go to `pluswithai/<project>` (`--dir` to change it): plain Playwright
plus the project's config and fixture, so `npx playwright test` works there on
its own too (`pluswithai pull` only downloads). The site's HTTP auth and extra
headers stay on Pluswithai: set `PLUSWITHAI_HTTP_USERNAME`,
`PLUSWITHAI_HTTP_PASSWORD` and `PLUSWITHAI_EXTRA_HEADERS` (a JSON object) when
the site needs them.

## AI agents (MCP)

Pluswithai is also an MCP server. With it, an agent like Claude Code, Cursor or Codex can run your tests, read the failures, push new tests and schedule them.

Clients that support remote MCP servers connect straight to `https://api.pluswithai.com/mcp`. Claude.ai and ChatGPT sign in with OAuth, so you don't copy a key. Clients that only start local servers can use this CLI as a stdio bridge:

```json
{
  "mcpServers": {
    "pluswithai": {
      "command": "npx",
      "args": ["-y", "@pluswithai/cli", "mcp"],
      "env": { "PLUSWITHAI_API_KEY": "pwai_…" }
    }
  }
}
```

Use a key with **Agent** access to get every tool. Logs go to stderr; stdout carries only the protocol.

## Reference

### `run` options

| Option | Default | |
|---|---|---|
| `-p, --project <name>` | — | Required |
| `-t, --test <file>` | every test file | Repeat it to run several files |
| `--region <id>` | the project's region | Where the browser runs |
| `-e, --env <name>` | production | An environment from the project's Settings, e.g. `staging` |
| `--base-url <url>` | — | A preview deploy to test; its host must match a declared preview host |
| `--timeout <seconds>` | 1800 | Stop waiting after this long, counted from when the runs start |
| `--interval <seconds>` | 5 | Time between status checks |
| `--junit <path>` | — | Also write a JUnit XML report |
| `--no-summary` | — | Skip the GitHub step summary |

### Environment

| Variable | |
|---|---|
| `PLUSWITHAI_API_KEY` | Required in CI; on your machine `pluswithai login` can replace it. When set, it wins over the login. There is no `--api-key` flag, because flags end up in your shell history. |
| `PLUSWITHAI_API_URL` | Default `https://api.pluswithai.com` (or `--api-url`). Must be https; http only for `localhost` |
| `PLUSWITHAI_APP_URL` | Default `https://pluswithai.com`, used for links (or `--app-url`) |
| `NO_UPDATE_NOTIFIER` | Set to `1` to stop the notice about a newer version. It only appears in a terminal, never in CI or with `--json`, and asks npm once a day at most |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Every run passed |
| 1 | A run failed: your test or your app |
| 2 | Usage or configuration error |
| 3 | Pluswithai or network error, or a run ended in `error` |
| 4 | Timed out waiting for results |

If several apply, the CLI reports the first one in this order: a failed run, then an error, then the timeout.

## Development

```sh
npm install
npm run lint    # ESLint (typescript-eslint)
npm test        # builds, runs unit + end-to-end tests, enforces 100% coverage of src/
```

## License

MIT
