// Offscreen runtime for `<Suspense>` urgent re-suspend and `<Activity mode="hidden">`:
// hides primary DOM with `display:none !important`, disconnects/reconnects subtree effects,
// class lifecycles and refs, and reveals preserved children without remounting.
//
// Zero runtime imports (types only): in production without `<Activity>` this module is loaded
// lazily via `import("./offscreen-runtime.ts")` on the first urgent `<Suspense>` re-suspend,
// so it forms one self-contained lazy chunk without splitting any startup chunk (~1.9 KB raw
// saved from startup). Installed eagerly by `<Activity>` and in dev/test.

import type { VNode, VNodeChildren } from "../../jsx/types.ts";
import type { ContextMap, Fiber, HookCell } from "./fiber.ts";

// Mirror of fiber.ts's bitmask constants (keeps this lazy chunk free of reconciler imports).
const FORCE_RENDER_BIT = 1;
const SHOWING_FALLBACK_BIT = 128;
const OFFSCREEN_BIT = 256;
const HIDDEN_BIT = 512;
const OFFSCREEN_CHANGE = 512;

/** Helpers injected from `begin-work.ts` and `commit.ts` when installing the offscreen runtime. */
export interface OffscreenDeps {
  /** Normalize children into a flat VNode list (`normalizeChildrenScoped`). */
  normalize(children: VNodeChildren): readonly VNode[];
  /** Reconcile a boundary's children (`reconcileChildren`). */
  reconcile(
    returnFiber: Fiber,
    children: VNodeChildren,
    host: Fiber | null,
    boundary: Fiber | null,
    inherited: ContextMap,
  ): void;
  /** Read the current render lanes. */
  lanes(): number;
  /** Collect DOM nodes under a fiber (`collectDom`). */
  collectDom(fiber: Fiber, out: (Element | Text)[]): void;
  /** Route an effect teardown/setup error to the nearest error boundary. */
  onEffectError(fiber: Fiber, error: unknown): void;
  /** Queue a passive-phase reconnect for a disconnected passive hook cell. */
  schedulePassive(fiber: Fiber, cell: HookCell): void;
  /** Toggle a class instance's visibility (`componentWillUnmount` / `componentDidMount`). */
  setClassVisible(fiber: Fiber, reveal: boolean): void;
  /** Detach a host fiber's ref. */
  detachRef(fiber: Fiber): void;
  /** Attach/update a host fiber's ref. */
  updateRef(fiber: Fiber, prev: unknown, next: unknown, el: Element): void;
  /** Toggle a ref'd Fragment's visibility when the fragment-ref runtime is installed. */
  fragmentRef(fiber: Fiber, reveal: boolean): void;
}

/** The begin-phase and commit-phase offscreen operations installed into the reconciler. */
export interface OffscreenRuntime {
  /** Reconcile `[primary…, fallback…]` for an urgently re-suspended `<Suspense>` boundary. */
  beginSuspenseOffscreen(wip: Fiber): Fiber | null;
  /** Un-hide a boundary's preserved primary children on reveal. */
  revealOffscreenChildren(wip: Fiber): void;
  /** Commit-time visitor that hides/restores Offscreen primary DOM and disconnects/reconnects effects. */
  applyOffscreenVisibility(f: Fiber): void;
}

interface SavedDisplay {
  /** Prior `display` property value (when `style.setProperty` is supported), else `null` for attr mode. */
  val: string | null;
  prio: string;
}

const HIDDEN_CSS = "display:none !important";

/**
 * Prior `display` style of each element hidden by Offscreen, so reveal restores only `display`
 * without clobbering style updates applied while hidden.
 */
let offscreenPrevStyle: WeakMap<Element, SavedDisplay> | undefined;

function prevStyleMap(): WeakMap<Element, SavedDisplay> {
  return (offscreenPrevStyle ??= new WeakMap<Element, SavedDisplay>());
}

function hasFullStyleApi(st: CSSStyleDeclaration | undefined): st is CSSStyleDeclaration {
  return st != null && typeof st.setProperty === "function" &&
    typeof st.getPropertyValue === "function" &&
    typeof st.getPropertyPriority === "function" &&
    typeof st.removeProperty === "function";
}

function hideElement(el: Element): void {
  const map = prevStyleMap();
  const st = (el as HTMLElement).style;
  if (hasFullStyleApi(st)) {
    const curVal = st.getPropertyValue("display");
    const curPrio = st.getPropertyPriority("display");
    if (map.has(el) && curVal === "none" && curPrio === "important") return;
    map.set(el, { val: curVal, prio: curPrio });
    st.setProperty("display", "none", "important");
    return;
  }
  const prev = el.getAttribute("style");
  if (map.has(el) && prev != null && prev.includes(HIDDEN_CSS)) return;
  const trimmed = prev?.trim() ?? "";
  const addedSep = trimmed !== "" && !trimmed.endsWith(";");
  if (!map.has(el)) map.set(el, { val: null, prio: addedSep ? ";" : "" });
  const base = trimmed === "" ? "" : (addedSep ? trimmed + ";" : trimmed);
  el.setAttribute("style", base + HIDDEN_CSS);
}

function restoreElement(el: Element): void {
  const map = prevStyleMap();
  const prev = map.get(el);
  map.delete(el);
  if (!prev) return;
  const st = (el as HTMLElement).style;
  if (prev.val !== null && hasFullStyleApi(st)) {
    if (prev.val) st.setProperty("display", prev.val, prev.prio);
    else st.removeProperty("display");
    if (!st.cssText) el.removeAttribute("style");
    return;
  }
  const cur = el.getAttribute("style");
  if (cur == null) return;
  const needle = prev.prio + HIDDEN_CSS;
  const stripped = cur.includes(needle) ? cur.replace(needle, "") : cur.replace(HIDDEN_CSS, "");
  const next = stripped.replace(/^;\s*/, "").trim();
  if (next === "") el.removeAttribute("style");
  else el.setAttribute("style", next);
}

function stillHidden(hidden: Element[] | undefined, dom: (Element | Text)[]): Element[] {
  const live = new Set<Node>(dom);
  const els: Element[] = [];
  const map = offscreenPrevStyle;
  for (const el of hidden ?? []) {
    if (live.has(el)) els.push(el);
    else map?.delete(el);
  }
  return els;
}

/**
 * Build the Offscreen begin/commit runtime wired to the reconciler's `deps`.
 *
 * @param d Reconciler helpers injected from `begin-work.ts` and `commit.ts`.
 * @returns The begin/reveal/commit offscreen handlers.
 */
export function createOffscreenRuntime(d: OffscreenDeps): OffscreenRuntime {
  function disconnectCell(fiber: Fiber, cell: HookCell): void {
    if (!cell.reconnect || cell.disconnected === true) return;
    const teardown = cell.cleanup;
    cell.cleanup = undefined;
    cell.disconnected = true;
    if (typeof teardown === "function") {
      try {
        teardown();
      } catch (err) {
        d.onEffectError(fiber, err);
      }
    }
  }

  function reconnectCell(fiber: Fiber, cell: HookCell): void {
    if (cell.disconnected !== true) return;
    if (cell.passive) {
      d.schedulePassive(fiber, cell);
      return;
    }
    cell.disconnected = false;
    try {
      cell.reconnect!(cell);
    } catch (err) {
      d.onEffectError(fiber, err);
    }
  }

  function setClassVisible(fiber: Fiber, reveal: boolean): void {
    try {
      d.setClassVisible(fiber, reveal);
    } catch (err) {
      d.onEffectError(fiber, err);
    }
  }

  function setRefVisible(fiber: Fiber, reveal: boolean): void {
    if (!reveal) return d.detachRef(fiber);
    const ref = fiber.vnode.props?.ref;
    if (ref != null && fiber.attachedRef == null) {
      d.updateRef(fiber, undefined, ref, fiber.stateNode as Element);
    }
  }

  function setFiberVisible(fiber: Fiber, reveal: boolean): void {
    const hooks = fiber.hooks;
    if (fiber.tag === "component" && hooks) {
      const each = reveal ? reconnectCell : disconnectCell;
      for (let i = 0; i < hooks.length; i++) each(fiber, hooks[i]);
    }
    if (fiber.ext?.classInstance != null) setClassVisible(fiber, reveal);
    if (fiber.tag === "host") setRefVisible(fiber, reveal);
    else if (fiber.tag === "fragment") d.fragmentRef(fiber, reveal);
  }

  function setSubtreeVisible(fiber: Fiber, reveal: boolean): void {
    if ((fiber.tag === "suspense" || fiber.tag === "activity") && fiber.ext?.hiddenEls != null) {
      return;
    }
    for (let c = fiber.child; c !== null; c = c.sibling) setSubtreeVisible(c, reveal);
    setFiberVisible(fiber, reveal);
  }

  function hideOffscreenPrimary(f: Fiber): void {
    const x = f.ext ??= {} as NonNullable<Fiber["ext"]>;
    const first = x.hiddenEls == null;
    const dom: (Element | Text)[] = [];
    let c = f.child;
    for (let i = 0; c !== null && i < x.primaryCount!; c = c.sibling, i++) {
      d.collectDom(c, dom);
      if (first) setSubtreeVisible(c, false);
    }
    const els = stillHidden(x.hiddenEls, dom);
    const seen = new Set<Element>(els);
    for (const el of els) hideElement(el);
    for (const n of dom) {
      if (n.nodeType !== 1 || seen.has(n as Element)) continue;
      hideElement(n as Element);
      els.push(n as Element);
    }
    x.hiddenEls = els;
  }

  function revealOffscreenPrimary(f: Fiber): void {
    const x = f.ext!;
    for (const el of x.hiddenEls!) restoreElement(el);
    x.hiddenEls = undefined;
    for (let c = f.child; c !== null; c = c.sibling) setSubtreeVisible(c, true);
  }

  function applyOffscreenVisibility(f: Fiber): void {
    if (f.tag !== "suspense" && f.tag !== "activity") return;
    const shouldHide = (f.bits & OFFSCREEN_BIT) !== 0 && f.ext?.primaryCount != null &&
      (f.tag !== "suspense" || (f.bits & SHOWING_FALLBACK_BIT) !== 0);
    if (shouldHide) hideOffscreenPrimary(f);
    else if (f.ext?.hiddenEls != null) revealOffscreenPrimary(f);
  }

  function revealOffscreenChildren(wip: Fiber): void {
    const lanes = d.lanes();
    for (let c = wip.child; c !== null; c = c.sibling) {
      c.bits = (c.bits & ~HIDDEN_BIT) | FORCE_RENDER_BIT;
      c.lanes |= lanes;
    }
    wip.bits &= ~OFFSCREEN_BIT;
    if (wip.ext) wip.ext.primaryCount = undefined;
    wip.flags |= OFFSCREEN_CHANGE;
  }

  function beginSuspenseOffscreen(wip: Fiber): Fiber | null {
    const primary = d.normalize(wip.vnode.props.children as VNodeChildren);
    const combined = primary.concat(d.normalize(wip.vnode.props.fallback as VNodeChildren));
    d.reconcile(wip, combined, wip.host, wip.boundary, wip.inherited);
    const primaryCount = (wip.ext ??= {} as NonNullable<Fiber["ext"]>).primaryCount =
      primary.length;
    let i = 0;
    for (let c = wip.child; c !== null; c = c.sibling, i++) {
      if (i < primaryCount) c.bits |= HIDDEN_BIT;
      else c.bits &= ~HIDDEN_BIT;
    }
    wip.flags |= OFFSCREEN_CHANGE;
    return wip.child;
  }

  return { beginSuspenseOffscreen, revealOffscreenChildren, applyOffscreenVisibility };
}
