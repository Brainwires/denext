// A Live channel hub driven directly (no socket) for `@denext/backend` realtime tests: the real
// `createChannelHub` over the real channel transport, with connections that carry a cookie (so
// the channel's `authorize` runs in that viewer's session, as over the socket) and record every
// frame sent to them. Shared by the fake-client unit tests and the real-Postgres integration
// tests.

import { type ChannelConn, createChannelHub } from "../../src/server/live-channels.ts";
import { type ChannelEvent, watchChannelTransport } from "../../src/runtime/channel.ts";
import { createRequestContext, runWithContext } from "../../src/server/request-context.ts";
import {
  limitAddrOf,
  type LimitAddrPolicy,
  setClientAddr,
  setRemoteAddr,
} from "../../src/server/remote-addr.ts";
import { credentials } from "../../packages/auth/src/providers.ts";
import { issueAuthSession } from "../../packages/auth/src/session.ts";
import type { AuthConfig } from "../../packages/auth/src/types.ts";
import {
  encodeSubscriptionKey,
  newNonce,
  parseFilter,
  REALTIME_CHANNEL_ID,
  type TableChange,
  type TableChangesFrame,
  type TableFilter,
} from "../../packages/backend/src/realtime-shared.ts";

const ORIGIN = "https://app.test";

/** The auth config both suites install with `denextAuth`. */
export const authConfig: AuthConfig = {
  secret: "realtime-secret-at-least-32-characters!",
  canonicalOrigin: ORIGIN,
  providers: [credentials({ authorize: () => null })],
};

/** A signed-in user's session cookie (`name=value`). */
export async function cookieFor(id: string, email = `${id.slice(-4)}@x.test`): Promise<string> {
  const issuing = createRequestContext(new Request(`${ORIGIN}/`));
  await runWithContext(issuing, () => issueAuthSession(authConfig, { id, email }, "credentials"));
  return issuing.outgoingHeaders.getSetCookie().find((c) => c.startsWith("__Host-denext_auth="))!
    .split(";")[0];
}

/** A test connection. */
export interface TestConn extends ChannelConn {
  /** The viewer's cookie (empty: signed out). */
  cookie: string;
  /** The connection's client address (what `clientIp()` answers in its hooks), if known. */
  ip?: string;
  /** The address its per-address limits key on (`limitAddrOf` of its upgrade), if any. */
  limitIp?: string;
  /** Every `channel` frame's value, in order. */
  frames: TableChangesFrame[];
  /** Every frame's text as sent to the socket, in order (what the browser would see). */
  raw: string[];
  /** Every refusal / error code. */
  errors: string[];
  /** `channel-ready` acks. */
  readies: number;
}

/** The hub and its helpers. */
export interface Harness {
  /**
   * Open a connection as the viewer with this cookie (from this client address, if given). As the
   * Live hub resolves it, the upgrade's `headers` and the app's limit `policy` pick the address
   * its per-address limits key on (no trusted proxy).
   */
  conn(
    cookie?: string,
    ip?: string,
    upgrade?: { headers?: Record<string, string>; policy?: LimitAddrPolicy },
  ): TestConn;
  /** Subscribe; resolves with the key and whether it was acknowledged. */
  subscribe(
    conn: TestConn,
    table: string,
    options?: { filter?: TableFilter; key?: string; subId?: string; resubscribe?: boolean },
  ): Promise<{ key: string; ok: boolean }>;
  /** Unsubscribe one sub id. */
  unsubscribe(conn: TestConn, subId?: string): void;
  /** Close a connection (drops its subscriptions). */
  drop(conn: TestConn): void;
  /** Stop the hub. */
  dispose(): void;
  /**
   * Hold every (re-)authorization until the returned release is called: a re-authorization in
   * flight while frames arrive, as on a loaded server.
   */
  holdAuth(): () => void;
  /**
   * Hold the transport's events from the hub until the returned release is called: frames handed
   * to the Live hub that its flush has not fanned out yet. `held()` counts them.
   */
  holdDelivery(): { held(): number; release(): void };
}

let peers = 0;

/** Options of {@linkcode realtimeHarness}. */
export interface HarnessOptions {
  /**
   * Run this hub as another instance of the app: every event it takes from the (shared) transport
   * is marked as published by `instance`, as one that reached it from another process would be —
   * a hub on a second replica behind a shared transport, with no sticky sessions.
   */
  instance?: string;
}

/**
 * Build the harness.
 *
 * @param options Which instance the hub stands for (default: this process).
 * @returns The harness.
 */
export function realtimeHarness(options: HarnessOptions = {}): Harness {
  let authHeld: Promise<void> = Promise.resolve();
  const hub = createChannelHub<TestConn>({
    limits: () => ({ maxChannelsPerConnection: 64, channelAuthTtlSeconds: 300 }),
    sendFrame: (conn, text) => {
      conn.raw.push(text);
      const msg = JSON.parse(text);
      if (msg.type === "channel") conn.frames.push(msg.value);
      if (msg.type === "channel-ready") conn.readies++;
    },
    sendError: (conn, code) => conn.errors.push(code),
    refuse: (conn, decision) => conn.errors.push(decision),
    withConnContext: (conn, fn) => {
      const headers: HeadersInit = conn.cookie ? { cookie: conn.cookie } : {};
      const request = new Request(`${ORIGIN}/`, { headers });
      // As the Live hub records an (untrusted) socket peer: by default a loopback/private one is
      // the connection's address, but not one to key per-address limits on.
      setClientAddr(request, conn.ip, conn.limitIp);
      return authHeld.then(() => runWithContext(createRequestContext(request), fn));
    },
    connContext: (conn) => ({ origin: ORIGIN, url: "", cookie: conn.cookie, peerId: conn.peerId }),
    isConnected: () => true,
    withRenderSlot: (fn) => fn(),
    backPressured: () => false,
    armRecover: () => {},
  });
  const { current, stop } = watchChannelTransport(() => {});
  let queued: ChannelEvent[] | null = null;
  const { instance } = options;
  const unsubscribe = current.subscribe((raw) => {
    const ev = instance === undefined ? raw : { ...raw, instance };
    if (queued) queued.push(ev);
    else hub.deliver(ev);
  });
  return {
    conn(cookie = "", ip, upgrade = {}) {
      const handshake = new Request(`${ORIGIN}/_denext/live`, { headers: upgrade.headers });
      if (ip !== undefined) setRemoteAddr(handshake, { transport: "tcp", hostname: ip, port: 1 });
      return {
        limitIp: limitAddrOf(handshake, false, upgrade.policy),
        socket: {} as WebSocket,
        channelSubs: new Map(),
        peerId: `peer-${++peers}`,
        cookie,
        ip,
        frames: [],
        raw: [],
        errors: [],
        readies: 0,
      };
    },
    async subscribe(conn, table, options = {}) {
      const key = options.key ??
        encodeSubscriptionKey({ table, nonce: newNonce(), filter: parseFilter(options.filter) });
      const before = conn.readies;
      await hub.subscribe(conn, {
        subId: options.subId ?? "s1",
        channelId: REALTIME_CHANNEL_ID,
        key,
        ...(options.resubscribe ? { resubscribe: true } : {}),
      });
      return { key, ok: conn.readies > before };
    },
    unsubscribe: (conn, subId = "s1") => hub.unsubscribe(conn, subId),
    drop: (conn) => hub.drop(conn),
    holdAuth() {
      const { promise, resolve } = Promise.withResolvers<void>();
      authHeld = promise;
      return () => {
        authHeld = Promise.resolve();
        resolve();
      };
    },
    holdDelivery() {
      const events: ChannelEvent[] = queued = [];
      return {
        held: () => events.length,
        release() {
          queued = null;
          for (const ev of events) hub.deliver(ev);
        },
      };
    },
    dispose() {
      unsubscribe();
      stop();
      hub.dispose();
    },
  };
}

/** Every change a connection has received, flattened. */
export function changesOf(conn: TestConn): TableChange[] {
  return conn.frames.flatMap((frame) => frame.changes ?? []);
}

/**
 * Wait until `done()` (bounded), polling every 5 ms. `what` names the condition in the timeout
 * error; a function is called then, so the error can say how far it got.
 */
export async function until(
  done: () => boolean,
  ms = 15_000,
  what: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Let timers run for `ms`. */
export function settle(ms = 80): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
