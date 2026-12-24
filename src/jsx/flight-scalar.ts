// Shared scalar (leaf) serialization for denext's Flight serializers.
//
// The streaming Flight, HTML-flight, and PPR renderers each serialize props into a
// FlightValue tree. Their per-node structure differs (host nodes, client references,
// `$`-key escaping, PPR provider scopes), but the LEAF cascade — primitives, a
// server-action / qrl reference, a dropped function, a Date / bigint / URL / non-finite
// number, and a thenable (a Remix `defer()` field / promise passed as data) — is identical
// across all three. This module owns that cascade so a fix for a leaf case (e.g. resolving
// a deferred promise) lands in ONE place and can't drift between the serializers. The tag
// vocabulary is the wire codec's (`src/runtime/wire-codec.ts`); the client decodes both
// with the same `decodeTagged` switch.

import { isServerAction } from "../runtime/server-action.ts";
import { assertNotTaintedValue, taintMessageFor } from "../runtime/taint.ts";
import { isAsyncProps } from "../runtime/async-props.ts";
import { isQrl } from "../runtime/qrl.ts";
import { isChannel } from "../runtime/channel-brand.ts";
import { isThenable } from "../runtime/suspense.ts";
import { toClientError } from "../runtime/error-boundary.ts";
import type { FlightValue } from "./render-to-flight.ts";

/**
 * The outcome of serializing a leaf value. `compound` hands an array / VNode / plain
 * object back to the caller (whose structure is serializer-specific); `thenable` asks
 * the caller to resolve the promise and re-serialize the result.
 */
export type ScalarResult =
  | { kind: "value"; value: FlightValue }
  | { kind: "skip" }
  | { kind: "thenable"; promise: PromiseLike<unknown> }
  | { kind: "compound" };

const SKIP_RESULT: ScalarResult = { kind: "skip" };
const COMPOUND_RESULT: ScalarResult = { kind: "compound" };

/** Sentinel returned by {@linkcode serializeScalarFast} when a leaf value is dropped. */
export const SCALAR_SKIP: unique symbol = /* @__PURE__ */ Symbol("scalar.skip");

/** Sentinel returned by {@linkcode serializeScalarFast} when a value is compound (array/object/VNode). */
export const SCALAR_COMPOUND: unique symbol = /* @__PURE__ */ Symbol("scalar.compound");

/** Box returned by {@linkcode serializeScalarFast} only for deferred thenable prop values. */
export class ScalarThenable {
  constructor(readonly promise: PromiseLike<unknown>) {}
}

/** Allocation-free return of {@linkcode serializeScalarFast}: the raw `FlightValue` or a sentinel. */
export type FastScalarResult =
  | FlightValue
  | typeof SCALAR_SKIP
  | typeof SCALAR_COMPOUND
  | ScalarThenable;

/**
 * Allocation-free fast path for leaf-value Flight serialization: returns a raw `FlightValue`
 * directly for scalars/refs, {@linkcode SCALAR_SKIP} for dropped values,
 * {@linkcode SCALAR_COMPOUND} for compound values, or a {@linkcode ScalarThenable} for deferred
 * promises.
 */
export function serializeScalarFast(value: unknown): FastScalarResult {
  // `taintObjectReference` / `taintUniqueValue`: a tainted value must never cross to the
  // client, whichever serializer (streaming Flight, HTML-flight, PPR) is encoding it. Two
  // empty-map lookups when nothing is tainted.
  const tainted = taintMessageFor(value);
  if (tainted !== undefined) throw new Error(tainted);
  if (value === undefined) return SCALAR_SKIP;
  if (value === null) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value as FlightValue;
  if (t === "number") return serializeNumber(value as number);
  if (t === "bigint") return { $: "n", v: (value as bigint).toString() };
  const ref = serializeRefFast(value);
  if (ref !== undefined) return ref;
  if (t === "function") return SCALAR_SKIP;
  if (value instanceof Date) return { $: "D", v: value.toISOString() };
  if (value instanceof URL) {
    assertNotTaintedValue(value.href);
    return { $: "U", v: value.href };
  }
  // A thenable (a Remix `defer()` field / promise data): the caller resolves it and
  // re-serializes the result, so deferred data crosses the boundary as its value.
  // `params`/`searchParams` are awaitable-to-themselves (Next 15 shape); they are DATA, not
  // deferred values — resolving them as a thenable would recurse forever.
  if (isAsyncProps(value)) return SCALAR_COMPOUND;
  if (isThenable(value)) return new ScalarThenable(value);
  return SCALAR_COMPOUND;
}

/**
 * Serialize the leaf-value cases every Flight serializer shares. Returns `skip`
 * (`undefined` or a function — dropped), a serialized `value` (null, a primitive, a
 * server-action / qrl reference, a Date, a bigint, a URL, or a non-finite number), a
 * `thenable` the caller must resolve and re-serialize (a Remix `defer()` field / promise
 * data), or `compound` — an array, Map, Set, VNode, or plain object the caller serializes
 * itself.
 */
export function serializeScalar(value: unknown): ScalarResult {
  const r = serializeScalarFast(value);
  if (r === SCALAR_SKIP) return SKIP_RESULT;
  if (r === SCALAR_COMPOUND) return COMPOUND_RESULT;
  if (r instanceof ScalarThenable) return { kind: "thenable", promise: r.promise };
  return { kind: "value", value: r };
}

/**
 * The cross-boundary references: a server action (`a`), a qrl (`e`), a channel (`ch`) — each
 * crosses as its stable id. `undefined` for anything else.
 */
function serializeRefFast(value: unknown): FlightValue | undefined {
  if (isServerAction(value)) return { $: "a", i: value.denextActionId };
  // Only the id crosses: a Flight-serialized qrl is captureless by contract (its captures,
  // if any, travel via hydrate-and-replay, not the wire), so the client resolves it by id
  // and dispatches it scopeless — see `handlerMark` in render-to-string.ts.
  if (isQrl(value)) return { $: "e", i: value.denextQrlId };
  if (!isChannel(value)) return undefined;
  if (!value.denextChannelId) {
    throw new Error(
      'denext: a channel passed to a client component must be exported from a "use server" ' +
        "module (or created with an explicit `id`) so the client can subscribe to it",
    );
  }
  return { $: "ch", i: value.denextChannelId };
}

// ---- Dropped function props (dev warning) ---------------------------------------------------

/** `<owner>.<prop>` pairs already warned about, so a re-render doesn't repeat the warning. */
const warnedDroppedFns = new Set<string>();

/**
 * A callable that cannot cross the server→client boundary: any function that is not a
 * server action or a qrl (those cross as references — see {@link serializeRefFast}).
 */
function isDroppedFunction(value: unknown): boolean {
  return typeof value === "function" && serializeRefFast(value) === undefined;
}

/**
 * Dev-only warning, once per (owner, prop): a Server Component passed a plain function — an
 * `onClick`, a render callback — to a client component or a host element of a Flight tree.
 * Functions are not serializable, so the prop is dropped and the handler never runs: Next's
 * "Event handlers cannot be passed to Client Component props", which denext used to turn
 * into a button that does nothing. A server action / qrl / channel crosses as a reference
 * and never warns; `children`/`key`/`ref` are structural and never serialize as props. The
 * warning goes through the console like every SSR dev warning, which the dev server
 * captures into the black box (`denext_dev_logs`) and prints to the terminal.
 *
 * @param owner The receiving component's display name or host tag, as `<Name>`.
 * @param props The props as the Server Component authored them.
 */
export function warnDroppedFunctionProps(owner: string, props: Record<string, unknown>): void {
  if ((globalThis as { __denextDev?: boolean }).__denextDev !== true) return;
  for (const [name, value] of Object.entries(props)) {
    if (name === "children" || name === "key" || name === "ref") continue;
    if (!isDroppedFunction(value)) continue;
    const key = `${owner}.${name}`;
    if (warnedDroppedFns.has(key)) continue;
    // Bound the set so per-request-varying owners can't leak; it may then re-warn.
    if (warnedDroppedFns.size >= 256) warnedDroppedFns.clear();
    warnedDroppedFns.add(key);
    console.warn(
      `denext: ${owner} received a function as its "${name}" prop from a Server Component. ` +
        `Functions cannot cross to the client, so the prop was dropped and the handler will ` +
        `never run. Pass a Server Action ("use server") instead, or move the handler into a ` +
        `"use client" component. (dev-only warning)`,
    );
  }
}

/** A finite number is itself; NaN / ±Infinity / -0 (which JSON turns into null / 0) are tagged. */
function serializeNumber(n: number): FlightValue {
  if (Number.isFinite(n) && !Object.is(n, -0)) return n;
  return { $: "N", v: Object.is(n, -0) ? "-0" : String(n) };
}

/**
 * The marker a REJECTED `defer()` value serializes to. It is plain data (no `$` discriminant,
 * so the client Flight parser passes it through untouched) with a distinctive key; a migrated
 * Remix `<Await>` recognizes it and renders `errorElement` (with the error via `useAsyncError`)
 * rather than its children with `null`. The message is the one an error boundary would get
 * ({@linkcode toClientError}): the real one in development, and in production a generic one
 * with a `digest` that matches the server log, so a rejection's text (a connection string, a
 * query, a file path) never reaches the browser. Shared by every Flight serializer so the
 * behavior is identical on the streaming and buffered paths.
 */
export function deferErrorMarker(
  err: unknown,
): { __dnxAwaitError: true; message: string; digest?: string } {
  const client = toClientError(err);
  return client.digest === undefined
    ? { __dnxAwaitError: true, message: client.message }
    : { __dnxAwaitError: true, message: client.message, digest: client.digest };
}

/**
 * Resolve a `defer()` thenable and serialize its value through the caller's `serialize`
 * (each Flight serializer's own recursive step). A rejection serializes to the error marker
 * so `<Await>` renders its `errorElement`. Shared so the streaming and buffered paths behave
 * identically. `T` is the serializer's value type (a `FlightValue`, or one plus a SKIP sentinel).
 */
export async function serializeThenable<T>(
  promise: PromiseLike<unknown>,
  serialize: (value: unknown) => T | Promise<T>,
): Promise<T> {
  try {
    return await serialize(await promise);
  } catch (err) {
    return await serialize(deferErrorMarker(err));
  }
}
