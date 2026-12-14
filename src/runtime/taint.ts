// React `taint*` (experimental): mark values that must never cross the server→client
// (RSC/Flight) boundary. `taintObjectReference` blocks a specific object reference;
// `taintUniqueValue` blocks a specific secret string/bigint. Enforcement lives in the
// Flight serializer (`src/jsx/render-to-html-flight.ts`), which calls
// {@linkcode taintMessageFor} before serializing any value and throws when it is tainted, and
// in the wires that carry a server function's return value (a Server Action's result, a Live
// data frame), which walk the value with {@linkcode assertUntainted} first.
//
// This is defense-in-depth — a guardrail against *accidentally* passing a secret to a
// client component — not a substitute for not handing secrets to the client in the first
// place (React documents the same). When nothing is tainted, the check is two empty-map
// lookups per serialized value.

import { processShared } from "./process-shared.ts";

const DEFAULT_MESSAGE =
  "A tainted value was about to be sent to the client. Do not pass it across the " +
  "server/client boundary.";

/** Object references that must not be serialized to the client. Weak → auto-released. */
const taintedObjects = /* @__PURE__ */ processShared(
  "taintedObjects",
  () => new WeakMap<object, string>(),
);
/** Unique secret values (string/bigint) with refcount per registered lifetime object. */
const taintedValues = /* @__PURE__ */ processShared(
  "taintedValues",
  () => new Map<string | bigint, { message: string; count: number }>(),
);
/** Whether any object was ever tainted (a WeakMap has no size to ask). */
const taintState = /* @__PURE__ */ processShared("taintState", () => ({ objects: false }));
/** Release one lifetime reference when its `lifetime` object is garbage-collected. */
const lifetimeRegistry = /* @__PURE__ */ processShared(
  "taintLifetimeRegistry",
  () =>
    new FinalizationRegistry<string | bigint>((value) => {
      const entry = taintedValues.get(value);
      if (!entry) return;
      if (--entry.count <= 0) taintedValues.delete(value);
    }),
);

/**
 * `experimental_taintObjectReference(message, object)` — block a specific object reference
 * from being serialized to a client component. The taint is tied to the reference (a
 * structurally-identical copy is a different reference and is not blocked).
 */
export function experimental_taintObjectReference(
  message: string | undefined,
  object: object,
): void {
  if (object === null || (typeof object !== "object" && typeof object !== "function")) {
    throw new TypeError(
      "taintObjectReference: expected an object reference (use taintUniqueValue for a " +
        "string/bigint).",
    );
  }
  taintedObjects.set(object, message || DEFAULT_MESSAGE);
  taintState.objects = true;
}

/**
 * `experimental_taintUniqueValue(message, lifetime, value)` — block a specific secret
 * **value** (a string or bigint, e.g. an API key or session token) from being serialized
 * to a client component. The taint lives as long as ANY registered `lifetime` is reachable
 * (refcounted across multiple lifetimes), matching React's contract.
 */
export function experimental_taintUniqueValue(
  message: string | undefined,
  lifetime: object,
  value: string | bigint,
): void {
  if (lifetime === null || (typeof lifetime !== "object" && typeof lifetime !== "function")) {
    throw new TypeError("taintUniqueValue: `lifetime` must be an object.");
  }
  if (typeof value !== "string" && typeof value !== "bigint") {
    // React also accepts a TypedArray; for those taint the reference instead.
    throw new TypeError(
      "taintUniqueValue: `value` must be a string or bigint (use taintObjectReference " +
        "for an object or a typed array).",
    );
  }
  const existing = taintedValues.get(value);
  if (existing) {
    existing.count++;
    if (message) existing.message = message;
  } else {
    taintedValues.set(value, { message: message || DEFAULT_MESSAGE, count: 1 });
  }
  lifetimeRegistry.register(lifetime, value);
}

/**
 * The taint message for `value` if it is tainted, else `undefined`. Called by the Flight
 * serializer before a value crosses to the client; a defined result means "refuse to send
 * this — throw the message". Two empty-map lookups when nothing is tainted.
 */
export function taintMessageFor(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const t = typeof value;
  if (t === "object" || t === "function") return taintedObjects.get(value as object);
  if (t === "string" || t === "bigint") return taintedValues.get(value as string | bigint)?.message;
  return undefined;
}

/** Throw if a single scalar/object value itself is tainted (fast check for text/keys/URLs). */
export function assertNotTaintedValue(value: unknown): void {
  const message = taintMessageFor(value);
  if (message !== undefined) throw new Error(message);
}

/** Deeper than the wire codec encodes (64): a value this deep fails to encode anyway. */
const MAX_TAINT_DEPTH = 64;

/**
 * Throw when `value`, or anything it holds (array items, object keys & fields, URL href,
 * Map entries, Set members), is tainted: the check for a server function's return value
 * or live-view props before it is encoded for the client, where React's Flight would refuse it.
 * Returns at once when nothing was ever tainted. Each object is walked once, so a shared or
 * cyclic graph costs its size, not its paths.
 *
 * @param value The value about to be sent to the client.
 * @throws Error with the taint's message.
 */
export function assertUntainted(value: unknown): void {
  if (!taintState.objects && taintedValues.size === 0) return;
  assertUntaintedAt(value, 0, new WeakSet());
}

// An object met again is skipped: its first walk checked it. When that walk stopped at the depth
// cap, the value is deeper than the wire codec encodes along that path, so it fails to encode.
function assertUntaintedAt(value: unknown, depth: number, seen: WeakSet<object>): void {
  assertNotTaintedValue(value);
  if (value === null || typeof value !== "object" || depth > MAX_TAINT_DEPTH) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (value instanceof URL) {
    assertNotTaintedValue(value.href);
    return;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      assertUntaintedAt(k, depth + 1, seen);
      assertUntaintedAt(v, depth + 1, seen);
    }
    return;
  }
  if (Array.isArray(value) || value instanceof Set) {
    for (const v of value) assertUntaintedAt(v, depth + 1, seen);
    return;
  }
  for (const k of Object.keys(value)) {
    assertNotTaintedValue(k);
    assertUntaintedAt((value as Record<string, unknown>)[k], depth + 1, seen);
  }
}
