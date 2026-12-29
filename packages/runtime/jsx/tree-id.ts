/**
 * Path-based `useId` — the shared id scheme for every renderer and the client.
 *
 * A component's id is derived from its position in the component tree (its chain
 * of slot indices from the render root), not from a global per-pass counter, so
 * `useId()` matches across server rendering, client hydration, streamed PPR holes,
 * and independently hydrated islands.
 *
 * @module
 */

/**
 * A component's id scope: its position in the component tree plus the per-render
 * counters that assign child slots and local `useId` indices. One is created per
 * component render (via {@link enterScope}); host/fragment/Suspense/error-boundary
 * levels are id-transparent and reuse their enclosing component's scope.
 */
export interface IdScope {
  /** The enclosing component scope, or `null` at a render root. */
  readonly parent: IdScope | null;
  /** This component's slot index among the components entered in `parent`. */
  readonly slot: number;
  /** Child components entered in this scope so far — assigns their slots. */
  count: number;
  /** `useId()` calls in THIS component so far — assigns their local index. */
  local: number;
  /** Lazily built + cached path prefix string. */
  prefix?: string;
}

/** A mutable holder for the id scope currently rendering (read by `useId`). */
export interface IdHolder {
  /** The active id scope. */
  scope: IdScope;
}

/**
 * The root scope of a render pass. Pass a non-empty `prefix` to seed an
 * independently-hydrated subtree (an island) with its full tree path, so its ids
 * match the same subtree rendered in place on the server.
 */
export function rootScope(prefix = ""): IdScope {
  return { parent: null, slot: -1, count: 0, local: 0, prefix };
}

/**
 * Enter a child component of `parent`, consuming the parent's next slot. Call
 * exactly once per component, in depth-first render order, on both the server and
 * the client — the shared order is what keeps slots aligned.
 */
export function enterScope(parent: IdScope): IdScope {
  return { parent, slot: parent.count++, count: 0, local: 0 };
}

/** This scope's path prefix (built once, then cached): `parentPrefix "-" slot`. */
export function scopePrefix(scope: IdScope): string {
  if (scope.prefix !== undefined) return scope.prefix;
  const parentPrefix = scopePrefix(scope.parent!);
  return (scope.prefix = parentPrefix === ""
    ? String(scope.slot)
    : parentPrefix + "-" + scope.slot);
}

/**
 * The next `useId()` value for a component currently rendering in `scope`:
 * `_d{prefix}_{local}_`. Selector-safe by construction, unless a user-supplied
 * `identifierPrefix` introduces characters that aren't — the same caveat React has.
 */
export function nextId(scope: IdScope): string {
  return `_d${scopePrefix(scope)}_${scope.local++}_`;
}

/** The shape {@link nextId} produces; group 1 is the prefix, group 2 the local index. */
const ID_SHAPE = /^_d(.*)_(\d+)_$/;

/**
 * Recover the tree-path prefix from a {@link nextId} value (`_d{prefix}_{local}_`).
 * A component's first `useId()` therefore yields its own scope prefix — the stable,
 * server/client-agreed identity a Live boundary uses to address itself, without a
 * dedicated dispatcher primitive.
 *
 * @param id A value produced by {@link nextId} / `useId()`.
 * @returns The embedded scope prefix (e.g. `"0-2-1"`), or `""` if unparseable.
 */
export function prefixFromId(id: string): string {
  return ID_SHAPE.exec(id)?.[1] ?? "";
}

/**
 * Internal prop carrying a Flight client island's tree-path prefix. An island
 * hydrates on its own, so it can't derive its position from an enclosing tree;
 * the server tags it with this prefix and the client roots the island's id scope
 * there, so its `useId` values match the same subtree rendered in place.
 */
export const ID_PATH_PROP: string = "__dnxIdPath";
