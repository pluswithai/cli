/**
 * iOS builds the person approves before they are installed: a simulator app runs as native code on this computer.
 * The host prints a line when a build waits (host.ts); the answer comes from the approved list in
 * ~/.pluswithai/approved-builds.json, or from a question in this terminal, one question at a time. Without a
 * terminal to ask in, the build is refused.
 */
import { join } from "node:path";
import { SHA256, type LocalHost, type PendingBuild } from "./host.js";

export const approvedBuildsPath = (home: string) => join(home, ".pluswithai", "approved-builds.json");

export interface ApprovedBuild {
  name: string;
  version: string;
  bundleId: string;
  approvedAt: string;
}

/** The approved list as saved, by sha256; anything unreadable is an empty list. */
export function parseApproved(text: string | null): Record<string, ApprovedBuild> {
  let doc: unknown;
  try {
    doc = JSON.parse(text ?? "");
  } catch {
    return {};
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return {};
  return Object.fromEntries(Object.entries(doc).filter(([sha, v]) => SHA256.test(sha) && !!v && typeof v === "object")) as Record<string, ApprovedBuild>;
}

/** The question about one build, and the short form of its hash shown under it. */
export function buildQuestion(build: PendingBuild): { question: string; detail: string } {
  const parts = [`Install "${build.name}"`, build.version, build.bundleId ? `(${build.bundleId})` : ""].filter(Boolean);
  return { question: `${parts.join(" ")} on your simulator?`, detail: `sha256 ${build.sha256.slice(0, 4)}…${build.sha256.slice(-4)}` };
}

export const NO_TERMINAL = 'iOS builds need your approval: run "pluswithai device connect" in a terminal to approve them.';

export interface ApproverDeps {
  host: Pick<LocalHost, "pendingBuilds" | "answerBuild">;
  /** The approved list (approvedBuildsPath). */
  file: string;
  readText(path: string): Promise<string | null>;
  /** Writes a file only its owner can read (0600), its folder 0700. */
  writePrivate(path: string, data: string): Promise<void>;
  /** Asks the person; true installs. Absent where nobody can answer (not a terminal, CI). */
  ask?: (build: PendingBuild) => Promise<boolean>;
  /** One line for the person. */
  say(text: string): void;
  now(): Date;
}

export interface Approver {
  /** The host asks about the build with this sha256; resolves once it is answered (or there is nothing to answer). */
  question(sha256: string): Promise<void>;
}

export function buildApprover(deps: ApproverDeps): Approver {
  /** Builds being answered now: the host asks once per build, and a repeated line changes nothing. */
  const handling = new Set<string>();
  /** Questions in the terminal, one after another. */
  let queue: Promise<void> = Promise.resolve();

  const answer = (sha256: string, approved: boolean) => deps.host.answerBuild(sha256, approved).catch(() => {});
  /** The build as the host has it, while it still waits; null otherwise. */
  const waiting = async (sha256: string) => (await deps.host.pendingBuilds().catch(() => [])).find((b) => b.sha256 === sha256) ?? null;
  const approvedList = async () => parseApproved(await deps.readText(deps.file));

  const save = async (build: PendingBuild) => {
    try {
      const list = await approvedList();
      list[build.sha256] = { name: build.name, version: build.version, bundleId: build.bundleId, approvedAt: deps.now().toISOString() };
      await deps.writePrivate(deps.file, `${JSON.stringify(list, null, 2)}\n`);
    } catch (e) {
      deps.say(`The approval could not be saved (${e instanceof Error ? e.message : String(e)}): it holds until this command stops.`);
    }
  };

  const handle = async (sha256: string, ask: ApproverDeps["ask"]) => {
    const build = await waiting(sha256);
    if (!build) return;
    if (Object.hasOwn(await approvedList(), sha256)) return answer(sha256, true);
    if (!ask) {
      deps.say(NO_TERMINAL);
      return answer(sha256, false);
    }
    const turn = queue.then(async () => {
      // It may have stopped waiting while another question was open.
      const still = await waiting(sha256);
      if (!still) return;
      const approved = await ask(still);
      if (approved) await save(still);
      await answer(sha256, approved);
    });
    queue = turn.catch(() => {});
    return turn;
  };

  return {
    question: async (sha256) => {
      if (handling.has(sha256)) return;
      handling.add(sha256);
      try {
        await handle(sha256, deps.ask).catch(() => answer(sha256, false));
      } finally {
        handling.delete(sha256);
      }
    },
  };
}
