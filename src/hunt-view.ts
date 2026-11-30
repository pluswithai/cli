/**
 * How `pluswithai hunt` looks, with no dependency:
 * ANSI colours and box-drawing characters.
 *
 * - live (a terminal): the header once (the name in block letters; nothing in it changes); the activity appended
 *   as it arrives; a new-bug highlight, the team and a status line redrawn in place at the bottom.
 * - plain (not a terminal, or CI=1): the same header and activity lines appended, nothing redrawn.
 * - json: one JSON document, the hunt's bugs, when it ended.
 *
 * An API key cannot open the app, so the view never links to it: videos are
 * the signed evidence links the API returns.
 */
import { colorCode, WORDMARK_WIDTH, wordmarkLines, type ColorDepth } from "./wordmark.js";
import type { HuntBug, HuntEvent, HuntSnapshot, HuntStart, HuntTeamMember, Severity } from "./client.js";
import type { HuntView } from "./hunt.js";

export interface ViewOptions {
  write(text: string): void;
  project: string;
  /** NDJSON instead of text. */
  json: boolean;
  /** Redraw the bottom block in place (a terminal that is not CI). */
  live: boolean;
  /** ANSI colours (off with NO_COLOR, or when not a terminal). */
  color: boolean;
  /** Exact colours (truecolor) or the nearest of 256, for the severities and the wordmark. */
  depth: ColorDepth;
  /** Terminal width; text wraps inside it. */
  columns: number;
  /**
   * The name in block letters at the top: a live, coloured terminal only (null: the plain "◆ Pluswithai" header).
   */
  banner: ColorDepth | null;
  /** OSC 8 hyperlinks: a terminal that is not CI, with colour on. Otherwise links are printed as text. */
  links: boolean;
  now(): number;
  /**
   * The terminal's width now, read on every tick (a live terminal): after a resize the terminal re-wraps what is on
   * screen, so the bottom block is measured again before it is cleared.
   */
  size?(): { columns: number };
  /** Where `--json` sends what is not the result (stderr): stdout holds one JSON document. */
  warn?(text: string): void;
}

const ESC = "\u001b[";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** Agents the team block lists; the rest are counted on one line. */
export const TEAM_ROWS = 5;
/** How long a new bug stays highlighted above the team: about two polls. */
export const HIGHLIGHT_MS = 5000;
/** Every line starts this far in. */
const PAD = "  ";

type Paint = (text: string) => string;
type SeverityPaint = Record<Severity, Paint>;
export interface Palette {
  bold: Paint;
  dim: Paint;
  green: Paint;
  red: Paint;
  blue: Paint;
  link: Paint;
  cyan: Paint;
  /** The severities' own colours: high red, medium amber, low yellow. */
  sev: SeverityPaint;
}

/** high #ef4444, medium #f59e0b, low #eab308. */
export const SEVERITY_HEX: Record<Severity, string> = { high: "#ef4444", medium: "#f59e0b", low: "#eab308" };

export function palette(color: boolean, depth: ColorDepth = "256"): Palette {
  const wrap = (open: string) => (text: string) => (color ? `${ESC}${open}m${text}${ESC}0m` : text);
  const bySev = (paint: (hex: string) => Paint): SeverityPaint => ({
    high: paint(SEVERITY_HEX.high),
    medium: paint(SEVERITY_HEX.medium),
    low: paint(SEVERITY_HEX.low),
  });
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    green: wrap("32"),
    red: wrap("31"),
    blue: wrap("34"),
    link: wrap("4;36"),
    cyan: wrap("36"),
    sev: bySev((hex) => wrap(colorCode(38, hex, depth))),
  };
}

/** mm:ss, or h:mm:ss past an hour. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${String(m).padStart(2, "0")}:${s}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const width = (columns: number) => Math.max(60, Math.min(100, columns));

/** A section's title on its own line, dim, with what it counts after it: "  team  00:35 elapsed". No rules. */
export function section(p: Palette, title: string, right = ""): string {
  return `${PAD}${p.dim(right ? `${title}  ${right}` : title)}`;
}

/** Words to lines no wider than `w`; a word longer than the line is cut. */
export function wrapText(text: string, w: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const piece = word.length > w ? word.slice(0, w) : word;
      if (!line) line = piece;
      else if (line.length + 1 + piece.length <= w) line += ` ${piece}`;
      else {
        out.push(line);
        line = piece;
      }
    }
    out.push(line);
  }
  return out;
}

const LABEL: Record<Severity, string> = { high: "HIGH", medium: "MED", low: "LOW" };
/** A severity this CLI does not know yet is shown as low. */
const severityOf = (s: Severity | undefined): Severity => (s && s in LABEL ? s : "low");

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
/** High first, then medium, then low; the API's order within each. */
const rank = (b: HuntBug) => RANK[b.severity] ?? 3;
export function bySeverity(bugs: HuntBug[]): HuntBug[] {
  return bugs.map((b, i) => ({ b, i })).sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i).map(({ b }) => b);
}

/** One bug per id (the API's ids are opaque), the latest copy kept, in the API's order. */
export function uniqueBugs(bugs: HuntBug[]): HuntBug[] {
  const byId = new Map<string, HuntBug>();
  for (const bug of bugs) byId.set(bug.id, bug);
  return [...byId.values()];
}

/**
 * The bug a `--bug` value names: its id, or its number (#3 = the third bug the hunt found, in the snapshot's
 * order, which is the order they arrived in).
 */
export function findBug(bugs: HuntBug[], ref: string): HuntBug | undefined {
  const list = uniqueBugs(bugs);
  const exact = list.find((b) => b.id === ref);
  if (exact) return exact;
  const n = /^#?(\d+)$/.exec(ref);
  return n ? list[Number(n[1]) - 1] : undefined;
}

/** An OSC 8 hyperlink: `text` opens `url` in terminals that support it, and reads as plain `text` elsewhere. */
export const hyperlink = (url: string, text: string) => `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\`;

/**
 * A bug on one line: `▌ #3  HIGH  title  ▶ video`. The title gives way to fit the width; the video is a hyperlink
 * where the terminal makes one (`links`), else its URL in full, so it is never lost.
 */
export function bugLine(p: Palette, bug: HuntBug, n: number, columns: number, links: boolean): string {
  const sev = severityOf(bug.severity);
  const num = `#${n}`.padEnd(4);
  // Padding, bar, number, label: 2 + 2 + 5 + 6; then 2 before the video; at least 12 characters of the title stay.
  // A URL printed as text makes the line long anyway (logs, pipes): there the title stays whole.
  const room = links ? Math.max(12, width(columns) - 1 - 15 - (bug.videoUrl ? "▶ video".length + 2 : 0)) : Infinity;
  const parts = [p.bold(fit(bug.title, room))];
  if (bug.videoUrl) parts.push(links ? p.link(hyperlink(bug.videoUrl, "▶ video")) : `${p.dim("video")} ${bug.videoUrl}`);
  return `${PAD}${p.sev[sev]("▌")} ${p.dim(num)} ${p.bold(p.sev[sev](LABEL[sev].padEnd(4)))}  ${parts.join("  ")}`;
}

/** Everything about one bug (`pluswithai hunt <p> --session <id> --bug <id or number>`). */
export function bugDetail(p: Palette, bug: HuntBug): string[] {
  const sev = severityOf(bug.severity);
  const field = (name: string, value: string) => `  ${p.dim(name.padEnd(9))}${value}`;
  const lines = [`${p.bold(p.sev[sev](LABEL[sev]))}  ${p.bold(bug.title)}`, ""];
  lines.push(field("id", bug.id));
  if (bug.videoUrl) lines.push(field("video", bug.videoUrl));
  if (bug.steps?.length) lines.push("", `  ${p.dim("steps")}`, ...bug.steps.map((step, i) => `    ${i + 1}. ${step}`));
  if (bug.expected) lines.push("", field("expected", bug.expected));
  if (bug.actual) lines.push(field("actual", bug.actual));
  return lines;
}

/** `text` cut to `max` characters, with an ellipsis when it was longer. */
export function fit(text: string, max: number): string {
  if (max < 2) return "";
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * One event as an activity line, timed from the hunt's start, never wider than the view (a wrapped line would
 * throw the redraw off). A new bug gets a short line with its number; its title and video are in the bugs list.
 */
export function eventLine(p: Palette, ev: HuntEvent, startedAt: number, columns: number, n?: number): string | null {
  const t = `${PAD}${p.dim(clock(ev.at - startedAt).padEnd(6))}`;
  switch (ev.type) {
    case "hunt-started":
      return `${t} hunt started`;
    case "area-started":
      return `${t} started  ${p.bold(fit(ev.area ?? "an area", width(columns) - 18))}`;
    case "area-finished":
      return `${t} finished ${p.bold(ev.area ?? "an area")}: ${plural(ev.bugs ?? 0, "bug")}`;
    case "bug": {
      const sev = severityOf(ev.severity);
      const num = n ? `${p.dim(`#${n}`)} ` : "";
      // The bug's title, not its area: several bugs of one area read alike otherwise.
      return `${t} ${p.sev[sev]("▌")} ${num}new bug (${LABEL[sev].toLowerCase()})${ev.title ? `: ${p.bold(fit(ev.title, width(columns) - 34))}` : ""}`;
    }
    case "hunt-finished":
      return `${t} hunt ${ev.status}`;
    default:
      return null;
  }
}

const STATUS_PAINT: Record<HuntTeamMember["status"], "cyan" | "green" | "dim" | "red"> = { hunting: "cyan", done: "green", waiting: "dim", error: "red" };
/** The team panel lists the agents at work, and the ones in trouble; the rest are counted on one line. */
const SHOWN: ReadonlySet<string> = new Set(["hunting", "error"]);

/** A hunt by one agent has no team: its lead hunts alone and gets the one row. */
function teamOf(snap: HuntSnapshot): HuntTeamMember[] {
  if (snap.team.length) return snap.team;
  const status = snap.status === "running" ? "hunting" : snap.status === "done" ? "done" : "error";
  const found = bySeverity(uniqueBugs(snap.bugs));
  return [{ agent: "lead", area: null, status, bugs: found.length, severity: found[0]?.severity ?? null }];
}

export interface TeamOptions {
  /** The frame the "hunting" agents show, the same as the footer's (a static "●" where nothing is redrawn). */
  spinner?: string;
  /** When each agent started its current area (from its area-started event), for the time column. */
  areaSince?: ReadonlyMap<string, number>;
}

/**
 * The team panel in fixed columns: mark · the agent by its area, as the app names it ("Hunter 2" while it has none)
 * · status · bugs · time in the area. Only the agents hunting
 * (and any in error) are listed, at most TEAM_ROWS; one line counts the others. Bugs are coloured by the worst
 * severity that agent found; "hunting" turns green once it found one; the time shows while it hunts an area
 * whose start this CLI saw.
 */
export function teamBlock(p: Palette, snap: HuntSnapshot, now: number, { spinner = "●", areaSince = new Map() }: TeamOptions = {}): string[] {
  const lines = [section(p, "team", `${clock(now - snap.startedAt)} elapsed`)];
  const team = teamOf(snap);
  const shown = team.filter((m) => SHOWN.has(m.status)).slice(0, TEAM_ROWS);
  for (const m of shown) {
    // The API counts on a row the bugs of the area it names, and gives the worst of them.
    const n = m.bugs;
    const paint = p[m.status === "hunting" && n > 0 ? "green" : STATUS_PAINT[m.status]];
    const mark = m.status === "hunting" ? spinner : "✗";
    const area = fit(m.area ?? hunterName(m.agent), 30).padEnd(30);
    const count = plural(n, "bug").padEnd(7);
    const bugText = !n ? p.dim(count) : m.severity ? p.sev[severityOf(m.severity)](count) : p.bold(count);
    const since = m.status === "hunting" ? areaSince.get(m.agent) : undefined;
    const time = since === undefined ? "" : `  ${p.dim(clock(now - since))}`;
    lines.push(`${PAD}${paint(mark)} ${area}  ${paint(m.status.padEnd(8))}  ${bugText}${time}`.trimEnd());
  }
  const hidden = team.filter((m) => !shown.includes(m));
  if (hidden.length) {
    const done = hidden.filter((m) => m.status === "done").length;
    const found = hidden.reduce((k, m) => k + m.bugs, 0);
    lines.push(p.dim(`${PAD}  … ${plural(hidden.length, "more agent")} · ${done} done · ${plural(found, "bug")}`));
  }
  return lines;
}

/** An agent with no area yet, as the app words it: "Hunter 2" for agent2; the lead hunting alone covers the whole site. */
export function hunterName(agent: string): string {
  if (agent === "lead") return "Whole site";
  const n = /(\d+)$/.exec(agent)?.[1];
  return n ? `Hunter ${n}` : "Hunter";
}

/** "● LIVE · 6 bugs · 15 agents · 0/12 areas"; `pulse` dims the dot every other beat while the hunt runs. */
export function statusLine(p: Palette, snap: HuntSnapshot, pulse = false): string {
  const state = { running: ["LIVE", p.green], done: ["DONE", p.green], stopped: ["STOPPED", p.dim], error: ["ERROR", p.red] } as const;
  const [label, paint] = state[snap.status] ?? (["ERROR", p.red] as const);
  const dot = snap.status === "running" && pulse ? p.dim(p.green("●")) : paint("●");
  const facts = [plural(uniqueBugs(snap.bugs).length, "bug"), plural(snap.agents.granted, "agent"), `${snap.areas.done}/${snap.areas.total} areas`];
  return `${dot} ${p.bold(paint(label))} ${p.dim("·")} ${facts.join(` ${p.dim("·")} `)}`;
}

/** The final summary in a box, wrapped to the view's width. */
export function summaryBox(p: Palette, snap: HuntSnapshot, columns: number): string[] {
  const w = width(columns) - 4 - PAD.length;
  const found = uniqueBugs(snap.bugs);
  const counts = (["high", "medium", "low"] as const).map((s) => `${found.filter((b) => b.severity === s).length} ${s}`);
  const head = `${plural(found.length, "bug")} in ${plural(snap.areas.done, "area")} · ${counts.join(" · ")} · ${snap.creditsUsed.toLocaleString("en-US")} credits`;
  const body: Array<{ text: string; paint?: Paint }> = [{ text: "" }, ...wrapText(head, w - 2).map((text) => ({ text, paint: p.bold }))];
  if (snap.summary?.text) body.push({ text: "" }, ...wrapText(snap.summary.text, w - 2).map((text) => ({ text })));
  if (snap.summary?.notCovered?.length) body.push({ text: "" }, ...wrapText(`Not covered: ${snap.summary.notCovered.join("; ")}`, w - 2).map((text) => ({ text, paint: p.dim })));
  // Stopped (by a person, or a harness's time limit) is an end, not a failure.
  if (snap.status === "stopped") body.push({ text: "" }, { text: "The hunt was stopped before it finished.", paint: p.dim });
  else if (snap.status !== "done") body.push({ text: "" }, { text: `The hunt ended with status "${snap.status}".`, paint: p.red });
  body.push({ text: "" });
  const top = PAD + p.green(`╭─ Summary ${"─".repeat(w - 10)}╮`);
  const bottom = PAD + p.green(`╰${"─".repeat(w)}╯`);
  return [top, ...body.map(({ text, paint }) => `${PAD}${p.green("│")} ${(paint ?? ((t: string) => t))(text.padEnd(w - 2))} ${p.green("│")}`), bottom];
}

/** "acme-shop-run-15 · staging.acme.dev · s3e3a0b": the site without its scheme. */
const detailsOf = (project: string, snap: HuntSnapshot) => [project, snap.site.replace(/^https?:\/\//, "").replace(/\/$/, ""), snap.sessionId].join(" · ");

/**
 * The header. Plain: "◆ Pluswithai · bug hunt" and the project, site, agents, session and watch link on their own
 * lines. With `banner` (the name in block letters) it is lighter: the wordmark, then one dim line with the project,
 * site and session, and the watch link. A terminal too narrow for the wordmark gets the name as text. Nothing in
 * the header changes while the hunt runs: the counts are in the bottom block.
 */
export function headerLines(p: Palette, project: string, snap: HuntSnapshot, banner?: string[], columns = 100): string[] {
  if (!banner) {
    const agents = snap.agents.granted === snap.agents.requested ? String(snap.agents.granted) : `${snap.agents.granted} of ${snap.agents.requested} asked for`;
    return [
      `${PAD}${p.green("◆")} ${p.bold("Pluswithai")} ${p.dim("· bug hunt")}`,
      `${PAD}${p.dim("project")}  ${project}`,
      `${PAD}${p.dim("site   ")}  ${snap.site}`,
      `${PAD}${p.dim("agents ")}  ${agents}`,
      `${PAD}${p.dim("session")}  ${snap.sessionId}`,
      // The watch page needs no sign-in, so it is safe to show to a caller with only an API key.
      ...(snap.watchUrl ? [`${PAD}${p.dim("watch  ")}  ${p.link(snap.watchUrl)}`] : []),
      "",
    ];
  }
  const fits = columns >= PAD.length + WORDMARK_WIDTH;
  return [
    ...(fits ? [...banner.map((line) => `${PAD}${line}`), ""] : [`${PAD}${p.bold(p.green("Pluswithai"))}`]),
    `${PAD}${p.dim(`bug hunt  ${fit(detailsOf(project, snap), Math.max(10, columns - PAD.length - 10))}`)}`,
    ...(snap.watchUrl ? [`${PAD}${p.dim("watch")}  ${p.link(snap.watchUrl)}`] : []),
    "",
  ];
}

/** Terminal rows a printed line takes, its escape codes left out and its wrapping counted. */
export function rowsOf(line: string, columns: number): number {
  // eslint-disable-next-line no-control-regex
  const visible = line.replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  return Math.max(1, Math.ceil(visible.length / Math.max(1, columns)));
}

export function createHuntView(opts: ViewOptions): HuntView {
  return opts.json ? jsonView(opts) : textView(opts);
}

/**
 * `--json`: one JSON document on stdout, the hunt's bugs, once it ended (or `{ sessionId, status }` when the
 * command leaves a hunt running, so a script can read it later). Nothing else is printed there; what a person
 * would want to know meanwhile (waiting for agents, a retry) goes to `warn`.
 */
function jsonView(opts: ViewOptions): HuntView {
  const out = (value: unknown) => opts.write(`${JSON.stringify(value, null, 2)}\n`);
  const warn = (text: string) => opts.warn?.(text);
  return {
    projectCreated: () => {},
    started: () => {},
    waiting: (message, retryInSeconds) => warn(`${message} Trying again in ${retryInSeconds}s…`),
    update: () => {},
    tick: () => {},
    finished: (snap) => out(uniqueBugs(snap.bugs)),
    detached: (sessionId) => out({ sessionId, status: "running" }),
    notice: (message) => warn(message),
  };
}

function textView(opts: ViewOptions): HuntView {
  const p = palette(opts.color, opts.depth);
  let w = opts.columns;
  const fancy = opts.live && opts.banner !== null;
  const say = (lines: string[]) => opts.write(lines.map((l) => `${l}\n`).join(""));
  let header = false;
  let latest: HuntSnapshot | null = null;
  /** The bottom block as drawn, and the rows it takes (its lines may wrap). */
  let liveDrawn: string[] = [];
  let liveHeight = 0;
  const rowsIn = (lines: string[]) => lines.reduce((n, l) => n + rowsOf(l, w), 0);
  let frame = 0;
  /** Bug numbers in order of arrival (#1, #2…), by id. */
  const numbers = new Map<string, number>();
  const numberOf = (id: string) => {
    if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
    return numbers.get(id)!;
  };
  const areaSince = new Map<string, number>();
  /** New bugs highlighted above the team until HIGHLIGHT_MS after they arrived. */
  let highlights: Array<{ bug: HuntBug; n: number; until: number }> = [];

  const spin = () => SPINNER[frame % SPINNER.length]!;
  const liveLines = (): string[] => {
    if (!latest) return [];
    const now = opts.now();
    highlights = highlights.filter((h) => h.until > now);
    // The severity's bar and "NEW #n" in its colour, the title in plain text: light, and gone in a few seconds.
    const lit = highlights.map(({ bug, n }) => {
      const sev = severityOf(bug.severity);
      const head = `NEW  #${n}`;
      return `${PAD}${p.sev[sev]("▌")} ${p.bold(p.sev[sev](head))}  ${fit(bug.title, width(w) - PAD.length - head.length - 5)}`;
    });
    // The hunt's state and counts, here and not in the header: this block is redrawn on every tick.
    const footer = `${statusLine(p, latest, Math.floor(frame / 2) % 2 === 1)}  ${p.dim(`·  ${latest.creditsUsed.toLocaleString("en-US")} credits  ·  Ctrl+C to detach`)}`;
    return ["", ...(lit.length ? [...lit, ""] : []), ...teamBlock(p, latest, now, { spinner: spin(), areaSince }), "", PAD + footer];
  };
  /** Clears the bottom block, prints what is new above it, and draws the block again. */
  const render = (above: string[]) => {
    if (!opts.live) {
      if (above.length) say(above);
      return;
    }
    let text = liveHeight ? `${ESC}${liveHeight}F${ESC}J` : "";
    text += above.map((l) => `${l}\n`).join("");
    const live = liveLines();
    text += live.map((l) => `${l}\n`).join("");
    liveDrawn = live;
    liveHeight = rowsIn(live);
    opts.write(text);
  };
  const clearLive = () => {
    if (opts.live && liveHeight) opts.write(`${ESC}${liveHeight}F${ESC}J`);
    liveHeight = 0;
  };

  return {
    // A terminal goes straight to the header; logs (CI, pipes) keep these lines.
    projectCreated: (project) => {
      if (!opts.live) render([PAD + p.dim(`Created project ${project}.`)]);
    },
    started: (start) => {
      if (opts.live) return;
      const granted = start.agents.granted === start.agents.requested ? "" : ` (${start.agents.requested} asked for; the rest of the pool is busy)`;
      render([PAD + p.dim(`Started a bug hunt with ${plural(start.agents.granted, "agent")}${granted}.`)]);
    },
    waiting: (message, retryInSeconds) => render([PAD + p.dim(`${message} Trying again in ${retryInSeconds}s…`)]),
    update: (snap, events) => {
      latest = snap;
      for (const b of uniqueBugs(snap.bugs)) numberOf(b.id);
      const above: string[] = [];
      if (!header) {
        header = true;
        above.push(...(fancy ? headerLines(p, opts.project, snap, wordmarkLines(opts.banner!), w) : headerLines(p, opts.project, snap)));
        above.push(section(p, "activity"));
      }
      const now = opts.now();
      for (const ev of events) {
        if (ev.type === "area-started" && ev.agent) areaSince.set(ev.agent, ev.at);
        if (ev.type === "area-finished" && ev.agent) areaSince.delete(ev.agent);
        const n = ev.type === "bug" && ev.bugId ? numberOf(ev.bugId) : undefined;
        const line = eventLine(p, ev, snap.startedAt, w, n);
        if (line) above.push(line);
        const bug = n ? snap.bugs.find((b) => b.id === ev.bugId) : undefined;
        if (bug && fancy) highlights.push({ bug, n: n!, until: now + HIGHLIGHT_MS });
      }
      render(above);
    },
    tick: () => {
      const size = opts.size?.();
      if (size && size.columns !== w) {
        w = size.columns;
        liveHeight = rowsIn(liveDrawn);
      }
      frame++;
      render([]);
    },
    finished: (snap) => {
      latest = snap;
      for (const b of uniqueBugs(snap.bugs)) numberOf(b.id);
      clearLive();
      const found = uniqueBugs(snap.bugs);
      const lines = ["", section(p, "bugs", `${found.length} found`)];
      if (!found.length) lines.push(PAD + p.dim("No bugs found."));
      const listed = bySeverity(found);
      for (const b of listed) lines.push(bugLine(p, b, numberOf(b.id), w, opts.links));
      lines.push("", section(p, "done", `${clock((snap.endedAt ?? opts.now()) - snap.startedAt)} elapsed`), ...summaryBox(p, snap, w), "");
      lines.push(`${PAD}${p.dim("json")}    pluswithai hunt ${opts.project} --session ${snap.sessionId} --json`);
      if (found.length) lines.push(`${PAD}${p.dim("a bug")}   pluswithai hunt ${opts.project} --session ${snap.sessionId} --bug ${numberOf(listed[0]!.id)}`);
      say(lines);
    },
    detached: (sessionId, interrupted) => {
      clearLive();
      const why = interrupted ? "Detached." : "Started.";
      say([`${PAD}${why} The hunt keeps running. Follow it with: pluswithai hunt ${opts.project} --session ${sessionId}`]);
    },
    notice: (message) => render([PAD + p.dim(message)]),
  };
}
