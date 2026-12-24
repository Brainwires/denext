// Security & bug-fix regression tests for Cluster 1:
// 1. Desktop bridge & /quit fail-closed on missing window token + inline JSON escaping
// 2. MCP denext_drive toolRoot confinement, symlink refusal, and CDP loopback validation
// 3. Desktop updater fail-closed signature, signed delta.url, SSRF/downgrade/header stripping
// 4. Desktop binary IPC payload bounds, O(N) decoder, backpressure caps, MessagePort validation, RPC body cap
// 5. Sidecar V8 memory tightening, readiness poll/timer cleanup, concurrent restart dedup, no-pid warning
// 6. Window registry cleanup on missing or throwing BrowserWindow.navigate

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { createDesktopBridge } from "../src/desktop/bridge.ts";
import { setUpDesktopWindows } from "../src/desktop/app-windows.ts";
import { createWindowRegistry, type RegistryWindow } from "../src/desktop/window-registry.ts";
import { createWindowController } from "../src/desktop/caps/window.ts";
import { createDesktopHandler, injectDesktopGlobal } from "../src/build/desktop.ts";
import {
  BINARY_FRAME_VERSION,
  BinaryFrameDecoder,
  Channel,
  ChannelError,
  createInProcessBinaryTransportPair,
  createMessagePortBinaryTransport,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from "../src/desktop/binary-channel.ts";
import { createDesktopBinaryRegistry } from "../src/desktop/bridge-events.ts";
import { denoFlagsWithMemoryLimit, mergeDenoV8FlagsEnv } from "../src/desktop/sidecar-limits.ts";
import {
  createSidecarSupervisor,
  type SidecarClock,
  type SidecarInstance,
  type SidecarLauncher,
  type SidecarTimer,
} from "../src/desktop/sidecar-supervisor.ts";
import type { SidecarDefinition, SidecarExit } from "../src/desktop/sidecar.ts";
import { runTool, setToolRoot } from "../src/mcp/tools.ts";
import {
  DesktopUpdateError,
  downloadAppArchiveWithDelta,
  type FullAppReleaseManifest,
} from "../src/desktop/updater.ts";
import {
  createBlockDelta,
  generateEd25519KeyPair,
  isDeltaPatchEntry,
  signDeltaPatch,
  signDeltaPayloadBytes,
  verifyDeltaPatchSignature,
} from "../src/desktop/updater-delta.ts";
import { sha256Hex } from "../src/mobile/ota-manifest.ts";
import { driveScreenshot } from "../src/drive/actions.ts";
import { resolveDriveTarget } from "../src/drive/targets.ts";
import type { CdpTransport } from "../src/drive/protocol.ts";

// ── 1. Desktop bridge & /quit fail-closed + inline JSON escaping ─────────────

Deno.test("audit-1: bridge fails closed with 403 when requireWindowToken() is true and header is missing", async () => {
  const origin = "http://127.0.0.1:8000";
  const token = "launch-tok";
  const bridge = createDesktopBridge(
    [{ name: "ping", methods: { hi: { handler: (_a, ctx) => ({ w: ctx.windowId }) } } }],
    {
      resolveWindow: (t) => (t === "win-tok" ? "window-1" : undefined),
      requireWindowToken: () => true,
    },
  );

  const call = (headers: Record<string, string>) =>
    bridge.handle(
      new Request(`${origin}/_denext/desktop/rpc`, {
        method: "POST",
        headers: {
          "x-denext-desktop-token": token,
          origin,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ cap: "ping", method: "hi", args: {} }),
      }),
      new URL(`${origin}/_denext/desktop/rpc`),
      token,
    );

  // Missing header -> 403
  const missing = (await call({}))!;
  assertEquals(missing.status, 403);
  assertEquals((await missing.json()).error?.code, "forbidden");

  // Empty header -> 403
  const empty = (await call({ "x-denext-desktop-window": "" }))!;
  assertEquals(empty.status, 403);

  // SSE events without window token -> 403
  const ev = (await bridge.handle(
    new Request(`${origin}/_denext/desktop/events`, {
      headers: { "x-denext-desktop-token": token },
    }),
    new URL(`${origin}/_denext/desktop/events`),
    token,
  ))!;
  assertEquals(ev.status, 403);

  // Valid window token -> 200
  const ok = (await call({ "x-denext-desktop-window": "win-tok" }))!;
  assertEquals(ok.status, 200);
  assertEquals((await ok.json()).data, { w: "window-1" });
});

Deno.test("audit-1: closeFromPage & /quit fail closed when window bindings are active", async () => {
  class BoundWin extends EventTarget implements RegistryWindow {
    closed = false;
    bind(_name: string, _fn: () => unknown) {}
    navigate(_url: string) {}
    close() {
      this.closed = true;
    }
  }
  const main = new BoundWin();
  const setup = setUpDesktopWindows({
    window: main,
    BrowserWindow: BoundWin,
    emit: () => {},
    wantsTray: false,
    appSettings: { keepAlive: true },
  });
  assertEquals(setup.registry!.bound(), true);
  assertEquals(setup.closeFromPage(null), false);
  assertEquals(setup.closeFromPage(""), false);
  assertEquals(setup.closeFromPage("bogus-token"), false);
  assertEquals(main.closed, false);

  const dir = await Deno.makeTempDir({ prefix: "denext-audit-quit-" });
  try {
    await Deno.writeTextFile(join(dir, "index.html"), "<html><head></head></html>");
    const closedTokens: Array<string | null> = [];
    const tok = "launch-secret";
    const handle = createDesktopHandler(
      {},
      dir,
      undefined,
      tok,
      undefined,
      undefined,
      false,
      undefined,
      (w) => void closedTokens.push(w),
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      (w) => setup.registry!.resolveToken(w),
    );
    const postQuit = (headers: Record<string, string>) => {
      const req = new Request("http://127.0.0.1:8000/_denext/desktop/quit", {
        method: "POST",
        headers: { "x-denext-desktop-token": tok, ...headers },
      });
      return handle(req, new URL(req.url));
    };

    assertEquals((await postQuit({})).status, 403);
    assertEquals((await postQuit({ "x-denext-desktop-window": "bogus" })).status, 403);

    const mainToken = setup.registry!.get("main")!.token;
    assertEquals((await postQuit({ "x-denext-desktop-window": mainToken })).status, 204);
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(closedTokens, [mainToken]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("audit-1: injectDesktopGlobal escapes < as \\u003c in serialized JSON globals", async () => {
  const html = "<html><head></head><body></body></html>";
  const injected = await injectDesktopGlobal(
    html,
    "tok</script><img src=x onerror=1><!--",
    false,
    "console.log(1)",
    "key</script><!--",
    { wsUrl: "ws://127.0.0.1:1/</script>" },
  );
  // Extract every <script>...</script> body and verify none broke out or contains raw </script / <!--.
  const bodies = [...injected.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert(bodies.length >= 2);
  for (const body of bodies) {
    assert(!body.includes("</script"), `raw </script found in ${body}`);
    assert(!body.includes("<!--"), `raw <!-- found in ${body}`);
  }
  assertStringIncludes(bodies[0], "\\u003c/script>");
  assertStringIncludes(bodies[0], "\\u003c!--");
  assertStringIncludes(bodies[1], "\\u003c/script>");
});

// ── 2. Drive symlink refusal & CDP loopback validation ───────────────────────

Deno.test("audit-2: denext_drive MCP tool confines outPath and buildDir to toolRoot (including symlinks)", async () => {
  const outer = await Deno.makeTempDir({ prefix: "denext-audit-mcp-outer-" });
  const root = join(outer, "project");
  const outside = join(outer, "outside");
  await Deno.mkdir(root, { recursive: true });
  await Deno.mkdir(outside, { recursive: true });
  const linkOut = join(root, "escape-link");
  await Deno.symlink(outside, linkOut);

  setToolRoot(root);
  try {
    // Escaping outPath via ../
    const r1 = await runTool("denext_drive", {
      target: "web",
      action: "screenshot",
      outPath: "../outside/shot.png",
    });
    assertEquals(r1.isError, true);
    assertStringIncludes(r1.content[0].text, "outPath must be inside");

    // Escaping outPath via absolute path
    const r2 = await runTool("denext_drive", {
      target: "web",
      action: "screenshot",
      outPath: join(outside, "shot.png"),
    });
    assertEquals(r2.isError, true);
    assertStringIncludes(r2.content[0].text, "outPath must be inside");

    // Escaping outPath via symlink inside project pointing outside
    const r3 = await runTool("denext_drive", {
      target: "web",
      action: "screenshot",
      outPath: "escape-link/shot.png",
    });
    assertEquals(r3.isError, true);
    assertStringIncludes(r3.content[0].text, "outPath must be inside");

    // Escaping buildDir via ../
    const r4 = await runTool("denext_drive", {
      target: "web",
      action: "tree",
      dir: ".",
      buildDir: "../outside",
    });
    assertEquals(r4.isError, true);
    assertStringIncludes(r4.content[0].text, "buildDir must be inside");

    // Escaping buildDir via symlink inside project
    const r5 = await runTool("denext_drive", {
      target: "web",
      action: "tree",
      dir: ".",
      buildDir: "escape-link",
    });
    assertEquals(r5.isError, true);
    assertStringIncludes(r5.content[0].text, "buildDir must be inside");
  } finally {
    setToolRoot(null);
    await Deno.remove(outer, { recursive: true });
  }
});

Deno.test("audit-2: driveScreenshot refuses to write through an existing symlink", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-audit-symlink-" });
  try {
    const target = join(dir, "victim.txt");
    const link = join(dir, "shot.png");
    await Deno.writeTextFile(target, "untouched");
    await Deno.symlink(target, link);

    const fakePng = new Uint8Array([137, 80, 78, 71]);
    const transport: CdpTransport = {
      send: <T>() => Promise.resolve({ data: encodeBase64(fakePng) } as T),
      close: () => {},
    };
    await assertRejects(
      () => driveScreenshot(transport, { outPath: link }),
      Error,
      "symlink",
    );
    assertEquals(await Deno.readTextFile(target), "untouched");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("audit-2: resolveDriveTarget enforces loopback host and allowed protocols for cdpUrl and /json/list", async () => {
  const badInputs = [
    "http://evil.example:9222",
    "ws://192.168.1.50:9222/devtools/page/1",
    "http://169.254.169.254/latest/meta-data",
    "https://127.0.0.1:9222",
    "file:///etc/passwd",
  ];
  for (const target of ["web", "desktop", "android", "ios"] as const) {
    for (const cdpUrl of badInputs) {
      await assertRejects(
        () =>
          resolveDriveTarget({ target, cdpUrl }, {
            fetch: () => Promise.reject(new Error("must not fetch")),
          }),
        Error,
      );
    }
  }

  // Allowed loopback forms succeed (127.0.0.1, localhost, [::1]).
  for (
    const cdpUrl of [
      "ws://127.0.0.1:9222/devtools/page/1",
      "wss://localhost:9222/devtools/page/1",
      "ws://[::1]:9222/devtools/page/1",
    ]
  ) {
    const res = await resolveDriveTarget({ target: "web", cdpUrl });
    assertEquals(res.wsUrl, cdpUrl);
  }

  // Malicious webSocketDebuggerUrl returned by /json/list is rejected.
  const evilFetch: typeof fetch = () =>
    Promise.resolve(
      Response.json([{
        id: "1",
        type: "page",
        url: "http://localhost:3000/",
        webSocketDebuggerUrl: "ws://attacker.example:9222/devtools/page/1",
      }]),
    );
  for (const target of ["web", "desktop", "ios"] as const) {
    await assertRejects(
      () => resolveDriveTarget({ target }, { fetch: evilFetch }),
      Error,
      "loopback",
    );
  }
});

// ── 3. Desktop Updater: fail-closed signature, signed delta.url, SSRF/redirect hardening ──

Deno.test("audit-3: deltaSignaturePayload binds entry.url and downloadAppArchiveWithDelta fails closed on unsigned & SSRF/downgrade", async () => {
  const ed = await generateEd25519KeyPair();
  const oldArchive = new Uint8Array(8192).fill(1);
  const newArchive = new Uint8Array(8192).fill(1);
  newArchive[100] = 2;
  const deltaBytes = await createBlockDelta(oldArchive, newArchive);
  const oldSha = await sha256Hex(oldArchive);
  const newSha = await sha256Hex(newArchive);
  const archiveSig = await signDeltaPayloadBytes(ed.privateKey, newArchive);

  const signedDelta = await signDeltaPatch(
    {
      fromVersion: "1.0.0",
      url: "https://updates.test/patch.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: oldSha,
      targetSha256: newSha,
    },
    ed.privateKey,
    "1.1.0",
  );

  // Tampering delta.url invalidates the signature.
  assertEquals(await verifyDeltaPatchSignature(signedDelta, ed.publicKey, "1.1.0"), true);
  assertEquals(
    await verifyDeltaPatchSignature(
      { ...signedDelta, url: "https://evil.test/patch.dnxd" },
      ed.publicKey,
      "1.1.0",
    ),
    false,
  );
  assertEquals(isDeltaPatchEntry({ ...signedDelta, url: "https://updates.test/a\nb" }), false);

  // Unsigned full-app manifest MUST fail closed even when a valid signed delta exists.
  const unsignedErr = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          deltas: [signedDelta],
        },
        publicKey: ed.publicKey,
        currentVersion: "1.0.0",
        currentBaseBytes: oldArchive,
      }),
    DesktopUpdateError,
  );
  assertEquals(unsignedErr.code, "unsigned");

  // Protocol downgrade (https: baseUrl -> http: target URL) is rejected.
  const downgradeErr = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "http://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
        },
        publicKey: ed.publicKey,
        baseUrl: "https://updates.test",
      }),
    DesktopUpdateError,
  );
  assertEquals(downgradeErr.code, "invalid");

  // Cross-origin URL without allowedOrigins is rejected.
  const crossOriginErr = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://evil.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
        },
        publicKey: ed.publicKey,
        baseUrl: "https://updates.test",
      }),
    DesktopUpdateError,
  );
  assertEquals(crossOriginErr.code, "invalid");

  // Redirect downgrade & cross-origin redirect rejection + credential stripping on allowlisted redirect.
  const origFetch = globalThis.fetch;
  try {
    // 302 https -> http downgrade rejected
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "http://updates.test/full.tar.gz" },
        }),
      )) as typeof fetch;
    const redirDown = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "https://updates.test/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
          },
          publicKey: ed.publicKey,
        }),
      DesktopUpdateError,
    );
    assertEquals(redirDown.code, "invalid");

    // 302 to allowlisted CDN origin strips Authorization & Cookie headers
    const seenHeaders: Array<
      { url: string; auth: string | null; cookie: string | null; xCustom: string | null }
    > = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const h = new Headers(init?.headers);
      seenHeaders.push({
        url,
        auth: h.get("authorization"),
        cookie: h.get("cookie"),
        xCustom: h.get("x-custom"),
      });
      if (url.startsWith("https://updates.test/")) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://cdn.test/full.tar.gz" },
          }),
        );
      }
      return Promise.resolve(new Response(newArchive as BodyInit, { status: 200 }));
    }) as typeof fetch;

    const manifest: FullAppReleaseManifest = {
      version: "1.1.0",
      url: "https://updates.test/full.tar.gz",
      sha256: newSha,
      size: newArchive.length,
      signature: archiveSig,
    };
    const res = await downloadAppArchiveWithDelta({
      manifest,
      publicKey: ed.publicKey,
      headers: {
        Authorization: "Bearer secret",
        Cookie: "sid=abc",
        "X-Custom": "keep",
      },
      allowedOrigins: ["https://cdn.test"],
    });
    assertEquals(res.bytes, newArchive);
    assertEquals(seenHeaders, [
      {
        url: "https://updates.test/full.tar.gz",
        auth: "Bearer secret",
        cookie: "sid=abc",
        xCustom: "keep",
      },
      { url: "https://cdn.test/full.tar.gz", auth: null, cookie: null, xCustom: "keep" },
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("audit-3b: updater fetchWith redirect edge cases, allowedOrigins validation, and resolveDownloadUrl errors", async () => {
  const ed = await generateEd25519KeyPair();
  const payload = new Uint8Array(1024).fill(7);
  const sha = await sha256Hex(payload);
  const sig = await signDeltaPayloadBytes(ed.privateKey, payload);
  const mkManifest = (url: string): FullAppReleaseManifest => ({
    version: "1.2.0",
    url,
    sha256: sha,
    size: payload.length,
    signature: sig,
  });

  // resolveDownloadUrl: unsafe URL (// and control chars), malformed schemed URL, unsupported protocol, bad relative baseUrl.
  for (
    const [url, baseUrl] of [
      ["//evil.test/app.tar.gz", "https://updates.test"],
      ["https://updates.test/a\nb", undefined],
      ["https://[invalid", undefined],
      ["ftp://updates.test/app.tar.gz", undefined],
      ["app.tar.gz", "http://[invalid"],
    ] as const
  ) {
    const err = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: mkManifest(url),
          publicKey: ed.publicKey,
          baseUrl,
        }),
      DesktopUpdateError,
    );
    assertEquals(err.code, "invalid", `expected invalid for url=${url} baseUrl=${baseUrl}`);
  }

  // fetchPolicyFromUrl: invalid baseUrl & unsupported baseUrl protocol.
  for (const baseUrl of ["not-a-url", "ftp://updates.test"]) {
    const err = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: mkManifest("https://updates.test/app.tar.gz"),
          publicKey: ed.publicKey,
          baseUrl,
        }),
      DesktopUpdateError,
    );
    assertEquals(err.code, "invalid");
  }

  // isOriginAllowed ignores malformed entries and rejects non-matching origins.
  const notAllowed = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: mkManifest("https://other.test/app.tar.gz"),
        publicKey: ed.publicKey,
        baseUrl: "https://updates.test",
        allowedOrigins: ["not-a-url", "https://cdn.test"],
      }),
    DesktopUpdateError,
  );
  assertEquals(notAllowed.code, "invalid");

  const origFetch = globalThis.fetch;
  try {
    // 1. Redirect without Location header -> network error.
    globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 302 }))) as typeof fetch;
    const noLoc = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: mkManifest("https://updates.test/app.tar.gz"),
          publicKey: ed.publicKey,
        }),
      DesktopUpdateError,
      "without Location",
    );
    assertEquals(noLoc.code, "network");

    // 2. Too many redirects (> 5) -> network error.
    let hops = 0;
    globalThis.fetch = (() => {
      hops++;
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: `https://updates.test/hop-${hops}` },
        }),
      );
    }) as typeof fetch;
    const tooMany = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: mkManifest("https://updates.test/app.tar.gz"),
          publicKey: ed.publicKey,
        }),
      DesktopUpdateError,
      "too many redirects",
    );
    assertEquals(tooMany.code, "network");

    // 3. Redirect to unsupported protocol (ftp:) -> invalid error.
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "ftp://updates.test/app.tar.gz" },
        }),
      )) as typeof fetch;
    const badProto = await assertRejects(
      () =>
        downloadAppArchiveWithDelta({
          manifest: mkManifest("https://updates.test/app.tar.gz"),
          publicKey: ed.publicKey,
        }),
      DesktopUpdateError,
      "unsupported protocol",
    );
    assertEquals(badProto.code, "invalid");

    // 4. Same-origin redirect preserves Authorization header.
    const authSeen: Array<string | null> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      authSeen.push(new Headers(init?.headers).get("authorization"));
      if (url === "https://updates.test/app.tar.gz") {
        return Promise.resolve(
          new Response(null, { status: 307, headers: { location: "/v2/app.tar.gz" } }),
        );
      }
      return Promise.resolve(new Response(payload as BodyInit, { status: 200 }));
    }) as typeof fetch;
    const sameOriginRes = await downloadAppArchiveWithDelta({
      manifest: mkManifest("https://updates.test/app.tar.gz"),
      publicKey: ed.publicKey,
      headers: { Authorization: "Bearer same-origin-secret" },
    });
    assertEquals(sameOriginRes.bytes, payload);
    assertEquals(authSeen, ["Bearer same-origin-secret", "Bearer same-origin-secret"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ── 4. Desktop Binary IPC bounds, O(N) decoder, backpressure, MessagePort, RPC body cap ──

Deno.test("audit-4: binary-channel enforces maxPayloadBytes, O(N) chunk decoding, receiveQueue cap, ACK credit clamp, and MessagePort validation", async () => {
  // 1. maxPayloadBytes enforced in decodeBinaryFrame and BinaryFrameDecoder
  const frame = encodeBinaryFrame({ type: "DATA", payload: new Uint8Array(2048) });
  assertThrows(() => decodeBinaryFrame(frame, 1024), RangeError, "payload exceeds");

  // Oversized header declared > 64 MiB rejected on header inspection alone (24 bytes)
  const fakeHugeHeader = encodeBinaryFrame({ type: "DATA" });
  new DataView(fakeHugeHeader.buffer).setUint32(20, 65 * 1024 * 1024, false);
  const defaultDec = new BinaryFrameDecoder();
  assertThrows(() => defaultDec.push(fakeHugeHeader), RangeError, "payload exceeds");

  const smallDec = new BinaryFrameDecoder({ maxPayloadBytes: 512 });
  assertThrows(() => smallDec.push(frame.subarray(0, 24)), RangeError, "payload exceeds");

  // 2. O(N) incremental decoding of a 128 KiB frame split into 256-byte chunks
  const bigPayload = new Uint8Array(128 * 1024);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;
  const bigFrame = encodeBinaryFrame({ type: "DATA", channelId: 9, seq: 1, payload: bigPayload });
  const dec = new BinaryFrameDecoder();
  const decodedFrames = [];
  for (let off = 0; off < bigFrame.byteLength; off += 256) {
    decodedFrames.push(
      ...dec.push(bigFrame.subarray(off, Math.min(off + 256, bigFrame.byteLength))),
    );
  }
  assertEquals(decodedFrames.length, 1);
  assertEquals(dec.bufferedBytes, 0);
  assertEquals(decodedFrames[0].payload, bigPayload);

  // 3. Receive queue overflow aborts channel when rogue peer ignores backpressure
  const [peerTransport, localTransport] = createInProcessBinaryTransportPair();
  const receiver = new Channel(localTransport, { id: 1, highWaterMark: 2, ackThreshold: 1 });
  const errors: Error[] = [];
  receiver.onError((e) => errors.push(e));
  // Send 5 frames directly over peerTransport (> highWaterMark * 2 = 4)
  for (let i = 1; i <= 5; i++) {
    peerTransport.send({
      version: BINARY_FRAME_VERSION,
      type: "DATA",
      flags: 0,
      channelId: 1,
      seq: i,
      payload: new Uint8Array([i]),
    });
  }
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(receiver.aborted, true);
  assertEquals(errors.length, 1);
  assert(errors[0] instanceof ChannelError);
  assertEquals((errors[0] as ChannelError).code, "overflow");
  peerTransport.close?.();

  // 4. Malicious ACK credit inflation is clamped to highWaterMark
  const [t1, t2] = createInProcessBinaryTransportPair();
  const sender = new Channel(t1, { id: 2, highWaterMark: 4, ackThreshold: 2 });
  await sender.send(new Uint8Array([1]));
  assertEquals(sender.sendCredits, 3);
  t2.send({
    version: BINARY_FRAME_VERSION,
    type: "ACK",
    flags: 0,
    channelId: 2,
    seq: 1_000_000,
    payload: new Uint8Array(0),
  });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(sender.sendCredits, 4);
  await sender.close();
  t2.close?.();

  // 5. MessagePort object-encoded frame validation
  const listeners = new Set<(ev: unknown) => void>();
  const mp = createMessagePortBinaryTransport(
    {
      postMessage() {},
      addEventListener(_t, fn) {
        listeners.add(fn);
      },
      removeEventListener(_t, fn) {
        listeners.delete(fn);
      },
    },
    { maxPayloadBytes: 16 },
  );
  const got = [];
  mp.onFrame((f) => got.push(f));
  const emit = (data: unknown) => {
    for (const fn of listeners) fn({ data });
  };
  emit({ type: "BOGUS", payload: new Uint8Array([1]) });
  emit({ type: "DATA", version: 99, payload: new Uint8Array([1]) });
  emit({ type: "DATA", channelId: -1, payload: new Uint8Array([1]) });
  emit({ type: "DATA", seq: 1.5, payload: new Uint8Array([1]) });
  emit({ type: "DATA", flags: 0x1_0000, payload: new Uint8Array([1]) });
  emit({ type: "DATA", meta: "not-an-object", payload: new Uint8Array([1]) });
  emit({ type: "DATA", payload: new Uint8Array(32) }); // > 16
  assertEquals(got.length, 0);
  emit({ type: "DATA", channelId: 3, seq: 4, payload: new Uint8Array([7, 8]) });
  assertEquals(got.length, 1);
  mp.close?.();
});

Deno.test("audit-4: handleBinaryRpcRequest enforces capped streaming read (413 too_large)", async () => {
  const reg = createDesktopBinaryRegistry();
  reg.handleBinary("echo", (p) => p);

  // Declared content-length over cap -> 413
  const bigDeclared = new Request("http://127.0.0.1/_denext/desktop/binary/rpc", {
    method: "POST",
    headers: { "content-length": String(65 * 1024 * 1024) },
    body: new Uint8Array(10),
  });
  const res1 = await reg.handleBinaryRpcRequest(bigDeclared);
  assertEquals(res1.status, 413);
  assertEquals(decodeBinaryFrame(await res1.arrayBuffer()).meta?.code, "too_large");

  // Streamed body without content-length exceeding cap -> cancels stream and returns 413
  let chunksPulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled++;
      controller.enqueue(new Uint8Array(512));
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamedReq = new Request("http://127.0.0.1/_denext/desktop/binary/rpc", {
    method: "POST",
    body: stream,
  });
  const res2 = await reg.handleBinaryRpcRequest(streamedReq, "main", 1024);
  assertEquals(res2.status, 413);
  assertEquals(decodeBinaryFrame(await res2.arrayBuffer()).meta?.code, "too_large");
  assertEquals(cancelled, true);
  assert(chunksPulled <= 4, `expected early stream cancellation, got ${chunksPulled} chunks`);
});

// ── 5. Sidecar limits & supervisor bug fixes ─────────────────────────────────

Deno.test("audit-5: sidecar-limits tightens ambient --max-old-space-size without weakening tighter values", () => {
  assertEquals(
    mergeDenoV8FlagsEnv("--expose-gc,--max-old-space-size=4096", 256),
    "--expose-gc,--max-old-space-size=256",
  );
  assertEquals(
    mergeDenoV8FlagsEnv("--max-old-space-size=128", 256),
    "--max-old-space-size=128",
  );
  assertEquals(
    denoFlagsWithMemoryLimit(["--v8-flags=--max-old-space-size=2048"], 512),
    ["--v8-flags=--max-old-space-size=512"],
  );
  assertEquals(
    denoFlagsWithMemoryLimit(["--v8-flags=--max-old-space-size=256"], 512),
    ["--v8-flags=--max-old-space-size=256"],
  );
});

function makeFakeClock() {
  let now = 10_000;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: SidecarClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(++next, { at: now + ms, fn });
      return next as unknown as SidecarTimer;
    },
    clearTimeout: (id) => void timers.delete(id as unknown as number),
  };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return {
    clock,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

Deno.test("audit-5: readiness poll loop stops and clears timers on timeout, exit, and stop; concurrent restart deduplicates; no-pid limits warns", async () => {
  // 1. Readiness poll stops & clears timers on readyTimeoutMs
  {
    const { clock, advance, pending } = makeFakeClock();
    let probes = 0;
    const launch: SidecarLauncher = () => {
      let resolveExit!: (e: SidecarExit) => void;
      const exited = new Promise<SidecarExit>((r) => resolveExit = r);
      const inst: SidecarInstance = {
        pid: 1001,
        exited,
        stop: () => {
          resolveExit({ code: 0 });
          return Promise.resolve();
        },
      };
      return Promise.resolve(inst);
    };
    const sup = createSidecarSupervisor({
      definition: {
        name: "poll-timeout",
        run: { module: "./s.ts" },
        ready: {
          probe: () => {
            probes++;
            return false;
          },
          intervalMs: 100,
          timeoutMs: 250,
        },
        restart: { on: "never" },
      } as SidecarDefinition,
      launch,
      clock,
    });
    sup.start();
    await advance(300);
    assertEquals(sup.status.state, "failed");
    assertEquals(pending(), 0, "all poll and timeout timers must be cleared");
    const probesAfterTimeout = probes;
    await advance(1000);
    assertEquals(probes, probesAfterTimeout, "poll loop must not keep firing after timeout");
  }

  // 2. Concurrent restart() calls spawn only ONE new instance
  {
    const { clock, advance } = makeFakeClock();
    let launches = 0;
    let releaseStop!: () => void;
    const launch: SidecarLauncher = () => {
      launches++;
      let resolveExit!: (e: SidecarExit) => void;
      const exited = new Promise<SidecarExit>((r) => resolveExit = r);
      const inst: SidecarInstance = {
        pid: 2000 + launches,
        exited,
        stop: () =>
          new Promise<void>((resolve) => {
            releaseStop = () => {
              resolveExit({ code: 0 });
              resolve();
            };
          }),
      };
      return Promise.resolve(inst);
    };
    const sup = createSidecarSupervisor({
      definition: { name: "dedup", run: { module: "./s.ts" } } as SidecarDefinition,
      launch,
      clock,
    });
    sup.start();
    await advance(0);
    assertEquals(launches, 1);

    const r1 = sup.restart();
    const r2 = sup.restart();
    const r3 = sup.restart();
    releaseStop();
    await Promise.all([r1, r2, r3]);
    await advance(0);
    assertEquals(launches, 2, "concurrent restart() must spawn only once");
    const stopP = sup.stop();
    releaseStop();
    await stopP;
  }

  // 3. Active limits without pid or sampleUsage emits a clear warning
  {
    const { clock, advance } = makeFakeClock();
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
    try {
      const sup = createSidecarSupervisor({
        definition: {
          name: "worker-no-pid",
          run: { module: "./s.ts" },
          limits: { memoryMb: 128 },
        } as SidecarDefinition,
        launch: () => {
          let resolveExit!: (e: SidecarExit) => void;
          const exited = new Promise<SidecarExit>((r) => resolveExit = r);
          return Promise.resolve({
            exited,
            stop: () => {
              resolveExit({ code: 0 });
              return Promise.resolve();
            },
          });
        },
        clock,
      });
      sup.start();
      await advance(0);
      assert(warnings.some((w) => w.includes("worker-no-pid") && w.includes("no OS pid")));
      await sup.stop();
    } finally {
      console.warn = origWarn;
    }
  }
});

Deno.test("audit-5b: sidecar-supervisor covers poll cancel mid-probe, repick errors, superseded launch stop error, watchdog defaults/stop errors, and release()", async () => {
  // 1. Poll cancelled while async probe is in flight (hits finish(false) double-settle & post-await cancel).
  {
    const { clock, advance } = makeFakeClock();
    let resolveProbe!: (v: boolean) => void;
    const sup = createSidecarSupervisor({
      definition: {
        name: "poll-mid-cancel",
        run: { module: "./s.ts" },
        ready: {
          probe: () => new Promise<boolean>((r) => void (resolveProbe = r)),
          intervalMs: 100,
          timeoutMs: 1000,
        },
        restart: { on: "never" },
      } as SidecarDefinition,
      launch: () => {
        let resolveExit!: (e: SidecarExit) => void;
        const exited = new Promise<SidecarExit>((r) => void (resolveExit = r));
        return Promise.resolve({
          pid: 3001,
          exited,
          stop: () => {
            resolveExit({ code: 0 });
            return Promise.resolve();
          },
        });
      },
      clock,
    });
    sup.start();
    await advance(0);
    await sup.stop();
    resolveProbe(true);
    await advance(0);
    assertEquals(sup.status.state, "stopped");
  }

  // 2. repickAfterConflict: portTaken throws, and repickPort throws.
  for (const mode of ["portTakenThrows", "repickThrows"] as const) {
    const { clock, advance } = makeFakeClock();
    const sup = createSidecarSupervisor({
      definition: {
        name: `repick-${mode}`,
        run: { module: "./s.ts" },
        ready: { signal: true },
        restart: { on: "never" },
      } as SidecarDefinition,
      port: 9100,
      portTaken: () => {
        if (mode === "portTakenThrows") throw new Error("probe err");
        return true;
      },
      repickPort: () => {
        throw new Error("no ports");
      },
      launch: () =>
        Promise.resolve({
          pid: 3002,
          exited: Promise.resolve({ code: 1, error: "addr in use" }),
          stop: () => Promise.resolve(),
        }),
      clock,
    });
    sup.start();
    await advance(0);
    assertEquals(sup.status.state, "failed");
  }

  // 3. cleanupSupersededLaunch: stop() while launch is in flight, then inst.stop(0) rejects; plus launch() rejecting after stop().
  {
    const { clock, advance } = makeFakeClock();
    let resolveLaunch!: (inst: SidecarInstance) => void;
    const sup = createSidecarSupervisor({
      definition: { name: "superseded-stop-err", run: { module: "./s.ts" } } as SidecarDefinition,
      launch: () => new Promise<SidecarInstance>((r) => void (resolveLaunch = r)),
      clock,
    });
    sup.start();
    await advance(0);
    const stopP = sup.stop();
    resolveLaunch({
      pid: 3003,
      exited: new Promise(() => {}),
      stop: () => Promise.reject(new Error("late stop fail")),
    });
    await stopP;
    assertEquals(sup.status.state, "stopped");

    let rejectLaunch!: (e: unknown) => void;
    const sup2 = createSidecarSupervisor({
      definition: { name: "superseded-reject", run: { module: "./s.ts" } } as SidecarDefinition,
      launch: () => new Promise<SidecarInstance>((_r, rej) => void (rejectLaunch = rej)),
      clock,
    });
    sup2.start();
    await advance(0);
    const stopP2 = sup2.stop();
    rejectLaunch(new Error("late launch boom"));
    await stopP2;
    await advance(0);
    assertEquals(sup2.status.state, "stopped");
  }

  // 4. superviseAdopted timeout: stop() called while inst.stop(graceMs) is pending (line 703).
  {
    const { clock, advance } = makeFakeClock();
    const stopResolvers: Array<() => void> = [];
    let resolveExit!: (e: SidecarExit) => void;
    const sup = createSidecarSupervisor({
      definition: {
        name: "timeout-stop-race",
        run: { module: "./s.ts" },
        ready: { signal: true, timeoutMs: 100 },
        restart: { on: "never" },
      } as SidecarDefinition,
      launch: () => {
        const exited = new Promise<SidecarExit>((r) => void (resolveExit = r));
        return Promise.resolve({
          pid: 3004,
          exited,
          stop: () =>
            new Promise<void>((r) => {
              stopResolvers.push(() => {
                resolveExit({ code: 0 });
                r();
              });
            }),
        });
      },
      clock,
    });
    sup.start();
    await advance(150);
    const stopP = sup.stop();
    for (const fn of stopResolvers) fn();
    await stopP;
    await advance(0);
    assertEquals(sup.status.state, "stopped");
  }

  // 5. Watchdog defaults (checkIntervalMs / onExceed omitted), non-Error stop rejection, and stale enforcement catch.
  {
    const { clock, advance } = makeFakeClock();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const sup = createSidecarSupervisor({
        definition: {
          name: "watchdog-defaults",
          run: { module: "./s.ts" },
          limits: { memoryMb: 64 },
          restart: { on: "never" },
        } as SidecarDefinition,
        sampleUsage: () => Promise.resolve({ memoryMb: 128, sampledAt: clock.now() }),
        launch: () =>
          Promise.resolve({
            pid: 3005,
            exited: new Promise<SidecarExit>(() => {}),
            stop: () => Promise.reject("non-error-stop-fail"),
          }),
        clock,
      });
      sup.start();
      await advance(0);
      assertEquals(sup.status.state, "ready");
      await advance(10_000);
      assertEquals(sup.status.state, "failed");
      assertStringIncludes(sup.status.lastExit?.error ?? "", "non-error-stop-fail");

      // Second watchdog case: sup.stop() runs before enforcement's inst.stop() rejects (line 720).
      let rejectEnforceStop!: (e: unknown) => void;
      let stopCalls = 0;
      const sup2 = createSidecarSupervisor({
        definition: {
          name: "watchdog-stale-catch",
          run: { module: "./s.ts" },
          limits: { memoryMb: 64, checkIntervalMs: 100, sustainedMs: 0, onExceed: "stop" },
          restart: { on: "never" },
        } as SidecarDefinition,
        sampleUsage: () => Promise.resolve({ memoryMb: 128, sampledAt: clock.now() }),
        launch: () => {
          let resolveExit!: (e: SidecarExit) => void;
          const exited = new Promise<SidecarExit>((r) => void (resolveExit = r));
          return Promise.resolve({
            pid: 3006,
            exited,
            stop: () => {
              stopCalls++;
              if (stopCalls === 1) {
                return new Promise<void>((_r, rej) => void (rejectEnforceStop = rej));
              }
              resolveExit({ code: 0 });
              return Promise.resolve();
            },
          });
        },
        clock,
      });
      sup2.start();
      await advance(150);
      await sup2.stop();
      rejectEnforceStop(new Error("late enforce err"));
      await advance(0);
      assertEquals(sup2.status.state, "stopped");
    } finally {
      console.warn = origWarn;
    }
  }

  // 6. stop() rejecting with a non-Error value (line 824) and release() on a non-detached sidecar (line 832).
  {
    const { clock, advance } = makeFakeClock();
    const sup = createSidecarSupervisor({
      definition: { name: "non-err-stop", run: { module: "./s.ts" } } as SidecarDefinition,
      launch: () =>
        Promise.resolve({
          pid: 3007,
          exited: new Promise<SidecarExit>(() => {}),
          stop: () => Promise.reject("raw-stop-failure"),
        }),
      clock,
    });
    sup.start();
    await advance(0);
    await assertRejects(() => sup.stop());
    assertEquals(sup.status.state, "failed");
    assertEquals(sup.status.lastExit?.error, "raw-stop-failure");

    const supRel = createSidecarSupervisor({
      definition: { name: "release-attached", run: { module: "./s.ts" } } as SidecarDefinition,
      launch: () => {
        let resolveExit!: (e: SidecarExit) => void;
        const exited = new Promise<SidecarExit>((r) => void (resolveExit = r));
        return Promise.resolve({
          pid: 3008,
          exited,
          stop: () => {
            resolveExit({ code: 0 });
            return Promise.resolve();
          },
        });
      },
      clock,
    });
    supRel.start();
    await advance(0);
    supRel.release();
    await advance(0);
    assertEquals(supRel.status.state, "stopped");
  }
});

// ── 6. Window registry cleanup on navigate failure ───────────────────────────

Deno.test("audit-6: window-registry cleans up window when BrowserWindow.navigate is missing or throws", () => {
  // Case A: navigate missing -> closed before register, not leaked in registry
  {
    let closedCount = 0;
    class NoNavWin extends EventTarget implements RegistryWindow {
      close() {
        closedCount++;
      }
    }
    const emitted: string[] = [];
    const reg = createWindowRegistry({
      BrowserWindow: NoNavWin,
      appUrl: (p) => `app://localhost${p}`,
      emit: (cap, ev) => void emitted.push(`${cap}:${ev}`),
      keepAlive: () => true,
      controller: (window, _id, closed) =>
        createWindowController({ window, emit: () => {}, closed }),
    });
    reg.adopt(new NoNavWin(), "main");
    emitted.length = 0;

    assertThrows(() => reg.open({ url: "/sub" }), Error, "BrowserWindow.navigate");
    assertEquals(closedCount, 1);
    assertEquals(reg.count(), 1);
    assertEquals(emitted, [], "failed open must not emit windows:opened");
  }

  // Case B: navigate throws -> closeWindow cleans up native window, registry map, and token
  {
    let closedCount = 0;
    let boundToken: string | undefined;
    class ThrowingNavWin extends EventTarget implements RegistryWindow {
      bind(_name: string, fn: () => unknown) {
        boundToken = String(fn());
      }
      navigate(_url: string): void {
        throw new Error("navigation boom");
      }
      close() {
        closedCount++;
      }
    }
    const reg = createWindowRegistry({
      BrowserWindow: ThrowingNavWin,
      appUrl: (p) => `app://localhost${p}`,
      emit: () => {},
      keepAlive: () => true,
      controller: (window, _id, closed) =>
        createWindowController({ window, emit: () => {}, closed }),
    });
    const main = new (class extends EventTarget implements RegistryWindow {
      close() {}
    })();
    reg.adopt(main, "main");

    assertThrows(() => reg.open({ url: "/boom" }), Error, "navigation boom");
    assertEquals(closedCount, 1);
    assertEquals(reg.count(), 1);
    assert(boundToken !== undefined);
    assertEquals(reg.resolveToken(boundToken!), undefined);
  }
});
