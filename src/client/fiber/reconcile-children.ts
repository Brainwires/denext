// Child reconciliation: keyed and unkeyed diffing of a fiber's new vnodes against
// its committed children, and cloning a bailed fiber's children.

import { createFiberFromVNode, devHydrationActive } from "./fiber-utils.ts";
import type { VNode, VNodeChildren } from "../../jsx/types.ts";
import {
  childScopes,
  childSlots,
  familyMatchActive,
  normalizeChildrenScoped,
  sameType,
} from "../vnode-utils.ts";
import {
  ChildDeletion,
  ChildrenChanged,
  type ContextMap,
  createWorkInProgress,
  type Fiber,
  fiberExt,
  Placement,
  StrictBit,
  UnderProfilerBit,
} from "./fiber.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/** The inherited bits a child takes from its parent at every reconcile. */
const INHERITED_BITS = StrictBit | UnderProfilerBit;

/**
 * Dev Fast Refresh fallback for the unkeyed matcher: each queue stores its head cursor in `q[0]`
 * (indices follow from `q[1..]`) for O(1) pops with no wrapper object.
 */
function takeUnkeyedFamilyMatch(
  unkeyedByType: Map<unknown, number[]>,
  old: readonly Fiber[],
  used: Uint8Array,
  nv: VNode,
): number {
  for (const q of unkeyedByType.values()) {
    while (q[0] < q.length && used[q[q[0]]]) q[0]++;
    if (q[0] < q.length && sameType(old[q[q[0]]].vnode, nv)) return q[q[0]++];
  }
  return -1;
}

/**
 * The remaining committed children of a fiber, indexed for matching against the new vnodes
 * (by position in the remaining list). Maps are allocated lazily so all-keyed lists never
 * allocate `slots` or `unkeyed` maps (and all-unkeyed lists never allocate `keyed`).
 */
interface OldChildIndex {
  keyed: Map<unknown, number> | null;
  slots: Map<string | number | undefined, number> | null;
  unkeyed: Map<string | undefined, Map<unknown, number[]>> | null;
}

/**
 * The keyed-map entry for `key` in `scope`: the key itself for a direct child (no allocation
 * on the common path), else a string no direct key can collide with in practice.
 */
function scopedKey(key: unknown, scope: string | undefined): unknown {
  return scope === undefined ? key : `\u0000${scope}\u0000${String(key)}`;
}

function indexOldChildren(old: readonly Fiber[], end: number): OldChildIndex {
  let keyed: Map<unknown, number> | null = null;
  let slots: Map<string | number | undefined, number> | null = null;
  let unkeyed: Map<string | undefined, Map<unknown, number[]>> | null = null;
  for (let i = 0; i < end; i++) {
    const c = old[i];
    if (c.vnode.key != null) {
      (keyed ??= new Map()).set(scopedKey(c.vnode.key, c.keyScope as string | undefined), i);
    } else {
      (slots ??= new Map()).set(c.keyScope, i);
      const scope = scopeOfSlot(c.keyScope);
      unkeyed ??= new Map();
      let byType = unkeyed.get(scope);
      if (byType === undefined) unkeyed.set(scope, byType = new Map());
      let q = byType.get(c.vnode.type);
      if (q === undefined) byType.set(c.vnode.type, q = [1]);
      q.push(i);
    }
  }
  return { keyed, slots, unkeyed };
}

/**
 * An unkeyed child's slot — React's implicit key: its position in its own array (holes
 * counted), prefixed by that array's key scope when it is a nested one. Stored as the fiber's
 * `keyScope` (an unkeyed child needs no key scope of its own).
 */
function slotOf(scope: string | undefined, position: number): string | number {
  return scope === undefined ? position : `${scope}/${position}`;
}

/** The key scope a slot ({@linkcode slotOf}) belongs to. */
function scopeOfSlot(slot: string | number | undefined): string | undefined {
  return typeof slot === "string" ? slot.slice(0, slot.lastIndexOf("/")) : undefined;
}

/**
 * Dev only: React's duplicate-key warning. Two siblings with one key cannot both keep their
 * identity — the second never matches the first's old fiber and remounts on every render.
 * Installed by the dev entries ({@linkcode installDuplicateKeyWarning}, via `installDevtools`);
 * a production bundle never references the checker, so the check and its message are
 * tree-shaken out and the reconciler pays one `?.` per reconcile.
 */
let checkKeys:
  | ((children: readonly VNode[], scopes: (string | undefined)[] | null) => void)
  | null = null;

function warnDuplicateKeys(
  children: readonly VNode[],
  scopes: (string | undefined)[] | null,
): void {
  if (children.length < 2 || !devHydrationActive()) return;
  const seen = new Set<unknown>();
  for (let i = 0; i < children.length; i++) {
    const { key } = children[i];
    if (key == null) continue;
    // Keys are unique per array: the same key in two sibling arrays is valid.
    const scoped = scopedKey(key, scopes?.[i]);
    if (!seen.has(scoped)) {
      seen.add(scoped);
      continue;
    }
    console.error(
      `denext: Encountered two children with the same key, \`${String(key)}\`. Keys ` +
        "should be unique so that components maintain their identity across updates; " +
        "non-unique keys may cause children to be duplicated, omitted or remounted.",
    );
  }
}

/**
 * Install (`true`) or remove (`false`) the dev-only duplicate-key warning. Called from the
 * dev path only (`installDevtools`), so production bundles never contain the check.
 */
export function installDuplicateKeyWarning(on = true): void {
  checkKeys = on ? warnDuplicateKeys : null;
}

/**
 * Link `fiber` in after `prev` (as the first child when `prev` is null), in key scope `scope`,
 * with what every child inherits from its parent during reconcile; returns it.
 */
function linkChildFiber(
  fiber: Fiber,
  returnFiber: Fiber,
  host: Fiber | null,
  boundary: Fiber | null,
  inherited: ContextMap,
  prev: Fiber | null,
  scope: string | number | undefined,
): Fiber {
  fiber.return = returnFiber;
  fiber.keyScope = scope;
  fiber.host = host;
  fiber.boundary = boundary;
  // The id scope the children's components slot into: a component parent exposes its own
  // scope; host/fragment/suspense/… levels pass their enclosing one through.
  fiber.idParentScope = returnFiber.idScope ?? returnFiber.idParentScope;
  fiber.inherited = inherited;
  fiber.bits = (fiber.bits & ~INHERITED_BITS) | (returnFiber.bits & INHERITED_BITS);
  // SuspenseList membership propagates from a list's direct child (the <Suspense>
  // wrapper) to the suspense fiber it renders.
  const owner = returnFiber.ext;
  if (owner?.listOwnerState != null && fiber.tag === "suspense") {
    const x = fiberExt(fiber);
    x.listState = owner.listOwnerState;
    x.listIndex = owner.listIndex;
  }
  fiber.sibling = null;
  if (prev) prev.sibling = fiber;
  else returnFiber.child = fiber;
  return fiber;
}

/** Queue every committed child in `[0, end)` no new vnode reused for deletion; true if any. */
function collectDeletions(
  returnFiber: Fiber,
  old: readonly Fiber[],
  used: Uint8Array,
  end: number,
): boolean {
  let changed = false;
  for (let i = 0; i < end; i++) {
    if (used[i] === 0) {
      (returnFiber.deletions ??= []).push(old[i]);
      changed = true;
    }
  }
  if (returnFiber.deletions) returnFiber.flags |= ChildDeletion;
  return changed;
}

/** Queue every committed child in `[0, end)` for deletion (pure removal, no matching needed). */
function deleteAllOld(returnFiber: Fiber, old: readonly Fiber[], end: number): boolean {
  if (end === 0) return false;
  const deletions = returnFiber.deletions ??= [];
  for (let i = 0; i < end; i++) deletions.push(old[i]);
  returnFiber.flags |= ChildDeletion;
  return true;
}

/**
 * Whether the old child in the same slot can be reused as-is by `nv` — the lockstep fast
 * path: equal keys (or both unkeyed) and the same type. For an unkeyed pair this is exactly
 * what the indexed matcher would pick (every earlier old child is already used, so this one
 * is the first unused of its type). Both must sit in the same key scope.
 */
function sameSlot(old: Fiber, nv: VNode, scope: string | number | undefined): boolean {
  if (old.keyScope !== scope) return false;
  const ok = old.vnode.key;
  if (nv.key != null ? ok !== nv.key : ok != null) return false;
  return sameType(old.vnode, nv);
}

/** What child `j`'s `keyScope` holds: its key scope when keyed, else its slot. */
function idOf(
  nv: VNode,
  scopes: (string | undefined)[] | null,
  slots: number[] | null,
  j: number,
): string | number | undefined {
  const scope = scopes?.[j];
  return nv.key != null ? scope : slotOf(scope, slots === null ? j : slots[j]);
}

/** Mount fresh fibers for `newVNodes[start, newEnd)` (no remaining old children to match). */
function mountRange(
  returnFiber: Fiber,
  host: Fiber | null,
  boundary: Fiber | null,
  inherited: ContextMap,
  newVNodes: readonly VNode[],
  ids: (string | number | undefined)[],
  start: number,
  newEnd: number,
  prev: Fiber | null,
): Fiber | null {
  for (let j = start; j < newEnd; j++) {
    const fiber = createFiberFromVNode(newVNodes[j]);
    fiber.flags |= Placement;
    prev = linkChildFiber(fiber, returnFiber, host, boundary, inherited, prev, ids[j - start]);
  }
  return prev;
}

/** Match and link the non-empty middle `newVNodes[start, newEnd)` against `old[0, oldEnd)`. */
function reconcileMiddle(
  returnFiber: Fiber,
  host: Fiber | null,
  boundary: Fiber | null,
  inherited: ContextMap,
  newVNodes: readonly VNode[],
  ids: (string | number | undefined)[],
  start: number,
  newEnd: number,
  old: readonly Fiber[],
  oldEnd: number,
  prev: Fiber | null,
): { prev: Fiber | null; changed: boolean } {
  const used = new Uint8Array(oldEnd);
  const index = indexOldChildren(old, oldEnd);
  const matched = matchRemaining(newVNodes, ids, start, newEnd, index, old, used);
  let changed = false;
  let last = -1;
  for (let j = start; j < newEnd; j++) {
    const i = matched[j - start];
    // A reuse that lands before the previous one moved (an out-of-order match); a mount changed.
    changed ||= i < last;
    last = Math.max(last, i);
    const fiber = i < 0
      ? createFiberFromVNode(newVNodes[j])
      : createWorkInProgress(old[i], newVNodes[j]);
    if (i < 0) fiber.flags |= Placement, changed = true;
    prev = linkChildFiber(fiber, returnFiber, host, boundary, inherited, prev, ids[j - start]);
  }
  if (collectDeletions(returnFiber, old, used, oldEnd)) changed = true;
  return { prev, changed };
}

/**
 * If any keyed child in the trimmed suffix `old[oldEnd..)` shares a key with a remaining middle
 * new vnode (duplicate keys), return how many suffix slots to release back into the middle so
 * duplicate keys still match their last holder in `old`.
 */
function suffixCollisionBackoff(
  newVNodes: readonly VNode[],
  ids: (string | number | undefined)[],
  start: number,
  newEnd: number,
  old: readonly Fiber[],
  oldEnd: number,
): number {
  if (oldEnd >= old.length) return 0;
  let midKeys: Set<unknown> | null = null;
  for (let j = start; j < newEnd; j++) {
    const key = newVNodes[j].key;
    if (key != null) (midKeys ??= new Set()).add(scopedKey(key, ids[j - start] as string));
  }
  if (midKeys === null) return 0;
  for (let i = old.length - 1; i >= oldEnd; i--) {
    const key = old[i].vnode.key;
    if (key != null && midKeys.has(scopedKey(key, old[i].keyScope as string | undefined))) {
      return i + 1 - oldEnd;
    }
  }
  return 0;
}

/**
 * Pass 2 (a prepend, insert, removal or move): trim any matching suffix first so prepends,
 * middle inserts and deletions skip map allocation completely, then match the remaining middle
 * new vnodes against the remaining old children, mount the rest and queue the unused old ones
 * for deletion; flags `ChildrenChanged` when membership or order changed. `prev` is the last
 * child pass 1 linked. Exact matches go first — by key, or the same-type unkeyed child in the
 * same slot (React's implicit index) — so a child keeps its fiber even when a new sibling of
 * its type lands before it; then each unkeyed vnode left takes the first unused old child of
 * its type, so inserting or removing a child of another type around them doesn't remount the
 * rest.
 */
function reconcileRemaining(
  returnFiber: Fiber,
  host: Fiber | null,
  boundary: Fiber | null,
  inherited: ContextMap,
  newVNodes: readonly VNode[],
  ids: (string | number | undefined)[],
  start: number,
  oldFiber: Fiber | null,
  prev: Fiber | null,
): void {
  const old: Fiber[] = [];
  for (let c = oldFiber; c !== null; c = c.sibling) old.push(c);
  let oldEnd = old.length;
  let newEnd = newVNodes.length;
  while (
    oldEnd > 0 && newEnd > start &&
    sameSlot(old[oldEnd - 1], newVNodes[newEnd - 1], ids[newEnd - 1 - start])
  ) {
    oldEnd--;
    newEnd--;
  }
  let changed = false;
  if (oldEnd === 0) {
    prev = mountRange(returnFiber, host, boundary, inherited, newVNodes, ids, start, newEnd, prev);
    changed = newEnd > start;
  } else if (newEnd === start) {
    changed = deleteAllOld(returnFiber, old, oldEnd);
  } else {
    const back = suffixCollisionBackoff(newVNodes, ids, start, newEnd, old, oldEnd);
    oldEnd += back;
    newEnd += back;
    const res = reconcileMiddle(
      returnFiber,
      host,
      boundary,
      inherited,
      newVNodes,
      ids,
      start,
      newEnd,
      old,
      oldEnd,
      prev,
    );
    prev = res.prev;
    changed = res.changed;
  }
  for (let j = newEnd, i = oldEnd; j < newVNodes.length; j++, i++) {
    const wip = createWorkInProgress(old[i], newVNodes[j]);
    prev = linkChildFiber(wip, returnFiber, host, boundary, inherited, prev, ids[j - start]);
  }
  if (changed) returnFiber.flags |= ChildrenChanged;
}

/** The old child each new vnode in `[start, newEnd)` reuses (contiguous Int32Array; -1: mount it). */
function matchRemaining(
  newVNodes: readonly VNode[],
  ids: (string | number | undefined)[],
  start: number,
  newEnd: number,
  index: OldChildIndex,
  old: readonly Fiber[],
  used: Uint8Array,
): Int32Array {
  const count = newEnd - start;
  const matched = new Int32Array(count);
  matched.fill(-1);
  const claim = (k: number, j: number, i: number | undefined) => {
    if (i !== undefined && i >= 0 && !used[i] && sameType(old[i].vnode, newVNodes[j])) {
      used[i] = 1;
      matched[k] = i;
    }
  };
  for (let k = 0; k < count; k++) {
    const j = start + k;
    const nv = newVNodes[j];
    claim(
      k,
      j,
      nv.key != null
        ? index.keyed?.get(scopedKey(nv.key, ids[k] as string))
        : index.slots?.get(ids[k]),
    );
  }
  if (index.unkeyed !== null) {
    for (let k = 0; k < count; k++) {
      const j = start + k;
      if (matched[k] === -1 && newVNodes[j].key == null) {
        claim(k, j, looseOldChild(newVNodes[j], scopeOfSlot(ids[k]), index, old, used));
      }
    }
  }
  return matched;
}

/**
 * The first unused unkeyed old child of `nv`'s exact type in key scope `scope` (in order), or
 * -1. Dev Fast Refresh only: an edited component's type identity changed within its family, so
 * it won't sit in the new type's bucket — scan the remaining unkeyed queues for a family match
 * (never runs in production).
 */
function looseOldChild(
  nv: VNode,
  scope: string | undefined,
  index: OldChildIndex,
  old: readonly Fiber[],
  used: Uint8Array,
): number {
  const byType = index.unkeyed?.get(scope);
  if (byType === undefined) return -1;
  const q = byType.get(nv.type);
  if (q !== undefined) {
    while (q[0] < q.length) {
      const i = q[q[0]++];
      if (!used[i]) return i;
    }
  }
  return (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && familyMatchActive()
    ? takeUnkeyedFamilyMatch(byType, old, used, nv)
    : -1;
}

export function reconcileChildren(
  returnFiber: Fiber,
  childrenRaw: VNodeChildren,
  childHost: Fiber | null,
  childBoundary: Fiber | null,
  childInherited: ContextMap,
): void {
  const newVNodes = normalizeChildrenScoped(childrenRaw);
  const scopes = childScopes;
  const slots = childSlots;
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) checkKeys?.(newVNodes, scopes);
  let oldFiber = returnFiber.child;
  returnFiber.child = null; // re-linked below, child by child
  let prev: Fiber | null = null;
  let j = 0;
  // Pass 1, lockstep (React's first pass): reuse old children in place while each new vnode
  // matches the old child in its slot — no maps, no allocation. Covers a re-render of an
  // unchanged list and an append in O(n) with small constants.
  for (
    ;
    j < newVNodes.length && oldFiber !== null &&
    sameSlot(oldFiber, newVNodes[j], idOf(newVNodes[j], scopes, slots, j));
    j++
  ) {
    const next: Fiber | null = oldFiber.sibling;
    const wip = createWorkInProgress(oldFiber, newVNodes[j]);
    prev = linkChildFiber(
      wip,
      returnFiber,
      childHost,
      childBoundary,
      childInherited,
      prev,
      oldFiber.keyScope,
    );
    oldFiber = next;
  }
  if (j < newVNodes.length || oldFiber !== null) {
    const count = newVNodes.length - j;
    const remIds = new Array<string | number | undefined>(count);
    for (let k = 0; k < count; k++) remIds[k] = idOf(newVNodes[j + k], scopes, slots, j + k);
    reconcileRemaining(
      returnFiber,
      childHost,
      childBoundary,
      childInherited,
      newVNodes,
      remIds,
      j,
      oldFiber,
      prev,
    );
  }
}

/** Clone a bailed-out fiber's current children into fresh work-in-progress. */
export function cloneChildFibers(wip: Fiber): void {
  let currentChild = wip.child; // === current.child (shared by createWorkInProgress)
  if (currentChild === null) return;
  // A bailing component passes its own (possibly context-refreshed) inherited map down
  // to its children — otherwise a consumer cloned under a bailed non-consumer would keep
  // the stale map and read an old context value. `wip.inherited` was set by this render's
  // reconcile; equal to the children's old map when nothing changed, so this is a no-op
  // in the common bail.
  const childInherited = wip.inherited;
  const newChild = createWorkInProgress(currentChild, currentChild.vnode);
  newChild.return = wip;
  newChild.inherited = childInherited;
  wip.child = newChild;
  let prev = newChild;
  currentChild = currentChild.sibling;
  while (currentChild !== null) {
    const c = createWorkInProgress(currentChild, currentChild.vnode);
    c.return = wip;
    c.inherited = childInherited;
    prev.sibling = c;
    prev = c;
    currentChild = currentChild.sibling;
  }
  prev.sibling = null;
}
