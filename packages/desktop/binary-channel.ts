/**
 * Zero-copy binary framing protocol and bidirectional credit-based streaming IPC channels for Deno
 * Desktop (`src/desktop/binary-channel.ts`).
 *
 * Wire format (24-byte big-endian fixed header, no base64 encoding):
 * - Bytes 0..3 (`uint32`): Magic {@linkcode BINARY_FRAME_MAGIC} (`0x44584246`, `"DXBF"`)
 * - Byte 4 (`uint8`): Protocol version ({@linkcode BINARY_FRAME_VERSION}, `1`)
 * - Byte 5 (`uint8`): Frame type code (`DATA`, `ACK`, `END`, `ERROR`, `RPC_REQ`, `RPC_RES`)
 * - Bytes 6..7 (`uint16`): Flags (bit 0 = has UTF-8 JSON metadata header)
 * - Bytes 8..11 (`uint32`): Channel / stream id (`0` for standalone binary RPC)
 * - Bytes 12..15 (`uint32`): Sequence number (`DATA`/`RPC_*`) or granted credits (`ACK`)
 * - Bytes 16..19 (`uint32`): Metadata byte length (`metaLength`)
 * - Bytes 20..23 (`uint32`): Raw binary payload byte length (`payloadLength`)
 * - Bytes `24 .. 24 + metaLength - 1`: UTF-8 JSON header metadata (optional)
 * - Bytes `24 + metaLength .. 24 + metaLength + payloadLength - 1`: Raw binary payload bytes
 *
 * Decoding returns a `Uint8Array.subarray` view directly over the input buffer so payload bytes
 * are never copied or base64-encoded. In-process transports pass `Uint8Array` references directly
 * without serialization.
 *
 * Client-safe: web APIs only, no Deno APIs, nothing runs at import.
 *
 * @module
 */

/** Magic 4-byte header identifying a denext binary IPC frame (`"DXBF"`). */
export const BINARY_FRAME_MAGIC = 0x44584246;
/** Current binary framing protocol version. */
export const BINARY_FRAME_VERSION = 1;
/** Fixed header size in bytes. */
export const BINARY_FRAME_HEADER_BYTES = 24;
/** Default backpressure high-water mark (in-flight chunks before `send()` waits for `ACK`). */
export const DEFAULT_HIGH_WATER_MARK = 16;

/** Flag bit indicating the frame includes a UTF-8 JSON metadata header. */
const FLAG_HAS_META = 0x0001;
/** Maximum allowed metadata header length (256 KiB). */
const MAX_META_BYTES = 256 * 1024;
/** Default maximum allowed binary frame payload length (64 MiB). */
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
/** Buffer compaction threshold above which an empty decoder buffer is released (64 KiB). */
const DECODER_SHRINK_THRESHOLD = 64 * 1024;
/** Empty byte slice reused for payload-less control frames. */
const EMPTY_BYTES = new Uint8Array(0);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** All supported binary IPC frame types. */
export const BINARY_FRAME_TYPES = [
  "DATA",
  "ACK",
  "END",
  "ERROR",
  "RPC_REQ",
  "RPC_RES",
] as const;

/** Discriminator for a binary IPC frame. */
export type BinaryFrameType = typeof BINARY_FRAME_TYPES[number];

const TYPE_TO_CODE: Readonly<Record<BinaryFrameType, number>> = {
  DATA: 0x01,
  ACK: 0x02,
  END: 0x03,
  ERROR: 0x04,
  RPC_REQ: 0x05,
  RPC_RES: 0x06,
};

const CODE_TO_TYPE: Readonly<Record<number, BinaryFrameType>> = {
  0x01: "DATA",
  0x02: "ACK",
  0x03: "END",
  0x04: "ERROR",
  0x05: "RPC_REQ",
  0x06: "RPC_RES",
};

/** Optional structured header metadata attached to a binary frame. */
export type BinaryFrameMeta = Readonly<Record<string, unknown>>;

/** A decoded binary IPC frame whose `payload` is a zero-copy `Uint8Array` view. */
export interface BinaryFrame {
  /** Protocol version ({@linkcode BINARY_FRAME_VERSION}). */
  readonly version: number;
  /** Frame type (`DATA`, `ACK`, `END`, `ERROR`, `RPC_REQ`, `RPC_RES`). */
  readonly type: BinaryFrameType;
  /** Header flags bitmask. */
  readonly flags: number;
  /** Logical channel or stream id (`0` for standalone RPC). */
  readonly channelId: number;
  /** Monotonic sequence number, or granted credit count on `ACK` frames. */
  readonly seq: number;
  /** Decoded header metadata, when present. */
  readonly meta?: BinaryFrameMeta;
  /** Raw binary payload view (zero-copy `subarray` when decoded from a frame buffer). */
  readonly payload: Uint8Array;
}

/** Input accepted by {@linkcode encodeBinaryFrame}. */
export interface BinaryFrameInput {
  /** Frame type. */
  readonly type: BinaryFrameType;
  /** Channel or stream id (unsigned 32-bit integer, default `0`). */
  readonly channelId?: number;
  /** Sequence number or credit count (unsigned 32-bit integer, default `0`). */
  readonly seq?: number;
  /** Custom header flags (unsigned 16-bit integer, default `0`). */
  readonly flags?: number;
  /** Optional JSON-serializable header metadata. */
  readonly meta?: BinaryFrameMeta;
  /** Optional raw binary payload (never base64-encoded). */
  readonly payload?: Uint8Array | ArrayBuffer | ArrayBufferView;
}

/**
 * View `data` as a `Uint8Array` without copying its underlying bytes.
 *
 * @param data A `Uint8Array`, `ArrayBuffer`, or `ArrayBufferView`.
 * @returns The same `Uint8Array`, or a zero-copy view over the same buffer.
 */
export function toUint8Array(data: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Assert an unsigned integer within `[0, max]`. */
function assertUint(value: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`binary frame ${name} must be an integer in [0, ${max}]`);
  }
  return value;
}

/**
 * Encode a {@linkcode BinaryFrameInput} into a raw binary wire frame (`Uint8Array`) without
 * base64 encoding.
 *
 * @param input Frame type, optional channel/sequence/metadata, and raw binary payload.
 * @returns The encoded binary frame bytes.
 */
export function encodeBinaryFrame(input: BinaryFrameInput): Uint8Array {
  const typeCode = TYPE_TO_CODE[input.type];
  if (typeCode === undefined) {
    throw new TypeError(`unknown binary frame type: ${String(input.type)}`);
  }
  const channelId = assertUint(input.channelId ?? 0, 0xffff_ffff, "channelId");
  const seq = assertUint(input.seq ?? 0, 0xffff_ffff, "seq");
  const rawFlags = assertUint(input.flags ?? 0, 0xffff, "flags");
  const metaBytes = input.meta !== undefined
    ? textEncoder.encode(JSON.stringify(input.meta))
    : EMPTY_BYTES;
  if (metaBytes.byteLength > MAX_META_BYTES) {
    throw new RangeError(`binary frame metadata exceeds ${MAX_META_BYTES} bytes`);
  }
  const flags = metaBytes.byteLength > 0 ? (rawFlags | FLAG_HAS_META) : (rawFlags & ~FLAG_HAS_META);
  const payloadBytes = input.payload !== undefined ? toUint8Array(input.payload) : EMPTY_BYTES;
  const totalBytes = BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength + payloadBytes.byteLength;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, BINARY_FRAME_MAGIC, false);
  view.setUint8(4, BINARY_FRAME_VERSION);
  view.setUint8(5, typeCode);
  view.setUint16(6, flags, false);
  view.setUint32(8, channelId, false);
  view.setUint32(12, seq, false);
  view.setUint32(16, metaBytes.byteLength, false);
  view.setUint32(20, payloadBytes.byteLength, false);
  if (metaBytes.byteLength > 0) out.set(metaBytes, BINARY_FRAME_HEADER_BYTES);
  if (payloadBytes.byteLength > 0) {
    out.set(payloadBytes, BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength);
  }
  return out;
}

/** Assert a valid `maxPayloadBytes` bound in `[0, 0xffff_ffff]`. */
function assertMaxPayloadBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`maxPayloadBytes must be an integer in [0, ${0xffff_ffff}]`);
  }
  return value;
}

/** Inspect the total frame length of a buffer holding at least the 24-byte header. */
function inspectFrameHeader(
  bytes: Uint8Array,
  maxPayloadBytes: number = DEFAULT_MAX_PAYLOAD_BYTES,
): {
  readonly version: number;
  readonly type: BinaryFrameType;
  readonly flags: number;
  readonly channelId: number;
  readonly seq: number;
  readonly metaLength: number;
  readonly payloadLength: number;
  readonly totalLength: number;
} {
  if (bytes.byteLength < BINARY_FRAME_HEADER_BYTES) {
    throw new RangeError(
      `truncated binary frame header: expected at least ${BINARY_FRAME_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, BINARY_FRAME_HEADER_BYTES);
  const magic = view.getUint32(0, false);
  if (magic !== BINARY_FRAME_MAGIC) {
    throw new TypeError(`invalid binary frame magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint8(4);
  if (version !== BINARY_FRAME_VERSION) {
    throw new TypeError(`unsupported binary frame version: ${version}`);
  }
  const typeCode = view.getUint8(5);
  const type = CODE_TO_TYPE[typeCode];
  if (type === undefined) {
    throw new TypeError(`unknown binary frame type code: 0x${typeCode.toString(16)}`);
  }
  const flags = view.getUint16(6, false);
  const channelId = view.getUint32(8, false);
  const seq = view.getUint32(12, false);
  const metaLength = view.getUint32(16, false);
  if (metaLength > MAX_META_BYTES) {
    throw new RangeError(`binary frame metadata exceeds ${MAX_META_BYTES} bytes`);
  }
  const payloadLength = view.getUint32(20, false);
  if (payloadLength > maxPayloadBytes) {
    throw new RangeError(
      `binary frame payload exceeds ${maxPayloadBytes} bytes (got ${payloadLength})`,
    );
  }
  const totalLength = BINARY_FRAME_HEADER_BYTES + metaLength + payloadLength;
  return { version, type, flags, channelId, seq, metaLength, payloadLength, totalLength };
}

/**
 * Decode a single binary IPC frame from `raw`. The returned `payload` is a zero-copy
 * `Uint8Array.subarray` view over `raw`'s underlying `ArrayBuffer`.
 *
 * @param raw Encoded frame bytes (`Uint8Array` or `ArrayBuffer`).
 * @param maxPayloadBytes Maximum permitted payload length in bytes (default 64 MiB).
 * @returns The decoded {@linkcode BinaryFrame}.
 */
export function decodeBinaryFrame(
  raw: Uint8Array | ArrayBuffer,
  maxPayloadBytes: number = DEFAULT_MAX_PAYLOAD_BYTES,
): BinaryFrame {
  const cap = assertMaxPayloadBytes(maxPayloadBytes);
  const bytes = toUint8Array(raw);
  const header = inspectFrameHeader(bytes, cap);
  if (bytes.byteLength < header.totalLength) {
    throw new RangeError(
      `truncated binary frame: expected ${header.totalLength} bytes, got ${bytes.byteLength}`,
    );
  }
  const metaStart = BINARY_FRAME_HEADER_BYTES;
  const payloadStart = metaStart + header.metaLength;
  const payloadEnd = payloadStart + header.payloadLength;
  let meta: BinaryFrameMeta | undefined;
  if (header.metaLength > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(bytes.subarray(metaStart, payloadStart)));
    } catch (err) {
      throw new TypeError(
        `invalid binary frame metadata JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TypeError("binary frame metadata must be a JSON object");
    }
    meta = parsed as BinaryFrameMeta;
  }
  const payload = bytes.subarray(payloadStart, payloadEnd);
  return {
    version: header.version,
    type: header.type,
    flags: header.flags,
    channelId: header.channelId,
    seq: header.seq,
    ...(meta !== undefined ? { meta } : {}),
    payload,
  };
}

/**
 * Streaming binary frame decoder that handles arbitrarily chunked or coalesced byte streams while
 * preserving zero-copy `subarray` slices whenever a pushed chunk contains complete frames. Uses
 * geometric buffer growth so incremental chunks remain amortized O(N).
 */
export class BinaryFrameDecoder {
  readonly #maxPayloadBytes: number;
  #buf: Uint8Array = EMPTY_BYTES;
  #head = 0;
  #tail = 0;

  /**
   * Create a streaming binary frame decoder.
   *
   * @param options Optional payload size limit (`maxPayloadBytes`, default 64 MiB).
   */
  constructor(options: { readonly maxPayloadBytes?: number } = {}) {
    this.#maxPayloadBytes = assertMaxPayloadBytes(
      options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
    );
  }

  /** Unparsed bytes currently buffered waiting for the rest of a frame. */
  get bufferedBytes(): number {
    return this.#tail - this.#head;
  }

  /** Discard any buffered partial bytes. */
  reset(): void {
    this.#buf = EMPTY_BYTES;
    this.#head = 0;
    this.#tail = 0;
  }

  /**
   * Feed a new byte chunk and decode every complete frame now available.
   *
   * @param chunk Incoming bytes.
   * @returns Zero or more decoded {@linkcode BinaryFrame} values in arrival order.
   */
  push(chunk: Uint8Array | ArrayBuffer): BinaryFrame[] {
    const incoming = toUint8Array(chunk);
    if (incoming.byteLength === 0) return [];
    if (this.#head === this.#tail) {
      return this.#pushFastPath(incoming);
    }
    this.#append(incoming);
    return this.#drainBuffered();
  }

  #pushFastPath(incoming: Uint8Array): BinaryFrame[] {
    const frames: BinaryFrame[] = [];
    let offset = 0;
    while (incoming.byteLength - offset >= BINARY_FRAME_HEADER_BYTES) {
      const slice = incoming.subarray(offset);
      const header = inspectFrameHeader(slice, this.#maxPayloadBytes);
      if (slice.byteLength < header.totalLength) break;
      frames.push(decodeBinaryFrame(slice.subarray(0, header.totalLength), this.#maxPayloadBytes));
      offset += header.totalLength;
    }
    if (offset < incoming.byteLength) {
      this.#append(incoming.subarray(offset));
    }
    return frames;
  }

  #drainBuffered(): BinaryFrame[] {
    const frames: BinaryFrame[] = [];
    while (this.#tail - this.#head >= BINARY_FRAME_HEADER_BYTES) {
      const slice = this.#buf.subarray(this.#head, this.#tail);
      const header = inspectFrameHeader(slice, this.#maxPayloadBytes);
      if (slice.byteLength < header.totalLength) break;
      const frameBytes = this.#buf.slice(this.#head, this.#head + header.totalLength);
      frames.push(decodeBinaryFrame(frameBytes, this.#maxPayloadBytes));
      this.#head += header.totalLength;
    }
    if (this.#head === this.#tail) {
      this.#head = 0;
      this.#tail = 0;
      if (this.#buf.byteLength > DECODER_SHRINK_THRESHOLD) {
        this.#buf = EMPTY_BYTES;
      }
    }
    return frames;
  }

  #append(incoming: Uint8Array): void {
    const len = this.#tail - this.#head;
    const needed = len + incoming.byteLength;
    if (needed <= this.#buf.byteLength - this.#head) {
      this.#buf.set(incoming, this.#tail);
      this.#tail += incoming.byteLength;
      return;
    }
    if (
      this.#head > 0 && needed <= this.#buf.byteLength && this.#head >= this.#buf.byteLength / 2
    ) {
      this.#buf.copyWithin(0, this.#head, this.#tail);
      this.#head = 0;
      this.#tail = len;
      this.#buf.set(incoming, this.#tail);
      this.#tail += incoming.byteLength;
      return;
    }
    const newCap = Math.max(needed, this.#buf.byteLength * 2, 1024);
    const next = new Uint8Array(newCap);
    if (len > 0) next.set(this.#buf.subarray(this.#head, this.#tail), 0);
    next.set(incoming, len);
    this.#buf = next;
    this.#head = 0;
    this.#tail = needed;
  }
}

// --- Transports --------------------------------------------------------------

/** Low-level frame transport backing a {@linkcode Channel} or multiplexer. */
export interface BinaryFrameTransport {
  /** Transmit a single frame to the peer. */
  send(frame: BinaryFrame): void;
  /** Subscribe to incoming frames from the peer. Returns an unsubscribe function. */
  onFrame(listener: (frame: BinaryFrame) => void): () => void;
  /** Subscribe to transport closure or failure. Returns an unsubscribe function. */
  onClose?(listener: (reason?: Error) => void): () => void;
  /** Close the underlying transport. */
  close?(): void;
  /** Whether payloads cross this transport without copying (`Uint8Array` reference preserved). */
  readonly zeroCopy?: boolean;
}

/**
 * Create a connected pair of in-process {@linkcode BinaryFrameTransport} endpoints that pass
 * `BinaryFrame` objects (and their `Uint8Array` payloads) directly by reference with zero copying.
 *
 * @returns A `[left, right]` transport pair.
 */
export function createInProcessBinaryTransportPair(): readonly [
  BinaryFrameTransport,
  BinaryFrameTransport,
] {
  const leftFrames = new Set<(frame: BinaryFrame) => void>();
  const rightFrames = new Set<(frame: BinaryFrame) => void>();
  const leftClose = new Set<(reason?: Error) => void>();
  const rightClose = new Set<(reason?: Error) => void>();
  let closed = false;

  const deliver = (
    targets: Set<(frame: BinaryFrame) => void>,
    frame: BinaryFrame,
  ) => {
    if (closed) return;
    queueMicrotask(() => {
      if (closed) return;
      for (const fn of [...targets]) fn(frame);
    });
  };

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => {
      for (const fn of [...leftClose]) fn();
      for (const fn of [...rightClose]) fn();
      leftFrames.clear();
      rightFrames.clear();
      leftClose.clear();
      rightClose.clear();
    });
  };

  const left: BinaryFrameTransport = {
    zeroCopy: true,
    send: (frame) => deliver(rightFrames, frame),
    onFrame: (fn) => {
      leftFrames.add(fn);
      return () => void leftFrames.delete(fn);
    },
    onClose: (fn) => {
      leftClose.add(fn);
      return () => void leftClose.delete(fn);
    },
    close: closeBoth,
  };

  const right: BinaryFrameTransport = {
    zeroCopy: true,
    send: (frame) => deliver(leftFrames, frame),
    onFrame: (fn) => {
      rightFrames.add(fn);
      return () => void rightFrames.delete(fn);
    },
    onClose: (fn) => {
      rightClose.add(fn);
      return () => void rightClose.delete(fn);
    },
    close: closeBoth,
  };

  return [left, right] as const;
}

/** Structural slice of a browser or Deno `WebSocket` used by {@linkcode createWebSocketBinaryTransport}. */
export interface BinaryWebSocketLike {
  /** Binary frame mode (`"arraybuffer"` is set automatically). */
  binaryType: string;
  /** Current WebSocket ready state (`1` = OPEN). */
  readonly readyState: number;
  /** Send binary data over the socket. */
  send(data: Uint8Array | ArrayBuffer): void;
  /** Close the socket. */
  close(code?: number, reason?: string): void;
  /** Register an event listener. */
  addEventListener(type: string, listener: (event: unknown) => void): void;
  /** Remove an event listener. */
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

interface TransportListenerRegistry {
  readonly frameListeners: Set<(frame: BinaryFrame) => void>;
  readonly closeListeners: Set<(reason?: Error) => void>;
  readonly onFrame: BinaryFrameTransport["onFrame"];
  readonly onClose: BinaryFrameTransport["onClose"];
}

function createTransportListenerRegistry(): TransportListenerRegistry {
  const frameListeners = new Set<(frame: BinaryFrame) => void>();
  const closeListeners = new Set<(reason?: Error) => void>();
  return {
    frameListeners,
    closeListeners,
    onFrame: (fn) => {
      frameListeners.add(fn);
      return () => void frameListeners.delete(fn);
    },
    onClose: (fn) => {
      closeListeners.add(fn);
      return () => void closeListeners.delete(fn);
    },
  };
}

/**
 * Wrap a binary `WebSocket` as a {@linkcode BinaryFrameTransport}. Sets `binaryType =
 * "arraybuffer"` and decodes incoming messages with zero-copy `subarray` views.
 *
 * @param socket The open (or connecting) WebSocket.
 * @returns The frame transport.
 */
export function createWebSocketBinaryTransport(socket: BinaryWebSocketLike): BinaryFrameTransport {
  socket.binaryType = "arraybuffer";
  const listeners = createTransportListenerRegistry();

  const onMessage = (ev: unknown) => {
    const data = (ev as { data?: unknown })?.data;
    if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) return;
    let frame: BinaryFrame;
    try {
      frame = decodeBinaryFrame(data);
    } catch {
      return;
    }
    for (const fn of [...listeners.frameListeners]) fn(frame);
  };
  const onClose = () => {
    for (const fn of [...listeners.closeListeners]) fn();
  };
  const onError = () => {
    const err = new Error("binary WebSocket transport error");
    for (const fn of [...listeners.closeListeners]) fn(err);
  };

  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", onClose);
  socket.addEventListener("error", onError);

  return {
    zeroCopy: false,
    send: (frame) => {
      socket.send(encodeBinaryFrame(frame));
    },
    onFrame: listeners.onFrame,
    onClose: listeners.onClose,
    close: () => {
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      try {
        if (socket.readyState === 0 || socket.readyState === 1) socket.close(1000, "closed");
      } catch {
        // already closed
      }
    },
  };
}

/** Structural slice of a `MessagePort` used by {@linkcode createMessagePortBinaryTransport}. */
export interface BinaryMessagePortLike {
  /** Post a message (with an optional Transferable list for zero-copy buffer handoff). */
  postMessage(message: unknown, transfer?: Transferable[]): void;
  /** Start delivering queued messages (present on `MessagePort`). */
  start?(): void;
  /** Close the port. */
  close?(): void;
  /** Register an event listener. */
  addEventListener(type: string, listener: (event: unknown) => void): void;
  /** Remove an event listener. */
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/** Options for {@linkcode createMessagePortBinaryTransport}. */
export interface MessagePortTransportOptions {
  /**
   * When `true` (default), transfers owned `ArrayBuffer` instances in `postMessage`'s transfer
   * list for zero-copy cross-worker handoff.
   */
  readonly transfer?: boolean;
  /** Maximum permitted payload length in bytes (default 64 MiB). */
  readonly maxPayloadBytes?: number;
}

/** Validate an optional integer header field within `[0, max]`, defaulting to `fallback`. */
function validUintField(value: unknown, max: number, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

/** Validate optional object-frame metadata (plain object whose JSON fits in `MAX_META_BYTES`). */
function validObjectMeta(raw: unknown): { readonly ok: boolean; readonly meta?: BinaryFrameMeta } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  try {
    if (textEncoder.encode(JSON.stringify(raw)).byteLength > MAX_META_BYTES) return { ok: false };
  } catch {
    return { ok: false };
  }
  return { ok: true, meta: raw as BinaryFrameMeta };
}

/** Validate and normalize an object-encoded frame received over a `MessagePort`. */
function validateObjectFrame(data: unknown, maxPayloadBytes: number): BinaryFrame | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  if (typeof obj.type !== "string" || !Object.hasOwn(TYPE_TO_CODE, obj.type)) return null;
  if (!(obj.payload instanceof Uint8Array) || obj.payload.byteLength > maxPayloadBytes) return null;
  if (obj.version !== undefined && obj.version !== BINARY_FRAME_VERSION) return null;
  const flags = validUintField(obj.flags, 0xffff, 0);
  const channelId = validUintField(obj.channelId, 0xffff_ffff, 0);
  const seq = validUintField(obj.seq, 0xffff_ffff, 0);
  const metaCheck = validObjectMeta(obj.meta);
  if (flags === null || channelId === null || seq === null || !metaCheck.ok) return null;
  return {
    version: BINARY_FRAME_VERSION,
    type: obj.type as BinaryFrameType,
    flags,
    channelId,
    seq,
    ...(metaCheck.meta !== undefined ? { meta: metaCheck.meta } : {}),
    payload: obj.payload,
  };
}

/**
 * Wrap a `MessagePort` as a {@linkcode BinaryFrameTransport}. Encodes frames as raw `Uint8Array`
 * and optionally transfers the underlying `ArrayBuffer` zero-copy across threads/workers.
 *
 * @param port The `MessagePort` (or compatible endpoint).
 * @param options Transfer behavior and payload size cap.
 * @returns The frame transport.
 */
export function createMessagePortBinaryTransport(
  port: BinaryMessagePortLike,
  options: MessagePortTransportOptions = {},
): BinaryFrameTransport {
  const transfer = options.transfer !== false;
  const maxPayloadBytes = assertMaxPayloadBytes(
    options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
  );
  const listeners = createTransportListenerRegistry();

  const onMessage = (ev: unknown) => {
    const data = (ev as { data?: unknown })?.data;
    if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
      let frame: BinaryFrame;
      try {
        frame = decodeBinaryFrame(data, maxPayloadBytes);
      } catch {
        return;
      }
      for (const fn of [...listeners.frameListeners]) fn(frame);
      return;
    }
    const frame = validateObjectFrame(data, maxPayloadBytes);
    if (frame) {
      for (const fn of [...listeners.frameListeners]) fn(frame);
    }
  };

  port.addEventListener("message", onMessage);
  port.start?.();

  return {
    zeroCopy: transfer,
    send: (frame) => {
      const encoded = encodeBinaryFrame(frame);
      if (transfer && encoded.buffer instanceof ArrayBuffer) {
        port.postMessage(encoded, [encoded.buffer]);
      } else {
        port.postMessage(encoded);
      }
    },
    onFrame: listeners.onFrame,
    onClose: listeners.onClose,
    close: () => {
      port.removeEventListener("message", onMessage);
      for (const fn of [...listeners.closeListeners]) fn();
      port.close?.();
    },
  };
}

// --- Bidirectional Channel<T> ------------------------------------------------

/** Error raised by a failed or aborted {@linkcode Channel}. */
export class ChannelError extends Error {
  /** Machine-readable error code (`"aborted"`, `"closed"`, `"remote_error"`, …). */
  readonly code: string;
  /** Logical id of the channel that failed. */
  readonly channelId: number;

  /**
   * Create a channel error.
   *
   * @param code Machine-readable code.
   * @param message Human-readable reason.
   * @param channelId Channel id (default `0`).
   */
  constructor(code: string, message: string, channelId = 0) {
    super(message);
    this.name = "ChannelError";
    this.code = code;
    this.channelId = channelId;
  }
}

/** Configuration options for {@linkcode Channel}. */
export interface ChannelOptions<T = Uint8Array> {
  /** Logical channel id (default `1`). */
  readonly id?: number;
  /** Topic name for diagnostics and host routing (default `""`). */
  readonly topic?: string;
  /**
   * Maximum number of unacknowledged chunks allowed in flight before `send()` waits for `ACK`
   * credits from the peer (default {@linkcode DEFAULT_HIGH_WATER_MARK}).
   */
  readonly highWaterMark?: number;
  /**
   * Number of consumed chunks before sending a batched `ACK` credit replenishment frame (default
   * `Math.max(1, Math.floor(highWaterMark / 2))`).
   */
  readonly ackThreshold?: number;
  /**
   * Optional serializer converting `T` into raw `Uint8Array` bytes. Omit when `T` is `Uint8Array`
   * for zero-copy pass-through.
   */
  readonly encode?: (value: T) => Uint8Array;
  /**
   * Optional deserializer converting incoming `Uint8Array` bytes into `T`. Omit when `T` is
   * `Uint8Array` for zero-copy pass-through.
   */
  readonly decode?: (bytes: Uint8Array) => T;
  /** Optional metadata attached to the channel. */
  readonly meta?: BinaryFrameMeta;
}

/** Per-send options for {@linkcode Channel.send}. */
export interface ChannelSendOptions {
  /** Aborts a backpressured `send()` while waiting for peer `ACK` credits. */
  readonly signal?: AbortSignal;
}

interface CreditWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface ReadWaiter<T> {
  resolve: (result: IteratorResult<T>) => void;
  reject: (err: unknown) => void;
}

/**
 * Bidirectional typed streaming binary IPC channel with credit-based backpressure,
 * `AsyncIterable` consumption, callback listeners (`onMessage`), clean half/full close (`close`),
 * error propagation (`abort`), and zero-copy `Uint8Array` pass-through.
 */
export class Channel<T = Uint8Array> implements AsyncIterable<T> {
  /** Logical channel id. */
  readonly id: number;
  /** Topic name. */
  readonly topic: string;
  /** Maximum in-flight unacknowledged chunks. */
  readonly highWaterMark: number;
  /** Optional channel metadata. */
  readonly meta?: BinaryFrameMeta;

  readonly #transport: BinaryFrameTransport;
  readonly #ackThreshold: number;
  readonly #encode?: (value: T) => Uint8Array;
  readonly #decode?: (bytes: Uint8Array) => T;

  #sendCredits: number;
  #sendSeq = 0;
  #consumedSinceAck = 0;
  #localClosed = false;
  #remoteClosed = false;
  #aborted = false;
  #error: Error | null = null;
  #detached = false;
  #draining = false;

  readonly #receiveQueue: T[] = [];
  readonly #creditWaiters: CreditWaiter[] = [];
  readonly #readWaiters: ReadWaiter<T>[] = [];
  readonly #messageListeners = new Set<(chunk: T) => void | Promise<void>>();
  readonly #closeListeners = new Set<() => void>();
  readonly #errorListeners = new Set<(err: Error) => void>();

  readonly #unsubFrame: () => void;
  readonly #unsubClose?: () => void;

  /**
   * Create a channel bound to `transport`.
   *
   * @param transport Underlying binary frame transport.
   * @param options Channel id, topic, backpressure thresholds, and optional typed codec.
   */
  constructor(transport: BinaryFrameTransport, options: ChannelOptions<T> = {}) {
    const hwm = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
    if (!Number.isInteger(hwm) || hwm < 1) {
      throw new RangeError("channel highWaterMark must be a positive integer");
    }
    const ackThreshold = options.ackThreshold ?? Math.max(1, Math.floor(hwm / 2));
    if (!Number.isInteger(ackThreshold) || ackThreshold < 1 || ackThreshold > hwm) {
      throw new RangeError("channel ackThreshold must be an integer in [1, highWaterMark]");
    }
    this.id = options.id ?? 1;
    this.topic = options.topic ?? "";
    this.highWaterMark = hwm;
    this.meta = options.meta;
    this.#transport = transport;
    this.#ackThreshold = ackThreshold;
    this.#sendCredits = hwm;
    this.#encode = options.encode;
    this.#decode = options.decode;

    this.#unsubFrame = transport.onFrame((frame) => {
      if (frame.channelId !== this.id) return;
      this.#handleIncomingFrame(frame);
    });
    this.#unsubClose = transport.onClose?.((reason) => {
      if (reason) this.#failLocal(reason, false);
      else this.#handleRemoteEnd();
    });
  }

  /** Remaining send credits before `send()` suspends for backpressure. */
  get sendCredits(): number {
    return this.#sendCredits;
  }

  /** Number of received chunks currently queued waiting for a consumer. */
  get bufferedCount(): number {
    return this.#receiveQueue.length;
  }

  /** Whether the local send side has closed or the channel has been aborted. */
  get closed(): boolean {
    return this.#localClosed || this.#aborted;
  }

  /** Whether the channel terminated due to an error or `abort()`. */
  get aborted(): boolean {
    return this.#aborted;
  }

  /** The terminal error if aborted/errored, else `null`. */
  get error(): Error | null {
    return this.#error;
  }

  /**
   * Send a chunk to the peer. If `sendCredits === 0`, awaits credit replenishment (`ACK`) from the
   * peer before transmitting, applying end-to-end backpressure.
   *
   * @param chunk The chunk to transmit (`Uint8Array` passes through zero-copy by default).
   * @param options Optional abort signal for waiting on backpressure.
   */
  async send(chunk: T, options: ChannelSendOptions = {}): Promise<void> {
    if (this.#aborted) throw this.#error ?? new ChannelError("aborted", "channel aborted", this.id);
    if (this.#localClosed) throw new ChannelError("closed", "channel is closed", this.id);
    if (options.signal?.aborted) throw options.signal.reason;

    if (this.#sendCredits > 0) {
      this.#sendCredits -= 1;
    } else {
      await this.#waitForCredit(options.signal);
    }
    if (this.#aborted) throw this.#error ?? new ChannelError("aborted", "channel aborted", this.id);
    if (this.#localClosed) throw new ChannelError("closed", "channel is closed", this.id);

    let payload: Uint8Array;
    try {
      payload = this.#encode
        ? this.#encode(chunk)
        : toUint8Array(chunk as unknown as Uint8Array | ArrayBuffer | ArrayBufferView);
    } catch (err) {
      this.#releaseCredit();
      throw err;
    }
    const seq = ++this.#sendSeq;
    this.#transport.send({
      version: BINARY_FRAME_VERSION,
      type: "DATA",
      flags: 0,
      channelId: this.id,
      seq,
      payload,
    });
  }

  /**
   * Cleanly close the send side of the channel by transmitting an `END` frame. Pending incoming
   * chunks remain readable until the peer also ends.
   */
  close(): Promise<void> {
    if (this.#localClosed || this.#aborted) return Promise.resolve();
    this.#localClosed = true;
    this.#rejectCreditWaiters(new ChannelError("closed", "channel closed", this.id));
    try {
      this.#transport.send({
        version: BINARY_FRAME_VERSION,
        type: "END",
        flags: 0,
        channelId: this.id,
        seq: this.#sendSeq,
        payload: EMPTY_BYTES,
      });
    } catch {
      // Transport may already be closed.
    }
    this.#maybeFinishLifecycle();
    return Promise.resolve();
  }

  /**
   * Immediately abort the channel, transmitting an `ERROR` frame to the peer and rejecting all
   * pending sends and async iterators.
   *
   * @param err Reason for aborting.
   */
  abort(err?: unknown): void {
    const error = toChannelError(err, this.id);
    this.#failLocal(error, true);
  }

  /**
   * Subscribe to incoming chunks. Any chunks buffered prior to subscribing are delivered in order,
   * replenishing peer credits as each chunk is processed.
   *
   * @param cb Listener invoked for each incoming chunk.
   * @returns An unsubscribe function.
   */
  onMessage(cb: (chunk: T) => void | Promise<void>): () => void {
    this.#messageListeners.add(cb);
    if (this.#receiveQueue.length > 0) void this.#drainToListeners();
    return () => {
      this.#messageListeners.delete(cb);
    };
  }

  /**
   * Subscribe to channel completion (fires once when both sides close or on abort).
   *
   * @param cb Listener invoked on close.
   * @returns An unsubscribe function.
   */
  onClose(cb: () => void): () => void {
    if (this.#detached) {
      queueMicrotask(cb);
      return () => {};
    }
    this.#closeListeners.add(cb);
    return () => {
      this.#closeListeners.delete(cb);
    };
  }

  /**
   * Subscribe to terminal channel errors (local `abort` or remote `ERROR` frame).
   *
   * @param cb Listener invoked with the error.
   * @returns An unsubscribe function.
   */
  onError(cb: (err: Error) => void): () => void {
    if (this.#error) {
      const err = this.#error;
      queueMicrotask(() => cb(err));
      return () => {};
    }
    this.#errorListeners.add(cb);
    return () => {
      this.#errorListeners.delete(cb);
    };
  }

  /** Iterate over incoming chunks with automatic credit-based backpressure. */
  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return {
      next: () => this.#readNext(),
      return: () => {
        void this.close();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  #waitForCredit(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.#creditWaiters.indexOf(waiter);
        if (idx >= 0) this.#creditWaiters.splice(idx, 1);
        reject(signal?.reason);
      };
      const waiter: CreditWaiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#creditWaiters.push(waiter);
    });
  }

  #readNext(): Promise<IteratorResult<T>> {
    if (this.#receiveQueue.length > 0) {
      const value = this.#receiveQueue.shift()!;
      this.#ackConsumed(1);
      this.#maybeFinishLifecycle();
      return Promise.resolve({ value, done: false });
    }
    if (this.#aborted) {
      return Promise.reject(
        this.#error ?? new ChannelError("aborted", "channel aborted", this.id),
      );
    }
    if (this.#remoteClosed) {
      return Promise.resolve({ value: undefined as unknown as T, done: true });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.#readWaiters.push({ resolve, reject });
    });
  }

  #handleDataFrame(payload: Uint8Array): void {
    if (this.#remoteClosed) {
      this.abort(
        new ChannelError("protocol", "received DATA frame after END", this.id),
      );
      return;
    }
    const maxQueue = this.highWaterMark * 2;
    if (this.#readWaiters.length === 0 && this.#receiveQueue.length >= maxQueue) {
      this.abort(
        new ChannelError(
          "overflow",
          `receive queue overflow: exceeded ${maxQueue} buffered chunks`,
          this.id,
        ),
      );
      return;
    }
    let value: T;
    try {
      value = this.#decode ? this.#decode(payload) : (payload as unknown as T);
    } catch (err) {
      this.abort(err);
      return;
    }
    if (this.#readWaiters.length > 0) {
      const waiter = this.#readWaiters.shift()!;
      waiter.resolve({ value, done: false });
      this.#ackConsumed(1);
      return;
    }
    this.#receiveQueue.push(value);
    if (this.#messageListeners.size > 0) void this.#drainToListeners();
  }

  #handleAckFrame(granted: number): void {
    if (!Number.isInteger(granted) || granted <= 0) return;
    this.#sendCredits = Math.min(this.highWaterMark, this.#sendCredits + granted);
    while (this.#sendCredits > 0 && this.#creditWaiters.length > 0) {
      this.#sendCredits -= 1;
      this.#creditWaiters.shift()!.resolve();
    }
  }

  #releaseCredit(): void {
    if (this.#aborted || this.#localClosed) return;
    if (this.#creditWaiters.length > 0) {
      this.#creditWaiters.shift()!.resolve();
    } else {
      this.#sendCredits = Math.min(this.highWaterMark, this.#sendCredits + 1);
    }
  }

  #handleErrorFrame(meta: BinaryFrameMeta | undefined): void {
    const code = typeof meta?.code === "string" ? meta.code : "remote_error";
    const message = typeof meta?.message === "string" ? meta.message : "peer aborted channel";
    this.#failLocal(new ChannelError(code, message, this.id), false);
  }

  #handleIncomingFrame(frame: BinaryFrame): void {
    if (this.#aborted) return;
    switch (frame.type) {
      case "DATA":
        this.#handleDataFrame(frame.payload);
        return;
      case "ACK":
        this.#handleAckFrame(frame.seq);
        return;
      case "END":
        this.#handleRemoteEnd();
        return;
      case "ERROR":
        this.#handleErrorFrame(frame.meta);
        return;
      default:
        return;
    }
  }

  async #drainToListeners(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#receiveQueue.length > 0 && this.#messageListeners.size > 0 && !this.#aborted) {
        const chunk = this.#receiveQueue.shift()!;
        for (const fn of [...this.#messageListeners]) {
          await fn(chunk);
        }
        this.#ackConsumed(1);
      }
    } catch (err) {
      this.abort(err);
    } finally {
      this.#draining = false;
      if (this.#receiveQueue.length > 0 && this.#messageListeners.size > 0 && !this.#aborted) {
        void this.#drainToListeners();
      } else {
        this.#maybeFinishLifecycle();
      }
    }
  }

  #ackConsumed(count: number): void {
    if (this.#aborted || this.#remoteClosed) return;
    this.#consumedSinceAck += count;
    const shouldFlush = this.#consumedSinceAck >= this.#ackThreshold ||
      (this.#receiveQueue.length === 0 && this.#consumedSinceAck > 0);
    if (!shouldFlush) return;
    const grant = this.#consumedSinceAck;
    this.#consumedSinceAck = 0;
    try {
      this.#transport.send({
        version: BINARY_FRAME_VERSION,
        type: "ACK",
        flags: 0,
        channelId: this.id,
        seq: grant,
        payload: EMPTY_BYTES,
      });
    } catch {
      // Peer transport may already be gone.
    }
  }

  #handleRemoteEnd(): void {
    if (this.#remoteClosed || this.#aborted) return;
    this.#remoteClosed = true;
    while (this.#readWaiters.length > 0) {
      this.#readWaiters.shift()!.resolve({ value: undefined as unknown as T, done: true });
    }
    this.#maybeFinishLifecycle();
  }

  #failLocal(error: Error, notifyPeer: boolean): void {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#localClosed = true;
    this.#remoteClosed = true;
    this.#error = error;
    this.#receiveQueue.length = 0;

    if (notifyPeer) {
      const code = error instanceof ChannelError ? error.code : "aborted";
      try {
        this.#transport.send({
          version: BINARY_FRAME_VERSION,
          type: "ERROR",
          flags: 0,
          channelId: this.id,
          seq: this.#sendSeq,
          meta: { code, message: error.message },
          payload: EMPTY_BYTES,
        });
      } catch {
        // Best-effort peer notification.
      }
    }

    this.#rejectCreditWaiters(error);
    while (this.#readWaiters.length > 0) {
      this.#readWaiters.shift()!.reject(error);
    }
    for (const fn of [...this.#errorListeners]) {
      try {
        fn(error);
      } catch {
        // Isolate listener failures.
      }
    }
    this.#detachAndClose();
  }

  #rejectCreditWaiters(err: Error): void {
    while (this.#creditWaiters.length > 0) {
      this.#creditWaiters.shift()!.reject(err);
    }
  }

  #maybeFinishLifecycle(): void {
    if (
      this.#localClosed &&
      this.#remoteClosed &&
      this.#receiveQueue.length === 0 &&
      !this.#draining
    ) {
      this.#detachAndClose();
    }
  }

  #detachAndClose(): void {
    if (this.#detached) return;
    this.#detached = true;
    this.#unsubFrame();
    this.#unsubClose?.();
    for (const fn of [...this.#closeListeners]) {
      try {
        fn();
      } catch {
        // Isolate listener failures.
      }
    }
    this.#messageListeners.clear();
    this.#closeListeners.clear();
    this.#errorListeners.clear();
  }
}

/** Normalize an arbitrary abort value to a {@linkcode ChannelError} or `Error`. */
function toChannelError(err: unknown, channelId: number): Error {
  if (err instanceof ChannelError) return err;
  if (err instanceof Error) {
    const maybeCode = (err as { code?: unknown }).code;
    const code = typeof maybeCode === "string" ? maybeCode : "aborted";
    return new ChannelError(code, err.message, channelId);
  }
  return new ChannelError(
    "aborted",
    err === undefined ? "channel aborted" : String(err),
    channelId,
  );
}

/**
 * Create a directly connected in-process pair of {@linkcode Channel} endpoints with zero-copy
 * `Uint8Array` transfer and credit-based backpressure.
 *
 * @param options Shared channel configuration.
 * @returns A `[client, server]` pair of bidirectional channels.
 */
export function createChannelPair<T = Uint8Array>(
  options: ChannelOptions<T> = {},
): readonly [Channel<T>, Channel<T>] {
  const [left, right] = createInProcessBinaryTransportPair();
  return [new Channel<T>(left, options), new Channel<T>(right, options)] as const;
}
