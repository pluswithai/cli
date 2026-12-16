// Generated from the Pluswithai mobile host: do not edit by hand.
// The screen as the agent reads it, from Maestro's hierarchy (inspect_screen JSON), and the
// guard that keeps a tap off a copy of an element that is not really on the screen.
//
// iOS list views keep recycled cells around: a cell scrolled out of sight can still report its
// title, with a frame left over from where it used to be, so one row's title can sit at another
// row's place and a tap by that text opens the wrong row. Such a node is dropped from the agent's
// view, and a tap whose selector also matches it goes to the one copy that is really there.

const BOX = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/;

/** [x1, y1, x2, y2] of "[x1,y1][x2,y2]", or null. */
export function box(b) {
  const m = BOX.exec(String(b ?? ""));
  return m ? m.slice(1).map(Number) : null;
}

const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const overlap = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

/**
 * Whether a node is drawn where nobody can see it: mostly outside the screen, or entirely outside
 * the node that holds it (a stale frame). A node without a size is kept: nothing says where it is.
 */
export function unseen(b, parent, screen) {
  if (!b || !area(b)) return false;
  if (screen && area(overlap(b, screen)) / area(b) < 0.5) return true;
  if (parent && area(parent) && !area(overlap(b, parent))) return true;
  return false;
}

/**
 * The compact tree (one line per node an agent can act on: text, a11y label, id, flags, bounds)
 * and every node with what a selector matches against and whether it is really on the screen.
 * System UI is left out.
 */
export function readTree(text, appId, { blank = null } = {}) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { lines: String(text ?? "").slice(0, 8000), nodes: [] };
  }
  const app = appId ? `${appId}:id/` : null;
  const lines = [];
  const nodes = [];
  const screen = box(doc.elements?.[0]?.b);
  const walk = (n, depth, parent, hidden) => {
    if (!n || typeof n !== "object") return;
    const rid = n.rid ?? "";
    if (/^com\.android\.(systemui|launcher3)/.test(rid)) return;
    const b = box(n.b);
    // `blank`: boxes a screenshot showed empty (blankBoxes in server.mjs): drawn nowhere, whatever their frame says.
    const gone = hidden || unseen(b, parent, screen) || (!!b && !!blank && blank.has(b.join(",")));
    const id = app && rid.startsWith(app) ? rid.slice(app.length) : rid;
    if (n.txt || n.a11y || n.hint || id) nodes.push({ text: n.txt ?? "", a11y: n.a11y ?? "", hint: n.hint ?? "", id, box: b, seen: !gone });
    const parts = [];
    if (n.txt) parts.push(`text="${n.txt}"`);
    if (n.a11y && n.a11y !== n.txt) parts.push(`a11y="${n.a11y}"`);
    if (n.hint) parts.push(`hint="${n.hint}"`);
    if (id) parts.push(`id=${id}`);
    const flags = ["clickable", "checked", "selected", "focused", "scroll"].filter((f) => n[f] === true);
    if (n.enabled === false) flags.push("disabled");
    if (!gone && (parts.length || flags.includes("clickable"))) {
      const cls = (n.cls ?? "").split(".").pop();
      lines.push(`${"  ".repeat(Math.min(depth, 6))}${cls} ${parts.join(" ")}${flags.length ? " [" + flags.join(",") + "]" : ""} ${n.b ?? ""}`.trimEnd());
    }
    for (const c of n.c ?? []) walk(c, depth + (parts.length && !gone ? 1 : 0), b && area(b) ? b : parent, gone);
  };
  for (const e of doc.elements ?? []) walk(e, 0, null, false);
  return { lines: lines.join("\n") || "(empty screen)", nodes, screen };
}

/**
 * Nodes that look the same to a selector (same text or label, same id) and are all said to be on the
 * screen. A list can keep a hidden second copy of every row after a reload: same labels, frames
 * inside the screen, nothing drawn there. Only a screenshot tells them apart.
 */
export function lookalikes(nodes) {
  const groups = new Map();
  for (const n of nodes) {
    if (!n.seen || !n.box) continue;
    const label = n.text || n.a11y;
    if (!label) continue;
    const key = `${label}\u0000${n.id}`;
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  return [...groups.values()].filter((g) => g.length > 1).flat();
}

/** A selector longer than this, or with a quantified group inside a quantifier (`(a+)+`), is matched as plain text. */
const MAX_PATTERN = 200;

/** Whether a pattern repeats a group that repeats inside: the shape that can take exponential time. */
function nestedQuantifier(pattern) {
  const p = pattern.replace(/\\./g, "_");
  const open = [];
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "(") open.push(i);
    else if (p[i] === ")") {
      const start = open.pop() ?? 0;
      if (/[*+{]/.test(p[i + 1] ?? "") && /[*+}]/.test(p.slice(start + 1, i))) return true;
    }
  }
  return false;
}

/** Maestro matches a selector's string as a regular expression over the whole value; a broken or costly one as plain text. */
export function matcher(pattern) {
  const s = String(pattern);
  if (s.length > MAX_PATTERN || nestedQuantifier(s)) return (v) => v === s;
  try {
    const re = new RegExp(`^(?:${s})$`, "s");
    return (v) => !!v && (re.test(v) || v === s);
  } catch {
    return (v) => v === s;
  }
}

/** Only a plain tap by text and/or id (first match) is guarded; anything finer (relations, index > 0, state) is left as written. */
const GUARDED = new Set(["text", "id", "index", "retryTapIfNoChange", "waitToSettleTimeoutMs", "label"]);

/**
 * A touch (tap, long press, double tap) that would land on a node that is not really on the screen: the same touch at the centre of
 * the one matching node that is. Null when the tap is fine as it is (or not one this can judge).
 */
/** The commands that touch an element found by a selector: each is guarded the same way. */
const TOUCHES = ["tapOn", "longPressOn", "doubleTapOn"];

export function guardTap(step, nodes) {
  if (!step || typeof step !== "object") return null;
  const cmd = TOUCHES.find((c) => c in step);
  if (!cmd) return null;
  const sel = typeof step[cmd] === "string" ? { text: step[cmd] } : step[cmd];
  if (!sel || typeof sel !== "object" || (!sel.text && !sel.id)) return null;
  if (Object.keys(sel).some((k) => !GUARDED.has(k)) || (sel.index !== undefined && Number(sel.index) !== 0)) return null;
  const byText = sel.text ? matcher(sel.text) : null;
  const byId = sel.id ? matcher(sel.id) : null;
  const hits = nodes.filter((n) => (!byText || byText(n.text) || byText(n.a11y) || byText(n.hint)) && (!byId || byId(n.id)));
  const seen = hits.filter((n) => n.seen && n.box);
  if (hits.length === seen.length || seen.length !== 1) return null;
  const [x1, y1, x2, y2] = seen[0].box;
  return { [cmd]: { point: `${Math.round((x1 + x2) / 2)},${Math.round((y1 + y2) / 2)}` } };
}

/** Keys whose value is a screen position: "x,y" or "x%,y%". */
const POSITION_KEYS = new Set(["point", "start", "end"]);
const roundPosition = (v) => v.replace(/(\d+\.\d+)/g, (n) => String(Math.round(Number(n))));

/**
 * Steps as Maestro takes them, from what an agent commonly writes: a position with decimals
 * ("93.5%,40%", which Maestro refuses: "For input string") is rounded, and an `a11y:` selector
 * (the label the screen list shows as a11y=) becomes `text:`, which is how Maestro matches a label.
 * Returns the steps and one plain line per change, for the agent.
 */
export function tidySteps(steps) {
  const notes = new Set();
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (typeof v === "string") {
      if (POSITION_KEYS.has(key) && /\d+\.\d+/.test(v)) {
        notes.add("positions with decimals were rounded (Maestro takes whole numbers)");
        return roundPosition(v);
      }
      return v;
    }
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "a11y" && !("text" in v) && typeof x === "string") {
        notes.add("`a11y:` was read as `text:` (Maestro matches a label with text:)");
        out.text = x;
        continue;
      }
      out[k] = walk(x, k);
    }
    return out;
  };
  return { steps: walk(steps, null), notes: [...notes] };
}
