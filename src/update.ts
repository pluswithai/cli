/**
 * "Version X is available": asked of npm at most once a day, only for a person at a terminal, and said once, after
 * the command's own output. It never holds a command up for more than CHECK_TIMEOUT_MS and never makes one fail.
 * The request carries nothing about the person or their account. NO_UPDATE_NOTIFIER turns it off.
 */
import { dirname, join } from "node:path";
import type { Env } from "./config.js";
import { UPDATE_COMMAND } from "./version.js";

export const LATEST_URL = "https://registry.npmjs.org/-/package/@pluswithai%2fcli/dist-tags";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const CHECK_TIMEOUT_MS = 2_000;

export interface UpdateDeps {
  env: Env;
  fetch: typeof fetch;
  now(): number;
  readText(path: string): Promise<string | null>;
  writePrivate(path: string, data: string): Promise<void>;
  /** The login's file: when npm was last asked is kept next to it. */
  credentialsFile: string;
}

export const updateFile = (credentialsFile: string) => join(dirname(credentialsFile), "update-check.json");

const parts = (version: string): number[] | null => (/^\d+\.\d+\.\d+$/.test(version) ? version.split(".").map(Number) : null);

/** Whether `latest` is a released version later than `current`; anything but x.y.z is not. */
export function isNewer(latest: string, current: string): boolean {
  const a = parts(latest);
  const b = parts(current);
  if (!a || !b) return false;
  const i = a.findIndex((n, at) => n !== b[at]);
  return i >= 0 && a[i]! > b[i]!;
}

/** The last time npm was asked, or 0. A time in the future (a clock set back since) counts as never. */
function lastCheck(text: string | null, now: number): number {
  try {
    const at = (JSON.parse(text ?? "") as { checkedAt?: unknown } | null)?.checkedAt;
    return typeof at === "number" && at <= now ? at : 0;
  } catch {
    return 0;
  }
}

/** The line that says a newer version exists; null when there is none, it is not known, or npm was asked already today. */
export async function updateNews(deps: UpdateDeps, current: string): Promise<string | null> {
  if (deps.env.NO_UPDATE_NOTIFIER) return null;
  try {
    const file = updateFile(deps.credentialsFile);
    const now = deps.now();
    if (now - lastCheck(await deps.readText(file), now) < CHECK_EVERY_MS) return null;
    // Written before asking: with no connection, or npm down, the next command does not wait again.
    await deps.writePrivate(file, `${JSON.stringify({ checkedAt: now })}\n`);
    const res = await deps.fetch(LATEST_URL, { redirect: "error", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    if (!res.ok) return null;
    const latest = ((await res.json()) as { latest?: unknown } | null)?.latest;
    return typeof latest === "string" && isNewer(latest, current) ? `! Version ${latest} is available (you have ${current}). Update: ${UPDATE_COMMAND}` : null;
  } catch {
    return null;
  }
}
