/**
 * After `pluswithai doctor` at a terminal: pick what is missing, confirm,
 * and install it with the computer's package manager. Nothing runs without
 * the person's choice and a yes.
 */
import { PAD } from "../style.js";
import type { Palette } from "../terminal.js";
import { checklist, confirm, stageLine, type PromptIo } from "../prompts.js";
import type { DeviceIo } from "./command.js";
import type { DoctorResult } from "./doctor.js";
import { detectManager, installPlan, managerHint, refreshStep, runStep, TOOLS } from "./install.js";

export interface FixDeps {
  device: Pick<DeviceIo, "exec" | "run">;
  prompt: PromptIo;
  palette: Palette;
  platform: string;
  /** Writes a line; the caller adds the margin and paints the marks. */
  out(text: string): void;
  /** Checks this computer again. */
  recheck(): Promise<DoctorResult>;
}

/** A step header for out(), which adds the margin itself. */
export const stage = (p: Palette, n: number, title: string): string => stageLine(p, n, 3, title).slice(PAD.length);

/** Offers to install what doctor found missing; resolves the result to show, or null when nothing changed. */
export async function offerInstall(d: FixDeps, doc: DoctorResult): Promise<DoctorResult | null> {
  const p = d.palette;
  if (!doc.checks.some((c) => !c.ok && (TOOLS as readonly string[]).includes(c.name))) return null;
  const manager = await detectManager(d.device.exec, d.platform);
  if (!manager) {
    d.out(`! ${managerHint(d.platform)}`);
    return null;
  }
  const plan = installPlan(doc, manager);

  d.out("");
  d.out(stage(p, 2, "Choose what to install"));
  const picked = await checklist(
    d.prompt,
    p,
    "Which tools should we install?",
    plan.map((s) => ({ label: s.tool, hint: s.display, checked: true })),
  );
  const steps = picked ? plan.filter((_, i) => picked[i]) : [];
  if (!steps.length) {
    d.out("Nothing installed.");
    return null;
  }
  const refresh = refreshStep(manager);
  const names = steps.map((s) => s.tool).join(", ");
  const question = refresh ? `Update the package list and install ${names} with ${manager}?` : `Install ${names} with ${manager}?`;
  const yes = await confirm(d.prompt, p, question, { yes: "Install", no: "Cancel" });
  if (!yes) {
    d.out("Nothing installed.");
    return null;
  }

  d.out("");
  d.out(stage(p, 3, "Installing"));
  if (refresh) {
    d.out(p.dim(`$ ${refresh.display}`));
    // A failed refresh is not the end: the install may still find the packages.
    if (!(await runStep(d.device, refresh))) d.out("! The package list could not be updated.");
  }
  for (const step of steps) {
    d.out(p.dim(`$ ${step.display}`));
    const ok = await runStep(d.device, step);
    d.out(ok ? `✓ ${step.tool} installed` : `✗ ${step.tool} could not be installed`);
  }
  d.out("");
  return d.recheck();
}
