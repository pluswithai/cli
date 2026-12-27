# Changelog

## 0.8.0

- **Android phones on USB** are in the list `device connect` asks you to pick
  from, with their model and Android version. Nothing shares one for you:
  `--all` leaves them out unless you add `--use-usb`.
- A bug hunt on a phone starts a single agent, because a real phone cannot be
  copied.
- `device connect` says when a shared phone is unplugged or its screen is
  locked, and when it can be used again.
- Steps that turn on airplane mode are refused on a real phone, so a test you
  stop halfway does not leave it without calls.
- A large app reaches your computer on a slow connection: the connection stays
  open while it arrives, and other requests no longer wait behind it.
- You pick the devices with the arrow keys and Space.
- **`pluswithai doctor`** accepts a phone on USB: an Android emulator is not
  needed to share one.
- The CLI says when a newer version is available. In a terminal, it asks npm
  once a day; `NO_UPDATE_NOTIFIER=1` turns it off.
- The page the browser shows at the end of `pluswithai login` has a new look.

## 0.7.0

- **`pluswithai device connect`**: share your Android emulators and iOS
  simulators so tests and bug hunts run on them. See
  [Use your own devices](README.md#use-your-own-devices).
- **`pluswithai doctor`**: checks what your computer needs to share devices
  and, in a terminal, installs the missing tools you pick (adb, scrcpy,
  ffmpeg) with Homebrew, winget or apt.
- Commands sign you in with the browser when you are not logged in yet.
- A new look in the terminal; piped or in CI the output stays plain text.
- Security improvements.
- Requires Node.js 20.9 or later.

## 0.6.0

- **`pluswithai login`**, **`logout`** and **`whoami`**: sign in with the
  browser, no API key needed on your own computer.
- Tables and a spinner in the terminal.

## 0.5.0

- **`pluswithai hunt`**: send a team of agents to hunt bugs on your site and
  follow them live.

## 0.4.0

- **`pluswithai local`** and **`pluswithai pull`**: run a project's tests on
  your machine.

## 0.3.0

- Environments, preview deploys and the GitHub Action.

## 0.2.1

- Published with npm provenance. No changes to the commands.

## 0.2.0

- First release: `pluswithai run`, `projects`, `tests`, `runs`, `whoami` and
  `mcp`.
