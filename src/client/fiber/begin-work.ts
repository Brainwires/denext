// Render phase, part 1: beginWork dispatches on the fiber tag to a per-tag handler
// that renders / reconciles the fiber's children.

import { devHydrationActive, isClassBoundary, isPlainUnkeyedFragment } from "./fiber-utils.ts";
import { beginHostHydration, suspenseHydrationStep } from "./hydration.ts";
import { resetBoundary } from "./boundaries.ts";
import { renderComponent } from "./render-component.ts";
import { cloneChildFibers, reconcileChildren } from "./reconcile-children.ts";
import { propagateContextChange } from "./context-propagation.ts";
import { getActivitySupport } from "./activity-support.ts";

import type { VNode, VNodeChildren } from "../../jsx/types.ts";
import { enterScope, rootScope } from "../../jsx/tree-id.ts";
import { iterableChildren } from "../../jsx/iterable-children.ts";
import { SUSPENSE_LIST_PROP, type SuspenseListMarker } from "../../runtime/suspense.ts";
import { PROVIDER } from "../../runtime/context.ts";
import {
  createFormStatusSignal,
  FormStatusContext,
  type FormStatusSignal,
} from "../../runtime/form-status.ts";
import { STRICT_MODE_PROP } from "../../runtime/strict-mode.ts";
import { PROFILER_PROP, type ProfilerMarker } from "../../runtime/profiler.ts";
import { toError } from "../../runtime/error-boundary.ts";
import { normalizeChildren } from "../vnode-utils.ts";
import { ContextScope, propsAndContextEqual, providerContexts } from "../context-map.ts";
import { isClassComponent } from "../../compat/class-detect.ts";
import { LIBRARY_ELEMENT } from "../../runtime/library-elements.ts";
import {
  BailedBit,
  DidRenderBit,
  type Fiber,
  fiberExt,
  ForceRenderBit,
  hasBit,
  HiddenBit,
  NoLane,
  OffscreenBit,
  RefAttach,
  Rendered,
  setBit,
  ShowingFallbackBit,
  StateUpdateBit,
  StrictBit,
  UnderProfilerBit,
} from "./fiber.ts";
import { noteOffscreen, notePortalTarget, noteProfiler } from "./state.ts";
import { listenOn } from "./events.ts";
import { getSingletonSupport } from "./singleton-support.ts";
import { fragmentRuntimeLoad } from "./fragment-ref-support.ts";
import { renderLanes } from "./scheduler.ts";

/** Perform one unit of work; return the next unit (first child) or null. */
// A "component" fiber: bail out when nothing changed, else render it and reconcile
// its output. Split out of {@linkcode beginWork}; `hasOwnUpdate` is the fiber's own
// pending-lane flag, computed in beginWork's preamble.
// May a "component" fiber skip re-rendering this pass? True only when it has a prior
// render, no own pending work, isn't a class (those decide via sCU/PureComponent
// inside renderComponent), keeps the SAME function ref (a Fast Refresh swap must run),
// and its props + read contexts are unchanged. Split out of {@linkcode beginComponent}.
function canSkipComponentRender(
  wip: Fiber,
  current: Fiber | null,
  hasOwnUpdate: boolean,
  isClass: boolean,
): boolean {
  return current !== null && !hasOwnUpdate && !isClass &&
    // A Fast Refresh swap keeps the fiber but changes the function ref (same
    // family, different type). Never bail then — the new implementation must
    // run. In production the type ref is always identical here, so this is a
    // no-op guard (zero behavior change).
    wip.vnode.type === current.vnode.type &&
    propsAndContextEqual(
      wip.vnode.type,
      current.vnode.props,
      wip.vnode.props,
      current.inherited,
      wip.inherited,
      current.readContexts,
    ) &&
    // An element third-party code created keeps React's bailout: skipped only when its props
    // are the very object it rendered (its parent did not re-render), unless it is a memo()
    // (React's memo object carries `compare`).
    // Only component elements are marked, so `type` is a function or an object here.
    (current.vnode.props === wip.vnode.props ||
      (wip.vnode as unknown as Record<symbol, unknown>)[LIBRARY_ELEMENT] !== true ||
      "compare" in (wip.vnode.type as object));
}

/**
 * React's state bailout: a fiber scheduled ONLY by state setters whose every stateful hook
 * still holds the value its last render read has nothing new to render — the update was a
 * no-op (`setNode(null)` then `setNode(node)` from a callback ref recreated every render:
 * radix's DismissableLayer). Rendering it anyway would produce a fresh callback ref, whose
 * detach/attach repeats the two setStates — an infinite loop React never enters because its
 * bailout discards that render's children. A `forceRender` (Suspense retry, store change,
 * boundary reset) always renders.
 */
function ownUpdateIsNoop(wip: Fiber, current: Fiber | null): boolean {
  const bits = wip.bits | (current?.bits ?? 0);
  const forced = (bits & ForceRenderBit) !== 0;
  const fromState = (bits & StateUpdateBit) !== 0;
  wip.bits &= ~(ForceRenderBit | StateUpdateBit);
  if (current) current.bits &= ~(ForceRenderBit | StateUpdateBit);
  // Only an update that state setters scheduled can be a no-op; a lane pending for any other
  // reason (a suspended child's retry, a retained hidden-subtree lane) is real work.
  if (forced || !fromState || !current) return false;
  const hooks = wip.hooks;
  for (let i = 0; hooks !== undefined && i < hooks.length; i++) {
    const cell = hooks[i];
    if (!("rendered" in cell)) continue; // not a stateful cell
    // Never committed (only an abandoned render saw it) or changed since the last commit.
    if (!("committed" in cell) || !Object.is(cell.value, cell.committed)) return false;
  }
  return true;
}

function beginComponent(wip: Fiber, hasOwnUpdate: boolean): Fiber | null {
  const current = wip.alternate;
  const isClass = __DENEXT_CLASS_COMPONENTS__ && isClassComponent(wip.vnode.type);
  const ownUpdate = hasOwnUpdate && (isClass || !ownUpdateIsNoop(wip, current));
  if (canSkipComponentRender(wip, current, ownUpdate, isClass)) {
    if ((wip.childLanes & renderLanes) === NoLane) return null; // bail whole subtree
    cloneChildFibers(wip);
    return wip.child;
  }
  // The class runtime resolves legacy `contextType` from `.contexts`; a
  // component's visible context is its inherited map. (Fragments override
  // `.contexts` with their derived map; components never expose via it.)
  wip.contexts = wip.inherited;
  const rendered = renderComponent(wip);
  wip.bits |= DidRenderBit; // this fiber re-ran its render → its hook baselines need promotion at commit
  wip.flags |= Rendered; // …and lets the commit's flag reset prune clean subtrees
  if (__DENEXT_CLASS_COMPONENTS__ && hasBit(wip, BailedBit)) {
    // shouldComponentUpdate/PureComponent bailed. Like the function bailout,
    // still descend into children that have their own pending work, so a
    // descendant's update isn't dropped just because this class didn't change.
    if ((wip.childLanes & renderLanes) === NoLane) return null;
    cloneChildFibers(wip);
    return wip.child;
  }
  const childBoundary = isClassBoundary(wip) ? wip : wip.boundary;
  // React parity (`isUnkeyedTopLevelFragment`): a component that returns an UNKEYED
  // top-level Fragment is transparent — reconcile the Fragment's own children against
  // this component's children rather than nesting a Fragment fiber. A KEYED fragment is
  // NOT unwrapped (its key is meaningful). This lets a keyed element INSIDE the returned
  // fragment be matched by key even when the surrounding structure changes between
  // renders. Base UI's MenuTrigger depends on exactly this: it wraps its <button> in
  // `<Fragment key={triggerId}>` and, when open, returns that keyed wrapper alongside
  // focus-guard siblings inside an outer UNKEYED fragment. Without unwrapping, denext
  // compares the new outer unkeyed fragment against the old keyed one, fails to match,
  // and remounts the whole subtree — recreating the trigger's DOM node and detaching
  // floating-ui's positioning anchor, so the popup renders unpositioned at opacity:0.
  //
  // Only a PLAIN fragment (no props other than `children`) is unwrapped: denext overloads
  // Fragment to carry marker props for context Providers, SuspenseList, StrictMode and
  // Profiler (symbol-keyed), and unwrapping those would drop their behavior (e.g. a
  // Provider's value would stop reaching descendants). React never puts props on a
  // Fragment, so restricting to plain fragments costs no React parity.
  // A rendered array is one nested child list (its keys scoped as such): wrap it. Anything
  // else reconciles as the single child it is, with no wrapper array.
  reconcileChildren(wip, childrenOfRendered(rendered), wip.host, childBoundary, wip.inherited);
  return wip.child;
}

/**
 * What a component's result reconciles as: an unkeyed plain fragment's own children (see above),
 * a rendered array — or iterable (a `Set`, a generator), read once — wrapped as one nested child
 * list (its keys scoped as such), anything else as the single child it is.
 */
function childrenOfRendered(rendered: unknown): VNodeChildren {
  if (isPlainUnkeyedFragment(rendered)) {
    return ((rendered as VNode).props?.children ?? null) as VNodeChildren;
  }
  const items = Array.isArray(rendered) ? rendered : iterableChildren(rendered);
  return (items ? [items] : rendered) as VNodeChildren;
}

interface FragmentMarkers {
  profiler: ProfilerMarker | undefined;
  provInfo: { id: symbol; value: unknown } | undefined;
  listPolicy: SuspenseListMarker | undefined;
}

// A Fragment is denext's overloaded carrier for four symbol-keyed marker props:
// StrictMode, <Profiler>, a context Provider, and SuspenseList. Read the last three off the
// vnode's props in one place (StrictMode's is read by the dev path's {@linkcode markStrict}).
// Split out of {@linkcode beginFragment}.
function readFragmentMarkers(wip: Fiber): FragmentMarkers {
  const props = wip.vnode.props as Record<string, unknown> | null;
  return {
    profiler: props?.[PROFILER_PROP] as FragmentMarkers["profiler"],
    provInfo: props?.[PROVIDER as unknown as string] as FragmentMarkers["provInfo"],
    listPolicy: props?.[SUSPENSE_LIST_PROP] as FragmentMarkers["listPolicy"],
  };
}

/** StrictMode's boundary check; null until the dev path installs it. */
let strictMarker: typeof markStrict | null = null;

/** Make a StrictMode boundary's subtree strict (dev only): render/effect double-invoke. */
function markStrict(wip: Fiber): void {
  const props = wip.vnode.props as Record<string, unknown> | null;
  if (!hasBit(wip, StrictBit) && devHydrationActive() && props?.[STRICT_MODE_PROP] === true) {
    wip.bits |= StrictBit;
  }
}

/**
 * Install (`true`) or remove (`false`) the StrictMode boundary check. Called from the dev path
 * only (`installDevtools`, via `installStrictMode`), so a production bundle never contains it.
 */
export function installStrictBoundaries(on = true): void {
  strictMarker = on ? markStrict : null;
}

// A "fragment" fiber: the overloaded carrier for context Providers, StrictMode,
// Profiler, and SuspenseList (all symbol-keyed marker props). Applies any active
// marker, reconciles children under the derived context, then wires SuspenseList
// membership. Split out of {@linkcode beginWork}.
function beginFragment(wip: Fiber): Fiber | null {
  // React 19.3's `<Fragment ref>` (or a Fragment whose ref went away, still holding its
  // instance): the commit hands it to the Fragment-ref runtime, loaded on first use — this render
  // suspends until it is, or until a failed load is retried (fragment-ref-support.ts).
  if (wip.tag === "fragment" && (wip.vnode.props?.ref != null || wip.stateNode !== null)) {
    const load = fragmentRuntimeLoad();
    if (load) throw load;
    wip.flags |= RefAttach;
  }
  const { profiler, provInfo, listPolicy } = readFragmentMarkers(wip);
  // A StrictMode boundary makes its whole subtree strict in development — enabling
  // render/effect double-invoke. Only the dev path installs the check.
  if (strictMarker !== null) strictMarker(wip);
  // A <Profiler> boundary times its subtree's component renders.
  if (profiler) {
    fiberExt(wip).profiler = profiler;
    wip.bits |= UnderProfilerBit;
    noteProfiler(profiler.fire);
  }
  const prevProvValue = wip.ext?.provValue;
  const exposed = providerContexts(wip, wip.vnode, wip.inherited);
  wip.contexts = exposed;
  // A provider whose value CHANGED must force every descendant that reads this
  // context to re-render, even if an intermediate parent bails (denext's memo
  // bailout now skips non-consumers). Mark those consumers' lanes so beginWork
  // renders them and bailing ancestors still descend. Skipped on mount (no prior
  // consumers) and when the value is unchanged (providerContexts reused the map).
  if (
    provInfo !== undefined && wip.alternate !== null &&
    !Object.is(prevProvValue, provInfo.value)
  ) {
    propagateContextChange(wip, provInfo.id, renderLanes);
  }
  reconcileChildren(
    wip,
    (wip.vnode.props?.children ?? null) as VNodeChildren,
    wip.host,
    wip.boundary,
    exposed,
  );
  // A SuspenseList (a Fragment carrying the reveal-policy marker) coordinates its
  // direct <Suspense> children's reveal order. The marker carries its own runtime
  // (suspense-list-runtime.ts), so an app that never renders a SuspenseList ships none.
  if (listPolicy) listPolicy.apply(wip, listPolicy);
  return wip.child;
}

// Reveal an offscreen boundary's preserved children (a <Suspense> leaving Offscreen, or an
// <Activity> going hidden → visible): un-hide each top-level child and give it this render's
// lane + a forced render so it renders live again — a child that MOUNTED while hidden carries
// no lane of its own, so without this the props-equal bailout would keep its empty committed
// subtree forever. Clear the boundary's offscreen bookkeeping and note it so the commit pass
// restores the hidden DOM + reconnects torn-down effects. Shared by beginSuspense and the
// gated Activity runtime (activity-runtime.ts).
export function revealOffscreenChildren(wip: Fiber): void {
  for (let c = wip.child; c !== null; c = c.sibling) {
    c.bits = (c.bits & ~HiddenBit) | ForceRenderBit;
    c.lanes |= renderLanes;
  }
  wip.bits &= ~OffscreenBit;
  if (wip.ext) wip.ext.primaryCount = undefined;
  noteOffscreen();
}

// Offscreen re-suspend of an already-revealed boundary: reconcile [primary…, fallback…]
// as one child list — the primary vnodes match the committed primary fibers (reused →
// state kept), the fallback mounts fresh — then hide the primary portion so it isn't
// re-rendered. Split out of {@linkcode beginSuspense}.
function beginSuspenseOffscreen(wip: Fiber): Fiber | null {
  const primary = normalizeChildren(wip.vnode.props.children as VNodeChildren);
  const combined = primary.concat(
    normalizeChildren(wip.vnode.props.fallback as VNodeChildren),
  );
  reconcileChildren(wip, combined, wip.host, wip.boundary, wip.inherited);
  const primaryCount = fiberExt(wip).primaryCount = primary.length;
  let i = 0;
  for (let c = wip.child; c !== null; c = c.sibling, i++) {
    setBit(c, HiddenBit, i < primaryCount);
  }
  noteOffscreen();
  return wip.child;
}

// Decide what a <Suspense> boundary shows this pass — content, its fallback, or
// nothing (hidden, under a SuspenseList tail policy) — and the child list for that
// choice. Under a list the reveal order decides; otherwise its own showingFallback
// flag does. Split out of {@linkcode beginSuspense}.
function resolveSuspenseDisplay(
  wip: Fiber,
  inList: boolean,
): { display: "content" | "fallback" | "hidden"; children: VNodeChildren } {
  const display = inList
    ? wip.ext!.listState!.display!(wip)
    : hasBit(wip, ShowingFallbackBit)
    ? "fallback"
    : "content";
  const children = display === "content"
    ? (wip.vnode.props.children as VNodeChildren)
    : display === "fallback"
    ? (wip.vnode.props.fallback as VNodeChildren)
    : null; // hidden
  return { display, children };
}

// A "suspense" fiber: own id-scope fork point; picks content/fallback/hidden per
// SuspenseList reveal order (or its own showingFallback), and handles the Offscreen
// keep-mounted-but-hidden reveal dance. Split out of {@linkcode beginWork}.
function beginSuspense(wip: Fiber): Fiber | null {
  // A Suspense boundary is its own id scope (a fork point, like React): it takes
  // one slot in its parent, and its content's ids are rooted at that position —
  // so a streamed/isolated hole reproduces exactly the ids the client computes.
  if (wip.idScope === undefined) {
    wip.idScope = enterScope(wip.idParentScope ?? rootScope());
  }
  suspenseHydrationStep(wip, true);
  // Under a SuspenseList, reveal order decides whether this boundary may show
  // content yet, show its fallback, or stay hidden (tail policy).
  const st = wip.ext?.listState;
  const inList = st != null && st.revealOrder != null;
  if (inList) st!.members[wip.ext!.listIndex!] = wip;

  // Offscreen: an URGENT re-suspend of an already-revealed boundary. Keep the
  // primary subtree mounted-but-hidden and show the fallback alongside, so a
  // later reveal restores the SAME instances (state preserved) instead of
  // remounting.
  if (!inList && hasBit(wip, OffscreenBit) && hasBit(wip, ShowingFallbackBit)) {
    return beginSuspenseOffscreen(wip);
  }

  const { display, children } = resolveSuspenseDisplay(wip, inList);
  // A list member rendering content is (tentatively) ready; if its children then
  // suspend, handleThrow resets its slot to false for the ordering above.
  if (inList && display === "content") st!.ready[wip.ext!.listIndex!] = true;
  reconcileChildren(wip, children, wip.host, wip.boundary, wip.inherited);
  // Leaving Offscreen (revealing content): un-hide the primary fibers so they render, and
  // mark the boundary for the commit pass to restore their DOM. Each un-hidden fiber gets
  // this render's lane + a forced render: the hidden pass skipped it without consuming
  // lanes, but a primary that MOUNTED during the offscreen pass (a new key or type — the
  // re-suspend replaced the child) has never rendered and carries no lane of its own, so
  // without this the props-equal bailout would keep its empty committed subtree forever.
  if (!inList && display === "content" && wip.ext?.primaryCount != null) {
    revealOffscreenChildren(wip); // so the commit pass restores hiddenEls visibility
  }
  return wip.child;
}

// An "activity" fiber (`<Activity mode>`): with the offscreen runtime installed, hand off to
// it (hide/reveal the subtree, preserving state); without it (ungated, or `mode="visible"`
// with nothing to reveal) render children as a transparent passthrough — the historical
// shim. The runtime is import-gated through the seam, so a bundle that never renders an
// Activity keeps neither the offscreen begin logic nor this dependency. Split out of
// {@linkcode beginWork}.
function beginActivity(wip: Fiber): Fiber | null {
  const support = getActivitySupport();
  if (support) return support.begin(wip);
  reconcileChildren(
    wip,
    (wip.vnode.props?.children ?? null) as VNodeChildren,
    wip.host,
    wip.boundary,
    wip.inherited,
  );
  return wip.child;
}

// A "host" fiber (a DOM element), or a document tag a client root layout renders: with the
// singleton runtime installed (singleton-support.ts), that tag adopts the page's own element and
// begins like a Fragment, so its children flow into the container where the server's parsed
// markup already put them — hydration claims them in place.
function beginHost(wip: Fiber): Fiber | null {
  return getSingletonSupport()?.adopt(wip) ? beginFragment(wip) : beginElement(wip);
}

/**
 * The context a host element's children inherit: a `<form>`'s own `useFormStatus` signal over its
 * subtree (a form submits through a function action of its own or of one of its buttons'
 * `formAction`s: in an app that writes either, per the build's scan, every form gets one), and a
 * button with a function `formAction` takes its form's signal, which dom-props drives.
 */
function formStatusScope(wip: Fiber): Fiber["inherited"] {
  const props = wip.vnode.props ?? {};
  const scanned = typeof __DENEXT_FORM_ACTIONS__ === "undefined" || __DENEXT_FORM_ACTIONS__;
  if (wip.vnode.type === "form" && (scanned || typeof props.action === "function")) {
    const x = fiberExt(wip);
    x.formStatus ??= createFormStatusSignal();
    return new ContextScope(wip.inherited, FormStatusContext._id, x.formStatus);
  }
  if (scanned && typeof props.formAction === "function") {
    fiberExt(wip).formStatus = wip.inherited.get(FormStatusContext._id) as
      | FormStatusSignal
      | undefined;
  }
  return wip.inherited;
}

// A DOM element: claim its server node during hydration, and — for a `<form>` with a function action —
// establish a form-scoped pending signal seeded into descendant context so useFormStatus reads
// the nearest form. Split out of {@linkcode beginWork}.
function beginElement(wip: Fiber): Fiber | null {
  beginHostHydration(wip);
  const childInherited = formStatusScope(wip);
  reconcileChildren(
    wip,
    (wip.vnode.props?.children ?? null) as VNodeChildren,
    wip,
    wip.boundary,
    childInherited,
  );
  return wip.child;
}

// An "errorboundary" fiber: when it has caught an error, render the fallback (reporting
// to the PARENT boundary so an error in the fallback doesn't loop back here); otherwise
// render its children with itself as their boundary. Split out of {@linkcode beginWork}.
function beginErrorBoundary(wip: Fiber): Fiber | null {
  const error = wip.ext?.__error;
  if (error != null) {
    const Fallback = wip.vnode.props.fallback as (p: {
      error: Error;
      reset: () => void;
    }) => VNode;
    const fallbackVNode: VNode = {
      type: Fallback as unknown as VNode["type"],
      props: { error: toError(error), reset: () => resetBoundary(wip) },
      key: null,
    };
    reconcileChildren(wip, [fallbackVNode], wip.host, wip.boundary, wip.inherited);
  } else {
    reconcileChildren(
      wip,
      (wip.vnode.props?.children ?? null) as VNodeChildren,
      wip.host,
      wip,
      wip.inherited,
    );
  }
  return wip.child;
}

export function beginWork(wip: Fiber): Fiber | null {
  // Offscreen-hidden (a re-suspended boundary's preserved primary): do NOT render or
  // descend — keep the committed subtree mounted-as-is (a suspended child inside must
  // not re-throw) and DO NOT consume its lanes, so revealing it later re-renders with
  // the resolved data. Its DOM is hidden by the commit visibility pass.
  if ((wip.bits & HiddenBit) !== 0) {
    // The deferred render is real work even if no hook value changes meanwhile — exempt it
    // from the no-op state bailout when the reveal renders it.
    wip.bits |= ForceRenderBit;
    if (wip.alternate) wip.alternate.bits |= ForceRenderBit;
    return null;
  }
  const hasOwnUpdate = (wip.lanes & renderLanes) !== 0;
  wip.lanes &= ~renderLanes; // consume only the lanes this render is processing

  switch (wip.tag) {
    case "root": {
      reconcileChildren(
        wip,
        wip.ext?.pendingElement != null ? [wip.ext.pendingElement] : [],
        wip,
        null,
        wip.inherited,
      );
      return wip.child;
    }

    case "component":
      return beginComponent(wip, hasOwnUpdate);

    case "host":
      return beginHost(wip);

    case "fragment":
    case "singleton":
      return beginFragment(wip);

    case "portal": {
      wip.stateNode = wip.vnode.props.target as Element;
      notePortalTarget(wip.stateNode);
      listenOn(wip.stateNode); // the portal's events dispatch from its target (events.ts)
      reconcileChildren(
        wip,
        (wip.vnode.props?.children ?? null) as VNodeChildren,
        wip,
        wip.boundary,
        wip.inherited,
      );
      return wip.child;
    }

    case "suspense":
      return beginSuspense(wip);

    case "activity":
      return beginActivity(wip);

    case "errorboundary":
      return beginErrorBoundary(wip);

    case "text":
      return null;
  }
}
