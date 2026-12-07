/**
 * Everything the CLI prints or writes, as pure functions (SPEC.md §2):
 * progress lines, the text summary, the GitHub step summary (Markdown),
 * GitHub annotations, JUnit XML, the --json document and the tables of
 * the read commands.
 */
import type { Me, Project, RunResult, RunStatus } from "./client.js";
import { DEFAULT_API_URL, DEFAULT_APP_URL } from "./config.js";
import { fit, relativeTime, type Palette } from "./terminal.js";
import type { RunOutcome } from "./run.js";

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

export function appLink(appUrl: string, project: string): string {
  return `${appUrl}/app?project=${encodeURIComponent(project)}`;
}

const fileOf = (r: RunResult) => r.testFiles.join(", ");
const SYMBOL: Record<RunStatus, string> = { passed: "✓", failed: "✗", error: "!", queued: "·", running: "·" };

export function progressLine(r: RunResult): string {
  const status = `${r.status}${r.timedOut ? " (timed out)" : ""}`;
  return `${SYMBOL[r.status]} ${fileOf(r)}  ${status}  ${formatDuration(r.duration)}`;
}

export function startedLine(project: string, count: number): string {
  return `Started ${count} run${count === 1 ? "" : "s"} in ${project}. Waiting for results…`;
}

function counts(outcome: RunOutcome) {
  const of = (s: string) => outcome.results.filter((r) => r.status === s).length;
  return { passed: of("passed"), failed: of("failed"), error: of("error"), pending: outcome.pending.length };
}

function countsLine(outcome: RunOutcome): string {
  const c = counts(outcome);
  return [`${c.passed} passed`, c.failed ? `${c.failed} failed` : "", c.error ? `${c.error} error` : ""].filter(Boolean).join(", ");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The environment the runs targeted, when it was not the project URL. */
function targetOf(outcome: RunOutcome): { environment: string; baseUrl: string } | null {
  const r = [...outcome.results, ...outcome.pending].find((x) => x.environment && x.baseUrl);
  return r ? { environment: r.environment!, baseUrl: r.baseUrl! } : null;
}

export function summaryText(outcome: RunOutcome, project: string, appUrl: string): string {
  const target = targetOf(outcome);
  const where = target ? ` (${target.environment}: ${target.baseUrl})` : "";
  const lines = [`Pluswithai · ${project}${where}: ${countsLine(outcome)}`];
  for (const r of outcome.results) if (r.status !== "passed") lines.push(`  ${progressLine(r)}`);
  if (outcome.pending.length) {
    lines.push(`Timed out waiting for ${plural(outcome.pending.length, "run")}: ${outcome.pending.map(fileOf).join(", ")}`);
  }
  lines.push(`Details: ${appLink(appUrl, project)}`);
  return lines.join("\n");
}

// ── GitHub ───────────────────────────────────────────────────────────────

const MD_STATUS: Record<string, string> = { passed: "✅ passed", failed: "❌ failed", error: "⚠️ error" };
const mdCell = (text: string) => text.replace(/\|/g, "\\|");

export function markdownSummary(outcome: RunOutcome, project: string, appUrl: string): string {
  const broken = outcome.results.some((r) => r.status !== "passed");
  const icon = broken ? "❌" : outcome.timedOut ? "⏱️" : "✅";
  const rows = [
    ...outcome.results.map((r) => `| \`${mdCell(fileOf(r))}\` | ${MD_STATUS[r.status]} | ${formatDuration(r.duration)} |`),
    ...outcome.pending.map((r) => `| \`${mdCell(fileOf(r))}\` | ⏱️ still running | — |`),
  ];
  const target = targetOf(outcome);
  return [
    `### ${icon} Pluswithai · ${project}${target ? ` · ${target.environment}` : ""}`,
    "",
    countsLine(outcome) + (target ? `. Ran against ${target.baseUrl}` : ""),
    "",
    "| Test | Status | Duration |",
    "|---|---|---|",
    ...rows,
    "",
    `[Open in Pluswithai](${appLink(appUrl, project)})`,
    "",
  ].join("\n");
}

const MAX_EXCERPT_LINES = 12;
const MAX_EXCERPT_CHARS = 1000;

/**
 * Playwright's first failure block ("1) file:line › title", the assertion,
 * the code frame) without the run banner before it or the attachment list
 * after it; else from the first "Error:" line; else the start of the text.
 */
function excerpt(r: RunResult): string {
  const text = r.stdout.trim() || r.stderr.trim();
  const lines = text.split("\n");
  let start = lines.findIndex((l) => /^\s*\d+\) /.test(l));
  if (start === -1) start = lines.findIndex((l) => /\w*Error:/.test(l));
  if (start === -1) start = 0;
  let end = lines.findIndex((l, i) => i > start && /^\s*(attachment #\d+|\d+ (failed|passed|flaky|skipped)\b)/.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start, Math.min(end, start + MAX_EXCERPT_LINES)).join("\n").trim().slice(0, MAX_EXCERPT_CHARS);
}

// GitHub workflow-command escaping (as in @actions/core).
const escapeData = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s: string) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

export function annotations(outcome: RunOutcome): string[] {
  return outcome.results
    .filter((r) => r.status !== "passed")
    .map((r) => {
      const message = excerpt(r) || "The run failed. Open it in Pluswithai for the video and trace.";
      return `::error title=${escapeProperty(`Pluswithai · ${fileOf(r)} ${r.status}`)}::${escapeData(message)}`;
    });
}

// ── JUnit ────────────────────────────────────────────────────────────────

const MAX_JUNIT_OUTPUT = 4000;
const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const secs = (ms: number) => (ms / 1000).toFixed(3);

export function junitXml(outcome: RunOutcome, project: string): string {
  const c = counts(outcome);
  const total = outcome.results.reduce((sum, r) => sum + r.duration, 0);
  const cases = [
    ...outcome.results.map((r) => {
      const open = `<testcase name="${xml(fileOf(r))}" classname="${xml(project)}" time="${secs(r.duration)}"`;
      if (r.status === "passed") return `${open}/>`;
      const tag = r.status === "failed" ? "failure" : "error";
      const output = `${r.stdout}\n${r.stderr}`.trim().slice(-MAX_JUNIT_OUTPUT);
      return `${open}><${tag} message="${r.status}">${xml(output)}</${tag}></testcase>`;
    }),
    ...outcome.pending.map(
      (r) =>
        `<testcase name="${xml(fileOf(r))}" classname="${xml(project)}" time="0.000"><skipped message="Timed out waiting for the result"/></testcase>`,
    ),
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<testsuites>",
    `<testsuite name="${xml(`Pluswithai · ${project}${targetOf(outcome) ? ` · ${targetOf(outcome)!.environment}` : ""}`)}" tests="${outcome.results.length + c.pending}" failures="${c.failed}" errors="${c.error}" skipped="${c.pending}" time="${secs(total)}">`,
    ...cases,
    "</testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
}

// ── JSON ─────────────────────────────────────────────────────────────────

export function runJson(outcome: RunOutcome, project: string, appUrl: string) {
  return {
    project,
    url: appLink(appUrl, project),
    passed: outcome.exitCode === 0,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    environment: targetOf(outcome)?.environment ?? "production",
    baseUrl: targetOf(outcome)?.baseUrl ?? null,
    counts: counts(outcome),
    results: outcome.results.map((r) => ({
      id: r.id,
      file: fileOf(r),
      status: r.status,
      durationMs: r.duration,
      timedOut: r.timedOut === true,
    })),
    pending: outcome.pending.map((r) => ({ id: r.id, file: fileOf(r), status: r.status })),
  };
}

// ── Read commands ────────────────────────────────────────────────────────

export function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, cell.length); });
  return rows
    .map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "))
    .join("\n");
}

/** How a table looks in a terminal (richOn); without one, the plain text scripts already read. */
export interface TableView {
  palette: Palette;
  /** Terminal width: wide cells are cut to fit. */
  columns: number;
  /** For relative dates. */
  now: number;
}

interface Column<T> {
  title: string;
  /** The cell as plain output has always printed it. */
  plain(row: T): string;
  kind?: "url" | "date" | "status";
  /** Date columns: the moment, or null. */
  at?(row: T): number | null;
  /** May be cut with "…" when the table is wider than the terminal. */
  shrink?: boolean;
}

/** A cut column never gets narrower than this. */
const MIN_CUT = 8;
const SEP = "  ";

function richCell<T>(col: Column<T>, row: T, now: number): string {
  if (col.kind === "date") {
    const at = col.at!(row);
    return at === null ? "-" : relativeTime(at, now);
  }
  const text = col.plain(row);
  return col.kind === "url" ? text.replace(/^https?:\/\//, "") : text;
}

/** Run statuses in a terminal: passed green, failed and error red, still going yellow. */
const STATUS_PAINT: Record<RunStatus, "green" | "red" | "yellow"> = { passed: "green", failed: "red", error: "red", running: "yellow", queued: "yellow" };

function paintCell(p: Palette, kind: Column<unknown>["kind"], text: string, value: string): string {
  if (kind === "date") return p.dim(text);
  return kind === "status" ? p[STATUS_PAINT[value as RunStatus]](text) : text;
}

/**
 * Plain (no view): exactly what the CLI has always printed. In a terminal:
 * bold header, dim relative dates, coloured statuses, URLs without their
 * scheme, columns empty in every row hidden, wide columns cut to the width.
 */
function renderTable<T>(cols: Column<T>[], items: T[], view?: TableView): string {
  if (!view) return table([cols.map((c) => c.title), ...items.map((r) => cols.map((c) => c.plain(r)))]);
  const all = cols.map((c) => ({ col: c as Column<unknown>, cells: items.map((r) => richCell(c, r, view.now)) }));
  const shown = all.filter((c) => c.cells.some((v) => v !== "" && v !== "-"));
  const widths = shown.map((c) => Math.max(c.col.title.length, ...c.cells.map((v) => v.length)));
  const total = () => widths.reduce((a, b) => a + b, 0) + SEP.length * (widths.length - 1);
  while (total() > view.columns) {
    // The widest column that may be cut loses one character, until the table fits or none can shrink.
    let widest = -1;
    shown.forEach((c, i) => {
      if (c.col.shrink && widths[i]! > MIN_CUT && (widest < 0 || widths[i]! > widths[widest]!)) widest = i;
    });
    if (widest < 0) break;
    widths[widest]!--;
  }
  const p = view.palette;
  const line = (cells: string[], paint: (text: string, i: number) => string) =>
    cells.map((v, i) => {
      const text = fit(v, widths[i]!);
      const pad = i === cells.length - 1 ? "" : " ".repeat(widths[i]! - text.length);
      return paint(text, i) + pad;
    }).join(SEP);
  const head = line(shown.map((c) => c.col.title), (text) => p.bold(text));
  const body = items.map((_, r) => line(shown.map((c) => c.cells[r]!), (text, i) => paintCell(p, shown[i]!.col.kind, text, shown[i]!.cells[r]!)));
  return [head, ...body].join("\n");
}

const isoDay = (iso: string) => (iso ? iso.slice(0, 10) : "-");
const parsed = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

export function projectsText(projects: Project[], appUrl: string = DEFAULT_APP_URL, view?: TableView): string {
  if (projects.length === 0) return `No projects yet. Create one at ${appUrl}/app`;
  return renderTable<Project>(
    [
      { title: "NAME", plain: (p) => p.name },
      { title: "TITLE", plain: (p) => p.displayName || "-", shrink: true },
      { title: "URL", plain: (p) => p.url, kind: "url", shrink: true },
      { title: "CREATED", plain: (p) => isoDay(p.createdAt), kind: "date", at: (p) => parsed(p.createdAt) },
    ],
    projects,
    view,
  );
}

export function testsText(project: string, files: string[]): string {
  return files.length === 0 ? `No test files in ${project}.` : files.join("\n");
}

const startedAt = (ms: number) => {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
};

export function runsText(project: string, runs: RunResult[], view?: TableView): string {
  if (runs.length === 0) return `No runs yet in ${project}.`;
  return renderTable<RunResult>(
    [
      { title: "ID", plain: (r) => r.id },
      { title: "STATUS", plain: (r) => r.status, kind: "status" },
      { title: "TESTS", plain: (r) => (r.testFiles.length === 1 ? r.testFiles[0]! : `${r.testFiles.length} files`), shrink: true },
      { title: "DURATION", plain: (r) => formatDuration(r.duration) },
      { title: "TRIGGER", plain: (r) => (r.scheduled ? "scheduled" : "manual") },
      { title: "STARTED", plain: (r) => startedAt(r.timestamp), kind: "date", at: (r) => r.timestamp },
    ],
    runs,
    view,
  );
}

/** What `whoami` prints: who, which account, how the CLI is authenticated, and which API. No file paths (--json has them). */
export function whoamiText(me: Pick<Me, "userId" | "email">, apiUrl: string, source: "login" | "api-key"): string {
  return [
    ...(me.email ? [`Email    ${me.email}`] : []),
    `Account  ${me.userId}`,
    `Auth     ${source === "login" ? "login (pluswithai login)" : "API key (PLUSWITHAI_API_KEY)"}`,
    `API      ${apiUrl}`,
  ].join("\n");
}

/** After `pluswithai login`: "Logged in as a@b.com." — with the API's host when it is not production. */
export function loginText(account: { userId: string; email: string | null }, apiUrl: string): string {
  const who = account.email ?? `account ${account.userId}`;
  return `Logged in as ${who}${apiUrl === DEFAULT_API_URL ? "" : ` (${new URL(apiUrl).host})`}.`;
}
