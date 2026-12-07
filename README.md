# @pluswithai/cli

Run your [Pluswithai](https://pluswithai.com) tests from CI and the terminal, and
send a team of agents to hunt bugs on your site.

![pluswithai hunt following a real bug hunt on Gitea's issues: the areas each agent started and finished, and each verified bug as it arrived](https://raw.githubusercontent.com/pluswithai/cli/main/docs/hunt-live.png)

- `run` starts your tests, waits for them and exits non-zero when one fails.
- `hunt` starts a bug hunt and follows it live; every bug it lists was reproduced, with a video.
- No runtime dependencies. Node 18.3 or later.
- Readable CI logs, a GitHub step summary, failure annotations and JUnit XML.
- On your machine, `pluswithai login` signs in with the browser. In CI, an API key from the environment, never printed.

## Quick start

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

## Log in on your machine

No key needed on your own computer: log in with the browser.

```sh
npx @pluswithai/cli login
```

The CLI opens the app, where you approve **Pluswithai CLI**, and waits up to
5 minutes. Over SSH, or with no browser, use `--no-browser` and open the page
it prints in a browser on the same machine (the page returns to
`127.0.0.1`). The login refreshes itself and is saved, readable by you only, in
`$XDG_CONFIG_HOME/pluswithai/credentials.json` (default
`~/.config/pluswithai/`; `%APPDATA%\pluswithai\` on Windows).

```sh
pluswithai whoami    # which account, and whether a key or the login is used
pluswithai logout    # revoke the login on the server, delete it here
```

`PLUSWITHAI_API_KEY`, when set, always wins over the login, so CI and scripts
behave the same on every machine. To end a login at once on every device,
disconnect **Pluswithai CLI** under **Integrations** in the app.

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

Inside GitHub Actions, the CLI also:

- writes a table of the results to the job's summary page (turn it off with `--no-summary`);
- adds an error annotation for every failed test.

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

Every command takes `--help`, and every command except `login`, `logout` and `mcp` takes `--json`.

In a terminal, tables have a bold header, coloured run statuses and relative
dates ("2 weeks ago"), hide columns that are empty in every row, and cut long
URLs to fit; a spinner on stderr shows while the API answers. Piped, in CI,
with `NO_COLOR` or with `--json`, the output is the plain text scripts read
(ISO dates, every column, no colour). `FORCE_COLOR=1` colours piped output.
`whoami --json` includes `credentialsFile`: where the login is saved (`null`
with an API key).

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
the site needs them. Needs Node.js 18+.

## Bug hunts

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
| `PLUSWITHAI_API_URL` | Default `https://api.pluswithai.com` (or `--api-url`) |
| `PLUSWITHAI_APP_URL` | Default `https://pluswithai.com`, used for links (or `--app-url`) |

## Exit codes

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
npm test        # builds, runs unit + end-to-end tests, enforces 100% coverage
```

The design is documented in [SPEC.md](SPEC.md).

## License

MIT
