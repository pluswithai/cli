/**
 * The device link wire protocol: JSON text frames for control and binary
 * frames for large bodies, over one WebSocket between this CLI and the
 * Pluswithai server.
 *
 *   hello     (CLI → server)  protocol version, this computer, its picked devices
 *   welcome   (server → CLI)  the version the server speaks; requests follow
 *   request   (server → CLI)  one call to relay to the local host
 *   response  (CLI → server)  the local host's answer
 *   devices   (CLI → server)  a picked device booted or stopped
 *   ack       (CLI → server)  how many chunks of a request's body arrived
 *   ping/pong                 liveness, sent by the CLI
 *   error     (CLI → server)  no answer from the local host for a request
 *             (server → CLI)  a request the server gave up on
 *
 * A body up to INLINE_BODY_BYTES travels inside its frame (`body` for text,
 * `bodyBase64` otherwise). A larger one is announced with `size` and follows
 * as binary frames of at most CHUNK_BYTES of payload:
 *
 *   16 bytes  request id (ASCII)
 *    4 bytes  chunk index, little-endian, from 0
 *    1 byte   flags (bit 0: last chunk)
 *    …        payload
 */
import { randomBytes } from "node:crypto";

export const PROTOCOL = 1;
export const INLINE_BODY_BYTES = 32 * 1024;
export const CHUNK_BYTES = 1024 * 1024;
export const MAX_BODY_BYTES = 100 * 1024 * 1024;
export const ID_LENGTH = 16;
export const CHUNK_HEADER_BYTES = ID_LENGTH + 4 + 1;
const LAST = 1;

/** A request id: 16 random hex characters. */
export const newRequestId = (): string => randomBytes(ID_LENGTH / 2).toString("hex");
const REQUEST_ID = /^[0-9a-f]{16}$/;
/** An HTTP method: letters only, so a request's line never carries anything else. */
const METHOD = /^[A-Za-z]{1,16}$/;

export type DeviceState = "booted" | "off";

/** A device this computer shares. */
export interface DeviceInfo {
  id: string;
  name: string;
  platform: "ios" | "android";
  model?: string;
  /** Its system version ("26.5"), when the computer knows it without starting the device (simulators). */
  os?: string;
  /** An Android phone on USB: one app session at a time, and no copy of it can be made. Absent from CLIs up to 0.7.0. */
  usb?: true;
  state: DeviceState;
}

export interface BodyFields {
  body?: string;
  bodyBase64?: string;
  size?: number;
}

export interface LinkHello {
  type: "hello";
  protocol: number;
  version: string;
  os: string;
  arch: string;
  ramGb: number;
  machine: { name: string };
  devices: DeviceInfo[];
  /** This CLI answers each chunk of a body with an `ack`, so the server sends no more than the line takes. */
  acks: true;
}

export interface LinkWelcome {
  type: "welcome";
  protocol: number;
  machineId: string;
}

export interface LinkRequest extends BodyFields {
  type: "request";
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** How long the local host may take, as the server's relay waits. */
  timeoutMs?: number;
}

export interface LinkResponse extends BodyFields {
  type: "response";
  id: string;
  status: number;
  headers: Record<string, string>;
}

export interface LinkDevices {
  type: "devices";
  devices: DeviceInfo[];
}

export interface LinkAck {
  type: "ack";
  id: string;
  chunks: number;
}

export interface LinkError {
  type: "error";
  id?: string;
  message: string;
}

export type LinkFrame = LinkHello | LinkWelcome | LinkRequest | LinkResponse | LinkDevices | LinkAck | LinkError | { type: "ping" } | { type: "pong" };

/** The frames the server sends; anything else is ignored. */
export type ServerFrame = LinkWelcome | LinkRequest | LinkError | { type: "pong" };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function headersOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k.toLowerCase()] = val;
  return out;
}

function bodyOf(raw: Record<string, unknown>): BodyFields | null {
  if (raw.size !== undefined) {
    if (typeof raw.size !== "number" || !Number.isInteger(raw.size) || raw.size < 1) return null;
    return { size: raw.size };
  }
  if (typeof raw.body === "string") return { body: raw.body };
  if (typeof raw.bodyBase64 === "string") return { bodyBase64: raw.bodyBase64 };
  return {};
}

/** The server frame a text message carries, or null when it is not one. */
export function parseServerFrame(text: string): ServerFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "welcome":
      if (typeof raw.protocol !== "number") return null;
      return { type: "welcome", protocol: raw.protocol, machineId: typeof raw.machineId === "string" ? raw.machineId : "" };
    case "request": {
      if (typeof raw.id !== "string" || !REQUEST_ID.test(raw.id)) return null;
      if (typeof raw.method !== "string" || !METHOD.test(raw.method) || typeof raw.path !== "string") return null;
      const body = bodyOf(raw);
      if (!body) return null;
      const timeoutMs = typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? { timeoutMs: raw.timeoutMs } : {};
      return { type: "request", id: raw.id, method: raw.method.toUpperCase(), path: raw.path, headers: headersOf(raw.headers), ...timeoutMs, ...body };
    }
    case "error":
      return {
        type: "error",
        ...(typeof raw.id === "string" ? { id: raw.id } : {}),
        message: typeof raw.message === "string" ? raw.message.slice(0, 500) : "unknown error",
      };
    case "pong":
      return { type: "pong" };
    default:
      return null;
  }
}

export const encodeFrame = (frame: LinkFrame): string => JSON.stringify(frame);

const TEXT_TYPE = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript)\b)|\+(json|xml)\b/i;

/** How a body travels: inline (text or base64) when small, else announced by its size. */
export function bodyFields(body: Uint8Array | null, contentType: string | undefined): BodyFields {
  if (!body || body.byteLength === 0) return {};
  if (body.byteLength > INLINE_BODY_BYTES) return { size: body.byteLength };
  if (contentType && TEXT_TYPE.test(contentType)) {
    try {
      return { body: new TextDecoder("utf-8", { fatal: true }).decode(body) };
    } catch {
      // Not UTF-8 after all: base64 below.
    }
  }
  return { bodyBase64: Buffer.from(body).toString("base64") };
}

/** An inline body as bytes (null when it is announced by size, or absent). */
export function inlineBody(fields: BodyFields): Uint8Array | null {
  if (typeof fields.body === "string") return new TextEncoder().encode(fields.body);
  if (typeof fields.bodyBase64 === "string") return new Uint8Array(Buffer.from(fields.bodyBase64, "base64"));
  return null;
}

/** The binary frames a body is sent in. */
export function* chunkFrames(id: string, body: Uint8Array, chunkBytes = CHUNK_BYTES): Generator<Uint8Array> {
  const idBytes = new TextEncoder().encode(id);
  if (idBytes.byteLength !== ID_LENGTH) throw new Error(`a request id is ${ID_LENGTH} ASCII characters`);
  const count = Math.max(1, Math.ceil(body.byteLength / chunkBytes));
  for (let index = 0; index < count; index++) {
    const part = body.subarray(index * chunkBytes, Math.min((index + 1) * chunkBytes, body.byteLength));
    const frame = new Uint8Array(CHUNK_HEADER_BYTES + part.byteLength);
    frame.set(idBytes, 0);
    const view = new DataView(frame.buffer);
    view.setUint32(ID_LENGTH, index, true);
    view.setUint8(ID_LENGTH + 4, index === count - 1 ? LAST : 0);
    frame.set(part, CHUNK_HEADER_BYTES);
    yield frame;
  }
}

export interface Chunk {
  id: string;
  index: number;
  last: boolean;
  payload: Uint8Array;
}

/** A binary frame's header and payload, or null when it is too short to be one. */
export function parseChunk(data: Uint8Array): Chunk | null {
  if (data.byteLength < CHUNK_HEADER_BYTES) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    id: new TextDecoder().decode(data.subarray(0, ID_LENGTH)),
    index: view.getUint32(ID_LENGTH, true),
    last: (view.getUint8(ID_LENGTH + 4) & LAST) === LAST,
    payload: data.subarray(CHUNK_HEADER_BYTES),
  };
}

export class BodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyError";
  }
}

/**
 * Collects one body's chunks, in order, until the last one; checks the announced size. The bytes go straight into
 * one buffer of that size, so many small chunks cost no more memory than the body itself.
 */
export class BodyAssembler {
  private body: Uint8Array | null = null;
  private received = 0;
  private next = 0;

  constructor(readonly size: number) {
    if (size > MAX_BODY_BYTES) throw new BodyError(`a body can be up to ${MAX_BODY_BYTES / 1024 / 1024} MiB`);
  }

  /** Adds a chunk; returns the whole body after the last one, else null. Throws BodyError on a broken sequence. */
  push(chunk: Chunk): Uint8Array | null {
    if (chunk.index !== this.next) throw new BodyError(`chunk ${chunk.index} arrived, ${this.next} was expected`);
    if (chunk.payload.byteLength > CHUNK_BYTES) throw new BodyError("a chunk carries more than 1 MiB");
    if (!chunk.last && chunk.payload.byteLength === 0) throw new BodyError("an empty chunk before the last one");
    if (this.received + chunk.payload.byteLength > this.size) throw new BodyError(`the body is larger than the ${this.size} bytes announced`);
    this.body ??= new Uint8Array(this.size);
    this.body.set(chunk.payload, this.received);
    this.received += chunk.payload.byteLength;
    this.next++;
    if (!chunk.last) return null;
    if (this.received !== this.size) throw new BodyError(`the body has ${this.received} bytes, ${this.size} were announced`);
    const out = this.body;
    this.body = null;
    return out;
  }
}
