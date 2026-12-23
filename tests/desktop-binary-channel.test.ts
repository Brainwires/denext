// Binary & Zero-Copy Streaming IPC Channels:
// - Zero-copy binary framing protocol (`encodeBinaryFrame`, `decodeBinaryFrame`, `BinaryFrameDecoder`)
// - Bidirectional `Channel<T>` with credit-based backpressure, async iteration, `onMessage`, `close`, `abort`
// - Multi-MB streaming integrity and zero-copy `Uint8Array` buffer preservation
// - WebSocket & MessagePort binary transports
// - `invokeBinary` + `handleBinary` and `openBinaryChannel` + `acceptBinaryChannel`
// - Backwards compatibility with `DesktopEventLog` SSE and `desktopRpc` JSON RPC

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  BINARY_FRAME_HEADER_BYTES,
  BINARY_FRAME_MAGIC,
  BINARY_FRAME_TYPES,
  BINARY_FRAME_VERSION,
  BinaryFrameDecoder,
  type BinaryFrameTransport,
  type BinaryWebSocketLike,
  Channel,
  ChannelError,
  createChannelPair,
  createInProcessBinaryTransportPair,
  createMessagePortBinaryTransport,
  createWebSocketBinaryTransport,
  decodeBinaryFrame,
  encodeBinaryFrame,
  toUint8Array,
} from "../src/desktop/binary-channel.ts";
import {
  BINARY_CHANNEL_PATH,
  BINARY_RPC_PATH,
  type BinaryBridgeTransport,
  desktopRpc,
  invokeBinary,
  isDesktopBridgeError,
  openBinaryChannel,
  resetDesktopBridgeForTesting,
  setDesktopBinaryTransport,
} from "../src/desktop/bridge-client.ts";
import {
  acceptBinaryChannel,
  createDesktopBinaryRegistry,
  createInProcessBinaryBridge,
  DesktopEventLog,
  getDefaultDesktopBinaryRegistry,
  handleBinary,
} from "../src/desktop/bridge-events.ts";
import { createFakeDesktopRuntime } from "./helpers/desktop-fake-runtime.ts";

Deno.test("binary framing: round-trip for all 6 frame types with metadata and raw payload (zero-copy decode)", () => {
  for (let i = 0; i < BINARY_FRAME_TYPES.length; i++) {
    const type = BINARY_FRAME_TYPES[i];
    const payload = new Uint8Array([0, 1, 2, 127, 128, 254, 255, i]);
    const meta = { method: "render", index: i, nested: { ok: true } };
    const encoded = encodeBinaryFrame({
      type,
      channelId: 42 + i,
      seq: 1000 + i,
      flags: 0x0004,
      meta,
      payload,
    });

    // Header magic and version in network byte order.
    const dv = new DataView(encoded.buffer, encoded.byteOffset, BINARY_FRAME_HEADER_BYTES);
    assertEquals(dv.getUint32(0, false), BINARY_FRAME_MAGIC);
    assertEquals(dv.getUint8(4), BINARY_FRAME_VERSION);

    const decoded = decodeBinaryFrame(encoded);
    assertEquals(decoded.version, BINARY_FRAME_VERSION);
    assertEquals(decoded.type, type);
    assertEquals(decoded.channelId, 42 + i);
    assertEquals(decoded.seq, 1000 + i);
    assertEquals(decoded.meta, meta);
    assertEquals(decoded.payload, payload);

    // Zero-copy guarantee: decoded payload is a direct subarray view into `encoded.buffer`.
    assert(
      decoded.payload.buffer === encoded.buffer,
      "decoded payload must share input ArrayBuffer",
    );
    assertEquals(decoded.payload.byteLength, payload.byteLength);
  }
});

Deno.test("binary framing: payload-less and metadata-less frames, plus ArrayBuffer input", () => {
  const empty = encodeBinaryFrame({ type: "END", channelId: 7, seq: 99 });
  assertEquals(empty.byteLength, BINARY_FRAME_HEADER_BYTES);
  const decodedEmpty = decodeBinaryFrame(empty.buffer as ArrayBuffer);
  assertEquals(decodedEmpty.type, "END");
  assertEquals(decodedEmpty.channelId, 7);
  assertEquals(decodedEmpty.seq, 99);
  assertEquals(decodedEmpty.meta, undefined);
  assertEquals(decodedEmpty.payload.byteLength, 0);

  const raw = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  assert(toUint8Array(raw) === raw);
  const view = toUint8Array(raw.buffer);
  assert(view.buffer === raw.buffer);
});

Deno.test("binary framing: rejects corrupt, truncated, or invalid frames", () => {
  assertThrows(() => decodeBinaryFrame(new Uint8Array(10)), RangeError, "truncated");
  const badMagic = encodeBinaryFrame({ type: "DATA", payload: new Uint8Array([1, 2]) });
  badMagic[0] = 0x00;
  assertThrows(() => decodeBinaryFrame(badMagic), TypeError, "magic");

  const badVersion = encodeBinaryFrame({ type: "DATA" });
  badVersion[4] = 99;
  assertThrows(() => decodeBinaryFrame(badVersion), TypeError, "version");

  const badType = encodeBinaryFrame({ type: "DATA" });
  badType[5] = 0x7f;
  assertThrows(() => decodeBinaryFrame(badType), TypeError, "type");

  const full = encodeBinaryFrame({ type: "DATA", payload: new Uint8Array(32) });
  assertThrows(
    () => decodeBinaryFrame(full.subarray(0, full.byteLength - 1)),
    RangeError,
    "truncated",
  );
});

Deno.test("BinaryFrameDecoder: handles coalesced and byte-split chunks with zero-copy fast path", () => {
  const f1 = encodeBinaryFrame({
    type: "DATA",
    channelId: 1,
    seq: 1,
    payload: new Uint8Array([1, 2, 3]),
  });
  const f2 = encodeBinaryFrame({ type: "ACK", channelId: 1, seq: 8 });
  const f3 = encodeBinaryFrame({
    type: "DATA",
    channelId: 1,
    seq: 2,
    meta: { tag: "last" },
    payload: new Uint8Array([9, 8]),
  });

  // Coalesced single buffer -> zero-copy fast path.
  const combined = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
  combined.set(f1, 0);
  combined.set(f2, f1.byteLength);
  combined.set(f3, f1.byteLength + f2.byteLength);

  const decoder = new BinaryFrameDecoder();
  const fastFrames = decoder.push(combined);
  assertEquals(fastFrames.length, 3);
  assertEquals(decoder.bufferedBytes, 0);
  assert(fastFrames[0].payload.buffer === combined.buffer);
  assertEquals(fastFrames[0].payload, new Uint8Array([1, 2, 3]));
  assertEquals(fastFrames[1].type, "ACK");
  assertEquals(fastFrames[1].seq, 8);
  assertEquals(fastFrames[2].meta, { tag: "last" });
  assertEquals(fastFrames[2].payload, new Uint8Array([9, 8]));

  // Arbitrary 7-byte chunking across frame boundaries.
  const splitOut = [];
  for (let i = 0; i < combined.byteLength; i += 7) {
    splitOut.push(...decoder.push(combined.subarray(i, Math.min(i + 7, combined.byteLength))));
  }
  assertEquals(splitOut.length, 3);
  assertEquals(decoder.bufferedBytes, 0);
  assertEquals(splitOut[0].payload, new Uint8Array([1, 2, 3]));
  assertEquals(splitOut[2].payload, new Uint8Array([9, 8]));
});

Deno.test("Channel: zero-copy Uint8Array preservation across in-process channel pair", async () => {
  const [client, server] = createChannelPair({ topic: "raw-video" });
  const sent = new Uint8Array([10, 20, 30, 40, 50]);

  const receivedPromise = (async () => {
    for await (const chunk of server) {
      return chunk;
    }
    return undefined;
  })();

  await client.send(sent);
  await client.close();

  const received = await receivedPromise;
  assert(received instanceof Uint8Array);
  assert(
    received === sent,
    "in-process channel must pass the exact Uint8Array reference (zero-copy)",
  );
  assert(received.buffer === sent.buffer);
  await server.close();
});

Deno.test("Channel: credit-based backpressure pauses sender at highWaterMark and resumes on ACK", async () => {
  const [sender, receiver] = createChannelPair({ highWaterMark: 3, ackThreshold: 2 });
  assertEquals(sender.sendCredits, 3);

  // First 3 sends consume all credits immediately.
  await sender.send(new Uint8Array([1]));
  await sender.send(new Uint8Array([2]));
  await sender.send(new Uint8Array([3]));
  assertEquals(sender.sendCredits, 0);

  // 4th send must suspend waiting for ACK credits because receiver hasn't consumed yet.
  let fourthSent = false;
  const fourthPromise = sender.send(new Uint8Array([4])).then(() => {
    fourthSent = true;
  });

  // Yield several microtasks: 4th send must STILL be blocked.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assertEquals(fourthSent, false, "sender must pause when credits reach 0");
  assertEquals(receiver.bufferedCount, 3);

  // Receiver consumes 2 chunks -> triggers ACK(2) -> unblocks sender.
  const iter = receiver[Symbol.asyncIterator]();
  assertEquals((await iter.next()).value, new Uint8Array([1]));
  assertEquals((await iter.next()).value, new Uint8Array([2]));

  await fourthPromise;
  assertEquals(fourthSent, true, "sender must resume once ACK credits arrive");

  await sender.close();
  assertEquals((await iter.next()).value, new Uint8Array([3]));
  assertEquals((await iter.next()).value, new Uint8Array([4]));
  assertEquals((await iter.next()).done, true);
  await receiver.close();
});

Deno.test("Channel: AbortSignal cancels a backpressured send without poisoning channel", async () => {
  const [sender, receiver] = createChannelPair({ highWaterMark: 1, ackThreshold: 1 });
  await sender.send(new Uint8Array([1]));
  assertEquals(sender.sendCredits, 0);

  const ac = new AbortController();
  const sendPromise = sender.send(new Uint8Array([2]), { signal: ac.signal });
  ac.abort(new Error("cancelled-wait"));
  await assertRejects(() => sendPromise, Error, "cancelled-wait");

  // Channel itself is still open; draining allows next send.
  const iter = receiver[Symbol.asyncIterator]();
  assertEquals((await iter.next()).value, new Uint8Array([1]));
  await sender.send(new Uint8Array([3]));
  await sender.close();
  assertEquals((await iter.next()).value, new Uint8Array([3]));
  assertEquals((await iter.next()).done, true);
  await receiver.close();
});

Deno.test("Channel: large multi-MB payload streaming preserves every byte under backpressure", async () => {
  const [sender, receiver] = createChannelPair({ highWaterMark: 4, ackThreshold: 2 });
  const chunkSize = 256 * 1024; // 256 KiB
  const chunkCount = 24; // 6 MiB total
  const totalBytes = chunkSize * chunkCount;

  const producer = (async () => {
    for (let i = 0; i < chunkCount; i++) {
      const buf = new Uint8Array(chunkSize);
      buf.fill(i & 0xff);
      buf[0] = i;
      buf[chunkSize - 1] = 255 - i;
      await sender.send(buf);
    }
    await sender.close();
  })();

  let receivedBytes = 0;
  let receivedChunks = 0;
  for await (const chunk of receiver) {
    assertEquals(chunk.byteLength, chunkSize);
    assertEquals(chunk[0], receivedChunks);
    assertEquals(chunk[1024], receivedChunks & 0xff);
    assertEquals(chunk[chunkSize - 1], 255 - receivedChunks);
    receivedBytes += chunk.byteLength;
    receivedChunks++;
  }

  await producer;
  await receiver.close();
  assertEquals(receivedChunks, chunkCount);
  assertEquals(receivedBytes, totalBytes);
});

Deno.test("Channel: bidirectional communication, typed codec, and onMessage listener", async () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const [a, b] = createChannelPair<string>({
    encode: (s) => enc.encode(s),
    decode: (bytes) => dec.decode(bytes),
  });

  const gotAtB: string[] = [];
  const unsub = b.onMessage(async (msg) => {
    gotAtB.push(msg);
    await b.send(`echo:${msg}`);
  });

  await a.send("hello");
  await a.send("world");

  const gotAtA: string[] = [];
  const iterA = a[Symbol.asyncIterator]();
  gotAtA.push((await iterA.next()).value);
  gotAtA.push((await iterA.next()).value);

  assertEquals(gotAtB, ["hello", "world"]);
  assertEquals(gotAtA, ["echo:hello", "echo:world"]);

  unsub();
  await a.close();
  await b.close();
});

Deno.test("Channel: abort propagates ChannelError to peer iterator, pending sends, and onError", async () => {
  const [client, server] = createChannelPair({ highWaterMark: 2 });
  const peerErrors: Error[] = [];
  const peerClosed: boolean[] = [];
  server.onError((err) => peerErrors.push(err));
  server.onClose(() => peerClosed.push(true));

  const iterPromise = (async () => {
    for await (const _chunk of server) {
      // wait for abort
    }
  })();

  client.abort(new ChannelError("stream_corrupt", "checksum mismatch", client.id));

  const err = await assertRejects(() => iterPromise, ChannelError, "checksum mismatch");
  assertEquals(err.code, "stream_corrupt");
  assertEquals(peerErrors.length, 1);
  assertEquals((peerErrors[0] as ChannelError).code, "stream_corrupt");
  assertEquals(peerClosed, [true]);
  assertEquals(server.aborted, true);
  assertEquals(client.aborted, true);
  await assertRejects(() => client.send(new Uint8Array([1])), ChannelError, "checksum mismatch");
});

Deno.test("WebSocket & MessagePort binary transports frame and deliver zero-copy views", async () => {
  // Fake paired WebSockets.
  const makeSocketPair = () => {
    const aListeners = new Map<string, Set<(ev: unknown) => void>>();
    const bListeners = new Map<string, Set<(ev: unknown) => void>>();
    const make = (
      own: Map<string, Set<(ev: unknown) => void>>,
      peer: Map<string, Set<(ev: unknown) => void>>,
    ) => ({
      binaryType: "blob",
      readyState: 1,
      send(data: Uint8Array | ArrayBuffer) {
        const ab = data instanceof ArrayBuffer
          ? data
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        queueMicrotask(() => {
          for (const fn of [...(peer.get("message") ?? [])]) fn({ data: ab });
        });
      },
      close() {
        for (const fn of [...(own.get("close") ?? [])]) fn({});
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const set = own.get(type) ?? new Set();
        set.add(fn);
        own.set(type, set);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        own.get(type)?.delete(fn);
      },
    });
    return [make(aListeners, bListeners), make(bListeners, aListeners)] as const;
  };

  const [wsA, wsB] = makeSocketPair();
  const tA = createWebSocketBinaryTransport(wsA);
  const tB = createWebSocketBinaryTransport(wsB);
  assertEquals(wsA.binaryType, "arraybuffer");
  assertEquals(wsB.binaryType, "arraybuffer");

  const chA = new Channel(tA);
  const chB = new Channel(tB);
  const msg = new Uint8Array([5, 6, 7, 8]);
  await chA.send(msg);
  await chA.close();
  const wsGot: Uint8Array[] = [];
  for await (const c of chB) wsGot.push(c);
  assertEquals(wsGot, [msg]);
  await chB.close();
  tA.close?.();
  tB.close?.();

  // MessagePort transport with Transferable verification.
  const transfers: Transferable[][] = [];
  const portListenersA = new Set<(ev: unknown) => void>();
  const portListenersB = new Set<(ev: unknown) => void>();
  const portA = {
    postMessage(data: unknown, transfer?: Transferable[]) {
      if (transfer) transfers.push(transfer);
      queueMicrotask(() => {
        for (const fn of [...portListenersB]) fn({ data });
      });
    },
    addEventListener(_t: string, fn: (ev: unknown) => void) {
      portListenersA.add(fn);
    },
    removeEventListener(_t: string, fn: (ev: unknown) => void) {
      portListenersA.delete(fn);
    },
  };
  const portB = {
    postMessage(data: unknown, transfer?: Transferable[]) {
      if (transfer) transfers.push(transfer);
      queueMicrotask(() => {
        for (const fn of [...portListenersA]) fn({ data });
      });
    },
    addEventListener(_t: string, fn: (ev: unknown) => void) {
      portListenersB.add(fn);
    },
    removeEventListener(_t: string, fn: (ev: unknown) => void) {
      portListenersB.delete(fn);
    },
  };

  const mpA = createMessagePortBinaryTransport(portA, { transfer: true });
  const mpB = createMessagePortBinaryTransport(portB, { transfer: true });
  const mpChA = new Channel(mpA);
  const mpChB = new Channel(mpB);
  await mpChA.send(new Uint8Array([99, 100]));
  await mpChA.close();
  const mpGot: Uint8Array[] = [];
  for await (const c of mpChB) mpGot.push(c);
  assertEquals(mpGot, [new Uint8Array([99, 100])]);
  assert(
    transfers.length >= 1 && transfers[0].length === 1,
    "MessagePort must transfer ArrayBuffer",
  );
  await mpChB.close();
  mpA.close?.();
  mpB.close?.();
});

Deno.test("bridge binary RPC & channels: in-process invokeBinary/handleBinary and openBinaryChannel/acceptBinaryChannel", async () => {
  const reg = createDesktopBinaryRegistry();
  const unsubRpc = reg.handleBinary("xor", (payload, ctx) => {
    const key = Number(ctx.meta?.key ?? 0xff);
    const out = new Uint8Array(payload.byteLength);
    for (let i = 0; i < payload.byteLength; i++) out[i] = payload[i] ^ key;
    return out;
  });
  const unsubChan = reg.acceptBinaryChannel("reverse-stream", (channel) => {
    channel.onMessage(async (chunk) => {
      const reversed = new Uint8Array(chunk).reverse();
      await channel.send(reversed);
    });
  });

  const restore = setDesktopBinaryTransport(createInProcessBinaryBridge(reg));
  try {
    // Raw Uint8Array binary RPC round-trip.
    const input = new Uint8Array([1, 2, 3, 4]);
    const res = await invokeBinary("xor", input, { meta: { key: 0xaa } });
    assertEquals(res, new Uint8Array([1 ^ 0xaa, 2 ^ 0xaa, 3 ^ 0xaa, 4 ^ 0xaa]));

    // ArrayBuffer input also works.
    const res2 = await invokeBinary("xor", res.buffer as ArrayBuffer, { meta: { key: 0xaa } });
    assertEquals(res2, input);

    // Unregistered method rejects with DesktopBridgeError `unavailable`.
    const missingErr = await assertRejects(() => invokeBinary("nope", new Uint8Array(0)));
    assert(isDesktopBridgeError(missingErr));
    assertEquals(missingErr.code, "unavailable");

    // Bidirectional streaming channel via openBinaryChannel.
    const ch = await openBinaryChannel("reverse-stream", { highWaterMark: 4 });
    await ch.send(new Uint8Array([10, 20, 30]));
    const iter = ch[Symbol.asyncIterator]();
    assertEquals((await iter.next()).value, new Uint8Array([30, 20, 10]));
    await ch.close();
  } finally {
    unsubRpc();
    unsubChan();
    restore();
    resetDesktopBridgeForTesting();
  }
});

Deno.test("bridge binary RPC over HTTP fetch: application/octet-stream without base64, JSON RPC unaffected", async () => {
  const reg = getDefaultDesktopBinaryRegistry();
  const unsub = handleBinary("sha-echo", (payload) => payload);
  const unsubCh = acceptBinaryChannel("noop", () => {});
  const rt = createFakeDesktopRuntime({ echo: { ping: (args) => ({ pong: args }) } });
  const restoreRuntime = rt.install();
  const baseFetch = globalThis.fetch;
  let capturedContentType: string | null = null;

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(BINARY_RPC_PATH)) {
      const headers = new Headers(init?.headers);
      capturedContentType = headers.get("content-type");
      const req = new Request(`http://127.0.0.1${BINARY_RPC_PATH}`, {
        method: init?.method ?? "POST",
        headers,
        body: init?.body,
      });
      return await reg.handleBinaryRpcRequest(req);
    }
    return await baseFetch(input, init);
  };

  try {
    // Existing JSON RPC remains 100% backwards compatible.
    assertEquals(await desktopRpc("echo", "ping", { n: 7 }), { pong: { n: 7 } });

    // Binary RPC uses application/octet-stream and raw binary frames.
    const data = new Uint8Array([0, 1, 255, 128, 42]);
    const reply = await invokeBinary("sha-echo", data);
    assertEquals(capturedContentType, "application/octet-stream");
    assertEquals(reply, data);

    // Server error returns framed ERROR -> DesktopBridgeError.
    const err = await assertRejects(() => invokeBinary("unknown-method", data));
    assert(isDesktopBridgeError(err));
    assertEquals(err.code, "unavailable");
  } finally {
    globalThis.fetch = baseFetch;
    unsub();
    unsubCh();
    resetDesktopBridgeForTesting();
    restoreRuntime();
  }
});

Deno.test("bridge binary RPC off desktop rejects unavailable without calling fetch", async () => {
  resetDesktopBridgeForTesting();
  const prevFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = () => {
    called = true;
    return Promise.reject(new Error("must not fetch"));
  };
  try {
    const err = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(err));
    assertEquals(err.code, "unavailable");
    const chErr = await assertRejects(() => openBinaryChannel("audio"));
    assert(isDesktopBridgeError(chErr));
    assertEquals(chErr.code, "unavailable");
    assertEquals(called, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

Deno.test("DesktopEventLog: appendBinary/openBinary delivers raw binary frames without affecting SSE", async () => {
  const log = new DesktopEventLog();
  const binReader = log.openBinary("main").getReader();
  const sseReader = log.open(null, "main").getReader();

  const raw = new Uint8Array([7, 8, 9, 10]);
  const binId = log.appendBinary("audio", "pcm", raw, "main");
  const sseId = log.append("audio", "status", { ok: true }, "main");
  assert(sseId > binId);

  const binChunk = await binReader.read();
  assert(!binChunk.done && binChunk.value);
  const decoded = decodeBinaryFrame(binChunk.value);
  assertEquals(decoded.type, "DATA");
  assertEquals(decoded.seq, binId);
  assertEquals(decoded.meta, { cap: "audio", event: "pcm" });
  assertEquals(decoded.payload, raw);

  const sseChunk = await sseReader.read();
  assert(!sseChunk.done && sseChunk.value);
  const sseText = new TextDecoder().decode(sseChunk.value);
  assertEquals(
    sseText,
    `id: ${sseId}\ndata: {"cap":"audio","event":"status","data":{"ok":true}}\n\n`,
  );

  await binReader.cancel();
  await sseReader.cancel();
});

// --- Additional coverage for binary-channel.ts, bridge-client.ts, bridge-events.ts ---

Deno.test("binary framing: ArrayBufferView input, validation bounds, metadata errors, and decoder reset", () => {
  const ints = new Int16Array([0x0102, 0x0304]);
  const viewed = toUint8Array(ints);
  assert(viewed.buffer === ints.buffer);
  assertEquals(viewed.byteLength, ints.byteLength);

  assertThrows(
    () => encodeBinaryFrame({ type: "BOGUS" as never }),
    TypeError,
    "unknown binary frame type",
  );
  assertThrows(() => encodeBinaryFrame({ type: "DATA", channelId: -1 }), RangeError, "channelId");
  assertThrows(() => encodeBinaryFrame({ type: "DATA", seq: 1.5 }), RangeError, "seq");
  assertThrows(() => encodeBinaryFrame({ type: "DATA", flags: 0x1_0000 }), RangeError, "flags");
  assertThrows(
    () => encodeBinaryFrame({ type: "DATA", meta: { pad: "x".repeat(260 * 1024) } }),
    RangeError,
    "metadata exceeds",
  );

  // Header with oversized metaLength
  const bigMeta = encodeBinaryFrame({ type: "DATA" });
  new DataView(bigMeta.buffer).setUint32(16, 300 * 1024, false);
  assertThrows(() => decodeBinaryFrame(bigMeta), RangeError, "metadata exceeds");

  // Header with invalid JSON in metadata
  const badJson = new Uint8Array(BINARY_FRAME_HEADER_BYTES + 2);
  badJson.set(encodeBinaryFrame({ type: "DATA" }), 0);
  new DataView(badJson.buffer).setUint32(16, 2, false);
  badJson.set(new TextEncoder().encode("{x"), BINARY_FRAME_HEADER_BYTES);
  assertThrows(() => decodeBinaryFrame(badJson), TypeError, "metadata JSON");

  // Header with non-object JSON metadata (array)
  const arrayMeta = new Uint8Array(BINARY_FRAME_HEADER_BYTES + 2);
  arrayMeta.set(encodeBinaryFrame({ type: "DATA" }), 0);
  new DataView(arrayMeta.buffer).setUint32(16, 2, false);
  arrayMeta.set(new TextEncoder().encode("[]"), BINARY_FRAME_HEADER_BYTES);
  assertThrows(() => decodeBinaryFrame(arrayMeta), TypeError, "JSON object");

  // BinaryFrameDecoder empty push & reset
  const dec = new BinaryFrameDecoder();
  assertEquals(dec.push(new Uint8Array(0)), []);
  const frame = encodeBinaryFrame({ type: "DATA", payload: new Uint8Array([1, 2, 3, 4]) });
  assertEquals(dec.push(frame.subarray(0, 10)), []);
  assertEquals(dec.bufferedBytes, 10);
  dec.reset();
  assertEquals(dec.bufferedBytes, 0);
});

Deno.test("transports: in-process close, WebSocket error/corrupt/close, MessagePort non-transfer & raw frames", async () => {
  // In-process transport pair close + send before/after close
  const [left, right] = createInProcessBinaryTransportPair();
  const received: unknown[] = [];
  const closes: string[] = [];
  const unsubFrame = right.onFrame((f) => received.push(f));
  const unsubL = left.onClose!(() => closes.push("left"));
  const unsubR = right.onClose!(() => closes.push("right"));

  left.send({
    version: BINARY_FRAME_VERSION,
    type: "DATA",
    flags: 0,
    channelId: 1,
    seq: 1,
    payload: new Uint8Array([1]),
  });
  left.close!();
  left.close!(); // idempotent
  left.send({
    version: BINARY_FRAME_VERSION,
    type: "DATA",
    flags: 0,
    channelId: 1,
    seq: 2,
    payload: new Uint8Array([2]),
  });
  await Promise.resolve();
  assertEquals(received.length, 0);
  assertEquals(closes, ["left", "right"]);
  unsubFrame();
  unsubL();
  unsubR();

  // WebSocket transport edge cases: non-binary message, corrupt frame, error, close, throwing close()
  const wsEvents = new Map<string, Set<(ev: unknown) => void>>();
  let wsReadyState = 1;
  let throwOnClose = false;
  const fakeWs: BinaryWebSocketLike = {
    binaryType: "blob",
    get readyState() {
      return wsReadyState;
    },
    send() {},
    close() {
      if (throwOnClose) throw new Error("already gone");
    },
    addEventListener(t, fn) {
      const s = wsEvents.get(t) ?? new Set();
      s.add(fn);
      wsEvents.set(t, s);
    },
    removeEventListener(t, fn) {
      wsEvents.get(t)?.delete(fn);
    },
  };
  const wsTransport = createWebSocketBinaryTransport(fakeWs);
  const wsFrames: unknown[] = [];
  const wsClosed: Array<Error | undefined> = [];
  const unsubWsF = wsTransport.onFrame((f) => wsFrames.push(f));
  const unsubWsC = wsTransport.onClose!((err) => wsClosed.push(err));
  const fireWs = (type: string, ev: unknown) => {
    for (const fn of [...(wsEvents.get(type) ?? [])]) fn(ev);
  };
  fireWs("message", { data: "ignore-text" });
  fireWs("message", { data: new Uint8Array([1, 2, 3]) }); // corrupt
  fireWs("message", { data: encodeBinaryFrame({ type: "ACK", channelId: 2, seq: 3 }) });
  fireWs("error", {});
  fireWs("close", {});
  assertEquals(wsFrames.length, 1);
  assertEquals(wsClosed.length, 2);
  assert(wsClosed[0] instanceof Error);
  assertEquals(wsClosed[1], undefined);
  throwOnClose = true;
  wsTransport.close!();
  wsReadyState = 3;
  wsTransport.close!();
  unsubWsF();
  unsubWsC();

  // MessagePort transport: transfer:false, start/close hooks, corrupt frame, pre-decoded frame, unknown object
  const mpEvents = new Set<(ev: unknown) => void>();
  let started = false;
  let closed = false;
  const posted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
  const fakePort = {
    postMessage(msg: unknown, transfer?: Transferable[]) {
      posted.push({ msg, transfer });
    },
    start() {
      started = true;
    },
    close() {
      closed = true;
    },
    addEventListener(_t: string, fn: (ev: unknown) => void) {
      mpEvents.add(fn);
    },
    removeEventListener(_t: string, fn: (ev: unknown) => void) {
      mpEvents.delete(fn);
    },
  };
  const mp = createMessagePortBinaryTransport(fakePort, { transfer: false });
  assertEquals(started, true);
  assertEquals(mp.zeroCopy, false);
  const mpFrames: unknown[] = [];
  const mpCloses: number[] = [];
  mp.onFrame((f) => mpFrames.push(f));
  mp.onClose!(() => mpCloses.push(1));
  mp.send({
    version: BINARY_FRAME_VERSION,
    type: "END",
    flags: 0,
    channelId: 1,
    seq: 0,
    payload: new Uint8Array(0),
  });
  assertEquals(posted.length, 1);
  assertEquals(posted[0].transfer, undefined);
  for (const fn of [...mpEvents]) {
    fn({ data: new Uint8Array([0, 1]) }); // corrupt -> ignored
    fn({ data: "ignored" });
    fn({ data: { type: "DATA", payload: new Uint8Array([7]) } }); // pre-decoded object
  }
  assertEquals(mpFrames.length, 1);
  mp.close!();
  assertEquals(closed, true);
  assertEquals(mpCloses, [1]);
});

Deno.test("Channel: constructor validation, lifecycle edge cases, error/close listeners, and transport errors", async () => {
  const [tL, tR] = createInProcessBinaryTransportPair();
  assertThrows(() => new Channel(tL, { highWaterMark: 0 }), RangeError, "highWaterMark");
  assertThrows(() => new Channel(tL, { highWaterMark: 2, ackThreshold: 3 }), RangeError, "ack");
  tL.close!();

  // Channel getters, pre-aborted send, send after close, duplicate close, iter.return & self-iterator
  const [c1, c2] = createChannelPair({ id: 5, highWaterMark: 1, ackThreshold: 1 });
  assertEquals(c1.closed, false);
  assertEquals(c1.error, null);
  const preAborted = new AbortController();
  preAborted.abort(new Error("already-aborted"));
  await assertRejects(() => c1.send(new Uint8Array([1]), { signal: preAborted.signal }), Error);

  // Buffer a chunk before attaching onMessage -> triggers drain on subscribe
  await c1.send(new Uint8Array([42]));
  const waitingSend = c1.send(new Uint8Array([43]));
  await Promise.resolve();
  await c1.close();
  await c1.close(); // idempotent
  assertEquals(c1.closed, true);
  await assertRejects(() => waitingSend, ChannelError, "channel closed");
  await assertRejects(() => c1.send(new Uint8Array([99])), ChannelError, "channel is closed");

  const drained: Uint8Array[] = [];
  const unsubMsg = c2.onMessage((chunk) => {
    drained.push(chunk);
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(drained, [new Uint8Array([42])]);
  unsubMsg();

  // Async iterator self-identity & return()
  const iter = c2[Symbol.asyncIterator]();
  assert(iter[Symbol.asyncIterator]() === iter);
  assertEquals((await iter.return!()).done, true);

  // onClose registered AFTER already detached fires on microtask
  let lateClose = false;
  c2.onClose(() => {
    lateClose = true;
  });
  await Promise.resolve();
  assertEquals(lateClose, true);
  tR.close?.();
});

Deno.test("Channel: transport close/error, mismatched channelId, decode/listener throw, and abort normalization", async () => {
  // Custom transport to inject frames, close reasons, and send throws
  let frameHandler: ((f: import("../src/desktop/binary-channel.ts").BinaryFrame) => void) | null =
    null;
  let closeHandler: ((reason?: Error) => void) | null = null;
  let throwSend = false;
  const transport: BinaryFrameTransport = {
    send() {
      if (throwSend) throw new Error("send-failed");
    },
    onFrame(fn) {
      frameHandler = fn;
      return () => {
        frameHandler = null;
      };
    },
    onClose(fn) {
      closeHandler = fn;
      return () => {
        closeHandler = null;
      };
    },
  };

  const ch = new Channel<string>(transport, {
    id: 10,
    highWaterMark: 2,
    ackThreshold: 1,
    decode(bytes) {
      if (bytes[0] === 0xff) throw new Error("bad-bytes");
      return new TextDecoder().decode(bytes);
    },
  });

  // Ignore mismatched channelId, ACK with seq=0, and unknown RPC_REQ frame
  frameHandler!({
    version: 1,
    type: "DATA",
    flags: 0,
    channelId: 99,
    seq: 1,
    payload: new Uint8Array([1]),
  });
  frameHandler!({
    version: 1,
    type: "ACK",
    flags: 0,
    channelId: 10,
    seq: 0,
    payload: new Uint8Array(0),
  });
  frameHandler!({
    version: 1,
    type: "RPC_REQ",
    flags: 0,
    channelId: 10,
    seq: 1,
    payload: new Uint8Array(0),
  });
  assertEquals(ch.bufferedCount, 0);

  // Throw during ACK send is swallowed; duplicate END is ignored
  throwSend = true;
  frameHandler!({
    version: 1,
    type: "DATA",
    flags: 0,
    channelId: 10,
    seq: 1,
    payload: new TextEncoder().encode("ok"),
  });
  const it = ch[Symbol.asyncIterator]();
  assertEquals((await it.next()).value, "ok");

  // Decode error aborts channel (with throwing transport.send and throwing onError/onClose listeners)
  const unsubC = ch.onClose(() => {
    throw new Error("close-listener-err");
  });
  const unsubE = ch.onError(() => {
    throw new Error("err-listener-err");
  });
  frameHandler!({
    version: 1,
    type: "DATA",
    flags: 0,
    channelId: 10,
    seq: 2,
    payload: new Uint8Array([0xff]),
  });
  assertEquals(ch.aborted, true);
  assert(ch.error instanceof ChannelError);
  // Second abort and post-abort frame/next() are handled
  ch.abort("ignored-second");
  await assertRejects(() => it.next(), ChannelError, "bad-bytes");
  let lateErr: Error | null = null;
  ch.onError((e) => {
    lateErr = e;
  });
  await Promise.resolve();
  assert(lateErr !== null);
  unsubC();
  unsubE();

  // Transport close(reason) vs close() without reason, ERROR without meta, listener throw, toChannelError variants
  const makeCustom = () => {
    let fh: ((f: import("../src/desktop/binary-channel.ts").BinaryFrame) => void) | null = null;
    let chCb: ((r?: Error) => void) | null = null;
    const t: BinaryFrameTransport = {
      send() {
        throw new Error("boom");
      },
      onFrame(fn) {
        fh = fn;
        return () => {};
      },
      onClose(fn) {
        chCb = fn;
        return () => {};
      },
    };
    return {
      t,
      fireFrame: (f: import("../src/desktop/binary-channel.ts").BinaryFrame) => fh?.(f),
      fireClose: (r?: Error) => chCb?.(r),
    };
  };

  // Remote ERROR with empty meta uses defaults
  const m1 = makeCustom();
  const ch1 = new Channel(m1.t, { id: 1 });
  m1.fireFrame({
    version: 1,
    type: "ERROR",
    flags: 0,
    channelId: 1,
    seq: 0,
    payload: new Uint8Array(0),
  });
  assertEquals((ch1.error as ChannelError).code, "remote_error");
  m1.fireFrame({
    version: 1,
    type: "DATA",
    flags: 0,
    channelId: 1,
    seq: 1,
    payload: new Uint8Array(0),
  });

  // Transport onClose(error) vs onClose(undefined) + duplicate END + close() swallowing send throw
  const m2 = makeCustom();
  const ch2 = new Channel(m2.t, { id: 1 });
  m2.fireClose(new Error("transport-died"));
  assertEquals(ch2.aborted, true);

  const m3 = makeCustom();
  const ch3 = new Channel(m3.t, { id: 1 });
  m3.fireClose();
  m3.fireFrame({
    version: 1,
    type: "END",
    flags: 0,
    channelId: 1,
    seq: 0,
    payload: new Uint8Array(0),
  });
  await ch3.close();
  assertEquals(ch3.closed, true);

  // onMessage listener throwing aborts channel
  const [pA, pB] = createChannelPair();
  pB.onMessage(() => {
    throw Object.assign(new Error("handler-fail"), { code: "bad_handler" });
  });
  await pA.send(new Uint8Array([1]));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(pB.aborted, true);
  assertEquals((pB.error as ChannelError).code, "bad_handler");

  // toChannelError variants: undefined & string
  const [pC, pD] = createChannelPair();
  pC.abort();
  assertEquals((pC.error as ChannelError).message, "channel aborted");
  pD.abort("plain-string");
  assertEquals(closeHandler, null);
});

Deno.test("bridge-client: invokeBinary caps, aborts, HTTP error replies, and openBinaryChannel transports/WS", async () => {
  // Payload size cap & pre-aborted direct transport
  const tooBigErr = await assertRejects(() =>
    invokeBinary("op", new Uint8Array(10), { maxPayloadBytes: 4 })
  );
  assert(isDesktopBridgeError(tooBigErr) && tooBigErr.code === "too_large");

  const fakeBridge: BinaryBridgeTransport = {
    invokeBinary: (_m, p) => Promise.resolve(p),
    openBinaryChannel: <T = Uint8Array>(
      topic: string,
      opts?: import("../src/desktop/bridge-client.ts").OpenBinaryChannelOptions<T>,
    ) => {
      const [a] = createChannelPair<T>({ ...opts, topic });
      return Promise.resolve(a);
    },
  };
  const aborted = new AbortController();
  aborted.abort(new Error("direct-abort"));
  await assertRejects(
    () => invokeBinary("op", new Uint8Array(2), { transport: fakeBridge, signal: aborted.signal }),
    Error,
    "direct-abort",
  );
  assertEquals(
    await invokeBinary("op", new Uint8Array([9]), {
      transport: fakeBridge,
      maxPayloadBytes: false,
    }),
    new Uint8Array([9]),
  );

  // openBinaryChannel validation & direct frame/bridge transport options
  await assertRejects(() => openBinaryChannel(""), TypeError, "non-empty");
  await assertRejects(
    () => openBinaryChannel("audio", { signal: aborted.signal }),
    Error,
    "direct-abort",
  );
  const [ftA, ftB] = createInProcessBinaryTransportPair();
  const directFrameCh = await openBinaryChannel("audio", { transport: ftA });
  assertEquals(directFrameCh.topic, "audio");
  await directFrameCh.close();
  ftB.close!();
  const directBridgeCh = await openBinaryChannel("audio", { transport: fakeBridge });
  assertEquals(directBridgeCh.topic, "audio");
  await directBridgeCh.close();

  // HTTP fetch error paths in invokeBinary
  const rt = createFakeDesktopRuntime({});
  const restoreRt = rt.install();
  const origFetch = globalThis.fetch;
  try {
    // 1. Network error -> unavailable
    globalThis.fetch = () => Promise.reject(new Error("net-down"));
    const eNet = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(eNet) && eNet.code === "unavailable");

    // 2. Abort during fetch -> signal reason
    const ac = new AbortController();
    globalThis.fetch = (_i, init) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
        queueMicrotask(() => ac.abort(new Error("cancelled-http")));
      });
    await assertRejects(
      () => invokeBinary("op", new Uint8Array([1]), { signal: ac.signal }),
      Error,
      "cancelled-http",
    );

    // 3. Unreadable arrayBuffer -> bridge_error
    globalThis.fetch = () =>
      Promise.resolve({
        status: 502,
        arrayBuffer: () => Promise.reject(new Error("read-fail")),
      } as unknown as Response);
    const eRead = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(eRead) && eRead.code === "bridge_error");

    // 4. Non-frame body -> bridge_error
    globalThis.fetch = () => Promise.resolve(new Response("not-a-frame", { status: 200 }));
    const eBadFrame = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(eBadFrame) && eBadFrame.code === "bridge_error");

    // 5. ERROR frame with missing meta -> default bridge_error
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(encodeBinaryFrame({ type: "ERROR" }) as BodyInit, { status: 500 }),
      );
    const eEmptyErr = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(eEmptyErr) && eEmptyErr.code === "bridge_error");

    // 6. Unexpected frame type (ACK) -> bridge_error
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(encodeBinaryFrame({ type: "ACK" }) as BodyInit, { status: 200 }),
      );
    const eUnexpected = await assertRejects(() => invokeBinary("op", new Uint8Array([1])));
    assert(isDesktopBridgeError(eUnexpected) && eUnexpected.code === "bridge_error");
  } finally {
    globalThis.fetch = origFetch;
    resetDesktopBridgeForTesting();
    restoreRt();
  }
});

Deno.test("bridge-client: openBinaryChannel WebSocket connection, URL resolution, error, abort, and missing WebSocket", async () => {
  const rt = createFakeDesktopRuntime({});
  const restoreRt = rt.install();
  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  const origLoc = g.location;
  try {
    // Missing WebSocket
    g.WebSocket = undefined;
    const eNoWs = await assertRejects(() => openBinaryChannel("stream"));
    assert(isDesktopBridgeError(eNoWs) && eNoWs.code === "unavailable");

    // Controllable fake WebSocket capturing opened URLs
    const openedUrls: string[] = [];
    let mode: "open" | "error" | "hang" = "open";
    class FakeWs {
      binaryType = "blob";
      readyState = 1;
      #listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor(url: string) {
        openedUrls.push(url);
        if (mode === "open") {
          queueMicrotask(() => this.#emit("open"));
        } else if (mode === "error") {
          queueMicrotask(() => this.#emit("error"));
        }
      }
      #emit(t: string) {
        for (const fn of [...(this.#listeners.get(t) ?? [])]) fn({});
      }
      send() {}
      close() {
        throw new Error("ignore-close-throw");
      }
      addEventListener(t: string, fn: (ev: unknown) => void) {
        const s = this.#listeners.get(t) ?? new Set();
        s.add(fn);
        this.#listeners.set(t, s);
      }
      removeEventListener(t: string, fn: (ev: unknown) => void) {
        this.#listeners.get(t)?.delete(fn);
      }
    }
    g.WebSocket = FakeWs;

    // 1. Explicit wsUrl without query & with query
    const ch1 = await openBinaryChannel("vid", { wsUrl: "ws://localhost:9000/bin" });
    await ch1.close();
    const ch2 = await openBinaryChannel("vid", { wsUrl: "ws://localhost:9000/bin?custom=1" });
    await ch2.close();

    // 2. __denext.wsUrl override
    (g.__denext as Record<string, unknown>).wsUrl = "wss://host.local/";
    const ch3 = await openBinaryChannel("pcm");
    await ch3.close();
    delete (g.__denext as Record<string, unknown>).wsUrl;

    // 3. location https -> wss, and no location -> ws://127.0.0.1
    g.location = { protocol: "https:", host: "app.local:443" };
    const ch4 = await openBinaryChannel("cam");
    await ch4.close();
    delete g.location;
    const ch5 = await openBinaryChannel("cam");
    await ch5.close();

    assertEquals(openedUrls, [
      "ws://localhost:9000/bin?topic=vid",
      "ws://localhost:9000/bin?custom=1",
      `wss://host.local${BINARY_CHANNEL_PATH}?topic=pcm`,
      `wss://app.local:443${BINARY_CHANNEL_PATH}?topic=cam`,
      `ws://127.0.0.1${BINARY_CHANNEL_PATH}?topic=cam`,
    ]);

    // 4. WebSocket error before open
    mode = "error";
    const eFail = await assertRejects(() => openBinaryChannel("cam"));
    assert(isDesktopBridgeError(eFail) && eFail.code === "unavailable");

    // 5. Abort while connecting (also exercises ws.close catch)
    mode = "hang";
    const ac = new AbortController();
    const pending = openBinaryChannel("cam", { signal: ac.signal });
    ac.abort(new Error("ws-aborted"));
    await assertRejects(() => pending, Error, "ws-aborted");
  } finally {
    g.WebSocket = origWs;
    if (origLoc !== undefined) g.location = origLoc;
    else delete g.location;
    resetDesktopBridgeForTesting();
    restoreRt();
  }
});

Deno.test("bridge-events: registry validation, attachTransport, HTTP errors, openBinary filtering, and clear", async () => {
  // DesktopEventLog.openBinary target filtering
  const log = new DesktopEventLog();
  const rMain = log.openBinary("main").getReader();
  log.appendBinary("cap", "skip", new Uint8Array([1]), "other-window");
  log.appendBinary("cap", "keep", new Uint8Array([2]), "main");
  const first = await rMain.read();
  assert(!first.done && first.value);
  assertEquals(decodeBinaryFrame(first.value).meta, { cap: "cap", event: "keep" });
  await rMain.cancel();

  const reg = createDesktopBinaryRegistry();
  assertThrows(() => reg.handleBinary("", () => new Uint8Array(0)), TypeError, "non-empty");
  assertThrows(() => reg.acceptBinaryChannel("", () => {}), TypeError, "non-empty");

  const missingCh = await assertRejects(() => reg.openChannel("missing"));
  assert(isDesktopBridgeError(missingCh) && missingCh.code === "unavailable");

  reg.acceptBinaryChannel("echo", (ch) => {
    ch.onMessage(async (c) => await ch.send(c));
  });
  const ch = await reg.openChannel("echo", { highWaterMark: 4, ackThreshold: 2, windowId: "w2" });
  await ch.close();

  // handleBinaryRpcRequest error envelopes: corrupt body, wrong frame type, validation error, internal error, non-Error throw
  const badBodyRes = await reg.handleBinaryRpcRequest(
    new Request("http://127.0.0.1/rpc", { method: "POST", body: new Uint8Array([1, 2]) }),
  );
  assertEquals(badBodyRes.status, 400);
  assertEquals(decodeBinaryFrame(await badBodyRes.arrayBuffer()).meta?.code, "validation");

  const wrongTypeRes = await reg.handleBinaryRpcRequest(
    new Request("http://127.0.0.1/rpc", {
      method: "POST",
      body: encodeBinaryFrame({ type: "DATA" }) as BodyInit,
    }),
  );
  assertEquals(wrongTypeRes.status, 400);

  reg.handleBinary("val-err", () => {
    throw Object.assign(new Error("bad input"), { code: "validation" });
  });
  reg.handleBinary("str-err", () => {
    throw "raw-string-boom";
  });
  reg.handleBinary("ok", (p) => p);

  const mkReq = (method: string, withCap = true) =>
    new Request("http://127.0.0.1/rpc", {
      method: "POST",
      body: encodeBinaryFrame({
        type: "RPC_REQ",
        seq: 7,
        meta: withCap ? { cap: "custom", method } : { method },
        payload: new Uint8Array([3, 4]),
      }) as BodyInit,
    });

  assertEquals((await reg.handleBinaryRpcRequest(mkReq("val-err", false))).status, 400);
  assertEquals((await reg.handleBinaryRpcRequest(mkReq("str-err"))).status, 500);
  assertEquals((await reg.handleBinaryRpcRequest(mkReq("ok", false))).status, 200);

  // attachTransport: ignores non-RPC_REQ, replies RPC_RES on success, replies ERROR on failure
  const [clientT, hostT] = createInProcessBinaryTransportPair();
  const detach = reg.attachTransport(hostT, "win-1");
  const replies: import("../src/desktop/binary-channel.ts").BinaryFrame[] = [];
  clientT.onFrame((f) => replies.push(f));

  clientT.send({
    version: 1,
    type: "DATA",
    flags: 0,
    channelId: 0,
    seq: 1,
    payload: new Uint8Array(0),
  });
  clientT.send({
    version: 1,
    type: "RPC_REQ",
    flags: 0,
    channelId: 0,
    seq: 2,
    meta: { method: "ok" },
    payload: new Uint8Array([8, 9]),
  });
  clientT.send({
    version: 1,
    type: "RPC_REQ",
    flags: 0,
    channelId: 0,
    seq: 3,
    meta: { cap: "bin", method: "str-err" },
    payload: new Uint8Array(0),
  });
  clientT.send({
    version: 1,
    type: "RPC_REQ",
    flags: 0,
    channelId: 0,
    seq: 4,
    payload: new Uint8Array(0), // missing method -> unavailable
  });

  for (let i = 0; i < 10; i++) await Promise.resolve();
  replies.sort((a, b) => a.seq - b.seq);
  assertEquals(replies.length, 3);
  assertEquals(replies[0].type, "RPC_RES");
  assertEquals(replies[0].payload, new Uint8Array([8, 9]));
  assertEquals(replies[1].type, "ERROR");
  assertEquals(replies[1].meta?.code, "internal");
  assertEquals(replies[2].type, "ERROR");
  assertEquals(replies[2].meta?.code, "unavailable");

  detach();
  clientT.close!();
  reg.clear();
  const afterClear = await assertRejects(() => reg.invoke("ok", new Uint8Array(0)));
  assert(isDesktopBridgeError(afterClear) && afterClear.code === "unavailable");
});
