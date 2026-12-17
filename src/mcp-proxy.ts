/**
 * `pluswithai mcp`: a stdio MCP server that relays every JSON-RPC message
 * to the remote Pluswithai MCP endpoint (https://pluswithai.com/docs/ai-agents-mcp). The tools, their
 * validation and their permissions live on the server; this file only moves
 * messages, so it never goes out of date with them.
 *
 * stdout is the protocol: one JSON message per line, nothing else. Logs go
 * to stderr. Requests are relayed concurrently, so a long run_tests never
 * holds up a ping.
 */
import { ApiError, fetchWithBearer, type BearerSource } from "./client.js";
import { redact } from "./config.js";
import { VERSION } from "./version.js";
import { plain } from "./terminal.js";

export interface ProxyDeps {
  apiUrl: string;
  /** The API key, or the stored login (refreshed on its own). */
  auth: BearerSource;
  /** What to tell a client whose request got a 401. */
  unauthorizedHint: string;
  fetch: typeof fetch;
  /** Writes one protocol line (no trailing newline). */
  write(line: string): void;
  log(message: string): void;
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; result?: { protocolVersion?: unknown } };

/** Ours, not the spec's: -32000..-32099 is reserved for implementation errors. */
const UPSTREAM_ERROR = -32001;
/** One relayed request, answer included: generous, a long tool call is normal. */
export const MCP_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** At most this much of an error answer is read, and this much of its text shown. */
const MAX_ERROR_BODY = 64 * 1024;
const MAX_ERROR_TEXT = 200;

const reason = (e: unknown) => {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError" ? "timed out" : e instanceof Error ? e.message : String(e);
};

/** The start of a body, never more than `max` bytes of it. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel();
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, max));
}

export function createMcpProxy(deps: ProxyDeps) {
  const endpoint = `${deps.apiUrl}/mcp`;
  const host = new URL(deps.apiUrl).host;
  let protocolVersion: string | null = null;

  const emit = (message: unknown) => deps.write(JSON.stringify(message));

  /** Every request id in the outgoing message (a batch has several; notifications none). */
  const idsOf = (payload: Message | Message[]) =>
    (Array.isArray(payload) ? payload : [payload])
      .filter((m): m is Message => typeof m === "object" && m !== null && m.id !== undefined && m.id !== null)
      .map((m) => m.id!);

  const fail = (payload: Message | Message[], message: string) => {
    const clean = redact(plain(message));
    const ids = idsOf(payload);
    if (ids.length === 0) deps.log(clean);
    for (const id of ids) emit({ jsonrpc: "2.0", id, error: { code: UPSTREAM_ERROR, message: clean } });
  };

  const deliver = (message: Message) => {
    if (typeof message !== "object" || message === null) return;
    if (typeof message.result?.protocolVersion === "string") protocolVersion = message.result.protocolVersion;
    emit(message);
  };

  async function handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let payload: Message | Message[];
    try {
      payload = JSON.parse(line) as Message | Message[];
    } catch {
      emit({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the line is not JSON" } });
      return;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": `pluswithai-cli/${VERSION} (mcp)`,
    };
    if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;

    const doFetch = deps.fetch;
    let res: Response;
    try {
      res = await fetchWithBearer(doFetch, deps.auth, endpoint, { method: "POST", headers, body: line }, MCP_REQUEST_TIMEOUT_MS);
    } catch (e) {
      // The login could not give a token: its message already says why.
      if (e instanceof ApiError) fail(payload, `Pluswithai: ${e.message}${e.status === 401 ? ` ${deps.unauthorizedHint}` : ""}`);
      else fail(payload, `Pluswithai: Could not reach ${host}: ${reason(e)}`);
      return;
    }

    if (res.status === 202) return;
    let text: string;
    try {
      text = res.ok ? await res.text() : await readCapped(res, MAX_ERROR_BODY);
    } catch (e) {
      fail(payload, `Pluswithai: The answer from ${host} broke off: ${reason(e)}`);
      return;
    }
    if (!res.ok) {
      let detail = "";
      try {
        const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
        detail = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : "";
      } catch {
        detail = "";
      }
      const hint = res.status === 401 ? `. ${deps.unauthorizedHint}` : "";
      // Its own period goes: the hint below adds one.
      if (res.status === 401 && deps.auth.unauthorized) detail = deps.auth.unauthorized.replace(/\.$/, "");
      fail(payload, `Pluswithai: ${res.status} ${(detail || res.statusText || "request failed").slice(0, MAX_ERROR_TEXT)}${hint}`);
      return;
    }

    if ((res.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
      for (const raw of text.split("\n")) {
        if (!raw.startsWith("data:")) continue;
        try {
          deliver(JSON.parse(raw.slice(5).trim()) as Message);
        } catch {
          fail(payload, `Pluswithai: Unexpected response from ${host}`);
          return;
        }
      }
      return;
    }
    let body: Message | Message[];
    try {
      body = JSON.parse(text) as Message | Message[];
    } catch {
      fail(payload, `Pluswithai: Unexpected response from ${host}`);
      return;
    }
    for (const message of Array.isArray(body) ? body : [body]) deliver(message);
  }

  /** One line, relayed; whatever goes wrong is told to the client, never a crash of the whole server. */
  async function relayLine(line: string): Promise<void> {
    try {
      await handleLine(line);
    } catch (e) {
      deps.log(redact(plain(`Pluswithai: ${e instanceof Error ? e.message : String(e)}`)));
    }
  }

  return { handleLine: relayLine };
}

/** Relays every line until stdin closes, then waits for the answers still in flight. */
export async function runMcpProxy(deps: ProxyDeps & { lines: AsyncIterable<string> }): Promise<number> {
  const proxy = createMcpProxy(deps);
  const inFlight = new Set<Promise<void>>();
  for await (const line of deps.lines) {
    const p = proxy.handleLine(line).finally(() => inFlight.delete(p));
    inFlight.add(p);
  }
  await Promise.all(inFlight);
  return 0;
}
