# `@pluswithai/cli` — specification

Status: v0.2 implemented (2026-10-06; v0.1 on 2026-10-05). Source: https://github.com/pluswithai/cli.

The CLI is a thin, dependency-free client of the public Pluswithai REST API
(https://pluswithai.com/docs/integrations-and-api). It turns "start runs, wait, decide" into one
command with output that reads well in a CI log, and it carries the stdio
bridge to Pluswithai's MCP server (`pluswithai mcp`).

## 1. Decisions

| Decision | Choice | Why |
|---|---|---|
| Language | **TypeScript → plain ESM JavaScript** | npm runs JavaScript; `npx @pluswithai/cli` works anywhere Node is, which is every CI image and every machine that runs Claude Code / Cursor. Same language as the backend: shared shapes, one toolchain. Go would need a binary per OS/arch shipped through `optionalDependencies` (the esbuild pattern) for no gain at this size. |
| Runtime deps | **None** | The CLI handles an API key; every dependency is supply-chain surface. Node ≥ 18 has `fetch`, `node:util` `parseArgs`, `AbortSignal.timeout`. |
| Node | **≥ 18.3** | First release with both global `fetch` and `node:util` `parseArgs` (verified on 18.20). |
| API key | **Only from `PLUSWITHAI_API_KEY`** | A `--api-key` flag leaks into shell history and `ps`. Never printed; redacted from every error message. |
| Browser login | **`pluswithai login`: the backend's OAuth 2.1 server** (the one MCP clients use) | Public client, PKCE S256, loopback redirect on a random port (RFC 8252), state + `iss` checked. Saved 0600 in `$XDG_CONFIG_HOME/pluswithai/credentials.json`. Used only when `PLUSWITHAI_API_KEY` is not set: the key always wins. |
| Tests | Vitest, **100 % lines/branches/functions/statements**, enforced in config | Every I/O edge (fetch, env, clock, stdout, files) is injected, so everything is testable without a network. |

## 2. Commands

```
pluswithai run      --project <name> [--test <file>]... [--region <id>]
                    [--timeout <s>] [--interval <s>] [--junit <path>] [--json] [--no-summary]
pluswithai local    --project <name> [--dir <path>] [--test <file>]... [--base-url <url>]
                    [--headed] [--no-pull]
pluswithai pull     --project <name> [--dir <path>] [--json]
pluswithai projects [--json]
pluswithai tests    --project <name> [--json]
pluswithai runs     --project <name> [--limit <n>] [--json]
pluswithai login    [--no-browser] [--api-url <url>]
pluswithai logout
pluswithai whoami   [--json]
pluswithai mcp      [--api-url <url>]
pluswithai --help | -h        pluswithai <command> --help
pluswithai --version | -v
```

Global options: `--api-url <url>` (env `PLUSWITHAI_API_URL`, default
`https://api.pluswithai.com`), `--app-url <url>` (env `PLUSWITHAI_APP_URL`,
default `https://pluswithai.com`). Flags beat env; env beats defaults.

### 2.1 `run`

1. Tests = every `--test`, or every file from `GET /projects/:p/test-files`.
   No tests → exit 2.
2. `POST /projects/:p/run-tests` `{ tests, region? }` → one run per file
   (`results[].id`). On **429** wait `retryAfterSeconds` (default 10, cap 60)
   and retry, at most 3 times.
3. Poll every pending run with `GET /projects/:p/runs/:id` every `--interval`
   seconds (default 5) until its status is `passed`, `failed` or `error`.
   Up to 3 consecutive transient poll errors (network, 5xx, 429) per round
   are tolerated; a 4th fails the command (exit 3).
4. Deadline `--timeout` seconds (default 1800), counted from when the runs
   start — waiting out a 429 does not eat into it. Hit it → exit 4, listing
   what was still running.
5. Progress lines on **stderr** as each run finishes:
   `✓ tests/cart.spec.ts  passed  12.3s` / `✗ … failed …` / `! … error …`.
6. Summary on **stdout**: counts, a table, and the app link. `--json` prints
   one JSON document instead (`{ project, passed, results: [...] , exitCode }`).
7. In GitHub Actions:
   - `GITHUB_STEP_SUMMARY` set and no `--no-summary` → append a Markdown table.
   - `GITHUB_ACTIONS=true` → one `::error title=…::…` annotation per failed run.
8. `--junit <path>` writes JUnit XML (one `<testcase>` per file; failures and
   errors carry the first lines of stderr/stdout).

### 2.1.1 `local` and `pull`: a local run

`run` runs in Pluswithai's cloud; `local` runs on this machine, e.g. against
`localhost` before a deploy.

1. `pull`: `GET /projects/:p/export` (402 with a hint if the plan cannot download) →
   the files HEAD tracks, already portable. Each is written under `--dir`
   (default `pluswithai/<project>`); a path that is absolute, has `..`, a
   backslash or a NUL is skipped and reported. `.pluswithai/pulled.json`
   lists what was written, so the next pull removes files the project dropped.
2. `local`: `pull` (unless `--no-pull`, which needs a project already in
   `--dir`), then, when `--dir/node_modules` is missing, `npm install` and
   `npx playwright install chromium`, then `npx playwright test [files]
   [--headed]` in `--dir` with this terminal's stdio. `--base-url` sets
   `PLUSWITHAI_BASE_URL`, which the portable config reads before the
   project's URL.
3. Exit: 0 when Playwright passes, 1 when it fails, 2 when npm/npx cannot
   start or an install step fails, 3 for API errors.
4. Secrets stay on Pluswithai: the site's HTTP auth and extra headers come
   from `PLUSWITHAI_HTTP_USERNAME`, `PLUSWITHAI_HTTP_PASSWORD` and
   `PLUSWITHAI_EXTRA_HEADERS`, as the exported config already reads them.

### 2.2 Read commands

`projects`, `tests`, `runs`, `whoami` print a small table / list (or JSON with
`--json`). `runs --limit` defaults to 10, range 1–100. `whoami` also says how
the CLI is authenticated (`"auth": "api-key" | "login"` in JSON), and
`--json` adds `credentialsFile` (the saved login's path, `null` with a key);
the text never prints paths. In a terminal (stdout a TTY, not CI, no
`NO_COLOR`, no `--json`) tables are laid out for people: bold header, dim
relative dates, statuses coloured (passed green, failed/error red,
running/queued yellow), URLs without their scheme, columns empty in every
row hidden, cuttable columns shortened with "…" to the width. Anywhere else
the plain text stays byte for byte as before. Colour: never with `NO_COLOR`,
forced by `FORCE_COLOR`, else only on a terminal (src/terminal.ts, shared
with `hunt`). A spinner on stderr (a TTY, not CI, not `--json`) covers the
wait of projects, tests, runs, whoami, pull and the start of run.

### 2.4 `login` and `logout`

1. `GET <api>/.well-known/oauth-authorization-server` (RFC 8414); S256 required.
2. Reuse the client id saved by an earlier login to the same API when
   `/oauth/authorize` still accepts it (checked without following the
   redirect); otherwise register a public client (RFC 7591, `token_endpoint_auth_method: none`)
   named "Pluswithai CLI" with `http://127.0.0.1/callback` (any port, RFC 8252
   §7.3) and the exact port, for servers that match exactly.
3. Listen once on `127.0.0.1:<random port>/callback`; open the browser
   (`$BROWSER`, `open`, `start`, `xdg-open`; `--no-browser` only prints the URL);
   wait up to 5 minutes (exit 4 after).
4. Check `state` and, when present, `iss` (RFC 9207); `access_denied` → exit 1.
5. Exchange the code with the PKCE verifier; `GET /me` names the account; save
   `{ apiUrl, clientId, accessToken, refreshToken, expiresAt, scope,
   tokenEndpoint, revocationEndpoint, account }` 0600 (folder 0700), written
   aside and renamed.
6. Every other command, when `PLUSWITHAI_API_KEY` is **not** set, uses the
   login: its API unless another is asked for (exit 2: log in to that one).
   The token is refreshed 60 s before expiry, or once after a 401; refreshes
   never overlap, and the file is re-read first (another process may have
   rotated the refresh token). A failed refresh → "Run pluswithai login again".
7. `logout` revokes (RFC 7009) when the metadata lists a
   `revocation_endpoint`, then deletes the file. If revoking fails (offline),
   the file is still deleted and a warning says to disconnect "Pluswithai CLI"
   under Integrations; a server without the endpoint gets the same pointer.
8. With a login, a 401 always reads "Your login has expired or was revoked"
   plus "Run pluswithai login again", never the server's API-key wording.

## 3. Exit codes

| Code | Meaning |
|---|---|
| 0 | Success; for `run`, every run passed |
| 1 | At least one run **failed** (your test or your app) |
| 2 | Usage or configuration error (bad flag, missing key, no tests) |
| 3 | Pluswithai or network error, or a run ended in `error` (our pipeline) |
| 4 | `run` timed out waiting for results |

`failed` beats `error` beats timeout when several apply: the most actionable
answer for the developer wins.

## 4. Errors and secrets

- HTTP errors surface the API's `{ error }` message with the status:
  `401 Invalid or revoked API key`.
- 401 adds a hint: "Check PLUSWITHAI_API_KEY (create one under Integrations →
  API keys)". 403 on `run` adds "This key needs the CI (read + run) access".
- The key value is replaced by `pwai_…` in any message before printing; login
  tokens likewise (`pwao_…`, `pwar_…`).
- A key not starting with `pwai_` is a configuration error (exit 2), caught
  before any request.

## 5. Layout

```
src/
  args.ts      argv → command (pure)
  config.ts    flags + env → config (pure)
  client.ts    REST client over an injected fetch and a bearer source
  credentials.ts  where the login is saved, and reading/writing it
  oauth.ts     OAuth client: discovery, registration, PKCE, tokens, revocation
  session.ts   the saved login as a bearer source (refresh + save)
  login.ts     login / logout flows
  loopback.ts  the 127.0.0.1 listener and opening the browser
  run.ts       start → poll → results (injected clock/sleep)
  report.ts    text, Markdown, JUnit, JSON renderers (pure)
  main.ts      wires everything; returns the exit code
  bin.ts       process entry: main(process…) then process.exit
  version.ts   VERSION (a test keeps it equal to package.json)
```

## 5.1 Integration test

`test/e2e.test.ts` builds nothing itself: it runs `dist/bin.js` (after
`npm run build`) as a real child process against a local HTTP server that
mimics the API, and asserts output and exit codes. It is excluded from unit
coverage (separate process) but runs in `npm test`.

### 2.3 `mcp` (v0.2)

A stdio MCP server that relays each JSON-RPC line to `<api-url>/mcp` with the
key (https://pluswithai.com/docs/ai-agents-mcp). Tools live on the server, so the
CLI never goes stale. Requests run concurrently; responses are written one
per line as they arrive; a 202 (notification) writes nothing. The negotiated
`MCP-Protocol-Version` from `initialize` is sent on every later request.
HTTP or network failures become JSON-RPC errors (code -32001) for each id in
the message; failed notifications are only logged. stdout is the protocol,
logs go to stderr. Exits 0 when stdin closes and every answer is written.

## 6. Releases

- Tag `vX.Y.Z` on `main` → `.github/workflows/publish.yml` runs typecheck,
  the full suite (100% coverage gate) and the build, then
  `npm publish --provenance --access public` through npm Trusted Publishing
  (OIDC): no npm token is stored anywhere, and npm shows which commit of
  this repository built each version.
- `VERSION` in `src/version.ts` must equal `package.json` (a test checks it).

## 7. Later

- A GitHub Action (`action.yml` in this repo) that runs `npx @pluswithai/cli run`.
