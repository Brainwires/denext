// Render phase, part 2: completeWork creates or updates the host DOM for a finished
// fiber and bubbles its flags and lanes.

import { bubbleLanes, hostNamespace, rawHtmlOf } from "./fiber-utils.ts";
import { claimText, isHydrating, popHydrationCursor, suspenseHydrationStep } from "./hydration.ts";
import { onErrorFor } from "./boundaries.ts";

import { applyProps, hasSvgRuntime, initSelect, loadSvgRuntime, NO_PROPS } from "../dom-props.ts";
import { stampFiber } from "../dom-fiber-map.ts";
import { FOREIGN_PROP } from "../../runtime/lazy-directive.ts";
import { documentForFiber } from "./state.ts";
import { getSingletonSupport } from "./singleton-support.ts";
import {
  BailedBit,
  bubbleFlags,
  ChildrenChanged,
  childrenDom,
  type Fiber,
  Placement,
  RefAttach,
  Snapshot,
  syncChildren,
  Update,
} from "./fiber.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/**
 * Create the DOM node for a fresh host fiber. SVG/MathML elements must be created in
 * their own namespace (createElementNS) — a plain createElement puts `<svg>`/`<path>`/…
 * in the HTML namespace, where they occupy layout space but draw nothing (the classic
 * "icon takes up room but is invisible"). The namespace is inherited down the subtree
 * until a `<foreignObject>` switches back to HTML.
 */
function createHostInstance(wip: Fiber): Element {
  const hType = wip.vnode.type as string;
  const ns = hostNamespace(wip, hType);
  if (
    typeof __DENEXT_DEV__ !== "undefined" && !__DENEXT_DEV__ &&
    ns !== null && !hasSvgRuntime()
  ) {
    throw loadSvgRuntime();
  }
  const doc = documentForFiber(wip);
  return ns !== null ? doc.createElementNS(ns, hType) : doc.createElement(hType);
}

/**
 * Whether a host's props differ in anything but `children` (reconciled separately). Shallow
 * identity, like applyProps' own per-prop `oldValue === value` guard — so a `false` here
 * means applyProps would change nothing (it would only re-register identical listeners).
 */
function hostPropsChanged(
  prev: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined,
): boolean {
  if (prev === next) return false;
  if (prev == null || next == null) return true;
  // `children` counts on both sides: only its presence changing (rare) reads as a change,
  // which costs one no-op applyProps.
  let count = 0;
  for (const k in next) {
    if (k !== "children" && (next[k] !== prev[k] || !(k in prev))) return true;
    count++;
  }
  for (const _ in prev) count--;
  return count !== 0;
}

/**
 * Complete a host update, shared with the singleton runtime: true when `wip` is one (it has
 * an alternate). The listener map is created by the first handler (dom-props) and shared by
 * both buffers. applyProps + re-sync are deferred to the commit (mutation) phase — only when
 * a prop other than `children` changed (React's prepareUpdate diff). applyProps over equal
 * props is a no-op, so a re-rendered list of unchanged rows commits no work.
 */
export function completeHostUpdate(wip: Fiber): boolean {
  if (!wip.listeners) wip.listeners = wip.alternate?.listeners;
  if (wip.alternate === null) return false;
  if (hostPropsChanged(wip.alternate.vnode.props, wip.vnode.props)) wip.flags |= Update;
  return true;
}

function hasPlacedChild(wip: Fiber): boolean {
  for (let c = wip.child; c !== null; c = c.sibling) {
    if (c.tag !== "portal" && ((c.flags | c.subtreeFlags) & Placement)) return true;
  }
  return false;
}

function completeHydratedHost(
  wip: Fiber,
  props: Record<string, unknown>,
  manageChildren: boolean,
  dirtyHydration: boolean,
): void {
  if (typeof __DENEXT_DEV__ !== "undefined" && !__DENEXT_DEV__ && !hasSvgRuntime()) {
    const ns = (wip.stateNode as Element).namespaceURI;
    if (ns != null && ns !== "http://www.w3.org/1999/xhtml") throw loadSvgRuntime();
  }
  // Hydrated (adopted) live server DOM: defer fiber stamping, listener wiring, and any
  // mismatched attribute patching to commitMutation (via hydrateProps) so an aborted
  // `SUSPENDED_ROOT` hydration never mutates live server DOM or leaks listeners.
  wip.flags |= Update;
  if (props.ref != null) wip.flags |= RefAttach;
  if (manageChildren && (dirtyHydration || hasPlacedChild(wip))) {
    wip.flags |= ChildrenChanged;
  }
}

function completeFreshHost(
  wip: Fiber,
  props: Record<string, unknown>,
  manageChildren: boolean,
): void {
  // Fresh mount: build off-DOM. Apply every prop EXCEPT the ref — a ref callback must fire
  // at commit (after the node is placed), never during this render phase — and flag `RefAttach`.
  const el = createHostInstance(wip);
  wip.stateNode = el;
  applyProps(el, wip, NO_PROPS, props, onErrorFor(wip), false);
  if (props.ref != null) wip.flags |= RefAttach;
  if (manageChildren) syncChildren(el, childrenDom(wip));
  if (wip.vnode.type === "select") initSelect(el, props);
  stampFiber(el, wip);
  wip.flags |= Placement;
}

function completeHost(wip: Fiber): void {
  const dirtyHydration = isHydrating ? popHydrationCursor(wip) : false;
  if (completeHostUpdate(wip)) return;
  const props = wip.vnode.props ?? NO_PROPS;
  const manageChildren = props[FOREIGN_PROP] !== true && rawHtmlOf(props) === undefined;
  if (wip.stateNode != null) completeHydratedHost(wip, props, manageChildren, dirtyHydration);
  else completeFreshHost(wip, props, manageChildren);
}

function completeText(wip: Fiber): void {
  if (wip.alternate !== null) {
    // Same text as last render: nothing to do, without reading the DOM (React compares
    // the old and new text the same way). Otherwise compare against the live node.
    if (wip.alternate.vnode.props.nodeValue === wip.vnode.props.nodeValue) return;
    const value = String(wip.vnode.props.nodeValue ?? "");
    if ((wip.stateNode as Text).nodeValue !== value) wip.flags |= Update;
  } else if (isHydrating) {
    claimText(wip);
  } else {
    wip.stateNode = documentForFiber(wip).createTextNode(String(wip.vnode.props.nodeValue ?? ""));
    wip.flags |= Placement;
  }
}

function completeComponent(wip: Fiber): void {
  // getSnapshotBeforeUpdate runs before a class update's DOM mutation — but
  // not when shouldComponentUpdate/PureComponent bailed this render.
  if (
    __DENEXT_CLASS_COMPONENTS__ && wip.ext?.classInstance && wip.alternate &&
    (wip.bits & BailedBit) === 0
  ) {
    wip.flags |= Snapshot;
  }
}

export function completeWork(wip: Fiber): void {
  switch (wip.tag) {
    case "host":
      completeHost(wip);
      break;
    case "singleton": // an adopted document tag (singleton-support.ts)
      getSingletonSupport()!.complete(wip);
      break;
    case "text":
      completeText(wip);
      break;
    case "component":
      completeComponent(wip);
      break;
    case "suspense":
      suspenseHydrationStep(wip, false);
      break;
      // root / fragment / portal / errorboundary: no own DOM.
  }
  bubbleFlags(wip);
  bubbleLanes(wip);
}
