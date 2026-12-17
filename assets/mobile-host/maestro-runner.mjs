// Generated from the Pluswithai mobile host: do not edit by hand.
// The computer's own simulators and emulators through maestro-runner (devicelab-dev, Apache-2.0): it starts one
// driver per device, so several devices are driven at once, with `hierarchy` for the screen and `test` for steps.
//
// Needs maestro-runner on the computer (MAESTRO_RUNNER_BIN, else ~/.maestro-runner/bin/maestro-runner).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { personalHost, runnerEnv, scrubLocal } from "./host-guard.mjs";

const run = promisify(execFile);

export const RUNNER_BIN = process.env.MAESTRO_RUNNER_BIN || path.join(os.homedir(), ".maestro-runner/bin/maestro-runner");
const RUNNER_ENV = runnerEnv(process.env, personalHost(process.env));
/** A wrong selector fails in seconds, not Maestro's 17: the agent reads the screen again sooner. */
const FIND_TIMEOUT_MS = Number(process.env.RUNNER_FIND_TIMEOUT_MS ?? 7000);

/** Whether this computer can drive simulators through maestro-runner. */
export function runnerAvailable() {
  return existsSync(RUNNER_BIN);
}

/** A local device: { platform: "ios" | "android", serial }. */
const base = (inst) => ["--platform", inst.platform, "--device", inst.serial];

/** The screen as maestro-runner reads it: { type, text, id, bounds: {x, y, width, height}, children }. */
export async function runnerHierarchy(inst) {
  const { stdout } = await run(RUNNER_BIN, [...base(inst), "hierarchy"], { env: RUNNER_ENV, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error(`maestro-runner read no screen: ${stdout.slice(-300)}`);
  return JSON.parse(stdout.slice(start));
}

const PIXEL_POINT = /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/;

/** Whether a step (or a step nested in repeat/retry/runFlow commands) is a swipe with a pixel start or end. */
function hasPixelSwipe(step) {
  if (!step || typeof step !== "object") return false;
  const sw = step.swipe;
  if (sw && typeof sw === "object" && [sw.start, sw.end].some((v) => typeof v === "string" && PIXEL_POINT.test(v))) return true;
  return Object.values(step).some((v) => v && typeof v === "object" && (Array.isArray(v.commands) ? v.commands.some(hasPixelSwipe) : false));
}

/** Whether any step needs pixelSwipesToPercent before maestro-runner runs it. */
export function needsSwipeFix(steps) {
  return Array.isArray(steps) && steps.some(hasPixelSwipe);
}

/**
 * maestro-runner (1.1.31) ignores a swipe whose start/end are pixels ("540,1800") and still reports it
 * passed; percentages work. Maestro takes both, and the flow is recorded as written: only what
 * maestro-runner runs gets the pixels turned into percentages of the screen it is on ({ width, height }).
 */
export function pixelSwipesToPercent(steps, { width, height }) {
  if (!(width > 0 && height > 0)) return steps;
  const pct = (v, size) => `${Math.min(100, Math.max(0, Math.round((v / size) * 100)))}%`;
  const point = (v) => {
    const m = typeof v === "string" ? PIXEL_POINT.exec(v) : null;
    return m ? `${pct(Number(m[1]), width)}, ${pct(Number(m[2]), height)}` : v;
  };
  const fix = (step) => {
    if (!step || typeof step !== "object") return step;
    const out = { ...step };
    if (out.swipe && typeof out.swipe === "object") {
      out.swipe = { ...out.swipe };
      for (const k of ["start", "end"]) if (k in out.swipe) out.swipe[k] = point(out.swipe[k]);
    }
    for (const [k, v] of Object.entries(out)) {
      if (k !== "swipe" && v && typeof v === "object" && Array.isArray(v.commands)) out[k] = { ...v, commands: v.commands.map(fix) };
    }
    return out;
  };
  return steps.map(fix);
}

/** The screen's size in the orientation it is in now, from maestro-runner's tree (the root spans every window). */
export async function runnerScreenSize(inst) {
  const tree = JSON.parse(toMaestroTree(await runnerHierarchy(inst))).elements[0];
  const [x1, y1, x2, y2] = tree.b.match(/-?\d+/g).map(Number);
  return { width: x2 - x1, height: y2 - y1 };
}

/**
 * maestro-runner's tree in the shape `maestro mcp` gives (screen-tree.mjs readTree): the label as
 * a11y (Maestro's `text:` matches it), the identifier as rid (`id:`), bounds as "[x1,y1][x2,y2]".
 */
export function toMaestroTree(tree) {
  const conv = (n) => {
    const c = (n.children ?? []).map(conv);
    let x1, y1, x2, y2;
    if (n.bounds) {
      x1 = Math.round(n.bounds.x ?? 0);
      y1 = Math.round(n.bounds.y ?? 0);
      x2 = x1 + Math.round(n.bounds.width ?? 0);
      y2 = y1 + Math.round(n.bounds.height ?? 0);
    } else {
      // Android's root comes without bounds: it spans its windows (status bar, app, navigation bar).
      const boxes = c.map((k) => k.b.match(/-?\d+/g).map(Number));
      [x1, y1, x2, y2] = boxes.length
        ? [Math.min(...boxes.map((v) => v[0])), Math.min(...boxes.map((v) => v[1])), Math.max(...boxes.map((v) => v[2])), Math.max(...boxes.map((v) => v[3]))]
        : [0, 0, 0, 0];
    }
    const node = { cls: n.type ?? "", b: `[${x1},${y1}][${x2},${y2}]`, c };
    const label = String(n.text ?? "").trim();
    if (label) node.a11y = label;
    // An identifier equal to the label adds nothing (system views repeat it).
    if (n.id && n.id !== label) node.rid = String(n.id);
    return node;
  };
  return JSON.stringify({ elements: [conv(tree)] });
}

/**
 * Lines of maestro-runner's output worth showing an agent (and the person reading the chat): the
 * steps' marks and the errors. Its start-up lines ("Found 1 test flow(s)", "Report directory: …",
 * "WebSocket connected"…) carry no news and pushed the failing step out of the shown text; paths on
 * this computer are dropped (they show the person's home folder).
 */
export function runnerSummary(text) {
  const keep = /[✓✗✘×]|FAIL|Error|error|not found|Element|Assert|Timeout|not supported/i;
  const skip = /Reports|report\.|allure|DeviceLab|junit|HTML:|JSON:|Generating|Paths:|├|└|Found \d+ test flow|Report directory|Connected to|WebSocket connected|Session created|Creating session/i;
  return scrubLocal(text)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && keep.test(l) && !skip.test(l))
    .slice(-20)
    .join("\n");
}

/**
 * maestro-runner's full output as the run's log: without its report block (paths on this computer, the
 * report file list, its credit line); the steps and the summary table stay. Other paths on the computer go too.
 */
export function runnerLog(text) {
  const reportLine = /Generating reports|^(Reports|Paths):|^(HTML|JSON|JUnit|Allure):|^[├└]──|Built by DeviceLab/;
  const kept = text
    .split("\n")
    .filter((l) => !reportLine.test(l.trim()))
    .join("\n");
  return scrubLocal(kept).replace(/\n{3,}/g, "\n\n");
}

/**
 * Runs a flow file with maestro-runner on a local device, in `cwd` (a takeScreenshot is written next to the flow file),
 * its report in `outputDir`. Killed after timeoutMs.
 */
export async function runnerTest(inst, flowFile, { cwd = path.dirname(flowFile), outputDir, timeoutMs = 120_000 } = {}) {
  // Its own folder per run: runs on several devices start in the same millisecond.
  const out = outputDir ?? (await fs.mkdtemp(path.join(cwd, "runner-")));
  try {
    const { stdout, stderr } = await run(RUNNER_BIN, [...base(inst), "--find-timeout", String(FIND_TIMEOUT_MS), "test", "--output", out, "--flatten", flowFile], {
      cwd,
      env: RUNNER_ENV,
      maxBuffer: 64 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return { code: 0, output: runnerLog(`${stdout}\n${stderr}`), summary: runnerSummary(`${stdout}\n${stderr}`), outputDir: out };
  } catch (e) {
    const text = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    const timedOut = e.killed || e.signal === "SIGTERM";
    // A run killed at the limit looks like a missing element otherwise: say so even after ✓ lines.
    const limit = timedOut ? `Timed out after ${timeoutMs / 1000} s` : "";
    const summary = [runnerSummary(text), limit].filter(Boolean).join("\n") || runnerSummary(String(e.message)) || "maestro-runner failed";
    return { code: timedOut ? 124 : e.code ?? 1, output: runnerLog(text), summary, outputDir: out };
  } finally {
    if (!outputDir) await fs.rm(out, { recursive: true, force: true });
  }
}
