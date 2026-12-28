// Reverse proxy for SPA serving: forward selected path prefixes (HTTP + WebSocket)
// to a separate backend, so a client-only SPA can reach its API and socket on the
// same origin denext serves it from — the SPA analogue of a Vite dev server's
// `server.proxy`. Configured via `spa.proxy` ({@link SpaProxyConfig}).
//
// This is a desktop/dev convenience for reaching a *local* backend (a loopback
// target is enforced by `validateDenextConfig` unless `allowNonLoopback`). It is
// NOT a hardened production reverse proxy.
//
// `npm:ws` is imported statically here because Deno's built-in `WebSocket` client
// cannot set request headers (notably `Cookie`) on the upgrade, which cookie-authed
// backends require. This module is only imported (lazily, from spa.ts) when an app
// actually declares `spa.proxy`, so proxy-less SPAs never pull in `ws`.

import { WebSocket as NodeWebSocket } from "ws";
import type { SpaProxyConfig } from "../server/config.ts";
import { currentDenoIdentity, fetchDecodesDeflate } from "./deno-version.ts";

/** True when `pathname` is under one of the proxied prefixes (exact match or sub-path). */
export function matchesProxyPrefix(pathname: string, prefixes: readonly string[]): boolean {
  if (pathname.startsWith("//") || pathname.includes("\\")) return false;
  return prefixes.some((p) =>
    p === "/" ? pathname.startsWith("/") : pathname === p || pathname.startsWith(`${p}/`)
  );
}

/** Whether `s` contains an ASCII control character (0x00–0x1F or 0x7F). */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolve `url`'s path + query onto `backend` without ever letting the request path alter the
 * target's origin (protocol-relative `//host/...`, backslashes, or control characters).
 */
function buildUpstreamUrl(url: URL, backend: URL): URL | null {
  const { pathname, search } = url;
  if (
    !pathname.startsWith("/") ||
    pathname.startsWith("//") ||
    pathname.includes("\\") ||
    hasControlChar(pathname)
  ) {
    return null;
  }
  const target = new URL(backend.href);
  target.pathname = pathname;
  target.search = search;
  target.hash = "";
  if (target.origin !== backend.origin) return null;
  return target;
}

/** Guarded upgrade check — reading headers after the socket is taken over can throw. */
function isWebSocketUpgrade(req: Request): boolean {
  try {
    return req.headers.get("upgrade")?.toLowerCase() === "websocket";
  } catch {
    return false;
  }
}

/**
 * Forward a matched request to `cfg.target`. HTTP is relayed via `fetch` (with the
 * `Set-Cookie` `Domain`/`Secure` attributes stripped so cookies bind to the proxy
 * origin over http); a WebSocket upgrade is bridged to the backend with the request
 * `Cookie` forwarded on the handshake. Call only for requests that already matched a
 * proxy prefix (see {@link matchesProxyPrefix}). `extraHeaders` go upstream on both (the
 * desktop dev proxy's `x-denext-dev-token` for a LAN dev server).
 */
export function proxyToBackend(
  req: Request,
  url: URL,
  cfg: SpaProxyConfig,
  extraHeaders: Readonly<Record<string, string>> = {},
  scope?: WsBridgeScope,
): Response | Promise<Response> {
  const backend = new URL(cfg.target);
  const target = buildUpstreamUrl(url, backend);
  if (!target) return new Response("Bad Request", { status: 400 });
  if (isWebSocketUpgrade(req)) {
    try {
      return proxyWebSocket(req, url, target, backend, extraHeaders, scope);
    } catch (e) {
      console.error("denext proxy: ws upgrade failed", e);
      return new Response("ws proxy error", { status: 502 });
    }
  }
  return proxyHttp(req, url, target, backend, extraHeaders);
}

/**
 * Is the client's connection to the PROXY secure? Only then may `Secure` cookies from the
 * backend survive; over plain http the browser would drop them, so the flag is stripped —
 * but stripping it on an https front would downgrade the cookie.
 */
function frontIsSecure(req: Request, url: URL): boolean {
  return url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

/** Whether this process's `fetch` decodes a `deflate` body (denext's Deno from 3.0.0-denext.17). */
const FETCH_DECODES_DEFLATE = fetchDecodesDeflate(currentDenoIdentity().denext ?? "");

/**
 * The content encodings Deno's `fetch` decodes transparently: a single `gzip` or `br` token, and
 * on denext's Deno from 3.0.0-denext.17 a single `deflate` token too (verified against stock
 * Deno 2.9: `deflate`, `zstd`, `x-gzip` and a multi-encoding list arrive as-is). After such a
 * decode the response still carries the upstream `Content-Encoding` and the ENCODED
 * `Content-Length`, so neither describes the bytes `res.body` yields.
 *
 * @param contentEncoding The upstream response's `Content-Encoding`.
 * @param deflateDecoded Whether this `fetch` decodes `deflate` (this process's runtime by default).
 * @returns Whether `fetch` already decoded the body.
 */
export function fetchDecodedEncoding(
  contentEncoding: string | null,
  deflateDecoded: boolean = FETCH_DECODES_DEFLATE,
): boolean {
  const enc = contentEncoding?.trim().toLowerCase();
  return enc === "gzip" || enc === "br" || (deflateDecoded && enc === "deflate");
}

/**
 * The hop-by-hop request headers (RFC 9110 section 7.6.1, plus the de-facto `Proxy-Connection`
 * and this proxy's own `Proxy-Authorization`): they describe the client's connection to THIS
 * proxy, so they are never forwarded upstream. Forwarding them would let a client ask the
 * backend (or an intermediary in front of it) for a protocol upgrade it did not intend to allow,
 * or make an intermediary drop headers the backend relies on.
 */
const HOP_BY_HOP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Remove the hop-by-hop headers from `headers`, and every header the incoming `Connection`
 * header names (also hop-by-hop, per RFC 9110 section 7.6.1).
 */
export function stripHopByHopHeaders(headers: Headers): void {
  const named = (headers.get("connection") ?? "").split(",");
  for (const token of named) {
    const name = token.trim().toLowerCase();
    if (name !== "") headers.delete(name);
  }
  for (const name of HOP_BY_HOP_REQUEST_HEADERS) headers.delete(name);
}

async function proxyHttp(
  req: Request,
  url: URL,
  target: URL,
  backend: URL,
  extraHeaders: Readonly<Record<string, string>>,
): Promise<Response> {
  const headers = new Headers(req.headers);
  stripHopByHopHeaders(headers);
  headers.set("host", backend.host);
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  // Let `fetch` negotiate the upstream encoding with ITS defaults rather than the browser's
  // list: it decodes exactly the encodings it advertises (gzip, br), so the strip below is
  // correct by construction. Forwarding the browser's `Accept-Encoding` would let a backend
  // answer with one `fetch` advertises but does not decode (an explicit list changes what it
  // decodes — `identity` upstream leaves even a gzip body encoded), and the two would drift.
  headers.delete("accept-encoding");
  const init: RequestInit & { duplex?: "half" } = {
    method: req.method,
    headers,
    body: req.body,
    redirect: "manual",
  };
  if (req.body) init.duplex = "half";
  const res = await fetch(target, init);
  // Rebuild headers, rewriting Set-Cookie so cookies bind to the proxy origin (drop
  // Domain — the backend sets it for its own host — and, over a plain-http front only,
  // Secure, which the browser would otherwise refuse to store).
  const secure = frontIsSecure(req, url);
  const outHeaders = new Headers(res.headers);
  // `fetch` already decoded a gzip/br (and, on denext's Deno, deflate) body, so the upstream encoding (and the length of the
  // ENCODED bytes) no longer describe what is relayed: a browser handed plain bytes labelled
  // `gzip` fails with "cannot decode raw data" (WebKit) / ERR_CONTENT_DECODING_FAILED (Chromium).
  // An encoding `fetch` does not decode (zstd, deflate on stock Deno, …) is relayed verbatim WITH its headers,
  // which still describe the bytes. The front server may re-encode.
  if (fetchDecodedEncoding(res.headers.get("content-encoding"))) {
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
  }
  outHeaders.delete("set-cookie");
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const noDomain = c.replace(/;\s*Domain=[^;]+/i, "");
    outHeaders.append("set-cookie", secure ? noDomain : noDomain.replace(/;\s*Secure\b/i, ""));
  }
  return new Response(res.body, { status: res.status, headers: outHeaders });
}

/**
 * Read the upgrade request's subprotocols + Cookie BEFORE upgrading — after the socket is
 * taken over (or if the client already went away) `req.headers` can throw "Request closed".
 * The backend WS authenticates via the browser session COOKIE at handshake time; Deno's
 * built-in `WebSocket` client can't set request headers, so the upstream socket is opened
 * with `npm:ws`, which forwards the Cookie (and subprotocol) on the upgrade request.
 */
function upgradeHeaders(req: Request): { protocols: string[] | undefined; cookie: string | null } {
  try {
    const protocols = req.headers.get("sec-websocket-protocol")
      ?.split(",").map((s) => s.trim()).filter(Boolean);
    return { protocols, cookie: req.headers.get("cookie") };
  } catch {
    return { protocols: undefined, cookie: null }; // request already closed
  }
}

/** A close code the client socket accepts (1005/1006 and out-of-range codes → 1000). */
function safeCloseCode(code: number): number {
  return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
}

/** Maximum bytes queued client→upstream while the upstream handshake is still CONNECTING. */
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

/** Explicit lifecycle of a proxied WebSocket bridge. */
type BridgeState =
  | { kind: "connecting"; pending: (string | ArrayBufferLike)[]; pendingBytes: number }
  | { kind: "open" }
  | { kind: "closing" }
  | { kind: "closed" };

/** The two sockets being bridged plus their explicit connection state. */
interface WsBridge {
  client: WebSocket;
  upstream: NodeWebSocket;
  state: BridgeState;
  up2c: number;
  c2up: number;
  dbg: boolean;
  label: string;
}

/** Upper-bound byte size of a queued WebSocket frame (string or ArrayBufferLike). */
function frameByteLength(data: string | ArrayBufferLike): number {
  if (typeof data === "string") return data.length * 2;
  return data.byteLength;
}

/**
 * Close the upstream `npm:ws` socket safely from any state. Calling `upstream.close()` while
 * `readyState === CONNECTING` throws in `ws`; from `"connecting"` (or `CONNECTING`), call
 * `upstream.terminate()` so the handshake aborts immediately and `close` fires without hanging.
 */
function closeUpstreamSocket(b: WsBridge, code?: number, reason?: string): void {
  if (b.state.kind === "closed") return;
  const wasConnecting = b.state.kind === "connecting" ||
    b.upstream.readyState === NodeWebSocket.CONNECTING;
  b.state = { kind: "closing" };
  if (wasConnecting) {
    try {
      b.upstream.terminate();
    } catch { /* already closed */ }
    return;
  }
  try {
    if (code !== undefined) b.upstream.close(code, reason);
    else b.upstream.close();
  } catch {
    try {
      b.upstream.terminate();
    } catch { /* already closed */ }
  }
}

/** Close both sides of a single bridge safely. */
function closeBridge(b: WsBridge, code = 1001, reason = "server shutting down"): void {
  try {
    b.client.close(code, reason);
  } catch { /* already closed */ }
  closeUpstreamSocket(b, code, reason);
}

/** Normalize a `npm:ws` binary `RawData` (`Buffer | ArrayBuffer | Buffer[]`) honoring view slice bounds. */
function wsBinaryBytes(data: unknown): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    let total = 0;
    const parts: Uint8Array[] = [];
    for (const chunk of data) {
      const view = ArrayBuffer.isView(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : new Uint8Array(chunk as ArrayBuffer);
      parts.push(view);
      total += view.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
  return new Uint8Array(data as ArrayBufferLike);
}

/** Relay upstream → client: flush the queue on open, forward frames, mirror close/error. */
function wireUpstream(b: WsBridge): void {
  const { upstream, client } = b;
  upstream.on("open", () => {
    if (b.state.kind !== "connecting") {
      // Closed or aborted while the upstream handshake was in flight: never flush stale frames.
      closeUpstreamSocket(b, 1001, "going away");
      return;
    }
    const pending = b.state.pending;
    b.state = { kind: "open" };
    if (b.dbg) console.error(`[ws] upstream OPEN ${b.label}`);
    for (const m of pending) {
      try {
        upstream.send(m);
      } catch { /* dropped */ }
    }
  });
  // deno-lint-ignore no-explicit-any
  upstream.on("message", (data: any, isBinary: boolean) => {
    if (b.state.kind !== "open") return;
    b.up2c++;
    try {
      client.send(isBinary ? wsBinaryBytes(data) : data.toString());
    } catch { /* client gone */ }
  });
  // deno-lint-ignore no-explicit-any
  upstream.on("close", (code: number, reason: any) => {
    b.state = { kind: "closed" };
    const text = reason?.toString?.() ?? "";
    if (b.dbg) {
      console.error(
        `[ws] upstream CLOSE code=${code} reason="${text}" up2c=${b.up2c} c2up=${b.c2up}`,
      );
    }
    try {
      client.close(safeCloseCode(code), text);
    } catch { /* already closed */ }
  });
  // deno-lint-ignore no-explicit-any
  upstream.on("error", (e: any) => {
    if (b.state.kind === "connecting") b.state = { kind: "closing" };
    if (b.dbg) console.error(`[ws] upstream ERROR`, e?.message ?? e);
    try {
      client.close();
    } catch { /* already closed */ }
  });
}

/** Relay client → upstream (queued until upstream opens); a client close/error closes upstream. */
function wireClient(b: WsBridge): void {
  const { upstream, client } = b;
  const closeUpstream = () => closeUpstreamSocket(b);
  client.onmessage = (e: MessageEvent) => {
    b.c2up++;
    if (b.state.kind === "connecting") {
      const size = frameByteLength(e.data);
      if (b.state.pendingBytes + size > MAX_PENDING_BYTES) {
        closeBridge(b, 1009, "pending buffer exceeded");
        return;
      }
      b.state.pending.push(e.data);
      b.state.pendingBytes += size;
      return;
    }
    if (b.state.kind !== "open") return;
    try {
      upstream.send(e.data);
    } catch { /* upstream gone */ }
  };
  client.onclose = (e: CloseEvent) => {
    if (b.dbg) console.error(`[ws] client CLOSE code=${e.code} up2c=${b.up2c} c2up=${b.c2up}`);
    closeUpstream();
  };
  client.onerror = closeUpstream;
}

/** Per-server registry of active WebSocket bridges, isolated from other servers in the process. */
export interface WsBridgeScope {
  /** Close every bridge opened in this scope (leaving other servers' bridges untouched). */
  close(code?: number, reason?: string): void;
  /** Resolves once every bridge currently open in this scope has closed its upstream socket. */
  closed(): Promise<void>;
}

interface WsBridgeScopeImpl extends WsBridgeScope {
  readonly open: Set<Promise<void>>;
  readonly live: Set<WsBridge>;
}

/** Create a per-server bridge scope so one server's shutdown never tears down another's sockets. */
export function createWsBridgeScope(): WsBridgeScope {
  const open = new Set<Promise<void>>();
  const live = new Set<WsBridge>();
  const scope: WsBridgeScopeImpl = {
    open,
    live,
    close(code = 1001, reason = "server shutting down") {
      for (const b of [...live]) closeBridge(b, code, reason);
    },
    async closed() {
      await Promise.all([...open]);
    },
  };
  return scope;
}

/** Default scope used by direct `proxyToBackend` callers that do not pass a per-server scope. */
const defaultBridgeScope = createWsBridgeScope() as WsBridgeScopeImpl;
/** Every open bridge promise across all scopes (awaited by the process-wide `wsBridgesClosed`). */
const allOpenBridges = new Set<Promise<void>>();

/**
 * Resolves once every WebSocket bridge open now has closed its upstream socket. A bridge closes
 * its upstream when either side goes away, but `ws` finishes the close handshake with the
 * backend later, holding a 30 s close timer until the backend answers; a server's shutdown or a
 * test's teardown that must not leave that timer behind awaits this first.
 */
export async function wsBridgesClosed(): Promise<void> {
  await Promise.all([...allOpenBridges]);
}

/**
 * Close every open WebSocket bridge in the default scope, both sides (`1001` "going away" by
 * default): a server shutting down calls it as its shutdown begins, since a bridged socket never
 * closes on its own and the drain would wait on it. {@link wsBridgesClosed} then resolves once
 * each upstream has finished its close handshake (or `ws`'s close timer gave up on the backend).
 *
 * @param code The close code both sockets get.
 * @param reason The close reason.
 */
export function closeWsBridges(code = 1001, reason = "server shutting down"): void {
  defaultBridgeScope.close(code, reason);
}

/**
 * Track a bridge in its scope (and in {@link allOpenBridges}) until its upstream's `ws` emits
 * `close` (after its timer is cleared).
 */
function trackBridge(b: WsBridge, scope?: WsBridgeScope): void {
  const target = (scope as WsBridgeScopeImpl | undefined) ?? defaultBridgeScope;
  const closed = new Promise<void>((resolve) => b.upstream.once("close", () => resolve()));
  target.open.add(closed);
  target.live.add(b);
  allOpenBridges.add(closed);
  void closed.then(() => {
    target.open.delete(closed);
    target.live.delete(b);
    allOpenBridges.delete(closed);
  });
}

function proxyWebSocket(
  req: Request,
  url: URL,
  target: URL,
  backend: URL,
  extraHeaders: Readonly<Record<string, string>>,
  scope?: WsBridgeScope,
): Response {
  const backendWs = new URL(target.href);
  backendWs.protocol = backend.protocol === "https:" ? "wss:" : "ws:";
  if (backendWs.host !== backend.host) return new Response("Bad Request", { status: 400 });
  const { protocols, cookie } = upgradeHeaders(req);
  // Read everything needed from the request BEFORE upgrading: once upgraded, its headers are
  // gone ("Request closed").
  const origin = req.headers.get("origin");
  const { socket: client, response } = Deno.upgradeWebSocket(
    req,
    protocols?.length ? { protocol: protocols[0] } : undefined,
  );
  const dbg = !!Deno.env.get("DENEXT_PROXY_DEBUG");
  if (dbg) {
    console.error(
      `[ws] ${url.pathname}${url.search} proto=${protocols?.join(",") ?? "-"} cookie=${!!cookie}`,
    );
  }
  // Forward the browser's own Origin (never forge the backend's): the backend's WebSocket
  // origin check must see who actually connected, or a cross-site page could ride the proxy.
  const headers: Record<string, string> = { ...extraHeaders, host: backend.host };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  const upstream = new NodeWebSocket(backendWs.toString(), protocols, { headers });
  // Binary frames (msgpackr etc.) must arrive as ArrayBuffers so they can be relayed
  // verbatim; the Deno default (Blob) can't be forwarded synchronously.
  client.binaryType = "arraybuffer";
  const bridge: WsBridge = {
    client,
    upstream,
    state: { kind: "connecting", pending: [], pendingBytes: 0 },
    up2c: 0,
    c2up: 0,
    dbg,
    label: backendWs.pathname,
  };
  trackBridge(bridge, scope);
  wireUpstream(bridge);
  wireClient(bridge);
  return response;
}
