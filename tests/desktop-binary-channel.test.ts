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
  Channel,
  ChannelError,
  createChannelPair,
  createMessagePortBinaryTransport,
  createWebSocketBinaryTransport,
  decodeBinaryFrame,
  encodeBinaryFrame,
  toUint8Array,
} from "../src/desktop/binary-channel.ts";
import {
  BINARY_RPC_PATH,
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
