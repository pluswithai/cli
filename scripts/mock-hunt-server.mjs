#!/usr/bin/env node
/**
 * A local stand-in for the Pluswithai API's bug-hunt routes, to try the CLI without a real
 * account or credits. Not part of the npm package.
 *
 *   node scripts/mock-hunt-server.mjs                       # http://127.0.0.1:8789
 *   PLUSWITHAI_API_URL=http://127.0.0.1:8789 PLUSWITHAI_API_KEY=pwai_mockmockmockmockmockmock \
 *     node dist/bin.js hunt demo-shop --new-project --url https://staging.example.com --agents 6
 *
 * Env: PORT (8789), HUNT_SECONDS (75: how long a simulated hunt lasts), POOL (15: the account's agents),
 * BUSY_SECONDS (0: the whole pool is taken this long after the server starts, to try --wait / --no-wait),
 * STOP_DRAIN_SECONDS (4: a stopped hunt reads "running" this long, as the API's does while its agents finish a step).
 * Routes: POST /projects, POST /projects/:p/agent/hunt, GET /projects/:p/agent/hunt/:sessionId?since=N,
 * POST /projects/:p/agent/hunt/:sessionId/stop, GET /me.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const PORT = Number(process.env.PORT ?? 8789);
const HUNT_MS = Number(process.env.HUNT_SECONDS ?? 75) * 1000;
const POOL = Number(process.env.POOL ?? 15);
/** After a stop, the hunt reads "running" this long while its agents finish their current step (as the API does). */
const STOP_DRAIN_MS = Number(process.env.STOP_DRAIN_SECONDS ?? 4) * 1000;
const BUSY_UNTIL = Date.now() + Number(process.env.BUSY_SECONDS ?? 0) * 1000;

const AREAS = ["Checkout", "Cart & coupons", "Account settings", "Search & filters", "Orders history", "Wishlist", "Product pages", "Sign up & sign in", "Addresses", "Reviews", "Gift cards", "Notifications"];
const BUGS = [
  { area: "Checkout", severity: "high", title: "Placing an order with an expired card shows a success page and empties the cart", steps: ["Add any product", "Pay with card 4000 0000 0000 0069", "Press Place order"], expected: "A payment error, the cart kept", actual: "\"Thank you for your order\" and an empty cart; no order in Orders" },
  { area: "Cart & coupons", severity: "high", title: "Applying two coupons charges the full price at checkout", steps: ["Apply WELCOME10", "Apply FREESHIP", "Go to checkout"], expected: "Both discounts in the total", actual: "The total goes back to the full price" },
  { area: "Account settings", severity: "medium", title: "Saving the profile with an empty phone shows \"Saved\" but keeps the old one", steps: ["Open Account settings", "Clear Phone", "Press Save"], expected: "The phone removed, or an error", actual: "\"Saved\", and the old phone is still there after a reload" },
  { area: "Orders history", severity: "low", title: "Order date shows \"Invalid Date\" for orders older than a year", steps: ["Open Orders", "Scroll to 2025"], expected: "The order's date", actual: "\"Invalid Date\"" },
  { area: "Search & filters", severity: "medium", title: "Clearing the price filter keeps the old results until the page is reloaded", steps: ["Search \"jacket\"", "Set price 50–100", "Press Clear"], expected: "Every jacket again", actual: "Only the 50–100 results stay" },
  { area: "Wishlist", severity: "low", title: "Removing the last wishlist item leaves an empty card with a broken image", steps: ["Add one item to the wishlist", "Remove it"], expected: "\"Your wishlist is empty\"", actual: "An empty card with a broken image" },
  // A duplicate of the coupon bug above: the API never lists it.
  { area: "Cart & coupons", severity: "medium", title: "The second coupon is ignored at checkout", outcome: "duplicate", steps: ["Apply two coupons", "Go to checkout"], expected: "Both discounts", actual: "One discount" },
  { area: "Sign up & sign in", severity: "high", title: "Signing up with an email in capitals creates a second account for the same address", steps: ["Sign up as Ana@Example.com", "Sign up again as ana@example.com"], expected: "\"This email already has an account\"", actual: "Two accounts" },
];

const projects = new Set(["demo-shop"]);
const hunts = new Map();

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
/** When a hunt ends: its planned end, or when it was stopped. */
/** A public, signed live-view page (fake token; the mock serves no such page). */
const watchUrl = (sessionId) => `https://pluswithai.com/watch/lv_${Buffer.from(sessionId).toString("base64url")}${randomBytes(9).toString("base64url")}`;
const endOf = (h) => Math.min(h.startedAt + HUNT_MS, h.stoppedAt ?? Infinity);
const inUse = (now) => (now < BUSY_UNTIL ? POOL : [...hunts.values()].filter((h) => now < endOf(h)).reduce((n, h) => n + h.granted, 0));

/** The hunt's timeline, decided when it starts: when each agent takes which area, when bugs land and get checked. */
function plan(granted, startedAt) {
  const events = [];
  const at = (f) => startedAt + Math.round(f * HUNT_MS);
  events.push({ at: at(0), type: "hunt-started" });
  const areas = AREAS.slice(0, Math.max(granted + 2, 6));
  // Each agent hunts areas back to back; areas are dealt round-robin.
  const perAgent = Array.from({ length: granted }, () => []);
  areas.forEach((a, i) => perAgent[i % granted].push(a));
  perAgent.forEach((list, i) => {
    // A hunt by one agent has no team: its lead hunts.
    const agent = granted === 1 ? "lead" : `agent${i + 1}`;
    const slot = 0.85 / Math.max(1, list.length);
    list.forEach((area, j) => {
      const start = 0.03 + i * 0.015 + j * slot;
      // Only verified bugs reach the API: the duplicate and the sign-up report are never listed.
      // A bug appears when its verification ends.
      const bugs = BUGS.filter((b) => b.area === area && !b.outcome && !b.title.startsWith("Signing up"));
      events.push({ at: at(start), type: "area-started", agent, area });
      bugs.forEach((b, k) => {
        const verified = Math.min(0.97, start + slot * (0.35 + 0.2 * k) + 0.12);
        const id = `c_${randomBytes(4).toString("hex")}`;
        events.push({ at: at(verified), type: "bug", bugId: id, severity: b.severity, area, agent, title: b.title, _bug: { ...b, id, agent } });
      });
      events.push({ at: at(start + slot * 0.95), type: "area-finished", agent, area, bugs: bugs.length });
    });
  });
  events.push({ at: startedAt + HUNT_MS, type: "hunt-finished", status: "done" });
  events.sort((a, b) => a.at - b.at);
  events.forEach((e, i) => (e.seq = i + 1));
  return { areas, events };
}

function snapshot(h, since, now) {
  const end = endOf(h);
  const stopped = h.stoppedAt !== undefined && h.stoppedAt < h.startedAt + HUNT_MS;
  let seen = h.events.filter((e) => e.at <= Math.min(now, end) && !(stopped && e.type === "hunt-finished"));
  if (stopped && now >= end) seen = [...seen, { seq: (seen.at(-1)?.seq ?? 0) + 1, at: end, type: "hunt-finished", status: "stopped" }];
  const bugs = new Map();
  const team = new Map(h.granted === 1 ? [] : Array.from({ length: h.granted }, (_, i) => [`agent${i + 1}`, { agent: `agent${i + 1}`, area: null, status: "waiting", bugs: 0, severity: null }]));
  let done = 0;
  for (const e of seen) {
    const member = team.get(e.agent) ?? {};
    // A row counts the bugs of the area it is on, with the worst of them (as the API's snapshot does).
    if (e.type === "area-started") Object.assign(member, { area: e.area, status: "hunting", bugs: 0, severity: null });
    if (e.type === "area-finished") {
      done++;
      Object.assign(member, { status: "done" });
    }
    if (e.type === "bug") {
      const b = e._bug;
      const rank = { high: 0, medium: 1, low: 2 };
      member.bugs = (member.bugs ?? 0) + 1;
      member.severity = member.severity && rank[member.severity] <= rank[b.severity] ? member.severity : b.severity;
      const videoUrl = `https://pluswithaiusercontent.com/e/${b.id.slice(2)}${randomBytes(6).toString("hex")}`;
      bugs.set(b.id, { id: b.id, title: b.title, severity: b.severity, videoUrl, steps: b.steps, expected: b.expected, actual: b.actual });
    }
  }
  const finished = now >= end;
  // A bug event carries its id, title and severity; the plan's area and agent stay here.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped from the event on purpose
  const strip = ({ _bug, ...e }) => (e.type === "bug" ? { seq: e.seq, at: e.at, type: e.type, bugId: e.bugId, severity: e.severity, title: e.title } : e);
  return {
    sessionId: h.sessionId,
    status: finished ? (stopped ? "stopped" : "done") : "running",
    startedAt: h.startedAt,
    endedAt: finished ? end : null,
    site: h.url,
    agents: { requested: h.requested, granted: h.granted },
    team: [...team.values()],
    areas: { total: h.areas.length, done, left: h.areas.length - done },
    creditsUsed: Math.round(1144 * Math.min(1, (Math.min(now, end) - h.startedAt) / HUNT_MS) * (h.granted / 15)) + 12,
    bugs: [...bugs.values()],
    seq: seen.length ? seen[seen.length - 1].seq : 0,
    watchUrl: watchUrl(h.sessionId),
    events: seen.filter((e) => e.seq > since).map(strip),
    summary: finished && !stopped
      ? {
          text: "The checkout is the weakest part: an expired card ends in a success page and two coupons undo each other, so orders can be lost or charged wrongly. Account settings accept an empty phone without saving it. Search, the product pages and the wishlist held up apart from small display issues.",
          notCovered: ["Admin panel (needs an admin account)"],
        }
      : null,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const auth = req.headers.authorization ?? "";
  if (!/^Bearer pwai_[A-Za-z0-9_-]{16,}$/.test(auth)) return json(res, 401, { error: "Invalid API key" });
  let body = {};
  if (req.method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { return json(res, 400, { error: "Body is not JSON" }); }
  }
  const now = Date.now();
  if (req.method === "GET" && url.pathname === "/me") return json(res, 200, { userId: "mock", email: null });
  if (req.method === "POST" && url.pathname === "/projects") {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.name ?? "")) return json(res, 400, { error: "Invalid project name" });
    if (projects.has(body.name)) return json(res, 409, { error: `A project called "${body.name}" already exists.` });
    projects.add(body.name);
    return json(res, 201, { name: body.name, url: body.url });
  }
  let m = url.pathname.match(/^\/projects\/([^/]+)\/agent\/hunt$/);
  if (m && req.method === "POST") {
    if (!projects.has(decodeURIComponent(m[1]))) return json(res, 404, { error: "Project not found" });
    if (!/^https?:\/\//.test(body.url ?? "")) return json(res, 400, { error: "url must be an http(s) address" });
    const requested = Number.isInteger(body.agents) ? body.agents : 6;
    if (requested < 1 || requested > POOL) return json(res, 400, { error: `agents must be from 1 to ${POOL}` });
    const free = POOL - inUse(now);
    const pool = body.pool ?? "available";
    if (free < requested && (pool !== "available" || free < 1)) {
      return json(res, 409, { error: `The account's ${POOL} hunting agents are busy: ${POOL - free} in use, ${free} free, ${requested} asked for.`, pool: { max: POOL, inUse: POOL - free, free }, retryAfterSeconds: 5 });
    }
    const granted = Math.min(requested, free);
    const sessionId = `s${randomBytes(3).toString("hex")}`;
    const { areas, events } = plan(granted, now);
    hunts.set(sessionId, { sessionId, project: m[1], url: body.url, requested, granted, startedAt: now, areas, events });
    return json(res, 202, { sessionId, jobId: `job_${sessionId}`, status: "running", agents: { requested, granted, pool: POOL, inUse: inUse(now) }, watchUrl: watchUrl(sessionId) });
  }
  m = url.pathname.match(/^\/projects\/([^/]+)\/agent\/hunt\/([^/]+)\/stop$/);
  if (m && req.method === "POST") {
    const h = hunts.get(decodeURIComponent(m[2]));
    if (!h) return json(res, 404, { error: "Hunt not found" });
    // Stopping an ended hunt changes nothing: the answer is its own status.
    if (now < endOf(h) && h.stoppedAt === undefined) h.stoppedAt = Math.min(now + STOP_DRAIN_MS, h.startedAt + HUNT_MS);
    return json(res, 200, { sessionId: h.sessionId, status: snapshot(h, 0, now).status });
  }
  m = url.pathname.match(/^\/projects\/([^/]+)\/agent\/hunt\/([^/]+)$/);
  if (m && req.method === "GET") {
    const h = hunts.get(decodeURIComponent(m[2]));
    if (!h) return json(res, 404, { error: "Hunt not found" });
    return json(res, 200, snapshot(h, Number(url.searchParams.get("since") ?? 0) || 0, now));
  }
  return json(res, 404, { error: `No route ${req.method} ${url.pathname}` });
});

server.listen(PORT, "127.0.0.1", () => {
  process.stderr.write(`mock hunt API on http://127.0.0.1:${PORT} · pool ${POOL} · hunts last ${HUNT_MS / 1000}s${BUSY_UNTIL > Date.now() ? ` · pool busy for ${process.env.BUSY_SECONDS}s` : ""}\n`);
});
