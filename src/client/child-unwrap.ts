// The client's runtime for React 19's iterable and promise children, loaded on first use: the
// first such child a render reaches suspends it (its nearest Suspense boundary, or the root, which
// keeps what is on screen) on this on-demand `child-unwrap-*` chunk, and the retry renders it
// through the seam in vnode-utils.ts. An app that never renders one ships none of this. It imports
// no module at all (`use` is handed in): a module the startup graph also reaches — even the
// servers' iterable-children.ts, which the client reaches through render-to-string.ts — would be
// split into a shared chunk every page loads.

/**
 * The items of the single-use iterators read so far (a generator, `Map.values()`: an iterator that
 * is its own iterable), so a later walk over the same child — a memoized element reconciled again
 * — sees the same items instead of an exhausted iterator. A `Set`, a `Map` or a custom iterable is
 * read afresh on every walk, so a change to it shows. Held weakly.
 */
const consumed = new WeakMap<object, unknown[]>();

/**
 * The unwrap the seam calls for an object child that is neither an element nor an array: a
 * promise's value, read as `use(promise)` reads it (thrown while pending, so the render suspends;
 * the same promise across renders, as with `use`) and unwrapped again when it is itself a promise
 * or an iterable, a non-array iterable's items, or the object itself (not a child: the caller
 * refuses it).
 *
 * @param use `use()`, from the shared runtime.
 * @returns The unwrap.
 */
export function childUnwrap(
  use: (thenable: PromiseLike<unknown>) => unknown,
): (child: object) => unknown {
  const unwrap = (child: object): unknown => {
    if (typeof (child as { then?: unknown }).then === "function") {
      const value = use(child as PromiseLike<unknown>);
      const exotic = value !== null && typeof value === "object" && !Array.isArray(value) &&
        (value as { type?: unknown }).type === undefined;
      return exotic ? unwrap(value as object) : value;
    }
    const iterate = (child as { [Symbol.iterator]?: () => Iterator<unknown> })[Symbol.iterator];
    if (typeof iterate !== "function") return child;
    let items = consumed.get(child);
    if (!items) {
      const iterator = iterate.call(child);
      items = Array.from({ [Symbol.iterator]: () => iterator });
      if (iterator === child) consumed.set(child, items);
    }
    return items;
  };
  return unwrap;
}
