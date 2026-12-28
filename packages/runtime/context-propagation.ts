/**
 * Context provider scope & consumer propagation — marker-driven runtime carried by
 * `createContext()`'s provider VNodes (`PROVIDER` marker's `apply`). Zero runtime imports
 * from reconciler startup files (types only), so apps that never call `createContext()`
 * drop both `ContextScope` and consumer propagation (~1.3 KB raw), and a lazy chunk calling
 * `createContext()` never splits the startup chunk.
 *
 * @module
 */

import type { RuntimeContextFiber, RuntimeContextMap } from "./fiber-types.ts";

export type { RuntimeContextFiber, RuntimeContextMap } from "./fiber-types.ts";

/** Global symbol matching `context.ts`'s `PROVIDER` (no runtime import cycle). */
const PROVIDER: symbol = /* @__PURE__ */ Symbol.for("denext.provider");

/**
 * The contexts visible below a provider: its parent's, with context `id` set to `value`.
 * A link in a chain rather than a copy of the parent's map — a provider that mounts or
 * changes value costs one small object however many contexts sit above it. A lookup asks
 * each provider up the chain until one supplies the id (so a nested provider of the same
 * context shadows the outer one, as `Map#set` on a copy did).
 */
export class ContextScope implements RuntimeContextMap {
  /** Create a linked context scope shadowing `id` with `value` over `parent`. */
  constructor(
    /** The contexts visible above this provider. */
    readonly parent: RuntimeContextMap,
    /** The context this provider supplies. */
    readonly id: symbol,
    /** The value it supplies. */
    readonly value: unknown,
  ) {}

  /** Whether `id` is provided by this scope or any ancestor scope. */
  has(id: symbol): boolean {
    return this.id === id || this.parent.has(id);
  }

  /** Value provided for `id` by the nearest enclosing scope, or `undefined`. */
  get(id: symbol): unknown {
    return this.id === id ? this.value : this.parent.get(id);
  }
}

/** Whether `fiber` (a provider fragment) re-provides `contextId`, shadowing it below. */
function reprovidesContext(fiber: RuntimeContextFiber, contextId: symbol): boolean {
  const info = (fiber.vnode.props as Record<string, unknown> | null)
    ?.[PROVIDER as unknown as string] as { id: symbol } | undefined;
  return info !== undefined && info.id === contextId;
}

/** Whether `node` is a component that read `contextId` during its last render. */
function readsContext(node: RuntimeContextFiber, contextId: symbol): boolean {
  return node.tag === "component" && node.readContexts !== undefined &&
    node.readContexts.has(contextId);
}

/**
 * Mark a consumer for re-render on `lane` and thread `childLanes` from it up to (and
 * including) the provider, so bailing ancestors still descend to reach it. Both buffers
 * are marked so the update survives whichever one the next render starts from.
 */
function markConsumer(
  node: RuntimeContextFiber,
  provider: RuntimeContextFiber,
  lane: number,
): void {
  node.lanes |= lane;
  if (node.alternate) node.alternate.lanes |= lane;
  while (node !== provider) {
    node = node.return!;
    node.childLanes |= lane;
    if (node.alternate) node.alternate.childLanes |= lane;
  }
}

/** The nearest of `node` and its ancestors that has a sibling, or the provider. */
function climb(
  node: RuntimeContextFiber,
  provider: RuntimeContextFiber,
): RuntimeContextFiber {
  while (node !== provider && node.sibling === null) node = node.return!;
  return node;
}

/**
 * Depth-first walk of the provider's subtree, marking every consumer of `contextId`. Each
 * step re-points the fiber it moves to at the fiber it came from (`return`), as React's walk
 * does: a child shared from the other buffer (a bailed parent re-links nothing) still points
 * at that buffer's parent, and following such a pointer climbed past the provider — the walk
 * then marked consumers outside its subtree. A nested provider of the same context shadows
 * the value below it.
 */
function propagateContextChange(
  provider: RuntimeContextFiber,
  contextId: symbol,
  lane: number,
): void {
  for (let node = provider, next = provider.child;;) {
    if (next === null) {
      if ((next = climb(node, provider)) === provider) return;
      node = next.return!;
      next = next.sibling!;
    }
    next.return = node;
    node = next;
    next = node.child;
    if (readsContext(node, contextId)) markConsumer(node, provider, lane);
    else if (node.tag === "fragment" && reprovidesContext(node, contextId)) next = null;
  }
}

/**
 * Derive the child context map for a provider fragment fiber — reusing the previous map
 * reference when neither the parent map nor the provided value changed — and propagate
 * changes to descendant consumers when an existing provider's value changed.
 *
 * @param wip The provider fragment fiber.
 * @param id The context's unique symbol id.
 * @param value The provided value.
 * @param lane The active render lanes.
 * @returns The context map visible to `wip`'s children.
 */
export function applyContextProvider(
  wip: RuntimeContextFiber,
  id: symbol,
  value: unknown,
  lane: number,
): RuntimeContextMap {
  const parent = wip.inherited;
  const memo = wip.ext;
  const prevValue = memo?.provValue;
  let exposed: RuntimeContextMap;
  if (
    memo !== undefined && memo.provParent === parent && Object.is(prevValue, value) &&
    wip.contexts.get(id) === value
  ) {
    exposed = wip.contexts;
  } else {
    exposed = new ContextScope(parent, id, value);
    const x = wip.ext ??= {} as NonNullable<RuntimeContextFiber["ext"]>;
    x.provParent = parent;
    x.provValue = value;
  }
  if (wip.alternate !== null && !Object.is(prevValue, value)) {
    propagateContextChange(wip, id, lane);
  }
  return exposed;
}
