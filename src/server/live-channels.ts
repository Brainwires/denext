// The Live hub's channel half (`createChannel` → `useChannel`): subscriptions per connection,
// a global (channel, key) → subscribers index for O(subscribers) fan-out, lazy TTL
// re-authorization, revocation, publisher-burst coalescing, and latest-wins back-pressure.
//
// Built as a factory over the hub's own primitives (`createChannelHub(deps)`) so this module
// never imports `live.ts` — the hub owns the socket, the limits, and the policy plumbing; this
// module owns channel state. Every check on `channel-subscribe`, in order: frame shape; the
// per-connection channel cap; a registered channel (an unknown id is `denied`, never a
// distinguishable "unknown" — no enumeration oracle); the channel's key shape; `authorize` in
// the subscriber's session (`no-policy` when the channel has none; a throw is a deny); a
// post-await connected + cap re-check. No initial frame: a channel is stateless — unless it keeps
// a replay log (`history`) and the subscriber passes `since`: then, once `authorize` allowed it
// and the subscription is live, the log's entries for ITS key after that cursor are sent first
// (re-authorizing if the TTL lapsed), every frame carries its cursor, a frame at or before the
// subscriber's last cursor is skipped (replay and live never double up), a burst is fanned out
// whole, and a back-pressured subscriber resumes from the log once its socket drains. A publish
// stamped with a `grant` (what it was read under) goes only to a subscription `authorize`
// admitted under the same grant — recorded at subscribe and at every re-authorization — whichever
// instance published it; a publish with no stamp goes to every subscriber as before.

import { liveDevtoolsEnabled, recordChannelPush } from "./live-devtools.ts";
import {
  admissionOf,
  type ChannelEvent,
  channelEventDiscarded,
  type ChannelIdleReason,
  channelInstanceId,
  channelLog,
  channelLogShared,
  getChannel,
  ORDERED_HOLD_LIMIT,
} from "../runtime/channel.ts";
import { type ChannelLogEntry, compareCursors, isCursor } from "../runtime/channel-log.ts";
import { inRootContext } from "./root-context.ts";
import type { LiveError, LiveServerMessage } from "../runtime/live-protocol.ts";

/** An unlogged frame held back with the grant it was published under (re-checked on flush). */
interface HeldFrame {
  text: string;
  grant?: string;
}

/** Serialized replay state for one subscription (at most one active replay loop). */
interface ReplayState {
  /** Active replay loop promise; overlapping callers coalesce onto this loop. */
  promise: Promise<void>;
  /** Earlier cursor queued by an overlapping replay request while this loop runs. */
  queuedFrom?: string;
  /** Set when a logged live frame arrived while a replay was running. */
  missed: boolean;
}

/** One connection's subscription to a (channel, key). */
export interface ChannelSub {
  /** The channel id. */
  channelId: string;
  /** The key. */
  key: string;
  /** Epoch ms after which the next frame triggers a re-authorization. */
  authExpires: number;
  /**
   * The grant `authorize` admitted it under (`{ allow: true, grant }`; refreshed by each
   * re-authorization): a publish stamped with another grant is not sent to it. Unset for a plain
   * `true`, which gets no stamped publish.
   */
  grant?: string;
  /** An unlogged frame held back (back-pressure or pending re-auth); latest wins. */
  pending?: HeldFrame;
  /** An `ordered` channel's held frames, oldest first (bounded; see `ORDERED_HOLD_LIMIT`). */
  held?: HeldFrame[];
  /**
   * A logged frame was held back: once it can go, the log is replayed after this cursor (every
   * held publish, not just the latest).
   */
  resumeFrom?: string;
  /** Active serialized replay state (at most one replay loop runs per subscription). */
  replay?: ReplayState;
  /** A re-authorization in flight. */
  reauth?: Promise<void>;
  /** This subscription's entry in the fan-out index (so removal is a Set delete, not a scan). */
  entry?: { conn: unknown; subId: string };
  /** The last replay-log cursor sent (a channel with `history`). */
  cursor?: string;
}

/** The hub connection surface this module needs. */
export interface ChannelConn {
  /** The socket (for readiness / back-pressure). */
  socket: WebSocket;
  /** This connection's channel subscriptions. */
  channelSubs: Map<string, ChannelSub>;
  /** Sub ids whose last frame was shed and must be replayed once the socket drains. */
  recoverChannels?: Set<string>;
  /** The peer id (for a per-peer revoke). */
  peerId: string;
}

/** What the hub lends this module. */
export interface ChannelHubDeps<C extends ChannelConn> {
  /** Current limits. */
  limits(): { maxChannelsPerConnection: number; channelAuthTtlSeconds: number };
  /** Send a pre-encoded frame (the hub's back-pressure-aware send). */
  sendFrame(conn: C, text: string, msg: LiveServerMessage): void;
  /** Send an error frame. */
  sendError(conn: C, code: LiveError["code"], reason: string, extra?: Partial<LiveError>): void;
  /** Refuse by decision (`deny` / `no-policy`) with the hub's standard framing + logging. */
  refuse(conn: C, decision: "deny" | "no-policy", what: string, extra?: Partial<LiveError>): void;
  /** Run `fn` inside the connection's own request context (its replayed cookie). */
  withConnContext<T>(conn: C, fn: () => T | Promise<T>): Promise<T>;
  /** The identity handed to policy hooks. */
  connContext(conn: C): { origin: string; url: string; cookie: string; peerId: string };
  /** Is the connection still registered? */
  isConnected(conn: C): boolean;
  /** Bound concurrent work by the render-slot gate. */
  withRenderSlot<T>(fn: () => Promise<T>): Promise<T>;
  /** Is the socket back-pressured right now? */
  backPressured(conn: C): boolean;
  /** Arm the hub's drain-recovery timer for `conn`. */
  armRecover(conn: C): void;
}

/** Publisher bursts within this window collapse into one fan-out per (channel, key). */
const COALESCE_MS = 16;

/** Log reads one replay makes at most while live publishes keep arriving during them. */
const MAX_REPLAY_ROUNDS = 8;

/** The hub's channel operations. */
export interface ChannelHub<C extends ChannelConn> {
  /** Handle a `channel-subscribe` frame. */
  subscribe(
    conn: C,
    msg: {
      subId?: unknown;
      channelId?: unknown;
      key?: unknown;
      since?: unknown;
      resubscribe?: unknown;
    },
  ): Promise<void>;
  /** Handle a `channel-unsubscribe` frame. */
  unsubscribe(conn: C, subId: string): void;
  /** Drop every subscription of a closing connection. */
  drop(conn: C): void;
  /** Deliver a transport event (publish / revoke) to this instance's subscribers. */
  deliver(ev: ChannelEvent): void;
  /** Replay held-back frames once the socket drained (called by the hub's drain recovery). */
  replayPending(conn: C): void;
  /** Clear every subscription index and pending flush (teardown). */
  dispose(): void;
}

/**
 * Build the channel half of a hub.
 *
 * @param deps The hub primitives.
 * @returns The channel operations.
 */
/** Is `text` (when present) one complete JSON value? */
function isJsonText(text: string | undefined): boolean {
  if (text === undefined) return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function createChannelHub<C extends ChannelConn>(deps: ChannelHubDeps<C>): ChannelHub<C> {
  /** (channelId → key → subscribers). */
  const index = new Map<string, Map<string, Set<{ conn: C; subId: string }>>>();
  const pendingEvents = new Map<string, ChannelEvent>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const indexFor = (channelId: string, key: string): Set<{ conn: C; subId: string }> => {
    let byKey = index.get(channelId);
    if (!byKey) index.set(channelId, byKey = new Map());
    let set = byKey.get(key);
    if (!set) byKey.set(key, set = new Set());
    return set;
  };
  const deindex = (sub: ChannelSub, reason: ChannelIdleReason): void => {
    const set = index.get(sub.channelId)?.get(sub.key);
    if (!set) return;
    if (sub.entry) set.delete(sub.entry as { conn: C; subId: string }); // O(1), no scan
    if (set.size === 0) {
      index.get(sub.channelId)!.delete(sub.key);
      keyLifecycle(sub.channelId, sub.key, "onIdle", reason);
    }
  };
  const remove = (conn: C, subId: string, reason: ChannelIdleReason = "unsubscribe"): void => {
    const sub = conn.channelSubs.get(subId);
    if (!sub) return;
    conn.channelSubs.delete(subId);
    deindex(sub, reason);
  };
  const atCap = (conn: C, subId: string): boolean =>
    !conn.channelSubs.has(subId) && conn.channelSubs.size >= deps.limits().maxChannelsPerConnection;

  /**
   * Send one frame to one sub, honoring back-pressure (latest wins) and the auth TTL. A frame
   * with a replay cursor at or before the sub's last one is skipped (a replay and a live push of
   * one publish); one that goes out advances the sub's cursor.
   */
  const sendTo = (
    conn: C,
    subId: string,
    sub: ChannelSub,
    text: string,
    msg: LiveServerMessage,
    cursor?: string,
    grant?: string,
    fromReplay = false,
  ): void => {
    if (grant !== undefined && grant !== sub.grant) return;
    if (cursor && sub.cursor && compareCursors(cursor, sub.cursor) <= 0) return;
    if (deferred(conn, subId, sub, text, cursor, grant, fromReplay)) return;
    // No await between this check and `sendFrame`'s own `bufferedAmount` check, so the two
    // reads see the same buffer — a frame that clears this branch is never shed by `sendFrame`
    // (which drops `channel` frames). `fanOut` re-enters `sendTo` per subscriber, so a send that
    // pushes the buffer over the limit back-pressures the NEXT sub here, not silently downstream.
    deps.sendFrame(conn, text, msg);
    if (cursor) sub.cursor = cursor;
  };

  /**
   * Keep a frame from going out now: left to an in-flight replay, held for a re-authorization,
   * or held for a back-pressured socket. `false` when it may go.
   */
  const deferred = (
    conn: C,
    subId: string,
    sub: ChannelSub,
    text: string,
    cursor?: string,
    grant?: string,
    fromReplay = false,
  ): boolean => {
    if (cursor && !fromReplay) {
      if (sub.replay) {
        // A replay is reading the log: this publish is in it (logged before it was sent), so the
        // replay sends it in order — sent now, it would advance the cursor past entries the read
        // has yet to return, and those would be skipped.
        sub.replay.missed = true;
        return true;
      }
      if (sub.resumeFrom !== undefined) {
        // Earlier logged entries are waiting to be replayed: do not jump the cursor past them.
        if (sub.authExpires <= Date.now()) startReauth(conn, subId, sub);
        return true;
      }
    }
    if (sub.authExpires <= Date.now()) {
      hold(sub, text, cursor, grant);
      startReauth(conn, subId, sub);
      return true;
    }
    if (!deps.backPressured(conn)) return false;
    hold(sub, text, cursor, grant);
    (conn.recoverChannels ??= new Set()).add(subId);
    deps.armRecover(conn);
    return true;
  };

  /**
   * Hold a frame back: an unlogged one as the sub's `pending` (latest wins); a logged one as the
   * cursor to replay the log from (the first held one's predecessor), so none is lost.
   */
  const hold = (sub: ChannelSub, text: string, cursor?: string, grant?: string): void => {
    if (!cursor && getChannel(sub.channelId)?.ordered) {
      // Every frame, in order: dropping one would lose the changes it carried.
      const held = sub.held ??= [];
      held.push(grant === undefined ? { text } : { text, grant });
      if (held.length > ORDERED_HOLD_LIMIT) held.splice(0, held.length - ORDERED_HOLD_LIMIT);
      return;
    }
    if (!cursor) {
      sub.pending = grant === undefined ? { text } : { text, grant };
      return;
    }
    sub.resumeFrom ??= sub.cursor ?? (BigInt(cursor) - 1n).toString();
  };

  /** Send what a sub held back: its unlogged frame, then the log after its resume cursor. */
  const flushHeld = (conn: C, subId: string, sub: ChannelSub): void => {
    const pending = sub.pending;
    const held = sub.held ?? [];
    const from = sub.resumeFrom;
    sub.pending = sub.resumeFrom = sub.held = undefined;
    if (pending && (pending.grant === undefined || pending.grant === sub.grant)) {
      sendTo(
        conn,
        subId,
        sub,
        pending.text,
        { type: "channel", subId, seq: 0, value: null },
        undefined,
        pending.grant,
      );
    }
    // In order; one deferred again is held again, after any held before it.
    for (const frame of held) {
      if (frame.grant !== undefined && frame.grant !== sub.grant) continue;
      sendTo(
        conn,
        subId,
        sub,
        frame.text,
        { type: "channel", subId, seq: 0, value: null },
        undefined,
        frame.grant,
      );
    }
    if (from !== undefined && conn.channelSubs.get(subId) === sub) {
      void replay(conn, subId, sub, from);
    }
  };

  /** A `channel` frame's text (assembled by interpolation; the cursor is digits only). */
  const frameText = (subId: string, seq: number, encoded: string, enc?: 1, cursor?: string) =>
    `{"type":"channel","subId":${JSON.stringify(subId)},"seq":${seq},"value":${encoded}${
      enc ? ',"enc":1' : ""
    }${cursor ? `,"cursor":"${cursor}"` : ""}}`;

  /**
   * Send `sub` its key's logged publishes after `since` — only while it is still this
   * connection's live subscription and still authorized (re-checked when the TTL lapsed).
   * Serialized per subscription so overlapping replay triggers coalesce without dropping frames.
   */
  const replay = (conn: C, subId: string, sub: ChannelSub, since: string): Promise<void> => {
    const history = getChannel(sub.channelId)?.history;
    if (!history) return Promise.resolve();
    if (sub.replay) {
      if (
        sub.replay.queuedFrom === undefined || compareCursors(since, sub.replay.queuedFrom) < 0
      ) {
        sub.replay.queuedFrom = since;
      }
      return sub.replay.promise;
    }
    const state: ReplayState = { promise: Promise.resolve(), missed: false };
    sub.replay = state;
    const run = async (): Promise<void> => {
      if (!(await replayAllowed(conn, subId, sub))) return;
      let from: string | null = since;
      for (let round = 0; from !== null && round < MAX_REPLAY_ROUNDS; round++) {
        state.missed = false;
        const entries = await channelLog()
          .since(sub.channelId, sub.key, from, history.size)
          .catch(() => []);
        if (!sendEntries(conn, subId, sub, entries)) return;
        if (sub.resumeFrom !== undefined) return;
        const queued = state.queuedFrom;
        state.queuedFrom = undefined;
        if (!state.missed && queued === undefined) {
          from = null;
          break;
        }
        const nextFrom: string = sub.cursor ?? from;
        from = queued !== undefined && compareCursors(queued, nextFrom) < 0 ? queued : nextFrom;
      }
      // Sustained traffic exhausted this replay budget: hand off to drain recovery instead of
      // silently losing intermediate logged frames.
      if (from !== null && sub.resumeFrom === undefined && conn.channelSubs.get(subId) === sub) {
        sub.resumeFrom = from;
        (conn.recoverChannels ??= new Set()).add(subId);
        deps.armRecover(conn);
      }
    };
    state.promise = run().finally(() => {
      if (sub.replay === state) sub.replay = undefined;
    });
    return state.promise;
  };

  /** May the replay go on? Still this connection's sub, and allowed (re-checked past the TTL). */
  const replayAllowed = async (conn: C, subId: string, sub: ChannelSub): Promise<boolean> => {
    if (sub.authExpires > Date.now()) return true;
    const { decision, grant } = await deps.withRenderSlot(() => authorizeSub(conn, sub));
    if (conn.channelSubs.get(subId) !== sub) return false;
    if (decision !== "allow") {
      deps.sendError(conn, "denied", "channel access revoked", { subId });
      remove(conn, subId);
      return false;
    }
    admit(sub, grant);
    return true;
  };

  /**
   * Send logged entries in order; `false` once the sub is gone (or an entry is malformed). One
   * logged under another grant than the sub's is skipped, as the live publish would be.
   */
  const sendEntries = (
    conn: C,
    subId: string,
    sub: ChannelSub,
    entries: ChannelLogEntry[],
  ): boolean => {
    for (const e of entries) {
      if (conn.channelSubs.get(subId) !== sub || !isJsonText(e.encoded)) return false;
      if (e.grant !== undefined && e.grant !== sub.grant) {
        if (!sub.cursor || compareCursors(e.cursor, sub.cursor) > 0) sub.cursor = e.cursor;
        continue;
      }
      const text = frameText(subId, 0, e.encoded, e.enc, e.cursor);
      sendTo(
        conn,
        subId,
        sub,
        text,
        { type: "channel", subId, seq: 0, value: null },
        e.cursor,
        e.grant,
        true,
      );
      if (sub.resumeFrom !== undefined) break;
    }
    return true;
  };

  /** Lazy re-authorization on traffic: allow → refresh the TTL and flush; deny → drop. */
  const startReauth = (conn: C, subId: string, sub: ChannelSub): void => {
    if (sub.reauth) return;
    sub.reauth = deps.withRenderSlot(() => authorizeSub(conn, sub))
      .then(({ decision, grant }) => {
        sub.reauth = undefined;
        if (conn.channelSubs.get(subId) !== sub) return;
        if (decision !== "allow") {
          deps.sendError(conn, "denied", "channel access revoked", { subId });
          remove(conn, subId);
          return;
        }
        admit(sub, grant);
        flushHeld(conn, subId, sub);
      })
      .catch(() => {
        sub.reauth = undefined;
        if (conn.channelSubs.get(subId) !== sub) return;
        deps.sendError(conn, "denied", "channel access revoked", { subId });
        remove(conn, subId);
      });
  };

  const ttlMs = (channelId: string): number =>
    (getChannel(channelId)?.authTtlSeconds ?? deps.limits().channelAuthTtlSeconds) * 1000;

  /** Record an allowed (re-)authorization: the TTL from now, and the grant it admitted under. */
  const admit = (sub: ChannelSub, grant: string | undefined): void => {
    sub.authExpires = Date.now() + ttlMs(sub.channelId);
    if (grant === undefined) delete sub.grant;
    else sub.grant = grant;
  };

  const authorizeSub = async (
    conn: C,
    sub: ChannelSub,
    resubscribe = false,
  ): Promise<{ decision: "allow" | "deny" | "no-policy"; grant?: string }> => {
    const ch = getChannel(sub.channelId);
    if (!ch || typeof ch.authorize !== "function") {
      return { decision: ch ? "no-policy" : "deny" };
    }
    try {
      const answer = await deps.withConnContext(
        conn,
        () =>
          ch.authorize!(
            resubscribe ? { ...deps.connContext(conn), resubscribe } : deps.connContext(conn),
            sub.key,
          ),
      );
      const { allow, grant } = admissionOf(answer);
      return allow ? { decision: "allow", grant } : { decision: "deny" };
    } catch {
      return { decision: "deny" };
    }
  };

  const flush = (): void => {
    flushTimer = null;
    const events = [...pendingEvents.values()];
    pendingEvents.clear();
    for (const ev of events) fanOut(ev);
  };

  const fanOut = (ev: ChannelEvent): void => {
    const subs = index.get(ev.channelId)?.get(ev.key);
    if (!subs || subs.size === 0 || channelEventDiscarded(ev)) return;
    // The frame is assembled by interpolation for speed; the transport is trusted by design,
    // but a malformed event (a non-numeric seq, a non-JSON payload) must not corrupt it.
    if (!Number.isFinite(ev.seq) || !isJsonText(ev.encoded)) return;
    const cursor = resumableCursor(ev);
    for (const { conn, subId } of [...subs]) {
      const sub = conn.channelSubs.get(subId);
      if (!sub) continue;
      // Read under a grant this subscription was not admitted under (it was re-authorized under
      // other claims — here or on another instance — or admitted with no grant): not for it. The
      // stamp stays server-side: `frameText` carries none of it. A lapsed admission is still
      // re-checked by the traffic, so a subscriber whose claims changed is matched against what
      // it may read now from the next publish on (this one is not held: it is not theirs).
      if (ev.grant !== undefined && ev.grant !== sub.grant) {
        if (sub.authExpires <= Date.now()) startReauth(conn, subId, sub);
        continue;
      }
      const text = frameText(subId, ev.seq, ev.encoded ?? "null", ev.enc, cursor);
      sendTo(
        conn,
        subId,
        sub,
        text,
        { type: "channel", subId, seq: ev.seq, value: null },
        cursor,
        ev.grant,
      );
    }
  };

  /** Subscribers of the event's key on this instance that a stamped publish is not for. */
  const withheldFrom = (ev: ChannelEvent): number => {
    if (ev.kind !== "publish" || ev.grant === undefined) return 0;
    let n = 0;
    for (const { conn, subId } of index.get(ev.channelId)?.get(ev.key) ?? []) {
      if (conn.channelSubs.get(subId)?.grant !== ev.grant) n++;
    }
    return n;
  };

  const revokeAll = (ev: ChannelEvent): void => {
    const subs = index.get(ev.channelId)?.get(ev.key);
    if (!subs) return;
    for (const { conn, subId } of [...subs]) {
      if (ev.peerId && conn.peerId !== ev.peerId) continue;
      deps.sendError(conn, "denied", "channel access revoked", { subId });
      remove(conn, subId);
    }
  };

  return {
    async subscribe(conn, msg) {
      const shape = subscribeShape(msg);
      if (!shape) return;
      const { subId, channelId, key, since, resubscribe } = shape;
      if (atCap(conn, subId)) {
        return deps.sendError(conn, "limit", "too many subscriptions", { subId });
      }
      // An unknown channel and a key the channel rejects get the SAME refusal: a distinct
      // "malformed key" frame would tell an unauthenticated peer which ids exist.
      const ch = getChannel(channelId);
      if (!ch || !ch.keyOk(key)) return deps.refuse(conn, "deny", "channel", { subId });
      const sub: ChannelSub = { channelId, key, authExpires: 0 };
      const { decision, grant } = await authorizeSub(conn, sub, resubscribe);
      if (decision !== "allow") return deps.refuse(conn, decision, "channel", { subId });
      if (!deps.isConnected(conn)) return;
      if (atCap(conn, subId)) {
        return deps.sendError(conn, "limit", "too many subscriptions", { subId });
      }
      admit(sub, grant);
      // A re-subscribe under the same id replaces the old one — indexed first, so re-subscribing
      // to the same key never takes it through idle (and the channel's per-key state with it).
      const replaced = conn.channelSubs.get(subId);
      conn.channelSubs.set(subId, sub);
      const entry = { conn, subId };
      sub.entry = entry;
      const subscribers = indexFor(channelId, key);
      subscribers.add(entry);
      if (subscribers.size === 1) keyLifecycle(channelId, key, "onActive");
      if (replaced) deindex(replaced, "unsubscribe");
      // Acknowledge the now-live subscription. Unlike a data subscription (whose first `data`
      // frame implies registration), a channel has no initial value, so this is the client's only
      // signal that a subsequent publish will reach it — sent as a control frame, not a per-sub
      // stateful one (no back-pressure queuing or auth-TTL replay).
      const ready: LiveServerMessage = { type: "channel-ready", subId };
      deps.sendFrame(conn, JSON.stringify(ready), ready);
      if (since !== undefined && ch.history) await replay(conn, subId, sub, since);
    },
    unsubscribe: remove,
    drop(conn) {
      for (const subId of [...conn.channelSubs.keys()]) remove(conn, subId, "disconnect");
    },
    dispose() {
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      pendingEvents.clear();
      for (const [channelId, byKey] of index) {
        for (const key of byKey.keys()) keyLifecycle(channelId, key, "onIdle", "disconnect");
      }
      index.clear();
    },
    deliver(ev) {
      if (liveDevtoolsEnabled()) {
        recordChannelPush(ev, index.get(ev.channelId)?.get(ev.key)?.size ?? 0, withheldFrom(ev));
      }
      if (ev.kind === "revoke") return revokeAll(ev);
      // Latest publish wins in the window — except a logged one, and every publish of an
      // `ordered` channel, which are delivered whole, in order.
      const whole = isCursor(ev.cursor)
        ? `\0${ev.cursor}`
        : ev.kind === "publish" && getChannel(ev.channelId)?.ordered
        ? `\0${ev.instance}\0${ev.seq}`
        : "";
      pendingEvents.set(`${ev.channelId}\0${ev.key}${whole}`, ev);
      // The flush serves every subscriber, not the publisher: start its timer outside the
      // publishing request's context.
      if (flushTimer === null) flushTimer = inRootContext(() => setTimeout(flush, COALESCE_MS));
    },
    replayPending(conn) {
      const ids = conn.recoverChannels;
      if (!ids) return;
      conn.recoverChannels = undefined;
      for (const subId of ids) {
        const sub = conn.channelSubs.get(subId);
        // A logged channel resumes from its log: every publish it shed, not just the latest.
        if (sub) flushHeld(conn, subId, sub);
      }
    },
  };
}

/**
 * Tell a channel that a key gained its first (`onActive`) or lost its last (`onIdle`) local
 * subscriber. The hook serves the channel, not whichever connection's frame triggered it, so it
 * runs in the root context; a throw is logged, never propagated into the hub.
 */
function keyLifecycle(
  channelId: string,
  key: string,
  hook: "onActive" | "onIdle",
  reason: ChannelIdleReason = "unsubscribe",
): void {
  const fn = getChannel(channelId)?.[hook];
  if (typeof fn !== "function") return;
  try {
    inRootContext(() => fn(key, reason));
  } catch (err) {
    console.error(`denext channels: ${hook} on ${channelId} threw`, err);
  }
}

/**
 * An event's replay cursor, when a subscriber can resume from it: one issued by this instance's
 * log, or by a log every instance shares. Another instance's, under a log that is not shared,
 * would make this instance's own (lower) cursors look already seen.
 */
function resumableCursor(ev: ChannelEvent): string | undefined {
  if (!isCursor(ev.cursor)) return undefined;
  return ev.instance === channelInstanceId() || channelLogShared() ? ev.cursor : undefined;
}

/**
 * The `channel-subscribe` frame's fields, bounded; `null` when malformed (silently dropped). A
 * `since` that is not a cursor is ignored (no replay).
 */
function subscribeShape(
  msg: {
    subId?: unknown;
    channelId?: unknown;
    key?: unknown;
    since?: unknown;
    resubscribe?: unknown;
  },
): { subId: string; channelId: string; key: string; since?: string; resubscribe: boolean } | null {
  const { subId, channelId, key } = msg;
  if (typeof subId !== "string" || subId.length === 0 || subId.length > 64) return null;
  if (typeof channelId !== "string" || channelId.length === 0 || channelId.length > 128) {
    return null;
  }
  if (typeof key !== "string" || key.length === 0 || key.length > 128) return null;
  const resubscribe = msg.resubscribe === true;
  return isCursor(msg.since)
    ? { subId, channelId, key, since: msg.since, resubscribe }
    : { subId, channelId, key, resubscribe };
}
