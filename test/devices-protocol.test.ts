/** The device link wire format: frames, inline bodies, and chunked bodies with their 21-byte header. */
import { describe, expect, it } from "vitest";
import {
  BodyAssembler,
  BodyError,
  bodyFields,
  CHUNK_BYTES,
  CHUNK_HEADER_BYTES,
  chunkFrames,
  encodeFrame,
  inlineBody,
  INLINE_BODY_BYTES,
  MAX_BODY_BYTES,
  newRequestId,
  parseChunk,
  parseServerFrame,
} from "../src/devices/protocol.js";

const ID = "0123456789abcdef";

describe("parseServerFrame", () => {
  it("reads a welcome", () => {
    expect(parseServerFrame('{"type":"welcome","protocol":1,"machineId":"m-1"}')).toEqual({ type: "welcome", protocol: 1, machineId: "m-1" });
    expect(parseServerFrame('{"type":"welcome","protocol":2}')).toEqual({ type: "welcome", protocol: 2, machineId: "" });
    expect(parseServerFrame('{"type":"welcome"}')).toBeNull();
  });

  it("reads a request with each kind of body", () => {
    const base = { type: "request", id: ID, method: "post", path: "/s/a/act", headers: { "Content-Type": "application/json", "X-N": 1 } };
    expect(parseServerFrame(JSON.stringify({ ...base, body: "{}" }))).toEqual({ type: "request", id: ID, method: "POST", path: "/s/a/act", headers: { "content-type": "application/json" }, body: "{}" });
    expect(parseServerFrame(JSON.stringify({ ...base, bodyBase64: "AAE=" }))).toMatchObject({ bodyBase64: "AAE=" });
    expect(parseServerFrame(JSON.stringify({ ...base, size: 40000 }))).toMatchObject({ size: 40000 });
    expect(parseServerFrame(JSON.stringify({ ...base, headers: "nope" }))).toMatchObject({ headers: {} });
    expect(parseServerFrame(JSON.stringify(base))).not.toHaveProperty("body");
  });

  it("refuses a request it cannot trust", () => {
    const base = { type: "request", id: ID, method: "GET", path: "/x" };
    expect(parseServerFrame(JSON.stringify({ ...base, id: 7 }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, id: "short" }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, method: 1 }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, method: "" }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, method: "GET\u001b[2J" }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, method: "GET /x" }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, method: "A".repeat(17) }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, path: null }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, size: 0 }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, size: 1.5 }))).toBeNull();
    expect(parseServerFrame(JSON.stringify({ ...base, size: "9" }))).toBeNull();
  });

  it("reads errors (with and without a request id) and pongs; ignores the rest", () => {
    expect(parseServerFrame(JSON.stringify({ type: "error", id: ID, message: "gave up" }))).toEqual({ type: "error", id: ID, message: "gave up" });
    expect(parseServerFrame(JSON.stringify({ type: "error" }))).toEqual({ type: "error", message: "unknown error" });
    expect(parseServerFrame('{"type":"pong"}')).toEqual({ type: "pong" });
    expect(parseServerFrame('{"type":"hello"}')).toBeNull();
    expect(parseServerFrame("[1]")).toBeNull();
    expect(parseServerFrame("null")).toBeNull();
    expect(parseServerFrame("{nope")).toBeNull();
  });

  it("encodes frames as JSON", () => {
    expect(encodeFrame({ type: "ping" })).toBe('{"type":"ping"}');
  });
});

describe("request ids", () => {
  it("are 16 random hex characters", () => {
    const a = newRequestId();
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(newRequestId()).not.toBe(a);
  });
});

describe("bodies", () => {
  const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

  it("sends a small text body as text, other small bodies as base64, large ones by size", () => {
    expect(bodyFields(null, undefined)).toEqual({});
    expect(bodyFields(new Uint8Array(0), "text/plain")).toEqual({});
    expect(bodyFields(new TextEncoder().encode('{"a":1}'), "application/json; charset=utf-8")).toEqual({ body: '{"a":1}' });
    expect(bodyFields(new TextEncoder().encode("<x/>"), "application/vnd.x+xml")).toEqual({ body: "<x/>" });
    expect(bodyFields(new Uint8Array([0xff, 0xfe]), "text/plain")).toEqual({ bodyBase64: "//4=" });
    expect(bodyFields(new Uint8Array([1, 2]), "image/png")).toEqual({ bodyBase64: "AQI=" });
    expect(bodyFields(new Uint8Array([1, 2]), undefined)).toEqual({ bodyBase64: "AQI=" });
    expect(bodyFields(bytes(INLINE_BODY_BYTES), "text/plain")).toHaveProperty("body");
    expect(bodyFields(bytes(INLINE_BODY_BYTES + 1), "text/plain")).toEqual({ size: INLINE_BODY_BYTES + 1 });
  });

  it("reads an inline body back", () => {
    expect(inlineBody({ body: "hé" })).toEqual(new TextEncoder().encode("hé"));
    expect(inlineBody({ bodyBase64: "AQI=" })).toEqual(new Uint8Array([1, 2]));
    expect(inlineBody({ size: 3 })).toBeNull();
    expect(inlineBody({})).toBeNull();
  });

  it("chunks a body into frames of at most 1 MiB with id, index and the last flag", () => {
    const body = bytes(CHUNK_BYTES * 2 + 10);
    const frames = [...chunkFrames(ID, body)];
    expect(frames.map((f) => f.byteLength)).toEqual([CHUNK_HEADER_BYTES + CHUNK_BYTES, CHUNK_HEADER_BYTES + CHUNK_BYTES, CHUNK_HEADER_BYTES + 10]);
    const parsed = frames.map((f) => parseChunk(f)!);
    expect(parsed.map((c) => [c.id, c.index, c.last])).toEqual([
      [ID, 0, false],
      [ID, 1, false],
      [ID, 2, true],
    ]);
    // The header is the contract: 16 ASCII bytes, 4 LE bytes, 1 flag byte.
    expect(new TextDecoder().decode(frames[2]!.subarray(0, 16))).toBe(ID);
    expect(Array.from(frames[2]!.subarray(16, 21))).toEqual([2, 0, 0, 0, 1]);
    expect([...chunkFrames(ID, new Uint8Array(0))]).toHaveLength(1);
    expect(() => [...chunkFrames("short", body)]).toThrow(/16 ASCII/);
    expect(parseChunk(new Uint8Array(CHUNK_HEADER_BYTES - 1))).toBeNull();
  });

  it("assembles chunks in order and checks the announced size", () => {
    const body = new Uint8Array(25).map((_, i) => i);
    const chunks = [...chunkFrames(ID, body, 10)].map((f) => parseChunk(f)!);
    const a = new BodyAssembler(25);
    expect(a.push(chunks[0]!)).toBeNull();
    expect(a.push(chunks[1]!)).toBeNull();
    expect(a.push(chunks[2]!)).toEqual(body);
  });

  it("refuses a broken sequence", () => {
    const chunks = [...chunkFrames(ID, new Uint8Array(20), 10)].map((f) => parseChunk(f)!);
    expect(() => new BodyAssembler(20).push(chunks[1]!)).toThrow(BodyError);
    expect(() => new BodyAssembler(5).push(chunks[0]!)).toThrow(/larger than the 5 bytes/);
    const short = new BodyAssembler(30);
    short.push(chunks[0]!);
    expect(() => short.push(chunks[1]!)).toThrow(/20 bytes, 30 were announced/);
    expect(() => new BodyAssembler(MAX_BODY_BYTES + 1)).toThrow(/100 MiB/);
    const huge = { id: ID, index: 0, last: true, payload: new Uint8Array(CHUNK_BYTES + 1) };
    expect(() => new BodyAssembler(CHUNK_BYTES + 1).push(huge)).toThrow(/more than 1 MiB/);
  });

  it("refuses an empty chunk before the last one, and takes an empty last one", () => {
    const empty = (index: number, last: boolean) => ({ id: ID, index, last, payload: new Uint8Array(0) });
    expect(() => new BodyAssembler(10).push(empty(0, false))).toThrow(/empty chunk before the last one/);
    const a = new BodyAssembler(3);
    expect(a.push({ id: ID, index: 0, last: false, payload: new Uint8Array([1, 2, 3]) })).toBeNull();
    expect(a.push(empty(1, true))).toEqual(new Uint8Array([1, 2, 3]));
  });
});
