// Shared VNode helpers used by both the recursive reconciler and the fiber
// reconciler: text-vnode construction, child normalization (React's
// arbitrarily-nested-array flattening), and same-type identity.

import type { VNode, VNodeChild, VNodeChildren } from "../jsx/types.ts";
import { isBrandedElement } from "../runtime/react-brands.ts";
import { ERR_INVALID_CHILD, reconcilerError } from "./fiber/errors.ts";
import { use } from "../runtime/suspense.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/** The synthetic `type` used for text nodes in the client tree. */
export const TEXT_TYPE = "#text";

/** Wrap a raw string value as a text VNode. */
function textVNode(value: string): VNode {
  return { type: TEXT_TYPE, props: { nodeValue: value }, key: null };
}

/**
 * An object child as the element it must be. A host element (a string `type`) carries the
 * `$$typeof` symbol `createElement` / `jsx` stamp, which JSON cannot express: an object without
 * it is data (a fetched document, a stored record), never an element the app created, and
 * rendering it would let that data choose the tag and its props (`dangerouslySetInnerHTML`).
 * Component, fragment and boundary elements have a function or symbol `type`, which JSON cannot
 * express either; any other `type` is refused where the fiber is created (fiber-utils.ts). A vnode
 * the real Preact made carries Preact's own mark instead (`isBrandedElement`).
 */
function element(c: object): VNode {
  const v = c as VNode;
  if (isBrandedElement(v) || typeof v.type !== "string" || v.type === TEXT_TYPE) return v;
  throw invalidChild();
}

/** The error for a child that is an object but not an element (React's "Objects are not valid"). */
export function invalidChild(): Error {
  return reconcilerError(ERR_INVALID_CHILD);
}

/** The on-demand child runtime's unwrap (child-unwrap.ts), once the first child needing it loaded it. */
let unwrap: ((child: object) => unknown) | undefined;
let loading: Promise<void> | undefined;

/**
 * Load the child runtime (the `child-unwrap-*` chunk) and fill {@linkcode unwrap}; a failed load
 * leaves the object as it is, so the retry refuses it as not a child instead of suspending again.
 *
 * @returns Resolves once the seam is filled.
 */
export function loadChildUnwrap(): Promise<void> {
  return loading ??= import("./child-unwrap.ts").then((m) => {
    unwrap = m.childUnwrap(use as (thenable: PromiseLike<unknown>) => unknown);
  }, () => {
    unwrap = (child) => child;
  });
}

/**
 * A child as the renderers take it, React 19's way: an object that is neither an element nor an
 * array but is a promise (unwrapped as `use(promise)` unwraps it, suspending while pending) or a
 * non-array iterable (a `Set`, a generator, `Map.values()`: its items, as a top-level array's or a
 * nested one's) goes through the on-demand child runtime, whose first load suspends the render.
 * Text, holes, arrays and elements are returned as they are, after one property read for an
 * element.
 */
function plainChild(c: unknown): unknown {
  if (c === null || typeof c !== "object" || Array.isArray(c) || (c as VNode).type !== undefined) {
    return c;
  }
  // Only a real promise or iterable takes the child runtime: any other object (data, a forged
  // element) goes straight on to the element-brand refusal, whether or not the chunk has loaded.
  const v = c as { then?: unknown; [Symbol.iterator]?: unknown };
  if (typeof v.then !== "function" && typeof v[Symbol.iterator] !== "function") return c;
  if (!unwrap) throw loadChildUnwrap();
  return unwrap(c);
}

/**
 * Normalize JSX children into a flat list of renderable VNodes (a fresh array): the
 * {@linkcode normalizeChildrenScoped} walk, its key scopes left unread. React flattens
 * arbitrarily-nested children arrays (e.g. recharts' renderByOrder output), as the SSR renderer
 * does.
 */
export function normalizeChildren(children: VNodeChildren): VNode[] {
  return [...normalizeChildrenScoped(children)];
}

/**
 * The key scope of each child the last {@linkcode normalizeChildrenScoped} call returned:
 * `childScopes[i]` is the path of nested child arrays `nodes[i]` came from (`"1"` for the array
 * in the second child slot, `"1.0"` for an array inside that, …), or `undefined` for a direct
 * child. `null` when no child came from a nested array, the common case, so a plain list
 * allocates nothing extra. Read it right after the call: the next call overwrites it.
 */
export let childScopes: (string | undefined)[] | null = null;

/**
 * The position of each child of the last {@linkcode normalizeChildrenScoped} call within its own
 * array, counting the holes (`null`, `false`, `true`) a conditional child leaves — React's
 * implicit index, which keeps `{open && <A />}<B />` from handing `B`'s state to `A`. `null` when
 * every child's position is its index in the result (no hole, no nested array).
 */
export let childSlots: number[] | null = null;

/** The normalized form of no children (shared; never written). */
const NO_CHILDREN: VNode[] = [];

/**
 * {@linkcode normalizeChildren} that also records each child's key scope (in
 * {@linkcode childScopes}). React treats every nested array as its own fragment, so keys are
 * only compared within one array: two sibling `.map()`s may reuse the same keys, and a
 * variable-length list never shifts the identity of the children after it. A top-level
 * `children` array is the direct child list itself.
 *
 * The result is read-only: a `children` array that needs no flattening — every entry an
 * element object, none a nested array, text or hole (`.map()` output, static JSX children) —
 * is returned as is rather than copied.
 */
export function normalizeChildrenScoped(input: VNodeChildren): readonly VNode[] {
  childScopes = null;
  childSlots = null;
  // A top-level iterable is the direct child list, as a top-level array is.
  const children = plainChild(input) as VNodeChildren;
  if (!Array.isArray(children)) {
    if (children == null || children === false || children === true) return NO_CHILDREN;
    return [asVNode(children as VNodeChild)];
  }
  if (isFlatElementList(children)) return children as VNode[];
  const nodes: VNode[] = [];
  collectScoped(children, undefined, nodes);
  return nodes;
}

/** Whether every entry of `list` is an element object (no array, text, number or hole). */
function isFlatElementList(list: readonly unknown[]): boolean {
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    // An array, a promise or an iterable (no `type`) goes to the collecting walk.
    if (c === null || typeof c !== "object" || (c as VNode).type === undefined) return false;
    element(c);
  }
  return true;
}

/** A renderable child as a vnode: text for a string or number, the element otherwise. */
function asVNode(c: VNodeChild): VNode {
  if (typeof c === "string") return textVNode(c);
  if (typeof c === "number") return textVNode(String(c));
  return element(c as object);
}

/** Record that the child at `position` in the result sits at `slot` in its own array. */
function recordSlot(slot: number, position: number): void {
  if (childSlots !== null) childSlots.push(slot);
  else if (slot !== position) {
    childSlots = Array.from({ length: position }, (_, k) => k);
    childSlots.push(slot);
  }
}

/** Flatten `list` (key scope `scope`) into `nodes`, recording scopes in {@linkcode childScopes}. */
function collectScoped(list: readonly unknown[], scope: string | undefined, nodes: VNode[]): void {
  for (let i = 0; i < list.length; i++) {
    // An iterable entry is a nested list with its own key scope, as an array entry is.
    const c = plainChild(list[i]);
    if (Array.isArray(c)) {
      collectScoped(c, scope === undefined ? String(i) : `${scope}.${i}`, nodes);
      continue;
    }
    if (c == null || c === false || c === true) continue;
    nodes.push(asVNode(c as VNodeChild));
    recordSlot(i, nodes.length - 1);
    if (childScopes !== null) childScopes.push(scope);
    else if (scope !== undefined) {
      childScopes = new Array<string | undefined>(nodes.length - 1).fill(undefined);
      childScopes.push(scope);
    }
  }
}

// Optional component-family check, installed by the dev Fast Refresh runtime
// (`refresh-runtime.ts`). Null in production — that module is never imported
// there — so `sameType` stays pure reference equality with no added cost on the
// hot same-type path. When set, it lets a re-imported module's fresh function
// ref reconcile onto the existing fiber (preserving hook state) instead of
// remounting.
let familyMatch: ((a: unknown, b: unknown) => boolean) | null = null;

/** Install (or clear, with `null`) the Fast Refresh family-identity check. */
export function setFamilyMatch(fn: ((a: unknown, b: unknown) => boolean) | null): void {
  familyMatch = fn;
}

/**
 * Whether a Fast Refresh family-identity check is installed (dev only; always false
 * in production). Lets the reconciler skip its family-match fallback scan on the hot
 * path, where a `sameType` mismatch is always a genuine type change.
 */
export function familyMatchActive(): boolean {
  return (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) && familyMatch !== null;
}

// Dev Fast Refresh: notified when a family-swapped component's hook count changed
// across an edit (an unsafe refresh that must fall back to a full reload). Null in
// production; only ever reached on a refresh swap, which cannot occur there.
let signatureChange: (() => void) | null = null;

/** Install (or clear) the Fast Refresh hook-signature-change handler. */
export function setSignatureChangeHandler(fn: (() => void) | null): void {
  signatureChange = fn;
}

/** Report a Fast Refresh hook-signature change (no-op unless a handler is set). */
export function reportSignatureChange(): void {
  signatureChange?.();
}

// Dev per-module HMR (unbundled dev server only): resolve a component `type` to
// its family's CURRENT implementation. The whole-entry Fast Refresh path rebuilds
// the render tree from freshly-imported modules, so every parent already produces
// the new ref; per-module HMR re-imports ONLY the edited module, so the parent
// still holds the OLD ref in its vnode — the reconciler substitutes `family.current`
// at render time so the live fiber renders the new code with its hook state intact.
// Null in production (never installed there) → the reconciler skips the lookup.
let familyResolve: ((type: unknown) => unknown) | null = null;

/** Install (or clear, with `null`) the per-module family-current resolver. */
export function setFamilyResolve(fn: ((type: unknown) => unknown) | null): void {
  familyResolve = fn;
}

/** Whether per-module family substitution is active (dev, unbundled server only). */
export function familyResolveActive(): boolean {
  return familyResolve !== null;
}

/** Resolve `type` to its family's current impl, or `type` unchanged (prod / unregistered). */
export function resolveFamilyCurrent(type: unknown): unknown {
  return familyResolve !== null ? familyResolve(type) : type;
}

// Dev per-module HMR: re-render every mounted root (reusing its last element) so a
// family-current swap takes effect on the live tree. Installed by the reconciler;
// invoked by the Fast Refresh runtime after the edited module(s) re-import. Null in
// production, where it is never invoked.
let rootRefresh: (() => void) | null = null;

/** Install (or clear) the per-module HMR root-refresh callback (reconciler → runtime). */
export function setRootRefresh(fn: (() => void) | null): void {
  rootRefresh = fn;
}

/** Re-render every mounted root in place (no-op unless the reconciler installed it). */
export function runRootRefresh(): void {
  rootRefresh?.();
}

/** Whether two vnodes reconcile in place (same element type) vs. replace. */
export function sameType(a: VNode, b: VNode): boolean {
  if (a.type === b.type) return true;
  // Dev Fast Refresh only: same component family across an edit.
  return (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) &&
    familyMatch !== null && familyMatch(a.type, b.type);
}
