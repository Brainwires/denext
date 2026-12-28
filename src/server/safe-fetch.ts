// SSRF-safe HTTP GET with DNS-rebinding protection.
//
// The problem: validating a URL's hostname string and then handing it to
// `fetch()` leaves a gap — `fetch()` resolves DNS itself, at connect time, and we
// never see the IP. An allowlisted name whose DNS points at an internal address
// (169.254.169.254, 127.0.0.1, 10.0.0.0/8, …), or one that "rebinds" to such an
// address between check and use, reaches internal services.
//
// The fix here pins the connection to a validated address: resolve the host
// ourselves, reject if ANY returned A/AAAA record is private/loopback/link-local,
// then connect to that exact IP while sending the original Host header + TLS SNI
// (so certificate validation still works and there is no second, rebindable
// resolution). A minimal HTTP/1.1 GET client reads the response under a byte cap.
//
// The socket + resolver are injectable so the whole path is unit-testable without
// real network access.
//
// On a runtime whose `Deno.createHttpClient` takes `denyAddresses` (denext's Deno), the default
// pinned fetch goes through a client built with the same address policy instead (one per request): the
// runtime resolves the name itself, refuses when any address is denied, connects only to the
// addresses it checked and checks the connected socket's peer, on every redirect hop and through
// a proxy's destination too — the guard runs at connect time. Everywhere else (stock Deno, an
// injected resolver/transport, `allowLocalIP`) the userland resolve-check-pin path above runs.

import { addRequestCookies, type FetchCookieJar, storeResponseCookies } from "./fetch-cookies.ts";

/** True for a hostname/IP that must never be fetched (loopback/private/etc.). */
export function isForbiddenAddress(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.startsWith("[") || h.includes(":")) {
    return isForbiddenIPv6(h.replace(/^\[|\]$/g, ""));
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return isForbiddenIPv4(h);
  return false;
}

/**
 * IPv4 ranges that are never fetched, as `[network, prefix length]`: this-network, private,
 * loopback, link-local (cloud metadata 169.254.169.254 is in it), CGNAT, the IETF protocol
 * assignments 192.0.0.0/24 (the rest of 192.0.0.0/16 is public), the three documentation nets,
 * the deprecated 6to4 relay anycast, benchmarking 198.18.0.0/15 (also the pool local proxies
 * answer made-up addresses from), and multicast + reserved + broadcast (224.0.0.0/3).
 */
const FORBIDDEN_IPV4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
  // Azure's WireServer (instance metadata and agent channel), as the runtime's "metadata" preset.
  ["168.63.129.16", 32],
];

/** A dotted IPv4's four octets, or `null` when it is not four integers in 0-255. */
function ipv4Octets(ip: string): number[] | null {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** Four octets as one unsigned 32-bit number. */
function ipv4Number(p: readonly number[]): number {
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

/** {@linkcode FORBIDDEN_IPV4} as `[network number, bits to drop before comparing]`. */
const FORBIDDEN_IPV4_RANGES: readonly (readonly [number, number])[] = FORBIDDEN_IPV4.map((
  [network, bits],
) => [ipv4Number(ipv4Octets(network)!), 32 - bits]);

function isForbiddenIPv4(ip: string): boolean {
  const p = ipv4Octets(ip);
  if (p === null) return true; // malformed → refuse (fail closed)
  const n = ipv4Number(p);
  return FORBIDDEN_IPV4_RANGES.some(([network, drop]) => (n >>> drop) === (network >>> drop));
}

/**
 * Parse an IPv6 literal into its 8 16-bit hextets, or `null` if malformed. Expands
 * `::`, accepts a trailing embedded IPv4 (`::ffff:127.0.0.1`), and strips a zone id
 * (`%eth0`). Normalizing to hextets is what defeats the string-prefix bypass — the
 * dotted `::ffff:127.0.0.1` and the hex `::ffff:7f00:1` decode to identical groups.
 */
function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const pct = s.indexOf("%");
  if (pct !== -1) s = s.slice(0, pct); // drop zone id

  const halves = s.split("::");
  if (halves.length > 2) return null; // at most one "::"

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null; // embedded IPv4 only trails
        const v4 = tok.split(".").map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const head = parseGroups(halves[0]);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null; // no "::"
  const tail = parseGroups(halves[1]);
  if (tail === null) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

/**
 * IPv6 prefixes that are never fetched, as `[leading hextets, prefix length]`: unique-local,
 * link-local, deprecated site-local, multicast, the NAT64 local-use prefix, Teredo (a tunnel
 * to an IPv4 inside the address), documentation, and discard-only.
 */
const FORBIDDEN_IPV6: readonly (readonly [readonly number[], number])[] = [
  [[0xfc00], 7],
  [[0xfe80], 10],
  [[0xfec0], 10],
  [[0xff00], 8],
  [[0x0064, 0xff9b, 0x0001], 48],
  [[0x2001, 0x0000], 32],
  [[0x2001, 0x0db8], 32],
  [[0x0100, 0, 0, 0], 64],
];

/**
 * The address policy as `Deno.createHttpClient({ denyAddresses })` entries: every
 * {@linkcode FORBIDDEN_IPV4} and {@linkcode FORBIDDEN_IPV6} range as a CIDR, plus the runtime's
 * `loopback` (`::1` and `::` too), `private`, `link-local` and `metadata` presets. The runtime
 * compares an IPv6 address that carries an IPv4 one (mapped, IPv4-compatible, NAT64, 6to4,
 * Teredo) as that IPv4 address too, as {@linkcode isForbiddenAddress} does.
 */
export const DENY_ADDRESSES: readonly string[] = [
  ...FORBIDDEN_IPV4.map(([network, bits]) => `${network}/${bits}`),
  ...FORBIDDEN_IPV6.map(([prefix, bits]) =>
    `${prefix.map((h) => h.toString(16)).join(":")}::/${bits}`
  ),
  "loopback",
  "private",
  "link-local",
  "metadata",
];

/** True when the hextets `g` start with `bits` bits of `prefix`. */
function hasIPv6Prefix(g: readonly number[], prefix: readonly number[], bits: number): boolean {
  const whole = bits >> 4;
  for (let i = 0; i < whole; i++) if (g[i] !== prefix[i]) return false;
  const drop = 16 - (bits & 15);
  return drop === 16 || (g[whole] >> drop) === (prefix[whole] >> drop);
}

function isForbiddenIPv6(ip: string): boolean {
  const g = parseIPv6(ip);
  if (g === null) return true; // unparseable → refuse (fail closed)
  if (g.every((h) => h === 0)) return true; // :: unspecified
  const embedded = embeddedIPv4(g);
  if (embedded === "loopback") return true;
  if (embedded) return isForbiddenIPv4(embedded);
  return FORBIDDEN_IPV6.some(([prefix, bits]) => hasIPv6Prefix(g, prefix, bits));
}

/**
 * The six leading hextets of the prefixes that carry an IPv4 in their low 32 bits: IPv4-mapped
 * `::ffff:0:0/96`, deprecated IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96` and
 * NAT64 `64:ff9b::/96`.
 */
const IPV4_IN_LOW_32: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0xffff],
  [0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0xffff, 0],
  [0x0064, 0xff9b, 0, 0, 0, 0],
];

/** Two hextets as a dotted IPv4. */
function dottedIPv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

/**
 * The IPv4 an IPv6 address carries: in its low 32 bits under one of the
 * {@linkcode IPV4_IN_LOW_32} prefixes, or in bits 16-47 of a 6to4 `2002::/16` address —
 * `"loopback"` for `::1`, the dotted IPv4 for the embedding prefixes, null for a plain IPv6
 * address.
 */
function embeddedIPv4(g: number[]): string | "loopback" | null {
  if (g.every((h, i) => h === (i === 7 ? 1 : 0))) return "loopback";
  if (IPV4_IN_LOW_32.some((prefix) => prefix.every((h, i) => g[i] === h))) {
    return dottedIPv4(g[6], g[7]);
  }
  return g[0] === 0x2002 ? dottedIPv4(g[1], g[2]) : null;
}

/** True if `host` is an IP literal (skip DNS resolution). */
function isIpLiteral(host: string): boolean {
  return host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Resolves a hostname to its IP addresses (A + AAAA). */
export type Resolver = (hostname: string) => Promise<string[]>;

/** Opens a connection to a pinned IP and returns the full raw HTTP response bytes. */
export type Transport = (opts: {
  ip: string;
  port: number;
  tls: boolean;
  /** Original hostname — for the `Host` header and TLS SNI/cert validation. */
  hostname: string;
  request: Uint8Array;
  maxBytes: number;
  signal?: AbortSignal | null;
}) => Promise<Uint8Array>;

const defaultResolver: Resolver = async (hostname) => {
  if (isIpLiteral(hostname)) return [hostname.replace(/^\[|\]$/g, "")];
  const out: string[] = [];
  for (const kind of ["A", "AAAA"] as const) {
    try {
      out.push(...await Deno.resolveDns(hostname, kind));
    } catch { /* no records of this kind */ }
  }
  return out;
};

/**
 * Await a pending `Deno.connect`, but reject as soon as `signal` aborts. Without
 * this the deadline/abort covers only the phases *after* connect — a blackholed
 * host would hang in the TCP handshake until the OS connect timeout (tens of
 * seconds), ignoring our signal (M1). If the abort wins, the socket the connect
 * eventually yields is closed so it can't leak.
 *
 * Exported for direct unit testing of the connect-phase abort race; the socket
 * type is generic so tests can pass a minimal fake `{ close() }`.
 *
 * @param connecting The pending `Deno.connect` promise.
 * @param signal The abort/timeout signal, if any.
 * @returns The connected socket, or a rejection if the signal aborts first.
 */
export function connectWithAbort<T extends { close(): void }>(
  connecting: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return connecting;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new Error("aborted"));
      // The connect may still be in flight — close it once it lands.
      connecting.then((c) => {
        try {
          c.close();
        } catch { /* already closed */ }
      }).catch(() => {});
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    connecting.then(
      (c) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) {
          try {
            c.close();
          } catch { /* already closed */ }
          return;
        }
        settled = true;
        resolve(c);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function closeQuietly(conn: Deno.Conn): void {
  try {
    conn.close();
  } catch { /* already closed */ }
}

/** Explicit connection phase so one abort listener covers connect, TLS handshake, and I/O. */
type ConnPhase =
  | { kind: "connecting" }
  | { kind: "handshaking"; tcp: Deno.TcpConn }
  | { kind: "io"; conn: Deno.Conn }
  | { kind: "closed" };

const defaultTransport: Transport = async (opts) => {
  throwIfAborted(opts.signal);
  let phase: ConnPhase = { kind: "connecting" };
  const closePhase = () => {
    const cur = phase;
    phase = { kind: "closed" };
    if (cur.kind === "handshaking") closeQuietly(cur.tcp);
    else if (cur.kind === "io") closeQuietly(cur.conn);
  };
  const onAbort = () => closePhase();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const tcp = await connectWithAbort(
      Deno.connect({ hostname: opts.ip, port: opts.port }),
      opts.signal,
    );
    if (opts.signal?.aborted) {
      closeQuietly(tcp);
      throw new Error("aborted");
    }
    let conn: Deno.Conn;
    if (opts.tls) {
      phase = { kind: "handshaking", tcp };
      if (opts.signal?.aborted) {
        closePhase();
        throw new Error("aborted");
      }
      conn = await connectWithAbort(
        Deno.startTls(tcp, { hostname: opts.hostname }),
        opts.signal,
      );
    } else {
      conn = tcp;
    }
    phase = { kind: "io", conn };
    throwIfAborted(opts.signal);
    await writeAll(conn, opts.request);
    return await readToEnd(conn, opts.maxBytes);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    closePhase();
  }
};

function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) throw new Error("aborted");
}

async function writeAll(conn: Deno.Conn, data: Uint8Array): Promise<void> {
  let n = 0;
  while (n < data.length) n += await conn.write(data.subarray(n));
}

/** Read to EOF, refusing more than `maxBytes` of body (plus a header budget). */
async function readToEnd(conn: Deno.Conn, maxBytes: number): Promise<Uint8Array> {
  const limit = maxBytes + 64 * 1024; // room for the header block
  const chunks: Uint8Array[] = [];
  let total = 0;
  const buf = new Uint8Array(64 * 1024);
  while (true) {
    const n = await conn.read(buf);
    if (n === null) break;
    chunks.push(buf.slice(0, n));
    total += n;
    if (total > limit) throw new Error("response too large");
  }
  return concatChunks(chunks, total);
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** A parsed HTTP response: status, headers, and framed body bytes. */
export interface ParsedResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

/**
 * Parse a raw HTTP/1.1 response (headers + body) into status/headers/body,
 * honoring `Transfer-Encoding: chunked` and `Content-Length` (else read-to-end).
 *
 * @param raw The full response bytes.
 */
export function parseHttpResponse(raw: Uint8Array): ParsedResponse {
  const sep = indexOfCRLFCRLF(raw);
  if (sep === -1) throw new Error("malformed HTTP response (no header terminator)");
  const { status, headers } = parseHeaderBlock(new TextDecoder().decode(raw.subarray(0, sep)));
  return { status, headers, body: frameBody(headers, raw.subarray(sep + 4)) };
}

/** The status line + header lines (an invalid header name is skipped). */
function parseHeaderBlock(headerText: string): { status: number; headers: Headers } {
  const lines = headerText.split("\r\n");
  const status = Number(lines[0]?.split(" ")[1]);
  if (!Number.isFinite(status)) throw new Error("malformed HTTP status line");
  const headers = new Headers();
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(":");
    if (idx === -1) continue;
    try {
      headers.append(lines[i].slice(0, idx).trim(), lines[i].slice(idx + 1).trim());
    } catch { /* skip an invalid header name */ }
  }
  return { status, headers };
}

/**
 * Frame the body: `Transfer-Encoding: chunked` is de-chunked; a pure non-negative-integer
 * `Content-Length` truncates (the digit regex avoids JS's `Number("")` → 0, which would
 * empty the body, and `Number("0x10")` hex coercion); otherwise the body is everything to EOF.
 */
function frameBody(headers: Headers, body: Uint8Array): Uint8Array {
  if ((headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked")) {
    return dechunk(body);
  }
  const clHeader = headers.get("content-length");
  if (clHeader === null || !/^\d+$/.test(clHeader.trim())) return body;
  const len = Number(clHeader.trim());
  return Number.isFinite(len) && len < body.byteLength ? body.subarray(0, len) : body;
}

function indexOfCRLFCRLF(b: Uint8Array): number {
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  }
  return -1;
}

/** Find the index of `\r\n` at or after `from`, or `-1`. */
function indexOfCRLF(input: Uint8Array, from: number): number {
  for (let j = from; j + 1 < input.length; j++) {
    if (input[j] === 13 && input[j + 1] === 10) return j;
  }
  return -1;
}

/** Parse one chunk-size header line starting at `from`, returning `{ size, dataStart }`. */
function parseChunkHeader(
  input: Uint8Array,
  from: number,
  dec: TextDecoder,
): { size: number; dataStart: number } {
  const crlf = indexOfCRLF(input, from);
  if (crlf < 0) throw new Error("malformed chunked encoding: missing CRLF");
  const sizeText = dec.decode(input.subarray(from, crlf)).split(";")[0].trim();
  if (!/^[0-9a-fA-F]+$/.test(sizeText)) throw new Error("malformed chunk size");
  const size = parseInt(sizeText, 16);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("malformed chunk size");
  return { size, dataStart: crlf + 2 };
}

/** Concatenate byte slices into one contiguous buffer. */
function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** Decode a chunked transfer-encoded body. */
function dechunk(input: Uint8Array): Uint8Array {
  const dec = new TextDecoder();
  const parts: Uint8Array[] = [];
  let i = 0;
  while (i < input.length) {
    const { size, dataStart } = parseChunkHeader(input, i, dec);
    i = dataStart;
    if (size === 0) break;
    const end = i + size;
    if (end > input.length) {
      // Truncated stream (e.g. response hit EOF or byte cap mid-chunk): bounded by actual bytes.
      parts.push(input.subarray(i, input.length));
      break;
    }
    parts.push(input.subarray(i, end));
    if (end === input.length) break;
    if (end + 2 > input.length || input[end] !== 13 || input[end + 1] !== 10) {
      throw new Error("malformed chunked encoding: missing chunk CRLF");
    }
    i = end + 2; // data + trailing CRLF
  }
  return concatBytes(parts);
}

/** Redirect status codes followed (and re-validated) by {@linkcode safeFetch}. */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** The `User-Agent` a request that sets none is sent with. */
const DEFAULT_USER_AGENT = "denext";

/**
 * Check a `userAgent` option: `false` (or `null`) sends none, a string replaces the default, and
 * anything else, or a string a header value can't hold, is a `TypeError` (the runtime's
 * `Deno.createHttpClient({ userAgent })` rules).
 */
function checkUserAgent(value: unknown): string | false | undefined {
  if (value === undefined) return undefined;
  if (value === false || value === null) return false;
  if (typeof value !== "string") throw new TypeError("userAgent must be a string or false");
  if (/[\0\r\n]/.test(value)) {
    throw new TypeError("Illegal characters in User-Agent");
  }
  new Headers({ "user-agent": value }); // the header-value rules
  return value;
}

// Headers we always control; a caller cannot override framing/host/encoding.
const MANAGED_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "transfer-encoding",
]);

/** Build a minimal HTTP/1.1 request (method + headers + optional buffered body). */
function buildRequest(
  url: URL,
  spec: { method: string; headers?: HeadersInit; body?: Uint8Array; userAgent?: string | false },
): Uint8Array {
  const path = (url.pathname || "/") + (url.search || "");
  const lines = [
    `${spec.method} ${path} HTTP/1.1`,
    `Host: ${url.host}`,
    `Accept-Encoding: identity`, // no gzip → no decompression to handle
    `Connection: close`,
  ];
  let hasUA = false;
  let hasAccept = false;
  for (const [k, v] of new Headers(spec.headers)) {
    const lk = k.toLowerCase();
    if (MANAGED_HEADERS.has(lk)) continue;
    if (lk === "user-agent") hasUA = true;
    if (lk === "accept") hasAccept = true;
    lines.push(`${k}: ${v}`);
  }
  const defaultUA = spec.userAgent ?? DEFAULT_USER_AGENT;
  if (!hasUA && defaultUA !== false) lines.push(`User-Agent: ${defaultUA}`);
  if (!hasAccept) lines.push("Accept: */*");
  if (spec.body) lines.push(`Content-Length: ${spec.body.byteLength}`);
  const head = new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n");
  if (!spec.body) return head;
  const out = new Uint8Array(head.byteLength + spec.body.byteLength);
  out.set(head, 0);
  out.set(spec.body, head.byteLength);
  return out;
}

/** Error codes surfaced by {@linkcode safeFetch}. */
export type SafeFetchErrorCode =
  | "unsupported-protocol"
  | "host-not-allowed"
  | "blocked-address"
  | "dns"
  | "network"
  | "bad-response"
  | "too-many-redirects";

/** Thrown by {@linkcode safeFetch}/pinned fetch when a request is refused or fails. */
export class SafeFetchError extends Error {
  /** Machine-readable reason. */
  readonly code: SafeFetchErrorCode;
  /**
   * Create a SafeFetchError.
   *
   * @param code Machine-readable reason ({@linkcode SafeFetchErrorCode}).
   * @param message Human-readable detail.
   */
  constructor(code: SafeFetchErrorCode, message: string) {
    super(message);
    this.name = "SafeFetchError";
    this.code = code;
  }
}

/** Choose an address to connect to, preferring IPv4. */
function pickIp(ips: string[]): string {
  return ips.find((ip) => !ip.includes(":")) ?? ips[0];
}

/** The part of a runtime `Deno.HttpClient` the connect-time guard holds on to. */
export interface RuntimeHttpClient {
  /** Release the client's connection pool. */
  close(): void;
}

/** The runtime calls the connect-time guard makes (swapped for fakes in tests). */
export interface RuntimeHttp {
  /** `Deno.createHttpClient`, or `undefined` where the runtime has none. */
  createHttpClient?: (options: Record<string, unknown>) => RuntimeHttpClient;
  /** `fetch` with a `client` in its init. */
  fetch: (url: URL, init: RequestInit & { client: RuntimeHttpClient }) => Promise<Response>;
}

/** The running runtime's `Deno.createHttpClient` and `fetch`. */
function liveRuntimeHttp(): RuntimeHttp {
  const deno = (globalThis as { Deno?: { createHttpClient?: unknown } }).Deno;
  const create = deno?.createHttpClient;
  return {
    createHttpClient: typeof create === "function"
      ? (options) => create.call(deno, options) as RuntimeHttpClient
      : undefined,
    fetch: (url, init) => fetch(url, init as RequestInit),
  };
}

/** A test's fake runtime, else `undefined` for the live one. */
let runtimeHttpOverride: RuntimeHttp | undefined;

/**
 * The cached `denyAddresses` client: `undefined` before the first request asks for it, `null`
 * where the runtime can't build one (the userland path runs then). One client serves every
 * request, since there is one policy ({@linkcode DENY_ADDRESSES}); it lives as long as the process.
 */
// Whether the runtime's createHttpClient takes denyAddresses: probed once. The client itself is
// made per request and closed once its body is read (a process-lifetime client would be a
// resource nothing closes: Deno's test sanitizer and a host's shutdown would both see it).
let denyAddressesSupported: boolean | undefined;

function runtimeHttp(): RuntimeHttp {
  return runtimeHttpOverride ?? liveRuntimeHttp();
}

/**
 * Replace the runtime calls with `fake` (or restore the live ones with no argument), closing and
 * forgetting whether the runtime takes `denyAddresses`, so the next request probes again. For tests only.
 *
 * @param fake The fake `createHttpClient` / `fetch`, or nothing for the live runtime.
 */
export function setRuntimeHttpForTesting(fake?: RuntimeHttp): void {
  denyAddressesSupported = undefined;
  runtimeHttpOverride = fake;
}

/**
 * Whether `createHttpClient` takes `denyAddresses`. denext's Deno checks the option's entries
 * before it builds anything and throws a `TypeError` for one that is not a string; a runtime
 * without the option ignores it and builds a client, which is closed again. Asking about the
 * capability, not a version, keeps this right on every runtime release.
 */
function takesDenyAddresses(create: NonNullable<RuntimeHttp["createHttpClient"]>): boolean {
  let probe: RuntimeHttpClient;
  try {
    probe = create({ denyAddresses: [0] });
  } catch (e) {
    return e instanceof TypeError;
  }
  try {
    probe.close();
  } catch { /* already closed */ }
  return false;
}

/**
 * A new `denyAddresses` client for one request (the caller closes it), or `null` where the
 * runtime has none.
 */
function denyAddressesClient(): RuntimeHttpClient | null {
  const create = runtimeHttp().createHttpClient;
  if (!create) return null;
  denyAddressesSupported ??= takesDenyAddresses(create);
  if (!denyAddressesSupported) return null;
  try {
    // `userAgent: false`: the request carries safeFetch's own `User-Agent` (or none).
    return create({ denyAddresses: [...DENY_ADDRESSES], userAgent: false });
  } catch {
    return null; // the userland path runs
  }
}

/** The caller's headers minus the managed ones, with safeFetch's defaults filled in. */
function runtimeHeaders(
  init: HeadersInit | undefined,
  userAgent: string | false | undefined,
): Headers {
  const out = new Headers();
  for (const [k, v] of new Headers(init)) if (!MANAGED_HEADERS.has(k)) out.append(k, v);
  const defaultUA = userAgent ?? DEFAULT_USER_AGENT;
  if (!out.has("user-agent") && defaultUA !== false) out.set("user-agent", defaultUA);
  if (!out.has("accept")) out.set("accept", "*/*");
  out.set("accept-encoding", "identity"); // as the userland client: no decompression to bound
  return out;
}

/** The runtime's transport detail of a failed `fetch` (`TypeError("fetch failed")`'s cause). */
function fetchFailureCause(e: unknown): { code?: unknown; message?: unknown } | null {
  const cause = (e as { cause?: unknown } | null)?.cause;
  return typeof cause === "object" && cause !== null
    ? cause as { code?: unknown; message?: unknown }
    : null;
}

/** A resolver failure, as the runtime's transport detail words it. */
const DNS_FAILURE =
  /dns error|failed to lookup address|name or service not known|nodename nor servname/i;

/**
 * A failed runtime `fetch` as a {@linkcode SafeFetchError}: the `denyAddresses` refusal
 * (`cause.code === "ERR_ADDRESS_DENIED"`) is `blocked-address`, a lookup failure `dns`, anything
 * else (an abort, a reset, the byte cap) `network` — the codes and messages of the userland path.
 */
function runtimeFetchError(e: unknown, hostname: string): SafeFetchError {
  if (e instanceof SafeFetchError) return e;
  const cause = fetchFailureCause(e);
  if (cause?.code === "ERR_ADDRESS_DENIED") {
    return new SafeFetchError("blocked-address", `${hostname} resolves to a blocked address`);
  }
  const detail = typeof cause?.message === "string" ? cause.message : "";
  if (DNS_FAILURE.test(detail)) {
    return new SafeFetchError("dns", `could not resolve ${hostname}: ${detail}`);
  }
  const suffix = detail === "" ? "" : ` (${detail})`;
  return new SafeFetchError("network", `request to ${hostname} failed: ${e}${suffix}`);
}

/** Read a body to its end, refusing more than `maxBytes`. */
async function readBodyCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return concatChunks(chunks, total);
}

/**
 * The runtime's response, buffered under the byte cap like the userland client's: the framing
 * headers are dropped (the `Response` computes its own) and a bodiless status keeps no body.
 */
async function bufferedResponse(
  res: Response,
  hostname: string,
  maxBytes: number,
): Promise<Response> {
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  const hasBody = res.status >= 200 && res.status !== 204 && res.status !== 304;
  if (!hasBody) {
    await res.body?.cancel().catch(() => {});
    return new Response(null, { status: res.status, headers });
  }
  let body: Uint8Array;
  try {
    body = await readBodyCapped(res.body, maxBytes);
  } catch (e) {
    throw runtimeFetchError(e, hostname);
  }
  return new Response(body as BodyInit, { status: res.status, headers });
}

/** One request through the `denyAddresses` client; redirects come back to the caller. */
async function runtimeFetch(
  client: RuntimeHttpClient,
  url: URL,
  init: RequestInit,
  spec: {
    method: string;
    body: Uint8Array | undefined;
    maxBytes: number;
    userAgent: string | false | undefined;
  },
): Promise<Response> {
  let res: Response;
  try {
    res = await runtimeHttp().fetch(url, {
      method: spec.method,
      headers: runtimeHeaders(init.headers, spec.userAgent),
      body: spec.body as BodyInit | undefined,
      redirect: "manual",
      signal: init.signal,
      client,
    });
  } catch (e) {
    throw runtimeFetchError(e, url.hostname);
  }
  return await bufferedResponse(res, url.hostname, spec.maxBytes);
}

/**
 * The `denyAddresses` client for this request, or `null` for the userland path: the runtime
 * guard serves only the default pinned fetch (no injected resolver or transport, no
 * `allowLocalIP`), and not a GET/HEAD with a body, which `fetch` can't send. An IP literal or a
 * `localhost` name is checked here first, so it is refused before any client exists.
 */
function runtimeGuardFor(
  guarded: boolean,
  url: URL,
  method: string,
  body: Uint8Array | undefined,
): RuntimeHttpClient | null {
  if (!guarded || (body !== undefined && (method === "GET" || method === "HEAD"))) return null;
  if (isForbiddenAddress(url.hostname)) {
    throw new SafeFetchError("blocked-address", `${url.hostname} resolves to a blocked address`);
  }
  return denyAddressesClient();
}

/** Config for {@linkcode makePinnedFetch}. */
export interface PinnedFetchConfig {
  /** DNS resolver (defaults to `Deno.resolveDns`; injectable for tests). */
  resolver?: Resolver;
  /** Socket transport (defaults to `Deno.connect`/`startTls`; injectable for tests). */
  transport?: Transport;
  /** Max response body bytes. */
  maxBytes?: number;
  /**
   * **Dangerous.** Skip the resolved-address SSRF guard, allowing connections to
   * loopback/private/link-local IPs. Only for a trusted, isolated context (e.g. the
   * image optimizer's `dangerouslyAllowLocalIP`). Defaults to false.
   */
  allowLocalIP?: boolean;
  /**
   * The `User-Agent` of a request that sets no `user-agent` header: a string replaces the default
   * (`denext`), `false` sends none. A header set on the request still wins.
   */
  userAgent?: string | false;
}

/**
 * Build a `fetch`-shaped function that performs an SSRF-safe, DNS-rebinding-proof
 * request: resolve → validate every resolved IP → connect to the pinned IP
 * (original Host/SNI preserved) → read the response under a byte cap. The method,
 * headers, and body come from the `init` argument. Redirects are returned verbatim
 * (status + `Location`) for the caller to re-validate and follow. A refused or
 * failed request throws a {@linkcode SafeFetchError}; a real HTTP response (any
 * status) is returned.
 *
 * With no resolver, transport or `allowLocalIP` given, a runtime whose
 * `Deno.createHttpClient` takes `denyAddresses` (denext's Deno) sends the request through a
 * client built with {@linkcode DENY_ADDRESSES} for it (closed once the body is read) instead, so the address check runs at
 * connect time; its refusal is the same `blocked-address` error.
 *
 * @param cfg Resolver/transport/size overrides.
 */
export function makePinnedFetch(
  cfg: PinnedFetchConfig = {},
): (url: URL, init: RequestInit) => Promise<Response> {
  const resolver = cfg.resolver ?? defaultResolver;
  const transport = cfg.transport ?? defaultTransport;
  const maxBytes = cfg.maxBytes ?? 25 * 1024 * 1024;
  const allowLocalIP = cfg.allowLocalIP === true;
  const userAgent = checkUserAgent(cfg.userAgent);
  // The runtime's connect-time guard replaces the userland one only for the default fetch.
  const guarded = !cfg.resolver && !cfg.transport && !allowLocalIP;

  return async (url, init) => {
    assertHttpUrl(url);
    const method = (init.method ?? "GET").toUpperCase();
    const body = bodyBytes(init.body);
    const client = runtimeGuardFor(guarded, url, method, body);
    if (client) {
      try {
        return await runtimeFetch(client, url, init, { method, body, maxBytes, userAgent });
      } finally {
        try {
          client.close(); // the response is buffered: nothing reads from the client after this
        } catch { /* already closed */ }
      }
    }
    const tls = url.protocol === "https:";
    const port = url.port ? Number(url.port) : (tls ? 443 : 80);
    const ips = await resolvePinned(resolver, url.hostname, allowLocalIP);
    let raw: Uint8Array;
    try {
      raw = await transport({
        ip: pickIp(ips),
        port,
        tls,
        hostname: url.hostname,
        request: buildRequest(url, {
          method,
          headers: init.headers,
          body,
          userAgent,
        }),
        maxBytes,
        signal: init.signal,
      });
    } catch (e) {
      if (e instanceof SafeFetchError) throw e;
      throw new SafeFetchError("network", `request to ${url.hostname} failed: ${e}`);
    }
    return responseFromRaw(raw, url.hostname);
  };
}

function assertHttpUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("unsupported-protocol", `refusing ${url.protocol} URL`);
  }
}

/**
 * Resolve the host. DNS-rebinding defense: refuse if ANY resolved address is internal —
 * skipped only under the explicit, dangerous allowLocalIP escape hatch.
 */
async function resolvePinned(
  resolver: NonNullable<PinnedFetchConfig["resolver"]>,
  hostname: string,
  allowLocalIP: boolean,
): Promise<string[]> {
  let ips: string[];
  try {
    ips = await resolver(hostname);
  } catch (e) {
    throw new SafeFetchError("dns", `could not resolve ${hostname}: ${e}`);
  }
  if (ips.length === 0) throw new SafeFetchError("dns", `no DNS records for ${hostname}`);
  if (!allowLocalIP && ips.some(isForbiddenAddress)) {
    throw new SafeFetchError("blocked-address", `${hostname} resolves to a blocked address`);
  }
  return ips;
}

function bodyBytes(body: BodyInit | Uint8Array | null | undefined): Uint8Array | undefined {
  if (body == null) return undefined;
  return typeof body === "string" ? new TextEncoder().encode(body) : body as Uint8Array;
}

/**
 * Parse the raw response into a `Response`. We already have the exact (framed) body, so the
 * framing headers are dropped: the Response computes its own and a mismatched origin
 * Content-Length can't confuse readers.
 */
function responseFromRaw(raw: Uint8Array, hostname: string): Response {
  let parsed: ParsedResponse;
  try {
    parsed = parseHttpResponse(raw);
  } catch (e) {
    throw new SafeFetchError("bad-response", `malformed response from ${hostname}: ${e}`);
  }
  parsed.headers.delete("content-length");
  parsed.headers.delete("transfer-encoding");
  const hasBody = parsed.status >= 200 && parsed.status !== 204 && parsed.status !== 304;
  return new Response(hasBody ? (parsed.body as BodyInit) : null, {
    status: parsed.status,
    headers: parsed.headers,
  });
}

/** The default pinned fetch used by the image optimizer. */
export const pinnedFetch: (url: URL, init: RequestInit) => Promise<Response> = makePinnedFetch();

/** Does `hostname` satisfy an optional allowlist (exact host or `*.domain`)? */
function hostAllowed(hostname: string, allowedHosts?: string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return true; // any public host (IPs still validated)
  for (const h of allowedHosts) {
    if (h.startsWith("*.")) {
      const suffix = h.slice(1); // ".example.com"
      if (hostname !== h.slice(2) && hostname.endsWith(suffix)) return true; // sub, not apex
    } else if (hostname === h) return true;
  }
  return false;
}

/** Options for {@linkcode safeFetch}. */
export interface SafeFetchOptions {
  /** HTTP method (default `GET`). */
  method?: string;
  /** Request headers (framing/host headers are managed for you). */
  headers?: Record<string, string> | Headers;
  /** Request body (buffered). */
  body?: string | Uint8Array;
  /**
   * Host allowlist — exact hosts or `*.domain` (subdomains, not the apex). Omit to
   * allow **any public host** (private/internal addresses are always refused).
   */
  allowedHosts?: string[];
  /** Max response body bytes (default 10 MiB). */
  maxBytes?: number;
  /** Max redirects to follow, each re-validated (default 5). */
  maxRedirects?: number;
  /** Per-request timeout in milliseconds (default 10 000). */
  timeoutMs?: number;
  /** Caller abort signal, combined with the timeout. */
  signal?: AbortSignal;
  /**
   * The `User-Agent` sent when `headers` sets none: a string replaces the default (`denext`),
   * `false` (or `null`) sends none. A `User-Agent` in `headers` still wins. The same values as
   * the runtime's `Deno.createHttpClient({ userAgent })` where it has that option; `safeFetch`
   * writes its own request, so the option works on every runtime. A string with a character a header value
   * can't hold, or any other value, is a `TypeError` and nothing is sent.
   */
  userAgent?: string | false | null;
  /**
   * A cookie session: each hop's request carries the jar's cookies for its URL (unless `headers`
   * sets a `Cookie`), and every response's `Set-Cookie`, each redirect hop's included, is stored
   * in it (a cookie the jar refuses is dropped). Pass the runtime's `Deno.CookieJar` (denext's Deno
   * with `--unstable-cookies`; `runtimeCookieJar()`), or any object with `getCookieString(url)` and
   * `setCookie(setCookie, url)`. The jar decides which host and path a cookie goes to.
   */
  cookieJar?: FetchCookieJar;
}

/**
 * SSRF-safe `fetch` for **untrusted / user-supplied URLs** (link previews, "import
 * from URL", avatar-by-URL, webhooks). Use it instead of `fetch()` whenever the
 * destination is influenced by an end user.
 *
 * It resolves the host and refuses the request if any resolved address is
 * loopback/private/link-local/CGNAT/multicast, then connects to that pinned IP with
 * the original Host/SNI (closing DNS rebinding). On denext's Deno the runtime does that check
 * at connect time instead (`Deno.createHttpClient({ denyAddresses })`, after its own lookup and
 * on the connected socket's peer). Redirects are followed only after
 * re-validating each hop; the download is time- and size-bounded. Pass `signal`
 * (from an `AbortController`) to cancel; it is combined with `timeoutMs`.
 *
 * A refused or failed request throws {@linkcode SafeFetchError} (inspect `.code`);
 * a real HTTP response — including 4xx/5xx from the origin — is returned for you to
 * handle. Do **not** use this to reach your own internal services — that's what
 * `fetch`/`cachedFetch` are for.
 *
 * @param url The (untrusted) URL to fetch.
 * @param opts Method/headers/body, allowlist, and limits.
 */
export const safeFetch: (url: string | URL, opts?: SafeFetchOptions) => Promise<Response> =
  makeSafeFetch();

/**
 * Caller headers for one redirect hop. Credentials (`authorization`, `cookie`,
 * `proxy-authorization`) are forwarded only until the chain first leaves the ORIGINAL origin:
 * a redirect to another host must not receive them, and neither does any later hop, a return
 * to the original origin included, since the other host chose where it leads (the fetch-spec
 * rule: once removed, the headers stay removed).
 */
function hopHeaders(headers: HeadersInit | undefined, leftOrigin: boolean): Headers {
  const out = new Headers(headers);
  if (leftOrigin) {
    for (const name of ["authorization", "cookie", "proxy-authorization"]) out.delete(name);
  }
  return out;
}

/**
 * Build a {@linkcode safeFetch} with an injected resolver/transport (for tests) or
 * a custom default byte cap. Most callers use the default {@linkcode safeFetch}.
 *
 * @param cfg Resolver/transport/size overrides.
 */
export function makeSafeFetch(
  cfg: PinnedFetchConfig = {},
): (url: string | URL, opts?: SafeFetchOptions) => Promise<Response> {
  return async (url, opts = {}) => {
    const maxRedirects = opts.maxRedirects ?? 5;
    const pinned = makePinnedFetch(pinnedConfig(cfg, opts));
    const hop: RedirectHop = {
      url: typeof url === "string" ? new URL(url) : new URL(url.href),
      method: (opts.method ?? "GET").toUpperCase(),
      body: bodyBytes(opts.body),
    };
    const origin = hop.url.origin;
    const signal = requestSignal(opts);
    let leftOrigin = false;
    for (let i = 0; i <= maxRedirects; i++) {
      assertHttpUrl(hop.url);
      leftOrigin ||= hop.url.origin !== origin;
      if (!hostAllowed(hop.url.hostname, opts.allowedHosts)) {
        throw new SafeFetchError("host-not-allowed", `host ${hop.url.hostname} is not allowlisted`);
      }
      const res = await sendHop(pinned, hop, hopHeaders(opts.headers, leftOrigin), {
        signal,
        jar: opts.cookieJar,
      });
      if (!(await followRedirect(hop, res))) return res;
    }
    throw new SafeFetchError("too-many-redirects", `exceeded ${maxRedirects} redirects`);
  };
}

/** The pinned fetch's config for one {@linkcode safeFetch} call. */
function pinnedConfig(cfg: PinnedFetchConfig, opts: SafeFetchOptions): PinnedFetchConfig {
  return {
    resolver: cfg.resolver,
    transport: cfg.transport,
    maxBytes: opts.maxBytes ?? cfg.maxBytes ?? 10 * 1024 * 1024,
    userAgent: checkUserAgent(opts.userAgent === undefined ? cfg.userAgent : opts.userAgent),
  };
}

/** The call's timeout, combined with the caller's signal. */
function requestSignal(opts: SafeFetchOptions): AbortSignal {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  return opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
}

/** Send one hop, its cookies read from and stored in the session's jar. */
async function sendHop(
  pinned: (url: URL, init: RequestInit) => Promise<Response>,
  hop: RedirectHop,
  headers: Headers,
  ctx: { signal: AbortSignal; jar?: FetchCookieJar },
): Promise<Response> {
  if (ctx.jar) addRequestCookies(ctx.jar, headers, hop.url);
  const res = await pinned(hop.url, {
    method: hop.method,
    headers,
    body: hop.body as BodyInit | undefined,
    signal: ctx.signal,
  });
  if (ctx.jar) storeResponseCookies(ctx.jar, res.headers, hop.url);
  return res;
}

/** The request as it stands on the current redirect hop. */
interface RedirectHop {
  url: URL;
  method: string;
  body: Uint8Array | undefined;
}

/**
 * Advance `hop` to a redirect's target (discarding its body), or return false when `res` is
 * the final response. 303, and 301/302 on a non-idempotent method, downgrade to GET (per the
 * fetch spec).
 */
async function followRedirect(hop: RedirectHop, res: Response): Promise<boolean> {
  const location = REDIRECT_STATUS.has(res.status) ? res.headers.get("location") : null;
  if (!location) return false;
  await res.body?.cancel().catch(() => {});
  hop.url = redirectUrl(location, hop.url);
  if (downgradesToGet(res.status, hop.method)) {
    hop.method = "GET";
    hop.body = undefined;
  }
  return true;
}

function redirectUrl(location: string, from: URL): URL {
  try {
    return new URL(location, from);
  } catch {
    throw new SafeFetchError("bad-response", `invalid redirect location: ${location}`);
  }
}

function downgradesToGet(status: number, method: string): boolean {
  return status === 303 ||
    ((status === 301 || status === 302) && method !== "GET" && method !== "HEAD");
}
