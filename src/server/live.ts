/**
 * Live Server Components hub — the server side of `<Live>`.
 *
 * Connected clients open a WebSocket to {@link LIVE_ENDPOINT} and subscribe with
 * their route URL and the `<Live>` boundaries on the page. When a cache tag is
 * invalidated ({@link setLiveInvalidateHook} fires), the hub re-renders each
 * affected connection's route **under that connection's own cookies** — reusing the
 * whole app pipeline via a synthetic Flight request — slices out each boundary's
 * new subtree, and pushes it as a {@link LivePatch}. A boundary that can no longer
 * be located (route changed, auth expired) degrades to a {@link LiveRefresh}.
 *
 * The same socket also carries the **live-data** family: {@link useLive}
 * subscriptions (a registered server function re-run under the viewer's session and
 * pushed when one of its tags is invalidated) and {@link usePresence} rooms
 * (who's-online / cursors, broadcast on join/update/leave). Those flows run parallel
 * to the `<Live>` boundary path and never disturb it.
 *
 * The hub is mounted by the prod/dev server wrapper (outside `createApp`, so a
 * long-lived socket dodges the per-request timeout and concurrency ceiling). It is
 * a no-op until {@link installLiveHub} is called, so apps without live features pay
 * nothing.
 *
 * @module
 */

import type { FlightNode } from "../jsx/render-to-flight.ts";
import {
  isForbidden,
  isNotFound,
  isRedirect,
  isUnauthorized,
  toClientError,
} from "../runtime/error-boundary.ts";
import { decodeWire, WIRE_ENC } from "../runtime/wire-codec.ts";
import { prepareWire } from "../runtime/wire-encode.ts";
import { assertUntainted } from "../runtime/taint.ts";
import { getSubscriptionDef, type SubscriptionDef } from "../runtime/server-action.ts";
import { type ChannelHub, type ChannelSub, createChannelHub } from "./live-channels.ts";
import {
  createLiveViewHub,
  type ViewHub,
  type ViewInstance,
  type ViewSummary,
} from "./live-views.ts";
import { getLiveViewStore } from "./live-view-store.ts";
import { DEFAULT_VIEW_TOKEN_MAX_AGE_SECONDS } from "../runtime/live-view.ts";
import { createLustreViewHub, type LustreHub, type LustreViewInstance } from "./lustre-views.ts";
import {
  broadcastInvalidation,
  type ChannelEvent,
  channelInstanceId,
  type ChannelTransport,
  isForeignEvent,
  publishChannelEvent,
  setChannelAuthTtl,
  setChannelPayloadCap,
  watchChannelTransport,
} from "../runtime/channel.ts";
import { ActionValidationError } from "../runtime/define-action.ts";
import type { FlightNavPayload } from "./document.ts";
import type { LiveConfig, LiveConnectionContext, LiveLimits } from "./config.ts";
import { ID_PATH_PROP } from "../jsx/tree-id.ts";
import { setLiveInvalidateHook } from "./cache.ts";
import { getServerAction, isLiveReadable, stripUnsafeKeys } from "../runtime/server-action.ts";
import { createRequestContext, runWithContext } from "./request-context.ts";
import {
  clientAddrOf,
  ipBucket,
  limitAddrOf,
  type LimitAddrPolicy,
  setClientAddr,
} from "./remote-addr.ts";
import { inRootContext } from "./root-context.ts";
import { PRESENCE_HEARTBEAT_MS, RemotePresence } from "./live-presence.ts";
import { defaultSupervisionLog, nextRestart, RestartWindow } from "../runtime/restart.ts";
import {
  LIVE_REF_ID,
  type LiveBoundarySub,
  type LiveClientMessage,
  type LiveError,
  type LivePeer,
  type LiveServerMessage,
} from "../runtime/live-protocol.ts";

/** A live-data subscription: a registered server fn re-run when one of its tags changes. */
interface DataSub {
  actionId: string;
  args: unknown[];
  tags: string[];
  /** The `defineSubscription` definition when the action is one (validated + gated). */
  def?: SubscriptionDef;
  /**
   * Per-subscription single-flight (mirrors the `<Live>` boundary's `conn.busy`/
   * `conn.dirty`): a recompute in flight sets `busy`; a further invalidation sets
   * `dirty` so exactly one follow-up runs after it. This keeps a burst from racing the
   * async fetcher and pushing out-of-order `data` frames (the client keeps whichever
   * *arrives* last), so the final frame always reflects the latest state.
   */
  busy?: boolean;
  dirty?: boolean;
  /**
   * A `defineSubscription({ restart })` whose resolver threw: the pending restart, and the
   * restarts within the policy's period (cleared by a success).
   */
  restartTimer?: ReturnType<typeof setTimeout>;
  restartWindow?: RestartWindow;
  restarts?: number;
}

/** Max serialized UTF-8 bytes for a single peer's presence state. */
const MAX_PRESENCE_STATE_BYTES = 4 * 1024;

/** How long to coalesce a burst of tag invalidations before re-rendering (ms). */
const COALESCE_MS = 16;

/** Skip a push when the socket's send buffer already exceeds this (bytes). */
const MAX_BUFFERED = 1 << 20; // 1 MiB

/** How often to re-check a back-pressured socket's buffer before replaying shed frames. */
const RECOVER_POLL_MS = 250;

/** One connected client and the boundaries it is watching. */
interface Conn {
  socket: WebSocket;
  /** A stable per-connection id, used as this peer's presence identity. */
  peerId: string;
  /** The connection's origin (from the upgrade request) — re-renders are pinned here. */
  origin: string;
  /** The current route href to re-render (same-origin, set on subscribe). */
  url: string;
  /** The upgrade request's Cookie header, replayed so re-renders use the viewer's identity. */
  cookie: string;
  /**
   * The upgrade request's client address (what `clientIp()` answered there), recorded on every
   * synthetic request the connection runs so `clientIp()` works in its hooks and re-renders.
   */
  ip?: string;
  /**
   * The address its per-address cap counts it against ({@link limitAddrOf} of the upgrade):
   * `undefined` when the peer looked like an untrusted proxy (the cap is off for it).
   */
  limitIp?: string;
  boundaries: LiveBoundarySub[];
  /** Live-data subscriptions ({@link useLive}), keyed by client sub id. */
  dataSubs: Map<string, DataSub>;
  /** Tag watches (`useApi({ tags })`): client sub id → the tags it watches. */
  tagSubs: Map<string, string[]>;
  /** Channel subscriptions (`useChannel`), keyed by client sub id. */
  channelSubs: Map<string, ChannelSub>;
  /** Channel sub ids whose last frame was shed (replayed by drain recovery). */
  recoverChannels?: Set<string>;
  /** Presence rooms this connection is in → this peer's state in each. */
  presenceRooms: Map<string, unknown>;
  /** Server-held live views (`defineLiveView`), keyed by client view id. */
  views: Map<string, ViewInstance>;
  /** View ids whose frame was shed (the whole tree is re-sent by drain recovery). */
  recoverViews?: Set<string>;
  /** Lustre server components (`defineLustreView`), keyed by client view id. */
  lustreViews: Map<string, LustreViewInstance>;
  /** Lustre view ids whose frames were shed (re-mounted by drain recovery). */
  recoverLustre?: Set<string>;
  /** A re-render is in flight; further invalidations set `dirty` to re-run once. */
  busy: boolean;
  dirty: Set<string> | null;
  /** Inbound rate limit: the start of the current 1 s window and the frames seen in it. */
  msgWindowStart: number;
  msgCount: number;
  /**
   * Back-pressure recovery. When a stateful frame is shed because the send buffer is
   * full ({@link MAX_BUFFERED}), these record what to replay once the socket drains:
   * `recoverBoundaries` = a `<Live>` patch was dropped (a `refresh` catches every
   * boundary up), `recoverSubs` = the `useLive` sub ids whose `data` was dropped
   * (re-running each fetcher pushes its latest value). `recoverTimer` polls for the
   * drain (Deno's `WebSocket` has no drain event).
   */
  recoverBoundaries?: boolean;
  recoverSubs?: Set<string>;
  /** Tag watches whose `invalidate` was shed → the union of tags to re-signal on drain. */
  recoverTags?: Map<string, Set<string>>;
  recoverTimer?: ReturnType<typeof setTimeout> | null;
}

const connections = new Set<Conn>();

/** Presence room membership: room → the connections currently in it. */
const rooms = new Map<string, Set<Conn>>();

let appHandler: ((req: Request) => Promise<Response>) | null = null;
/** Monotonic generation bumped on `uninstallLiveHub()` to fence stale in-flight handshakes. */
let hubEpoch = 0;
let originAllowed: (req: Request) => boolean = () => false;
let policy: LiveConfig = {};
/** Whether the app trusts its proxy's `x-forwarded-for` (resolves a connection's client address). */
let trustForwardedHeaders = false;
/** The app's per-address limit policy (`rateLimitHeader` / `rateLimitLocalAddresses`). */
let limitPolicy: LimitAddrPolicy = {};
/**
 * Open connections per client address bucket (an IPv6 address counts as its /64, as the auth
 * rate limiter does), for {@link LiveLimits.maxConnectionsPerIp}.
 */
const connectionsPerIp = new Map<string, number>();

/** Built-in resource caps — apply unless overridden via `live.limits`. */
const DEFAULT_LIMITS: Required<LiveLimits> = {
  maxConnections: 10_000,
  maxConnectionsPerIp: 64,
  maxSubscriptionsPerConnection: 64,
  maxRoomsPerConnection: 32,
  maxPeersPerRoom: 1000,
  maxBoundaries: 256,
  maxMessageBytes: 64 * 1024,
  maxSubscriptionInputBytes: 16 * 1024,
  maxChannelsPerConnection: 32,
  maxChannelPayloadBytes: 16 * 1024,
  channelAuthTtlSeconds: 300,
  idleTimeoutSeconds: 120,
  maxConcurrentRenders: 40,
  renderTimeoutSeconds: 30,
  maxViewsPerConnection: 16,
  maxViewBytesPerConnection: 1024 * 1024,
  viewResumeSeconds: 30,
  maxParkedViews: 1000,
  viewTokenMaxAgeSeconds: DEFAULT_VIEW_TOKEN_MAX_AGE_SECONDS,
};
let limits: Required<LiveLimits> = DEFAULT_LIMITS;

// Fleet-wide concurrency gate for flush-driven re-renders/recomputes. A single
// `revalidateTag` can match every connection; without this, `flush()` would spawn one
// full-route render (or fetcher run) per connection at once — a self-inflicted DoS.
// The per-connection single-flight (`conn.busy`/`sub.busy`) only serializes ONE
// connection, so the bound has to live here, above the whole fan-out.
let activeRenders = 0;
const renderWaiters: Array<() => void> = [];
export function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    activeRenders++;
    try {
      return await fn();
    } finally {
      activeRenders--;
      renderWaiters.shift()?.();
    }
  };
  if (activeRenders < limits.maxConcurrentRenders) return run();
  // Re-check after each wake (a slot could be taken between wake and acquire).
  const waitAndRun = async (): Promise<T> => {
    while (activeRenders >= limits.maxConcurrentRenders) {
      await new Promise<void>((resolve) => renderWaiters.push(resolve));
    }
    return run();
  };
  return waitAndRun();
}

// Bound how long a single live re-render/recompute may run. A slot from
// `withRenderSlot` is held for the whole duration of `fn`, so a user fetcher that
// hangs would pin its slot forever; `renderTimeoutSeconds` (default 30) hung fetchers
// would then peg `activeRenders` at the cap and stall the whole fleet. The signal lets
// cooperative user code abort; the race guarantees the slot is released even if the
// user code ignores it (the detached promise no longer holds a slot — the bounded
// resource). Exported for testing.
export function withDeadline<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException("live render deadline exceeded", "TimeoutError")),
    ms,
  );
  let work: Promise<T>;
  try {
    work = fn(ctrl.signal);
  } catch (err) {
    // A resolver that throws before returning a promise: a rejection like any other failure,
    // and its deadline timer is not left armed for the whole render timeout.
    clearTimeout(timer);
    return Promise.reject(err);
  }
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      ctrl.signal.addEventListener(
        "abort",
        () => reject(ctrl.signal.reason ?? new DOMException("aborted", "AbortError")),
        { once: true },
      )
    ),
  ]).finally(() => clearTimeout(timer));
}

/** The configured per-render deadline in milliseconds. */
function renderDeadlineMs(): number {
  return limits.renderTimeoutSeconds * 1000;
}

/**
 * Enable the live hub: record the app handler used for out-of-band re-renders, the
 * origin policy for the WebSocket handshake, the app's authorization/limits config,
 * and subscribe to cache invalidations. Idempotent — the latest wins.
 *
 * @param opts.appHandler The `createApp` handler (re-invoked with synthetic requests).
 * @param opts.originAllowed Predicate gating the upgrade to same-origin clients.
 * @param opts.config The app's `live` policy + limits (optional).
 * @param opts.trustForwardedHeaders Whether the app trusts its proxy's `x-forwarded-for` — the
 *   app's own `trustForwardedHeaders` — so a connection's client address is what `clientIp()`
 *   answers in the upgrade request.
 * @param opts.limitPolicy The app's `rateLimitHeader` / `rateLimitLocalAddresses`, so the
 *   per-address cap keys on what `clientIpForLimits()` answers in the upgrade request.
 */
export function installLiveHub(opts: {
  appHandler: (req: Request) => Promise<Response>;
  originAllowed: (req: Request) => boolean;
  config?: LiveConfig;
  trustForwardedHeaders?: boolean;
  limitPolicy?: LimitAddrPolicy;
}): void {
  appHandler = opts.appHandler;
  originAllowed = opts.originAllowed;
  policy = opts.config ?? {};
  trustForwardedHeaders = opts.trustForwardedHeaders === true;
  limitPolicy = opts.limitPolicy ?? {};
  limits = sanitizeLimits(policy.limits);
  warnedNoPolicy = false;
  setLiveInvalidateHook(invalidateTags);
  bindChannelTransport();
  setChannelPayloadCap(limits.maxChannelPayloadBytes);
  setChannelAuthTtl(limits.channelAuthTtlSeconds);
}

/**
 * Merge caller limits over the defaults, but only accept a finite number > 0 for each
 * cap. A bad-type value (e.g. `maxMessageBytes: "64kb"`) would otherwise survive the
 * spread and make the runtime comparison `raw.length > "64kb"` a `NaN` test that is
 * always false — silently DISABLING the cap. Any invalid value falls back to the
 * default with a one-time warning, so a config typo can never turn a control off.
 */
export function sanitizeLimits(overrides?: LiveLimits): Required<LiveLimits> {
  const out = { ...DEFAULT_LIMITS };
  if (!overrides) return out;
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof LiveLimits)[]) {
    const v = overrides[key];
    if (v === undefined) continue;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[key] = v;
    } else {
      console.warn(
        `denext: ignoring invalid live.limits.${key} (${JSON.stringify(v)}) — ` +
          `must be a finite number > 0; using the default ${DEFAULT_LIMITS[key]}.`,
      );
    }
  }
  return out;
}

/**
 * Resolves once the live-view store writes in flight have landed: a socket that closes parks
 * its views and seals each one's snapshot into the view store in the background, which can
 * still be running when the hub is torn down. The server awaits it before its teardowns.
 */
export function liveViewStoreSettled(): Promise<void> {
  return viewHub.settled();
}

/** Tear down the hub (tests / shutdown): clear the cache hook and drop connections. */
export function uninstallLiveHub(): void {
  hubEpoch++;
  pendingHandshakes = 0;
  stopPresence();
  setLiveInvalidateHook(null);
  unbindChannelTransport();
  channelHub.dispose();
  viewHub.dispose();
  lustreHub.dispose();
  appHandler = null;
  policy = {};
  trustForwardedHeaders = false;
  limitPolicy = {};
  limits = DEFAULT_LIMITS;
  for (const conn of connections) {
    // `close()` triggers `onclose` → `dropConnection` (which clears this too), but that
    // fires async; clear the recovery poll here so teardown leaves no dangling timer.
    if (conn.recoverTimer != null) {
      clearTimeout(conn.recoverTimer);
      conn.recoverTimer = null;
    }
    clearDataSubRestarts(conn);
    viewHub.discard(conn); // stopped, not parked: nothing outlives the hub
    lustreHub.discard(conn);
    try {
      conn.socket.close();
    } catch { /* already closing */ }
  }
  connections.clear();
  connectionsPerIp.clear();
  rooms.clear();
  // Disarm any pending coalesce flush so teardown leaves no dangling timer (the Deno
  // test op-sanitizer flags one) and no tags leak into the next install.
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingTags.clear();
}

/** The identity/context handed to policy hooks (also the ctx `getSession` reads from). */
function connContext(conn: Conn): LiveConnectionContext {
  return { origin: conn.origin, url: conn.url, cookie: conn.cookie, peerId: conn.peerId };
}

/**
 * Run a policy hook (or any fn needing the viewer's identity) inside the
 * connection's own request context — its replayed cookie — so `getSession()` /
 * `cookies()` resolve to the acting user. Mirrors {@link runFetcher}.
 */
function withConnContext<T>(conn: Conn, fn: () => T | Promise<T>): Promise<T> {
  const request = connRequest(conn.url || conn.origin, conn);
  return Promise.resolve(runWithContext(createRequestContext(request), fn));
}

/**
 * A synthetic request acting as a connection's viewer: its replayed cookie, and its client
 * address recorded as the request's peer (already resolved, so `clientIp()` answers it whether
 * or not the proxy is trusted — the request carries no `x-forwarded-for`).
 */
function connRequest(
  url: string,
  conn: { cookie: string; ip?: string; limitIp?: string },
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Request {
  const request = new Request(url, {
    ...init,
    headers: { ...init.headers, ...(conn.cookie ? { cookie: conn.cookie } : {}) },
  });
  setClientAddr(request, conn.ip, conn.limitIp);
  return request;
}

/**
 * An authorization outcome:
 * - `allow`   — a policy (or `liveReadable`/`allowAnonymous`) admitted it;
 * - `deny`    — a policy hook evaluated and returned `false` (the app said no);
 * - `no-policy` — nothing was configured for this at all: NOT a runtime denial but a
 *   **configuration** gap, treated the SAME in dev and production (no divergence) and
 *   surfaced loudly and actionably so it is caught the first time it runs locally.
 */
type AuthDecision = "allow" | "deny" | "no-policy";

/** The one-line, actionable hint sent/logged when no policy is configured. */
const NO_POLICY_HINT =
  "Live presence / useLive need a `live` policy in denext.config. Add `canJoinRoom` / " +
  "`canSubscribe` (the hook runs in the visitor's session, so `getSession()` works " +
  "inside it), or mark read actions with `liveReadable(...)`. For genuinely public " +
  "access set `live.allowAnonymous: true`.";

// Loud, one-time server-side error when a gated hook is used with no policy. Fires in
// dev AND production alike — the whole point is to catch it the first time, not to let
// it work in dev and silently break in prod.
let warnedNoPolicy = false;
function warnNoPolicyOnce(): void {
  if (warnedNoPolicy) return;
  warnedNoPolicy = true;
  console.error(`denext: ${NO_POLICY_HINT}`);
}

/** Decide whether a connection may join/update a presence room. */
async function authorizeRoom(conn: Conn, room: string): Promise<AuthDecision> {
  if (policy.canJoinRoom) {
    const ok = await withConnContext(conn, () => policy.canJoinRoom!(connContext(conn), room));
    return ok ? "allow" : "deny";
  }
  return policy.allowAnonymous ? "allow" : "no-policy";
}

/** Decide whether a connection may run a `useLive` data subscription. */
async function authorizeData(
  conn: Conn,
  sub: { actionId: string; args: unknown[]; tags: string[] },
): Promise<AuthDecision> {
  if (policy.canSubscribe) {
    const ok = await withConnContext(conn, () => policy.canSubscribe!(connContext(conn), sub));
    return ok ? "allow" : "deny";
  }
  // Data subscriptions ALWAYS require the explicit `liveReadable` opt-in — even under
  // `allowAnonymous`. That flag opens presence rooms (see `authorizeRoom`) and makes
  // already-readable data reachable, but it must NOT silently expose every registered
  // action (incl. mutations) on the persistent socket: unlike the one-shot HTTP
  // dispatch, a data-subscribe re-runs its handler on every tag invalidation. Without a
  // `canSubscribe` policy, an unmarked action is a configuration gap (`no-policy`), not
  // an anonymous allow.
  return isLiveReadable(sub.actionId) ? "allow" : "no-policy";
}

/** Refuse a subscription/join by decision, sending the right error frame + log. */
function refuse(
  conn: Conn,
  decision: "deny" | "no-policy",
  what: string,
  extra?: Partial<LiveError>,
): void {
  if (decision === "no-policy") {
    warnNoPolicyOnce();
    sendError(conn, "no-policy", NO_POLICY_HINT, extra);
  } else {
    sendError(conn, "denied", `${what} not permitted`, extra);
  }
}

/** Send an advisory error frame (subscription refused / limit hit). */
function sendError(
  conn: Conn,
  code: LiveError["code"],
  reason: string,
  extra?: Partial<LiveError>,
): void {
  send(conn, { type: "error", code, reason, ...extra });
}

/**
 * Handle a request to {@link LIVE_ENDPOINT}: reject non-WebSocket or cross-origin
 * handshakes, otherwise upgrade and register the connection.
 *
 * @param request The incoming upgrade request.
 * @returns The upgrade `Response`, or an error response when rejected.
 */
export async function handleLiveUpgrade(request: Request): Promise<Response> {
  if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return new Response("expected a WebSocket upgrade", { status: 426 });
  }
  // Reject cross-origin handshakes (CVE-2025-48068 class): a WebSocket handshake is
  // not covered by CORS, so an attacker page could otherwise open an authenticated
  // socket. The connection's own cookies still gate every pushed render regardless.
  if (!originAllowed(request)) {
    return new Response("forbidden", { status: 403 });
  }
  // The client address, as `clientIp()` answers it in this request (the trusted proxy's last
  // hop, else the socket peer) — carried into every hook and re-render of the connection.
  const ip = clientAddrOf(request, trustForwardedHeaders);
  // The address the per-address cap keys on: none when the peer is a loopback/private address
  // and the proxy is not trusted — every visitor would share it, so the cap would be site-wide.
  const limitIp = limitAddrOf(request, trustForwardedHeaders, limitPolicy);
  if (ip !== undefined && limitIp === undefined) warnProxyPeerOnce(ip);
  // Total and per-address connection caps (DoS guard): refuse before upgrading rather than
  // accept and immediately close, so a flood can't churn upgrades.
  const full = connectionsFull(limitIp);
  if (full) return full;
  // Capture the identity-bearing headers BEFORE upgrading — `Deno.upgradeWebSocket`
  // consumes the request, after which reading its headers throws "Request closed".
  const origin = new URL(request.url).origin;
  const cookie = request.headers.get("cookie") ?? "";
  const peerId = crypto.randomUUID();
  // Connection-level authorization: run the app's `authorize` hook (if any) under the
  // viewer's own session before consuming the request for the upgrade.
  // A handshake waiting on the hook holds its slot (total and per address), so a slow hook can't
  // let one address pile up pending handshakes past the caps.
  const epoch = hubEpoch;
  const release = reserveConnection(limitIp, epoch);
  let authorized: boolean;
  try {
    authorized = await connectionAuthorized({ origin, url: "", cookie, peerId }, { ip, limitIp });
  } finally {
    release();
  }
  if (!authorized) return new Response("forbidden", { status: 403 });
  // Refuse to attach onto a hub that was torn down (or reinstalled) while authorizing.
  if (epoch !== hubEpoch || appHandler === null) {
    return new Response("service unavailable", { status: 503 });
  }
  // Re-check the caps after the (async) authorization: concurrent handshakes all passed the
  // first check while none had attached yet.
  const stillFull = connectionsFull(limitIp);
  if (stillFull) return stillFull;
  let upgrade: { socket: WebSocket; response: Response };
  try {
    upgrade = Deno.upgradeWebSocket(request, { idleTimeout: limits.idleTimeoutSeconds });
  } catch {
    return new Response("upgrade failed", { status: 400 });
  }
  attachConnection(upgrade.socket, { peerId, origin, cookie, ip, limitIp });
  return upgrade.response;
}

/**
 * The refusal when the hub is at `maxConnections`, or `limitIp` at `maxConnectionsPerIp`; `null`
 * when there is room. A connection with no address to limit on counts only against the total.
 */
function connectionsFull(limitIp: string | undefined): Response | null {
  if (connections.size + pendingHandshakes >= limits.maxConnections) {
    return new Response("too many connections", { status: 503 });
  }
  if (limitIp === undefined) return null;
  const bucket = ipBucket(limitIp);
  if ((connectionsPerIp.get(bucket) ?? 0) < limits.maxConnectionsPerIp) return null;
  warnPerIpRefusalOnce(bucket);
  return new Response("too many connections from this address", { status: 429 });
}

/** Handshakes holding a slot while the connection `authorize` hook runs. */
let pendingHandshakes = 0;

/**
 * Count a handshake against the caps (the total and its address's) while it waits on the
 * connection `authorize` hook; the returned function releases the slot (once).
 */
function reserveConnection(limitIp: string | undefined, epoch: number): () => void {
  pendingHandshakes++;
  const bucket = limitIp === undefined ? undefined : ipBucket(limitIp);
  if (bucket !== undefined) connectionsPerIp.set(bucket, (connectionsPerIp.get(bucket) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (epoch !== hubEpoch) return;
    pendingHandshakes = Math.max(0, pendingHandshakes - 1);
    if (bucket === undefined) return;
    const left = (connectionsPerIp.get(bucket) ?? 1) - 1;
    if (left > 0) connectionsPerIp.set(bucket, left);
    else connectionsPerIp.delete(bucket);
  };
}

/** Whether the proxy-peer / per-address refusal warnings have been logged (once per process). */
const warned = { proxyPeer: false, perIpRefusal: false };

/**
 * Tell the operator once that per-address limits are off: connections arrive from a
 * loopback/private socket peer (a reverse proxy — or local development) and the proxy is not
 * trusted.
 */
function warnProxyPeerOnce(peer: string): void {
  if (warned.proxyPeer) return;
  warned.proxyPeer = true;
  console.warn(
    `denext: Live connections arrive from a loopback/private address (${peer}) — a reverse ` +
      "proxy, or local development — so per-address limits (live.limits.maxConnectionsPerIp, " +
      "@denext/backend realtime's signed-out quota) are off for them. Behind a proxy that sets " +
      "x-forwarded-for, set `trustForwardedHeaders: true` (or DENEXT_TRUST_PROXY=1) to key them " +
      "on each client's address; behind one that sets a client-address header, name it in " +
      "`rateLimitHeader`; to limit these peers by their own address, set " +
      "`rateLimitLocalAddresses: true`.",
  );
}

/** Tell the operator once that the per-address cap refused a handshake, and how to adjust it. */
function warnPerIpRefusalOnce(bucket: string): void {
  if (warned.perIpRefusal) return;
  warned.perIpRefusal = true;
  console.warn(
    `denext: refused a Live connection from ${bucket}: it already holds ` +
      `${limits.maxConnectionsPerIp} (live.limits.maxConnectionsPerIp). If many visitors ` +
      "legitimately share that address (a NAT, a proxy), raise the limit; behind your own " +
      "proxy set `trustForwardedHeaders: true` (or DENEXT_TRUST_PROXY=1), or name the header it " +
      "writes the client address into in `rateLimitHeader`.",
  );
}

/** Forget the once-per-process warnings (tests). */
export function resetLiveWarningsForTesting(): void {
  warned.proxyPeer = false;
  warned.perIpRefusal = false;
}

/** Run the app's `authorize` hook under the viewer's own session; a throw is a refusal. */
async function connectionAuthorized(
  ctx: LiveConnectionContext,
  addr: { ip?: string; limitIp?: string },
): Promise<boolean> {
  if (!policy.authorize) return true;
  const req = connRequest(ctx.origin, { cookie: ctx.cookie, ...addr });
  try {
    return await Promise.resolve(
      runWithContext(createRequestContext(req), () => policy.authorize!(ctx)),
    );
  } catch {
    return false;
  }
}

/** Register the upgraded socket as a live connection and wire its message/close handlers. */
function attachConnection(
  socket: WebSocket,
  identity: { peerId: string; origin: string; cookie: string; ip?: string; limitIp?: string },
): void {
  const conn: Conn = {
    socket,
    ...identity,
    url: "",
    boundaries: [],
    dataSubs: new Map(),
    tagSubs: new Map(),
    channelSubs: new Map(),
    presenceRooms: new Map(),
    views: new Map(),
    lustreViews: new Map(),
    busy: false,
    dirty: null,
    msgWindowStart: 0,
    msgCount: 0,
  };
  socket.onmessage = (ev) => {
    if (typeof ev.data !== "string") return;
    if (!admitMessage(conn)) {
      sendError(conn, "limit", "too many messages");
      return;
    }
    // A throw here (a hook dereferencing a revoked session, a malformed frame the parser
    // did not anticipate) must never escape the event handler: the prod server installs no
    // global error handler, so it would take the whole process — every connection — down.
    try {
      handleClientMessage(conn, ev.data);
    } catch (err) {
      console.error("denext live: message handler failed", err);
    }
  };
  socket.onclose = () => dropConnection(conn);
  socket.onerror = () => {
    dropConnection(conn);
    try {
      socket.close();
    } catch { /* already closing */ }
  };
  connections.add(conn);
  if (conn.limitIp !== undefined) {
    const bucket = ipBucket(conn.limitIp);
    connectionsPerIp.set(bucket, (connectionsPerIp.get(bucket) ?? 0) + 1);
  }
}

/** Remove a connection from the hub and every presence room it was in (rebroadcasting). */
function dropConnection(conn: Conn): void {
  // `onerror` and `onclose` both drop: count the address down once.
  if (connections.delete(conn) && conn.limitIp !== undefined) {
    const bucket = ipBucket(conn.limitIp);
    const left = (connectionsPerIp.get(bucket) ?? 1) - 1;
    if (left > 0) connectionsPerIp.set(bucket, left);
    else connectionsPerIp.delete(bucket);
  }
  channelHub.drop(conn);
  viewHub.drop(conn); // parked: a reconnect within viewResumeSeconds resumes the model
  lustreHub.drop(conn); // parked: a reconnect to this instance reattaches the runtime
  if (conn.recoverTimer != null) {
    clearTimeout(conn.recoverTimer);
    conn.recoverTimer = null;
  }
  clearDataSubRestarts(conn);
  for (const room of conn.presenceRooms.keys()) {
    const members = rooms.get(room);
    if (!members) continue;
    members.delete(conn);
    if (members.size === 0) rooms.delete(room);
    schedulePresenceFlush(room, members.size > 0, true);
  }
  conn.presenceRooms.clear();
}

/** UTF-8 byte length of a string. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Inbound frames a single connection may send per second before it is throttled. */
const MAX_MESSAGES_PER_SECOND = 100;

/**
 * Admit one inbound frame under the per-connection rate limit (a fixed 1 s window). A
 * client flooding subscribe/presence frames is throttled instead of driving unbounded
 * authorization work / re-renders.
 */
function admitMessage(conn: Conn): boolean {
  const now = Date.now();
  if (now - conn.msgWindowStart >= 1000) {
    conn.msgWindowStart = now;
    conn.msgCount = 0;
  }
  return ++conn.msgCount <= MAX_MESSAGES_PER_SECOND;
}

/** Parse and apply a client message. Oversized or malformed input is ignored. */
/** A client frame within the size cap that parses to an object with a `type`; else `null`. */
function parseClientFrame(conn: Conn, raw: string): LiveClientMessage | null {
  // Inbound size cap (DoS guard) — refuse before parsing / storing.
  // `length` is UTF-16 units — a cheap pre-check; the byte count (what the wire carried) is
  // what the cap is about, so measure it when the string could still fit.
  if (raw.length > limits.maxMessageBytes || utf8Bytes(raw) > limits.maxMessageBytes) {
    sendError(conn, "limit", "message too large");
    return null;
  }
  let msg: LiveClientMessage;
  try {
    msg = JSON.parse(raw) as LiveClientMessage;
  } catch {
    return null;
  }
  // `null` / a primitive / an array parse fine but are not frames — `msg.type` on `null`
  // would throw inside the socket handler.
  return msg && typeof msg === "object" && typeof msg.type === "string" ? msg : null;
}

function handleClientMessage(conn: Conn, raw: string): void {
  const msg = parseClientFrame(conn, raw);
  if (!msg) return;
  // Own keys only: a client's `type` of "__proto__" / "constructor" / "toString" must not reach
  // Object.prototype.
  const viewFrame = Object.hasOwn(VIEW_FRAMES, msg.type) ? VIEW_FRAMES[msg.type] : undefined;
  if (viewFrame) return viewFrame(conn, msg as unknown as Record<string, unknown>);
  switch (msg.type) {
    case "subscribe":
      return handleSubscribe(conn, msg);
    case "data-subscribe":
      guarded(handleDataSubscribe(conn, msg));
      return;
    case "data-unsubscribe":
      if (typeof msg.subId === "string") removeDataSub(conn, msg.subId);
      return;
    case "tags-subscribe":
      guarded(handleTagsSubscribe(conn, msg));
      return;
    case "tags-unsubscribe":
      if (typeof msg.subId === "string") conn.tagSubs.delete(msg.subId);
      return;
    case "channel-subscribe":
      guarded(channelHub.subscribe(conn, msg));
      return;
    case "channel-unsubscribe":
      if (typeof msg.subId === "string") channelHub.unsubscribe(conn, msg.subId);
      return;
    case "presence-join":
    case "presence-update":
      guarded(handlePresence(conn, msg));
      return;
    case "presence-leave":
      return handlePresenceLeave(conn, msg);
      // "pong" needs no action; the client answering keeps the connection live.
  }
}

/** The live-view frames (`defineLiveView`), routed to the view hub. */
const VIEW_FRAMES: Record<string, (conn: Conn, msg: Record<string, unknown>) => void> = {
  "view-mount": (conn, msg) => guarded(viewHub.mount(conn, msg)),
  "view-event": (conn, msg) => viewHub.event(conn, msg),
  "view-unmount": (conn, msg) => viewHub.unmount(conn, msg.vid),
  "view-resync": (conn, msg) => viewHub.resync(conn, msg.vid),
  // Lustre server components (`defineLustreView`), routed to the Lustre hub.
  "lustre-mount": (conn, msg) => guarded(lustreHub.mount(conn, msg)),
  "lustre-event": (conn, msg) => lustreHub.event(conn, msg),
  "lustre-unmount": (conn, msg) => lustreHub.unmount(conn, msg.vid),
  "lustre-resync": (conn, msg) => lustreHub.resync(conn, msg.vid),
};

/**
 * Run an async message handler detached from the socket callback, but never unobserved: a
 * rejection here would be an unhandled promise rejection, and the prod server installs no
 * global handler — one bad frame would take the whole process (and every connection) down.
 * The handlers validate before they trust, so a throw is a bug or a hostile frame; log and drop.
 */
function guarded(p: Promise<void>): void {
  p.catch((err) => console.error("denext live: message handler failed", err));
}

/**
 * Pin the re-render URL to the connection's own origin — never trust a client-supplied
 * origin (SSRF / cross-origin render), only its path + query — and cap the number of
 * watched boundaries (bounds per-invalidation work).
 */
function handleSubscribe(conn: Conn, msg: LiveClientMessage & { type: "subscribe" }): void {
  let resolved: URL;
  try {
    resolved = new URL(msg.url, conn.origin);
  } catch {
    return;
  }
  if (resolved.origin !== conn.origin) return;
  conn.url = resolved.href;
  const boundaries = Array.isArray(msg.boundaries)
    ? msg.boundaries.filter((b) => b && typeof b.id === "string" && Array.isArray(b.tags))
    : [];
  conn.boundaries = boundaries.slice(0, limits.maxBoundaries);
}

function handlePresenceLeave(
  conn: Conn,
  msg: LiveClientMessage & { type: "presence-leave" },
): void {
  if (typeof msg.room !== "string") return;
  conn.presenceRooms.delete(msg.room);
  const members = rooms.get(msg.room);
  if (!members) return;
  members.delete(conn);
  if (members.size === 0) rooms.delete(msg.room);
  schedulePresenceFlush(msg.room, members.size > 0, true);
}

/** Authorize + register a `useLive` data subscription (subscribing runs the action). */
async function handleDataSubscribe(
  conn: Conn,
  msg: { subId?: unknown; actionId?: unknown; args?: unknown; tags?: unknown; enc?: unknown },
): Promise<void> {
  if (typeof msg.subId !== "string" || typeof msg.actionId !== "string") return;
  const subId = msg.subId;
  // Per-connection subscription cap (a new id when already at the cap is refused).
  if (atDataSubCap(conn, subId)) {
    sendError(conn, "limit", "too many subscriptions", { subId });
    return;
  }
  // Gate the RAW (still plain-JSON) args before decoding: a decoded value may hold a BigInt,
  // which `JSON.stringify` cannot serialize (and decoding never adds depth — a tag collapses).
  const raw = Array.isArray(msg.args) ? msg.args : [];
  if (depthOf(raw, 0) > MAX_INPUT_DEPTH) {
    sendError(conn, "bad-message", "malformed subscription args", { subId });
    return;
  }
  if (utf8Bytes(JSON.stringify(raw) ?? "") > limits.maxSubscriptionInputBytes) {
    sendError(conn, "limit", "subscription input too large", { subId });
    return;
  }
  const args = decodeSubscribeArgs(msg);
  if (args === null) {
    sendError(conn, "bad-message", "malformed subscription args", { subId });
    return;
  }
  const sub = await buildDataSub(conn, subId, msg.actionId, args, msg.tags);
  if (!sub) return; // refused — the error frame was sent
  let decision: AuthDecision = "deny";
  try {
    decision = await authorizeSub(conn, sub);
  } catch {
    decision = "deny";
  }
  if (decision !== "allow") {
    refuse(conn, decision, "subscription", { subId });
    return;
  }
  if (!connections.has(conn)) return; // disconnected while authorizing
  // Re-check the cap: N frames can be in flight through `authorizeData` at once, and each
  // passed the check above before any of them was recorded.
  if (atDataSubCap(conn, subId)) {
    sendError(conn, "limit", "too many subscriptions", { subId });
    return;
  }
  removeDataSub(conn, subId); // a re-subscribe under the same id replaces it (and its restart)
  conn.dataSubs.set(subId, sub);
  void recomputeData(conn, subId, sub); // push the initial value
}

/** Authorize + apply a presence join/update, then rebroadcast the room. */
async function handlePresence(
  conn: Conn,
  msg: { room?: unknown; state?: unknown },
): Promise<void> {
  if (typeof msg.room !== "string") return;
  const room = msg.room;
  // Cap checks run twice: once here, and again after the await (concurrent joins can all
  // pass the pre-await check). A NEW membership past either cap is refused; a state update
  // by an existing member is not.
  if (refuseRoomJoin(conn, room)) return;
  const stateJson = msg.state === undefined ? "" : JSON.stringify(msg.state) ?? "";
  if (
    stateJson.length > MAX_PRESENCE_STATE_BYTES ||
    utf8Bytes(stateJson) > MAX_PRESENCE_STATE_BYTES
  ) {
    sendError(conn, "limit", "presence state too large", { room });
    return;
  }
  let decision: AuthDecision = "deny";
  try {
    decision = await authorizeRoom(conn, room);
  } catch {
    decision = "deny";
  }
  if (decision !== "allow") {
    refuse(conn, decision, "room", { room });
    return;
  }
  if (!connections.has(conn)) return; // disconnected while authorizing
  if (refuseRoomJoin(conn, room)) return; // re-check after the await, same reason
  // `state` is peer-supplied and only ever rebroadcast (never executed); the
  // authorization above is what gates who may publish into this room.
  conn.presenceRooms.set(room, msg.state);
  let members = rooms.get(room);
  if (!members) rooms.set(room, members = new Set());
  members.add(conn);
  schedulePresenceFlush(room, true, true);
}

/** A NEW data-subscription id would push `conn` past its cap. */
function atDataSubCap(conn: Conn, subId: string): boolean {
  return !conn.dataSubs.has(subId) &&
    conn.dataSubs.size >= limits.maxSubscriptionsPerConnection;
}

/** Joining a NEW room would push `conn` past its cap. */
function atRoomCap(conn: Conn, room: string): boolean {
  return !conn.presenceRooms.has(room) &&
    conn.presenceRooms.size >= limits.maxRoomsPerConnection;
}

/** A NEW membership in `room` would push it past its per-room peer cap (existing members exempt). */
function atRoomPeerCap(conn: Conn, room: string): boolean {
  return !conn.presenceRooms.has(room) &&
    (rooms.get(room)?.size ?? 0) >= limits.maxPeersPerRoom;
}

/** Send a `limit` refusal for a room join that's over the per-connection or per-room cap. */
function refuseRoomJoin(conn: Conn, room: string): boolean {
  const reason = atRoomCap(conn, room)
    ? "too many rooms"
    : atRoomPeerCap(conn, room)
    ? "room is full"
    : null;
  if (reason) sendError(conn, "limit", reason, { room });
  return reason != null;
}

/** This instance's peers in a room. */
function localPeers(room: string): LivePeer[] {
  const peers: LivePeer[] = [];
  for (const c of rooms.get(room) ?? []) {
    peers.push({ id: c.peerId, state: c.presenceRooms.get(room) });
  }
  return peers;
}

/** The other instances' peers, per room (from their `presence` snapshots). */
const remotePresence = new RemotePresence();
let presenceSeq = 0;
let presenceHeartbeat: ReturnType<typeof setInterval> | null = null;

/** Publish this instance's peers in `room` to the other instances (`[]` once it has none). */
function announceRoom(room: string): void {
  publishChannelEvent({
    kind: "presence",
    channelId: "",
    key: room,
    encoded: JSON.stringify(localPeers(room)),
    seq: ++presenceSeq,
    instance: channelInstanceId(),
  });
}

/** Rooms with a coalesced presence broadcast and/or cross-instance announce pending. */
const pendingPresenceBroadcast = new Set<string>();
const pendingPresenceAnnounce = new Set<string>();
let presenceFlushTimer: ReturnType<typeof setTimeout> | null = null;

/** Coalesce presence room broadcasts and cross-instance publishes across a burst. */
function schedulePresenceFlush(room: string, broadcast: boolean, announce: boolean): void {
  if (broadcast) pendingPresenceBroadcast.add(room);
  if (announce) pendingPresenceAnnounce.add(room);
  if (presenceFlushTimer !== null) return;
  presenceFlushTimer = inRootContext(() => setTimeout(flushPresence, COALESCE_MS));
}

function flushPresence(): void {
  presenceFlushTimer = null;
  const toBroadcast = [...pendingPresenceBroadcast];
  const toAnnounce = [...pendingPresenceAnnounce];
  pendingPresenceBroadcast.clear();
  pendingPresenceAnnounce.clear();
  for (const room of toBroadcast) broadcastRoom(room);
  for (const room of toAnnounce) announceRoom(room);
}

/** Another instance's snapshot of a room: merge it, and answer a newcomer with ours. */
function onRemotePresence(ev: ChannelEvent): void {
  const applied = remotePresence.apply(ev, limits.maxPeersPerRoom);
  if (!applied) return;
  startPresenceHeartbeat(); // there are other instances: keep them current, prune the dead
  if (!rooms.has(applied.room)) return;
  schedulePresenceFlush(applied.room, true, applied.newcomer);
}

/** Republish our rooms and drop dead instances' peers — only once another instance exists. */
function startPresenceHeartbeat(): void {
  if (presenceHeartbeat !== null) return;
  presenceHeartbeat = inRootContext(() =>
    setInterval(() => {
      for (const room of rooms.keys()) announceRoom(room);
      for (const room of remotePresence.prune()) if (rooms.has(room)) broadcastRoom(room);
    }, PRESENCE_HEARTBEAT_MS)
  );
  Deno.unrefTimer(presenceHeartbeat as unknown as number);
}

/** Leave every room on the other instances, stop the heartbeat, forget their peers. */
function stopPresence(): void {
  for (const room of rooms.keys()) {
    publishChannelEvent({
      kind: "presence",
      channelId: "",
      key: room,
      encoded: "[]",
      seq: ++presenceSeq,
      instance: channelInstanceId(),
    });
  }
  if (presenceHeartbeat !== null) clearInterval(presenceHeartbeat);
  presenceHeartbeat = null;
  if (presenceFlushTimer !== null) {
    clearTimeout(presenceFlushTimer);
    presenceFlushTimer = null;
  }
  pendingPresenceBroadcast.clear();
  pendingPresenceAnnounce.clear();
  remotePresence.clear();
}

/**
 * Broadcast a room's current membership to every peer in it. The peer list is serialized
 * ONCE and spliced into each member's frame (only `selfId` differs), so a room of N peers
 * costs O(N) bytes of encoding per change rather than O(N²).
 */
function broadcastRoom(room: string): void {
  const members = rooms.get(room);
  if (!members) return;
  const peers = [...localPeers(room), ...remotePresence.peers(room)];
  const peersJson = JSON.stringify(peers);
  const roomJson = JSON.stringify(room);
  // Each recipient learns its own peer id so the client can split self vs. others.
  for (const c of members) {
    sendFrame(
      c,
      `{"type":"presence-state","room":${roomJson},"peers":${peersJson},"selfId":${
        JSON.stringify(c.peerId)
      }}`,
      { type: "presence-state", room, peers, selfId: c.peerId },
    );
  }
}

/**
 * Cache hook: fan the invalidation out to this instance's connections AND publish it over the
 * channel transport so every other instance's hub does the same. The inbound side
 * ({@link bindChannelTransport}) suppresses this instance's own echo, so the local fan-out
 * here is the single local delivery.
 */
function invalidateTags(tags: readonly string[]): void {
  onTagInvalidated(tags);
  broadcastInvalidation(tags);
}

/** Coalesce invalidated tags for the LOCAL connections, then flush a re-render pass. */
function onTagInvalidated(tags: readonly string[]): void {
  for (const t of tags) pendingTags.add(t);
  if (flushTimer !== null) return;
  // The flush re-renders every connection, each in its own context: start its timer outside
  // the invalidating request's context.
  flushTimer = inRootContext(() => setTimeout(flush, COALESCE_MS));
}

const pendingTags = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flush(): void {
  flushTimer = null;
  if (pendingTags.size === 0 || connections.size === 0) {
    pendingTags.clear();
    return;
  }
  const invalidated = new Set(pendingTags);
  pendingTags.clear();
  for (const conn of connections) {
    void pushUpdates(conn, invalidated); // <Live> boundary patches
    pushDataUpdates(conn, invalidated); // useLive data subscriptions
    pushTagInvalidations(conn, invalidated); // useApi({ tags }) watches
  }
}

/** Tell each tag watch which of its tags were invalidated (the client refetches over HTTP). */
function pushTagInvalidations(conn: Conn, invalidated: Set<string>): void {
  for (const [subId, tags] of conn.tagSubs) {
    const hit = tags.filter((t) => invalidated.has(t));
    if (hit.length) send(conn, { type: "invalidate", subId, tags: hit });
  }
}

/** Caps on a tag watch's shape (a hostile frame can't stuff the per-connection table). */
const MAX_WATCH_TAGS = 32;
const MAX_TAG_LENGTH = 256;

/** The frame's `tags`: an array of bounded strings, else `null`. */
function sanitizeTags(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WATCH_TAGS) return null;
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== "string" || t.length === 0 || t.length > MAX_TAG_LENGTH) return null;
    out.push(t);
  }
  return out;
}

/** Decide whether a connection may watch `tags` (names only — the data is re-authorized on refetch). */
async function authorizeTags(conn: Conn, tags: string[]): Promise<AuthDecision> {
  if (policy.canWatchTags) {
    const ok = await withConnContext(conn, () => policy.canWatchTags!(connContext(conn), tags));
    return ok ? "allow" : "deny";
  }
  return policy.allowAnonymous ? "allow" : "no-policy";
}

/** Authorize + register a `useApi({ tags })` watch. */
async function handleTagsSubscribe(
  conn: Conn,
  msg: { subId?: unknown; tags?: unknown },
): Promise<void> {
  if (typeof msg.subId !== "string" || msg.subId.length > 64) return;
  const subId = msg.subId;
  const tags = sanitizeTags(msg.tags);
  if (!tags) {
    sendError(conn, "bad-message", "malformed tags", { subId });
    return;
  }
  if (!conn.tagSubs.has(subId) && conn.tagSubs.size >= limits.maxSubscriptionsPerConnection) {
    sendError(conn, "limit", "too many subscriptions", { subId });
    return;
  }
  let decision: AuthDecision = "deny";
  try {
    decision = await authorizeTags(conn, tags);
  } catch {
    decision = "deny";
  }
  if (decision !== "allow") {
    refuse(conn, decision, "tag watch", { subId });
    return;
  }
  if (!connections.has(conn)) return; // disconnected while authorizing
  if (!conn.tagSubs.has(subId) && conn.tagSubs.size >= limits.maxSubscriptionsPerConnection) {
    sendError(conn, "limit", "too many subscriptions", { subId });
    return;
  }
  conn.tagSubs.set(subId, tags);
}

/** Recompute + push every live-data subscription whose tags were invalidated. */
function pushDataUpdates(conn: Conn, invalidated: Set<string>): void {
  for (const [subId, sub] of conn.dataSubs) {
    if (sub.tags.some((t) => invalidated.has(t))) void recomputeData(conn, subId, sub);
  }
}

/** Nesting deeper than this in a subscription input is refused (a hostile frame, not data). */
const MAX_INPUT_DEPTH = 32;

/** The nesting depth of a JSON value (bails early past the cap). */
function depthOf(v: unknown, d: number): number {
  if (d > MAX_INPUT_DEPTH || v === null || typeof v !== "object") return d;
  let max = d;
  for (const child of Object.values(v as Record<string, unknown>)) {
    max = Math.max(max, depthOf(child, d + 1));
    if (max > MAX_INPUT_DEPTH) return max;
  }
  return max;
}

/**
 * The subscription to store: a plain live-readable action keeps the client's args and tags; a
 * `defineSubscription` has its input VALIDATED (rejected → `invalid-input`, nothing stored) and
 * its tags derived on the server — the client's tags are ignored.
 */
async function buildDataSub(
  conn: Conn,
  subId: string,
  actionId: string,
  args: unknown[],
  clientTags: unknown,
): Promise<DataSub | null> {
  const def = getSubscriptionDef(actionId);
  if (!def) return { actionId, args, tags: Array.isArray(clientTags) ? clientTags : [] };
  try {
    // A user schema may be slow or async: bound it like a render.
    const { parsed, tags } = await withDeadline(renderDeadlineMs(), () => def.parse(args[0]));
    return { actionId, args: [parsed], tags: [...tags], def };
  } catch (err) {
    const validation = err instanceof ActionValidationError ? err : null;
    sendError(conn, "invalid-input", validation?.message ?? "invalid input", {
      subId,
      ...(validation?.fieldErrors ? { fieldErrors: { ...validation.fieldErrors } } : {}),
    });
    return null;
  }
}

/** `authorizeData`, then a `defineSubscription`'s own row-level `authorize` (both re-run per recompute). */
async function authorizeSub(conn: Conn, sub: DataSub): Promise<AuthDecision> {
  const base = await authorizeData(conn, sub);
  if (base !== "allow" || !sub.def?.authorize) return base;
  const ok = await withConnContext(
    conn,
    () => sub.def!.authorize!(sub.args[0], { connection: connContext(conn) }),
  );
  return ok ? "allow" : "deny";
}

/**
 * A recompute that threw. Forbidden/unauthorized → `denied` and the subscription is dropped;
 * a redirect is a bug in a fetcher (dropped silently); not-found → `failed` but kept (it may
 * exist after the next invalidation); anything else → `failed` with the production redaction
 * (generic message + digest; the real error is logged server-side), kept for the next try.
 */
function subFailure(conn: Conn, subId: string, err: unknown): void {
  if (isForbidden(err) || isUnauthorized(err)) {
    sendError(conn, "denied", "subscription not permitted", { subId });
    removeDataSub(conn, subId);
    return;
  }
  if (isRedirect(err)) {
    removeDataSub(conn, subId);
    return;
  }
  if (isNotFound(err)) return sendError(conn, "failed", "not found", { subId });
  const client = toClientError(err);
  sendError(conn, "failed", client.message, {
    subId,
    ...(client.digest ? { digest: client.digest } : {}),
  });
}

/** Cancel a data subscription's pending restart. */
function clearRestart(sub: DataSub): void {
  if (sub.restartTimer !== undefined) clearTimeout(sub.restartTimer);
  sub.restartTimer = undefined;
}

/** Remove a data subscription, cancelling its pending restart. */
function removeDataSub(conn: Conn, subId: string): void {
  const sub = conn.dataSubs.get(subId);
  if (sub) clearRestart(sub);
  conn.dataSubs.delete(subId);
}

/** Cancel every pending restart of a connection's data subscriptions (it is going away). */
function clearDataSubRestarts(conn: Conn): void {
  for (const sub of conn.dataSubs.values()) clearRestart(sub);
}

/**
 * A recompute whose resolver threw, on a `defineSubscription({ restart })`: schedule the
 * recompute again after the backoff and say so (`true`). `false` — no restart policy, a denial /
 * redirect / not-found (each has its own meaning), or more than `maxRestarts` within the period
 * (the streak is forgotten, so the next invalidation gets a fresh one) — leaves it to
 * `subFailure`. The socket is never touched either way.
 */
function scheduleRestart(conn: Conn, subId: string, sub: DataSub, err: unknown): boolean {
  const policy = sub.def?.restart;
  if (!policy || !restartable(err)) return false;
  sub.restartWindow ??= new RestartWindow(policy.period);
  const restarts = sub.restarts ?? 0;
  const path = `live:${sub.actionId}/${subId}`;
  const delayMs = nextRestart(
    { path, restarts, error: err },
    sub.restartWindow,
    policy,
    defaultSupervisionLog,
  );
  if (delayMs === null) {
    sub.restartWindow.reset();
    return false;
  }
  sub.restarts = restarts + 1;
  clearRestart(sub);
  // The restart serves the subscription, not whatever context the failed recompute ran in.
  sub.restartTimer = inRootContext(() =>
    setTimeout(() => {
      sub.restartTimer = undefined;
      if (connections.has(conn) && conn.dataSubs.get(subId) === sub) {
        void recomputeData(conn, subId, sub);
      }
    }, delayMs)
  );
  return true;
}

/** Whether a resolver error is a crash to restart (a denial, redirect or not-found is an answer). */
function restartable(err: unknown): boolean {
  return !(isForbidden(err) || isUnauthorized(err) || isRedirect(err) || isNotFound(err));
}

/** The subscription's `args` — wire-codec decoded when flagged `enc`, or stripped of unsafe keys; `null` when malformed. */
function decodeSubscribeArgs(msg: { args?: unknown; enc?: unknown }): unknown[] | null {
  const raw = Array.isArray(msg.args) ? msg.args : [];
  try {
    const decoded = msg.enc === WIRE_ENC ? decodeWire(raw) : stripUnsafeKeys(raw);
    return Array.isArray(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** A `data` frame whose value rides the wire codec (`enc` only when a tag was needed). */
function dataFrame(subId: string, value: unknown): LiveServerMessage {
  // The fetcher is a server function: a tainted value in its result fails the recompute.
  assertUntainted(value);
  const p = prepareWire(value);
  return p.tagged
    ? { type: "data", subId, value: p.value, enc: WIRE_ENC }
    : { type: "data", subId, value: p.value };
}

/** Whether `sub` is still the live subscription under `subId` on a connected `conn`. */
function isLiveDataSub(conn: Conn, subId: string, sub: DataSub): boolean {
  return connections.has(conn) && conn.dataSubs.get(subId) === sub;
}

/** One pass of {@link recomputeData}: re-authorize, run the fetcher, and push or handle error. */
async function recomputeDataOnce(conn: Conn, subId: string, sub: DataSub): Promise<boolean> {
  // Re-authorize on every recompute. `canSubscribe` ran once at subscribe time;
  // a mid-session authorization change (role/tenant revoked) must stop further
  // pushes, or a long-lived socket keeps receiving updates after access is lost.
  const decision = await authorizeSub(conn, sub);
  if (!isLiveDataSub(conn, subId, sub)) return false;
  if (decision !== "allow") {
    sendError(conn, "denied", "subscription not permitted", { subId });
    removeDataSub(conn, subId); // drop it; the client may re-subscribe if re-granted
    return false;
  }
  try {
    const value = await withRenderSlot(() =>
      withDeadline(renderDeadlineMs(), (s) => runFetcher(conn, sub, s))
    );
    if (!isLiveDataSub(conn, subId, sub)) return false;
    clearRestart(sub);
    sub.restartWindow?.reset(); // a success ends a crash streak: the next backoff starts small
    send(conn, dataFrame(subId, value));
  } catch (err) {
    if (!isLiveDataSub(conn, subId, sub)) return false;
    // A thrown deadline (or a real fetcher error) lands here; the slot was already
    // released by `withDeadline`, so the fleet keeps moving. A `restart` subscription is
    // restarted with backoff instead (the socket stays up, the client keeps its last value).
    if (!scheduleRestart(conn, subId, sub, err)) subFailure(conn, subId, err);
  }
  return isLiveDataSub(conn, subId, sub);
}

/** Run a subscription's server function under the viewer's session and push the result. */
async function recomputeData(conn: Conn, subId: string, sub: DataSub): Promise<void> {
  // Entering a recompute (e.g. from a tag invalidation) supersedes any pending crash-restart timer.
  clearRestart(sub);
  if (sub.busy) {
    sub.dirty = true; // a recompute is in flight — collapse this into one follow-up
    return;
  }
  sub.busy = true;
  try {
    do {
      sub.dirty = false;
      clearRestart(sub);
      if (!(await recomputeDataOnce(conn, subId, sub))) break;
      // Re-run only while still subscribed (unsubscribe deletes the sub mid-flight).
    } while (sub.dirty);
  } catch {
    if (!isLiveDataSub(conn, subId, sub)) return;
    // `recomputeData` runs fire-and-forget (`void recomputeData(...)`) and the prod
    // server installs no global unhandledrejection handler, so ANY throw escaping here
    // (most plausibly the app's `canSubscribe`/`authorizeData` hook dereferencing a
    // revoked session) would crash the whole process, dropping every connection — not
    // just this socket. Degrade like a denied recompute: notify + drop the sub.
    sendError(conn, "failed", "recompute failed", { subId });
    removeDataSub(conn, subId);
  } finally {
    sub.busy = false;
  }
}

/**
 * Invoke a registered server function by id **under the connection's own session**
 * (its replayed cookie), inside a fresh request context so the fn's `cookies()` /
 * `getSession` / cache reads run as the viewer. The socket was origin-gated at
 * handshake; the fn must still authorize its own access (same as any server action).
 */
function runFetcher(conn: Conn, sub: DataSub, signal?: AbortSignal): Promise<unknown> {
  const { actionId, args } = sub;
  // A `defineSubscription` runs its resolver with the connection's identity; a plain
  // live-readable action is invoked as registered.
  const handler = sub.def
    ? (input: unknown) => sub.def!.run(input, { connection: connContext(conn), signal })
    : getServerAction(actionId);
  if (!handler) return Promise.reject(new Error(`unknown live action: ${actionId}`));
  const request = connRequest(conn.url || conn.origin, conn, signal ? { signal } : {});
  // Thread the deadline signal onto the request context so `fetch`/cache reads inside
  // the fetcher observe it (cooperative abort), not just the outer race.
  return Promise.resolve(
    runWithContext(createRequestContext(request, signal), () => handler(...args)),
  );
}

/** Re-render `conn`'s route and push a patch for each affected boundary. */
async function pushUpdates(conn: Conn, invalidated: Set<string>): Promise<void> {
  const affected = conn.boundaries.filter((b) => b.tags.some((t) => invalidated.has(t)));
  if (affected.length === 0 || !conn.url) return;

  // Per-connection single-flight: if a render is already running, remember the tags
  // and re-run once it finishes, so a burst collapses to at most one queued render.
  if (conn.busy) {
    conn.dirty ??= new Set();
    for (const t of invalidated) conn.dirty.add(t);
    return;
  }
  conn.busy = true;
  try {
    const flight = await withRenderSlot(() =>
      withDeadline(renderDeadlineMs(), (s) => rerender(conn, s))
    );
    if (flight === null) {
      send(conn, { type: "refresh" }); // route changed / redirect / auth lost
    } else {
      for (const b of affected) {
        const children = sliceBoundary(flight, b.id);
        send(
          conn,
          children ? { type: "patch", boundaryId: b.id, flight: children } : { type: "refresh" },
        );
      }
    }
  } catch {
    send(conn, { type: "refresh" }); // degrade to a client-driven refresh, never stale
  } finally {
    conn.busy = false;
    const queued = conn.dirty;
    conn.dirty = null;
    if (queued && connections.has(conn)) void pushUpdates(conn, queued);
  }
}

/**
 * Re-render a connection's route as Flight, under its captured cookies. Returns the
 * route's Flight tree, or `null` when the route yields no Flight payload (a redirect,
 * a 401, or a non-Flight response) — the caller then degrades to a refresh.
 */
async function rerender(conn: Conn, signal?: AbortSignal): Promise<FlightNode | null> {
  if (!appHandler) return null;
  const req = connRequest(conn.url, conn, {
    method: "GET",
    headers: {
      "x-denext-nav": "1", // request the Flight soft-nav payload, not full HTML
      accept: "application/json",
    },
    ...(signal ? { signal } : {}),
  });
  const res = await appHandler(req);
  if (res.headers.get("x-denext-flight") !== "1") {
    // Drain the body so the response isn't left dangling, then signal a refresh.
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const payload = JSON.parse(await res.text()) as FlightNavPayload;
  return payload?.flight ?? null;
}

/** Send a server message if the socket is open and not back-pressured. */
function send(conn: Conn, msg: LiveServerMessage): void {
  if (conn.socket.readyState !== WebSocket.OPEN) return;
  sendFrame(conn, JSON.stringify(msg), msg);
}

/** Send a pre-encoded frame (`msg` is what `text` encodes — kept for shed recovery). */
function sendFrame(conn: Conn, text: string, msg: LiveServerMessage): void {
  const s = conn.socket;
  if (s.readyState !== WebSocket.OPEN) return;
  if (s.bufferedAmount > MAX_BUFFERED) {
    // Shed rather than unbounded-buffer — but a shed *stateful* frame would leave the
    // client stale forever, so remember it and replay it once the socket drains.
    if (msg.type === "view-patch" || msg.type === "view-render") noteShedView(conn, msg.vid);
    else noteShed(conn, msg);
    return;
  }
  try {
    s.send(text);
  } catch { /* closing between the check and the send */ }
}

/**
 * A frame was dropped because the socket was back-pressured. Record what to replay once
 * it drains. Only *stateful* frames need recovery: a `patch` leaves a `<Live>` boundary
 * stale (a single `refresh` catches every boundary up), a `data` leaves a `useLive` sub
 * stale (re-running its fetcher pushes the latest value), and an `invalidate` leaves a
 * `useApi({ tags })` watch that never learns to refetch (the union of shed tags is
 * re-signalled). `presence-state` is self-superseding — the next broadcast carries the
 * full room — and `refresh`/`error`/`ping`/`pong` recover on their own, so those drop.
 */
function noteShed(conn: Conn, msg: LiveServerMessage): void {
  if (msg.type === "patch") conn.recoverBoundaries = true;
  else if (msg.type === "data") (conn.recoverSubs ??= new Set()).add(msg.subId);
  else if (msg.type === "invalidate") {
    const tags = (conn.recoverTags ??= new Map()).get(msg.subId) ?? new Set<string>();
    for (const t of msg.tags) tags.add(t);
    conn.recoverTags.set(msg.subId, tags);
  } else return;
  if (conn.recoverTimer == null) {
    conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
  }
}

/** A live view's frame was shed: its whole tree is re-sent once the socket drains. */
function noteShedView(conn: Conn, vid: string): void {
  (conn.recoverViews ??= new Set()).add(vid);
  if (conn.recoverTimer == null) {
    conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
  }
}

/**
 * Replay shed stateful frames once the socket has drained. Polled, because Deno's
 * `WebSocket` has no drain event: while still back-pressured it reschedules; on a closed
 * socket it drops the intent (a reconnect refreshes anyway); once drained it sends one
 * `refresh` (if a boundary was shed) and re-runs the recompute for each shed data sub.
 */
function drainRecover(conn: Conn): void {
  conn.recoverTimer = null;
  const s = conn.socket;
  if (s.readyState !== WebSocket.OPEN) {
    conn.recoverBoundaries = false;
    conn.recoverSubs = undefined;
    conn.recoverTags = undefined;
    conn.recoverViews = undefined;
    conn.recoverLustre = undefined;
    return;
  }
  if (s.bufferedAmount > MAX_BUFFERED) {
    conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
    return;
  }
  if (conn.recoverBoundaries) {
    conn.recoverBoundaries = false;
    send(conn, { type: "refresh" }); // client re-renders → every boundary catches up
  }
  const subs = conn.recoverSubs;
  if (subs) {
    conn.recoverSubs = undefined;
    for (const subId of subs) {
      const sub = conn.dataSubs.get(subId);
      if (sub) void recomputeData(conn, subId, sub); // re-push the sub's latest value
    }
  }
  const tags = conn.recoverTags;
  if (tags) {
    conn.recoverTags = undefined;
    for (const [subId, set] of tags) {
      // Re-signal only watches that still exist (a drop between shed and drain wins).
      if (conn.tagSubs.has(subId)) send(conn, { type: "invalidate", subId, tags: [...set] });
    }
  }
  channelHub.replayPending(conn); // channel frames: the LAST held value per sub, no recompute
  viewHub.replayPending(conn); // live views: the whole current tree, once
  lustreHub.replayPending(conn); // Lustre views: a fresh mount, once
}

// ── Channels (`createChannel` → `useChannel`) ────────────────────────────────

const channelHub: ChannelHub<Conn> = createChannelHub<Conn>({
  limits: () => limits,
  sendFrame,
  sendError,
  refuse,
  withConnContext,
  connContext,
  isConnected: (conn) => connections.has(conn),
  withRenderSlot,
  backPressured: (conn) => conn.socket.bufferedAmount > MAX_BUFFERED,
  armRecover: (conn) => {
    if (conn.recoverTimer == null) {
      conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
    }
  },
});

// ── Live views (`defineLiveView`) ────────────────────────────────────────────

const viewHub: ViewHub<Conn> = createLiveViewHub<Conn>({
  limits: () => limits,
  sendFrame,
  sendError,
  withConnContext,
  connContext,
  isConnected: (conn) => connections.has(conn),
  render: (conn, fn) =>
    withRenderSlot(() => withDeadline(renderDeadlineMs(), () => withConnContext(conn, fn))),
  backPressured: (conn) => conn.socket.bufferedAmount > MAX_BUFFERED,
  store: getLiveViewStore,
  announceResumed: (iid) =>
    publishChannelEvent({
      kind: "view-resumed",
      channelId: "",
      key: iid,
      seq: 0,
      instance: channelInstanceId(),
    }),
  armRecover: (conn) => {
    if (conn.recoverTimer == null) {
      conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
    }
  },
});

// ── Lustre server components (`defineLustreView`) ───────────────────────────

const lustreHub: LustreHub<Conn> = createLustreViewHub<Conn>({
  limits: () => limits,
  sendFrame,
  sendError,
  withConnContext,
  connContext,
  isConnected: (conn) => connections.has(conn),
  backPressured: (conn) => conn.socket.bufferedAmount > MAX_BUFFERED,
  armRecover: (conn) => {
    if (conn.recoverTimer == null) {
      conn.recoverTimer = setTimeout(() => drainRecover(conn), RECOVER_POLL_MS);
    }
  },
});

/**
 * The Lustre server-component runtimes this instance holds (attached and parked).
 *
 * @returns The counts.
 */
export function lustreViewRuntimes(): { running: number; parked: number } {
  return { running: lustreHub.running(), parked: lustreHub.parked() };
}

/**
 * Every running live view on this instance — attached or parked — with its model redacted
 * (the DevTools' Live views tab, under `denext dev`).
 *
 * @returns One summary per instance.
 */
export function inspectLiveViews(): ViewSummary[] {
  return viewHub.inspect();
}

/** One Live connection as the DevTools' Live tab lists it. */
export interface LiveConnectionSummary {
  /** The peer id. */
  peer: string;
  /** The page path it was opened from. */
  path: string;
  /** `<Live>` boundaries and the cache tags each watches. */
  boundaries: Array<{ id: string; tags: string[] }>;
  /** `useLive` / `defineSubscription` data subscriptions (the action, never its arguments). */
  data: Array<{ id: string; action: string; tags: string[] }>;
  /** `useApi({ tags })` tag watches. */
  tags: Array<{ id: string; tags: string[] }>;
  /** Channel subscriptions. */
  channels: Array<{ id: string; channel: string; key: string }>;
  /** Presence rooms joined. */
  rooms: string[];
  /** Live views mounted. */
  views: number;
}

/**
 * Every Live connection on this instance and what it subscribes to (the DevTools' Live tab,
 * under `denext dev`). Arguments, payloads and cookies are never included.
 *
 * @returns One summary per connection.
 */
export function inspectLiveConnections(): LiveConnectionSummary[] {
  return [...connections].map((c) => ({
    peer: c.peerId,
    path: pathOf(c.url),
    boundaries: c.boundaries.map((b) => ({ id: b.id, tags: [...b.tags] })),
    data: [...c.dataSubs].map(([id, sub]) => ({ id, action: sub.actionId, tags: [...sub.tags] })),
    tags: [...c.tagSubs].map(([id, tags]) => ({ id, tags: [...tags] })),
    channels: [...c.channelSubs].map(([id, sub]) => ({ id, channel: sub.channelId, key: sub.key })),
    rooms: [...c.presenceRooms.keys()],
    views: c.views.size,
  }));
}

/** A connection URL's path (no query: it may carry tokens). */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** The transport subscription delivering channel events to this hub (re-bound on transport change). */
let stopChannelTransport: (() => void) | null = null;
let stopWatchingTransport: (() => void) | null = null;

/** Subscribe the hub to the channel transport (and follow transport swaps). */
function bindChannelTransport(): void {
  unbindChannelTransport(); // a re-install must not leak the previous watcher
  const bind = (t: ChannelTransport): void => {
    stopChannelTransport?.();
    stopChannelTransport = t.subscribe((ev) => {
      // A cross-instance tag invalidation (from broadcastInvalidation) re-enters here; run the
      // LOCAL fan-out only, and only for FOREIGN events — our own loopback already fanned out.
      if (ev.kind === "invalidate") {
        if (isForeignEvent(ev)) onTagInvalidated(ev.tags ?? []);
        return;
      }
      if (ev.kind === "presence") {
        if (isForeignEvent(ev)) onRemotePresence(ev);
        return;
      }
      // Our own echo finds nothing: the resumed view was not parked here.
      if (ev.kind === "view-resumed") return viewHub.resumedElsewhere(ev.key);
      channelHub.deliver(ev);
    });
  };
  const { current, stop } = watchChannelTransport(bind);
  stopWatchingTransport = stop;
  bind(current);
}

function unbindChannelTransport(): void {
  stopChannelTransport?.();
  stopChannelTransport = null;
  stopWatchingTransport?.();
  stopWatchingTransport = null;
}

/**
 * Locate the `<Live>` boundary identified by `boundaryId` in a Flight tree and
 * return its (new) children — the payload the client swaps into that boundary.
 * Returns `null` if the boundary is not present in this render.
 *
 * @param node The route's Flight tree.
 * @param boundaryId The boundary's tree-path id (its island `__dnxIdPath`).
 * @returns The boundary's children array, or `null` when not found.
 */
export function sliceBoundary(node: FlightNode, boundaryId: string): FlightNode[] | null {
  if (node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) return firstBoundaryIn(node, boundaryId);
  if (node.$ === "c" && node.i === LIVE_REF_ID && node.p?.[ID_PATH_PROP] === boundaryId) {
    return node.c;
  }
  return node.$ === "h" || node.$ === "c" || node.$ === "b"
    ? firstBoundaryIn(node.c, boundaryId)
    : null;
}

function firstBoundaryIn(children: FlightNode[], boundaryId: string): FlightNode[] | null {
  for (const child of children) {
    const found = sliceBoundary(child, boundaryId);
    if (found) return found;
  }
  return null;
}

/**
 * Test-only seam for the back-pressure recovery path. Real 1 MiB socket buffering can't
 * be forced deterministically over a loopback socket, so tests drive `send`/`noteShed`/
 * `drainRecover` against a fake socket whose `readyState`/`bufferedAmount` they control.
 * Not part of the public API — this module is internal (the public `<Live>` entrypoint is
 * `src/live.ts`) and re-exports nothing from here.
 */
export const __backpressureTestSeam = {
  /** Build a minimal {@link Conn} around a (fake) socket. */
  makeConn(socket: WebSocket): Conn {
    return {
      socket,
      peerId: "test",
      origin: "http://localhost",
      url: "http://localhost/",
      cookie: "",
      boundaries: [],
      dataSubs: new Map(),
      tagSubs: new Map(),
      channelSubs: new Map(),
      presenceRooms: new Map(),
      views: new Map(),
      lustreViews: new Map(),
      busy: false,
      dirty: null,
      msgWindowStart: 0,
      msgCount: 0,
    };
  },
  /** Register a fake {@link Conn} as live for tests driving `recomputeData`, returning a detach fn. */
  registerConn(conn: Conn): () => void {
    connections.add(conn);
    return () => {
      connections.delete(conn);
    };
  },
  send,
  noteShed,
  drainRecover,
  MAX_BUFFERED,
  RECOVER_POLL_MS,
};
