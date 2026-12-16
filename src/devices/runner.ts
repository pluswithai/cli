/**
 * maestro-runner (github.com/devicelab-dev/maestro-runner, Apache-2.0)
 * drives the emulators and simulators. When it is missing, `device
 * connect` installs one pinned release, checked against the SHA-256 below,
 * into ~/.maestro-runner, the place its own installer uses.
 */
import { join } from "node:path";

export const RUNNER_VERSION = "1.1.31";

/** SHA-256 of each release archive of RUNNER_VERSION. */
export const RUNNER_SHA256: Readonly<Record<string, string>> = {
  "darwin-arm64": "c6f4f5940bc0258c1bc2310df61ad6c01f487d67475e8f9cb4af68a493cf9a70",
  "darwin-amd64": "1265949205d0a2c6e99270c25345383cbb51918a9f200c3656698f1aa83ddc33",
  "linux-amd64": "a5c19b6eeea0b520a82d58a77a2d6355e4373871bdf7c2489decdbdb2dd08b0e",
  "linux-arm64": "0d86e54210d20506b15f297c7327aeafcc7c10560b6ada135eceb100eaa58ae2",
};

export interface RunnerInfo {
  path: string;
  version: string;
}

export interface RunnerIo {
  exec(command: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Downloads to a file; resolves with the file's SHA-256 (hex). */
  download(url: string, file: string, signal: AbortSignal): Promise<string>;
  makeDir(path: string): Promise<void>;
  removeDir(path: string): Promise<void>;
  copyDir(from: string, to: string): Promise<void>;
  fileExists(path: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
}

export class RunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerError";
  }
}

/** The release name for this computer, or null when there is none. */
export function runnerTarget(platform: string, arch: string): string | null {
  const os = platform === "darwin" || platform === "linux" ? platform : null;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  return os && cpu ? `${os}-${cpu}` : null;
}

export const runnerUrl = (target: string) =>
  `https://github.com/devicelab-dev/maestro-runner/releases/download/v${RUNNER_VERSION}/maestro-runner-${RUNNER_VERSION}-${target}.tar.gz`;

export const runnerHome = (home: string) => join(home, ".maestro-runner");
const binIn = (dir: string) => join(dir, "bin", "maestro-runner");

/** maestro-runner on this computer: MAESTRO_RUNNER_BIN, ~/.maestro-runner, or PATH. */
export async function findRunner(io: Pick<RunnerIo, "exec">, env: Record<string, string | undefined>, home: string, platform: string): Promise<RunnerInfo | null> {
  const candidates = [env.MAESTRO_RUNNER_BIN, binIn(runnerHome(home))].filter((p): p is string => !!p);
  if (platform !== "win32") {
    const which = await io.exec("which", ["maestro-runner"]);
    const found = which.code === 0 ? which.stdout.trim().split("\n")[0] : "";
    if (found) candidates.push(found);
  }
  for (const path of candidates) {
    const r = await io.exec(path, ["--version"]);
    const version = /maestro-runner\s+v?(\d+\.\d+\.\d+)/.exec(`${r.stdout}${r.stderr}`)?.[1];
    if (r.code === 0 && version) return { path, version };
  }
  return null;
}

/** Downloads, checks and unpacks the pinned release into ~/.maestro-runner. */
export async function installRunner(io: RunnerIo, opts: { home: string; platform: string; arch: string; signal: AbortSignal; log(text: string): void }): Promise<RunnerInfo> {
  const target = runnerTarget(opts.platform, opts.arch);
  const expected = target ? RUNNER_SHA256[target] : undefined;
  if (!target || !expected) throw new RunnerError(`maestro-runner has no build for ${opts.platform}/${opts.arch}.`);
  const dest = runnerHome(opts.home);
  const work = join(opts.home, ".pluswithai", `runner-download-${process.pid}`);
  const archive = join(work, "maestro-runner.tar.gz");
  const unpacked = join(work, "unpacked");
  await io.removeDir(work);
  await io.makeDir(unpacked);
  try {
    opts.log(`Downloading maestro-runner ${RUNNER_VERSION}…`);
    const sha = await io.download(runnerUrl(target), archive, opts.signal);
    if (sha !== expected) throw new RunnerError(`The maestro-runner download does not match its checksum (got ${sha}). Nothing was installed.`);
    const tar = await io.exec("tar", ["-xzf", archive, "-C", unpacked]);
    if (tar.code !== 0) throw new RunnerError(`The maestro-runner archive could not be unpacked: ${(tar.stderr || tar.stdout).trim().slice(-200)}`);
    const nested = join(unpacked, "maestro-runner");
    const root = (await io.fileExists(join(nested, "bin"))) || (await io.fileExists(join(nested, "maestro-runner"))) ? nested : unpacked;
    await io.makeDir(join(dest, "bin"));
    await io.copyDir(root, dest);
    // Some archives keep the binary at the root; it belongs in bin/.
    if (await io.fileExists(join(dest, "maestro-runner"))) await io.rename(join(dest, "maestro-runner"), binIn(dest));
    await io.exec("chmod", ["+x", binIn(dest)]);
    if (opts.platform === "darwin") await io.exec("xattr", ["-d", "com.apple.quarantine", binIn(dest)]);
  } finally {
    await io.removeDir(work);
  }
  const check = await io.exec(binIn(dest), ["--version"]);
  if (check.code !== 0) throw new RunnerError(`maestro-runner was installed but does not run: ${(check.stderr || check.stdout).trim().slice(-200)}`);
  opts.log(`Installed maestro-runner ${RUNNER_VERSION} in ${dest}.`);
  return { path: binIn(dest), version: RUNNER_VERSION };
}
