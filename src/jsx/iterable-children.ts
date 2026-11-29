// A non-array iterable child — a `Set`, a generator, `Map.values()`, any object with
// `Symbol.iterator` — renders as the array of its items, as React renders it, its items keyed as
// an array's (its own key scope). Shared by the server renderers (string, streaming, Flight and the
// dual render); the client reconciler's on-demand copy is src/client/child-unwrap.ts, which may
// import nothing the startup graph reaches.

/**
 * The items of the single-use iterators read so far (a generator, `Map.values()`: an iterator that
 * is its own iterable), so a second walk over the same child sees the same items instead of an
 * exhausted iterator — an island's children are walked once for its HTML and again for its
 * Flight. A collection that can be iterated
 * again (a `Set`, a `Map`, a custom iterable) is read afresh on every walk, so a change to it shows.
 * Held weakly: an iterator nothing references any more is collected with its items.
 */
const consumed = new WeakMap<object, unknown[]>();

/**
 * The items of a non-array iterable child, or `null` for anything else: an array (the callers
 * handle those themselves), a string, an element, a hole or a primitive.
 *
 * @param child A child as JSX passed it.
 * @returns The iterable's items in order, or `null`.
 */
export function iterableChildren(child: unknown): unknown[] | null {
  if (child === null || typeof child !== "object" || Array.isArray(child)) return null;
  // An element is never iterated: checking its `type` first keeps the common case to one read.
  if ((child as { type?: unknown }).type !== undefined) return null;
  const iterate = (child as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (typeof iterate !== "function") return null;
  const seen = consumed.get(child);
  if (seen) return seen;
  const iterator = iterate.call(child) as Iterator<unknown>;
  const items: unknown[] = [];
  for (let step = iterator.next(); !step.done; step = iterator.next()) items.push(step.value);
  if (iterator === child) consumed.set(child, items);
  return items;
}
