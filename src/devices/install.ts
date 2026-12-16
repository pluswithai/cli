/**
 * Installs the tools `pluswithai doctor` found missing, with the computer's own
 * package manager. Commands come only from the fixed table below and run as
 * argument lists, never through a shell.
 */
import type { DeviceIo } from "./command.js";
import type { DoctorResult } from "./doctor.js";

export type Manager = "brew" | "winget" | "apt";
export type Tool = "adb" | "scrcpy" | "ffmpeg";

export interface InstallStep {
  tool: Tool;
  manager: Manager;
  command: string;
  args: string[];
  /** Shown to the user before running, e.g. "brew install scrcpy". */
  display: string;
}

const winget = (id: string) => ({ command: "winget", args: ["install", "--exact", "--id", id, "--accept-source-agreements", "--accept-package-agreements"] });
const apt = (pkg: string) => ({ command: "sudo", args: ["apt-get", "install", "-y", pkg] });

/** Single source of truth: install command per tool per manager. */
export const INSTALLS: Record<Tool, Record<Manager, { command: string; args: string[] }>> = {
  adb: { brew: { command: "brew", args: ["install", "--cask", "android-platform-tools"] }, winget: winget("Google.PlatformTools"), apt: apt("adb") },
  scrcpy: { brew: { command: "brew", args: ["install", "scrcpy"] }, winget: winget("Genymobile.scrcpy"), apt: apt("scrcpy") },
  ffmpeg: { brew: { command: "brew", args: ["install", "ffmpeg"] }, winget: winget("Gyan.FFmpeg"), apt: apt("ffmpeg") },
};

export const TOOLS = Object.keys(INSTALLS) as Tool[];

/** Run once before installing: a fresh Linux has no package list yet, and an old one can point at removed files. */
const REFRESH: Partial<Record<Manager, { command: string; args: string[] }>> = {
  apt: { command: "sudo", args: ["apt-get", "update"] },
};

/** The package-list refresh this manager needs before installing, or null. */
export function refreshStep(manager: Manager): { command: string; args: string[]; display: string } | null {
  const r = REFRESH[manager];
  return r ? { command: r.command, args: [...r.args], display: [r.command, ...r.args].join(" ") } : null;
}

/** The command line as the user would type it. */
export const installDisplay = (tool: Tool, manager: Manager): string => {
  const { command, args } = INSTALLS[tool][manager];
  return [command, ...args].join(" ");
};

/** The package manager each system uses, and the command that shows it is installed. */
const MANAGER_OF: Record<string, { manager: Manager; probe: string }> = {
  darwin: { manager: "brew", probe: "brew" },
  win32: { manager: "winget", probe: "winget" },
  linux: { manager: "apt", probe: "apt-get" },
};

/** darwin→brew, win32→winget, linux→apt; null when the manager is not installed. */
export async function detectManager(exec: DeviceIo["exec"], platform: string): Promise<Manager | null> {
  const known = MANAGER_OF[platform];
  if (!known) return null;
  const r = await exec(known.probe, ["--version"]);
  return r.code === 0 ? known.manager : null;
}

/** Steps for the doctor checks that failed and are installable, in doctor order. */
export function installPlan(result: DoctorResult, manager: Manager): InstallStep[] {
  return result.checks
    .filter((c): c is typeof c & { name: Tool } => !c.ok && (TOOLS as string[]).includes(c.name))
    .map((c) => ({ tool: c.name, manager, command: INSTALLS[c.name][manager].command, args: [...INSTALLS[c.name][manager].args], display: installDisplay(c.name, manager) }));
}

/** How to get the package manager when it is missing. */
export function managerHint(platform: string): string {
  if (platform === "darwin") return "Install Homebrew from https://brew.sh, then try again.";
  if (platform === "win32") return "Install App Installer from the Microsoft Store to get winget, then try again.";
  return "Install the missing tools with your distribution's package manager.";
}

/** Runs one step with the terminal attached (sudo may ask for the password itself). True when it succeeds. */
export async function runStep(io: Pick<DeviceIo, "run">, step: Pick<InstallStep, "command" | "args">): Promise<boolean> {
  return (await io.run(step.command, step.args)) === 0;
}
