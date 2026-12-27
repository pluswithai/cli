# Security

`@pluswithai/cli` handles your Pluswithai API key, so we take reports seriously.

- **Report a vulnerability** through GitHub's
  [private vulnerability reporting](https://github.com/pluswithai/cli/security/advisories/new).
  Please don't open a public issue for it.
- We aim to answer within 3 business days.

## What the CLI does with your key

- It reads the key only from the `PLUSWITHAI_API_KEY` environment variable.
  There is no flag for it, because flags end up in shell history.
- It sends the key only in the `Authorization` header, and only to the API URL
  (`https://api.pluswithai.com` unless you set `--api-url` or
  `PLUSWITHAI_API_URL`).
- It never prints the key, never writes it to disk, and removes it from every
  error message.
- It has two runtime dependencies, [`ws`](https://www.npmjs.com/package/ws)
  and [`yaml`](https://www.npmjs.com/package/yaml), plus
  [`sharp`](https://www.npmjs.com/package/sharp) as an optional one used only
  by `device connect`.
- Those dependencies are pinned to exact versions and locked with
  `npm-shrinkwrap.json`, so you install exactly the versions each release was
  tested with. None of them runs a script when installed.
- A few commands can fetch tools they need: `device connect` can download
  maestro-runner (a pinned version, checked against a SHA-256 checksum in the
  CLI), `doctor` can install adb, scrcpy and ffmpeg with your computer's
  package manager after you confirm, and `local` installs Playwright with npm.
  Everything else it runs is in this repository.
- `device connect` installs an iOS simulator build, which runs as native code
  on your Mac, only after you approve it in the terminal. Approved builds are
  remembered by their SHA-256 in `~/.pluswithai/approved-builds.json`, a file
  only you can read. Without a terminal to ask in, and even with `--yes`, iOS
  builds are refused.
- In a terminal, once a day at most, the CLI asks the npm registry for its
  latest version number. The request carries nothing about you or your account.
  `NO_UPDATE_NOTIFIER=1` turns it off.
- After `pluswithai login`, the login is saved in a file only you can read,
  and refreshed on its own. `pluswithai logout` revokes it.

Each npm release is built by this repository's
[publish workflow](.github/workflows/publish.yml) with
[provenance](https://docs.npmjs.com/generating-provenance-statements), so you can
check which commit produced the version you installed.
