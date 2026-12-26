// Shared DOM prop/attribute/event/ref application, used by both the recursive
// reconciler and the fiber reconciler. Every function takes the target element
// explicitly plus a small mutable {@link HostState} bag (listeners + the attached
// ref and its cleanup), so it works against either reconciler's node type. Event
// and form-action handlers route thrown/rejected errors through an injected
// `onError` callback, keeping error-boundary routing renderer-specific.

import {
  isValidAttrName,
  refusesUrlAttr,
  warnDangerousHtml,
  warnRefusedUrl,
} from "../jsx/attr-security.ts";
import {
  cssPropertyName,
  cssPropertyValue,
  dropsEmptyUrl,
  isBooleanishAttr,
  serializeStyle,
} from "../jsx/dom-attributes.ts";
import type { FormStatusSignal } from "../runtime/form-status.ts";
import { beginEventDispatch, endEventDispatch } from "./event-priority.ts";
import { fiberForNode } from "./dom-fiber-map.ts";
import { addSyntheticEventMembers, delegates } from "./fiber/events.ts";
import { ERR_FORM_ACTIONS_OFF, reconcilerError } from "./fiber/errors.ts";
import type { SvgRuntime } from "./svg-runtime.ts";

declare const __DENEXT_DEV__: boolean | undefined;

/** The mutable host bookkeeping both reconcilers' node types satisfy. */
export interface HostState {
  /** Attached event listeners, keyed by React prop name — created by the first one, so an
   * element without handlers carries no map. */
  listeners?: Map<string, EventListener>;
  /** The ref currently attached to this element. */
  attachedRef?: unknown;
  /** The cleanup a React-19 callback ref returned (invoked on change/unmount). */
  refCleanup?: (() => void) | void;
  /** For a `<form action={fn}>`: the form-scoped pending signal (useFormStatus), on the
   * fiber's rarely-used-state extension. */
  ext?: { formStatus?: FormStatusSignal };
}

/** Routes an error thrown by an event/form-action handler to a boundary. */
export type ErrorRouter = (error: unknown) => void;

/** Props that are never DOM attributes: reconciler-owned names and framework-internal markers. */
function isReconcilerProp(name: string): boolean {
  return name === "children" || name === "key" || name === "ref" ||
    name === "suppressHydrationWarning" || name.startsWith("__dnx");
}

function isEventProp(name: string): boolean {
  return /^on[A-Z]/.test(name);
}

function isFormActionProp(name: string, value: unknown): boolean {
  return (name === "action" || name === "formAction") && typeof value === "function";
}

/** Drop a function-valued form action (setFormAction): its site, and a button's arming click. */
function removeFormAction(el: Element, state: HostState): void {
  delete (el as ActionEl).__dnxFA;
  const existing = state.listeners?.get("submit");
  if (!existing) return;
  el.removeEventListener("click", existing);
  state.listeners!.delete("submit");
}

/** Undo one prop that is gone (or replaced) in the new props. */
function removeProp(el: Element, state: HostState, name: string, oldValue: unknown): void {
  if (isEventProp(name)) return removeListener(el, state, name);
  // Dropping a function-valued form action must remove its listener, not just the attribute.
  // (Each form-action site reads the build gate itself: a define folds only a bare read.)
  if (
    (typeof __DENEXT_FORM_ACTIONS__ === "undefined" || __DENEXT_FORM_ACTIONS__) &&
    isFormActionProp(name, oldValue)
  ) return removeFormAction(el, state);
  removeValue(el, name, oldValue);
}

/** Undo a gone non-function prop: raw HTML, the style properties denext set, else the attribute. */
function removeValue(el: Element, name: string, oldValue: unknown): void {
  // The prop is gone: drop the raw HTML so reconciled children can take over.
  if (name === "dangerouslySetInnerHTML") {
    el.innerHTML = "";
    return;
  }
  // Remove only the style properties denext set — never the whole attribute, so inline
  // properties written outside the render (e.g. floating-ui's CSS vars) live.
  if (name === "style" && oldValue !== null && typeof oldValue === "object") {
    return patchStyle(el, oldValue as Record<string, unknown>, undefined);
  }
  const attr = domAttrName(el, name);
  if (isValidAttrName(attr)) removeDomAttribute(el, attr);
}

/**
 * The dev-only prop warnings (a `dangerouslySetInnerHTML` XSS sink, a refused dangerous URL),
 * installed by the dev entries ({@linkcode installDomPropWarnings}, via `installDevtools`) so a
 * production bundle carries neither message. Null in production: each call site is one `?.`.
 */
let devWarnings: {
  html(tag: string): void;
  url(attr: string, value: string): void;
} | null = null;

/** Install (or, with `false`, remove) the dev-only prop warnings. Called from the dev path. */
export function installDomPropWarnings(on = true): void {
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    devWarnings = on ? { html: warnDangerousHtml, url: warnRefusedUrl } : null;
  }
}

/** The `__html` of a `dangerouslySetInnerHTML` value (undefined when there is none). */
function htmlOf(value: unknown): unknown {
  return (value as { __html?: unknown } | null | undefined)?.__html;
}

/** Raw HTML injection (React parity): apply innerHTML; warn (dev) about the XSS sink. */
function applyDangerousHtml(el: Element, value: unknown): void {
  const html = htmlOf(value);
  if (html == null) {
    el.innerHTML = "";
    return;
  }
  if (typeof html !== "string") return;
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    devWarnings?.html(el.tagName.toLowerCase());
  }
  el.innerHTML = html;
}

/** Apply one new/changed prop. */
function setProp(
  el: Element,
  state: HostState,
  name: string,
  value: unknown,
  oldValue: unknown,
  onError: ErrorRouter,
  hydrating: boolean,
): void {
  if (isEventProp(name)) {
    return setListener(el, state, name, value as EventListener | undefined, onError);
  }
  // A form `action={fn}` (React 19 form action / useActionState dispatch): intercept
  // submit and call the action with the form's FormData. Off (a define the build sets from a
  // scan of the app's sources for `action` / `formAction`) in an app that never writes one.
  // In a build whose scan saw no form action the form would submit natively: say so instead.
  if (isFormActionProp(name, value)) {
    if (typeof __DENEXT_FORM_ACTIONS__ === "undefined" || __DENEXT_FORM_ACTIONS__) {
      return setFormAction(el, state, value as (payload: unknown) => void, onError);
    }
    reportError(reconcilerError(ERR_FORM_ACTIONS_OFF, name));
  } else if (
    (typeof __DENEXT_FORM_ACTIONS__ === "undefined" || __DENEXT_FORM_ACTIONS__) &&
    isFormActionProp(name, oldValue)
  ) {
    // Switched from `action={fn}` to a string URL or null: tear down the function action first.
    removeFormAction(el, state);
  }
  // Compared by `__html` (React parity): a fresh `{ __html }` object of the same markup each
  // render must not re-create the nodes.
  if (name === "dangerouslySetInnerHTML") {
    if (htmlOf(oldValue) !== htmlOf(value)) applyDangerousHtml(el, value);
    return;
  }
  if (typeof value === "function") return; // non-event function props aren't attrs
  if (oldValue !== value) setValue(el, name, value, oldValue, hydrating);
}

function setStyleProp(
  el: Element,
  value: Record<string, unknown> | null,
  oldValue: unknown,
  hydrating: boolean,
): void {
  if (hydrating) {
    const css = value ? serializeStyle(value) : "";
    if (el.getAttribute("style") === (css || null)) return;
  }
  const prev = oldValue !== null && typeof oldValue === "object"
    ? oldValue as Record<string, unknown>
    : undefined;
  patchStyle(el, prev, value ?? undefined);
}

/** A changed non-function prop: a form default, a style object, else an attribute. */
function setValue(
  el: Element,
  name: string,
  value: unknown,
  oldValue: unknown,
  hydrating: boolean,
): void {
  if (name === "defaultValue" || name === "defaultChecked") {
    return setFormDefault(el, name, value, oldValue);
  }
  // Style objects are patched per-property (diffed against the old object) so foreign
  // inline properties — floating-ui's `--available-*`/`--anchor-*` vars, any imperative
  // `element.style` write — survive re-renders. A whole-attribute rewrite would wipe them
  // and drive a reposition loop. String styles fall through to setAttribute.
  if (name === "style" && (value === null || typeof value === "object")) {
    return setStyleProp(el, value as Record<string, unknown> | null, oldValue, hydrating);
  }
  setAttribute(el, name, value, hydrating);
}

/**
 * `defaultValue` / `defaultChecked` (react-dom's ReactDOMInput / ReactDOMTextarea) are never
 * attributes of their own. An `<input>` takes them through its own properties, which reflect its
 * `value` / `checked` attributes: the field shows them until the user edits it (an update
 * re-seeds the attribute, as react-dom's does, and never touches an edited value). A
 * `<textarea>` takes its default as its value once, at mount (keeping text the user typed before
 * hydration); a `<select>`'s is {@link initSelect}'s. Other elements drop them.
 */
function setFormDefault(el: Element, name: string, value: unknown, oldValue: unknown): void {
  if (value == null || !(name in el)) return;
  const field = el as unknown as Record<string, unknown>;
  if (el.tagName !== "TEXTAREA") field[name] = value;
  else if (oldValue === undefined) field.value = field.value || String(value);
}

/** Sync a `<select>`'s selected `<option>`s from a scalar or array `value`. */
function syncSelect(el: Element, value: unknown, multiple: boolean): void {
  if (!Array.isArray(value) && "value" in el) (el as unknown as { value: unknown }).value = value;
  const opts = (el as HTMLSelectElement).options;
  if (!opts) return;
  const want = [value].flat().map(String);
  for (const o of opts) {
    const on = want.includes(o.value);
    if (on || multiple) o.selected = on;
  }
}

/**
 * Select a freshly mounted `<select>`'s options from its `value` (else `defaultValue`), once
 * its options are in it — react-dom's postMountWrapper. Later `defaultValue` changes don't apply.
 */
export function initSelect(el: Element, props: Record<string, unknown>): void {
  const v = props.value ?? props.defaultValue;
  if (v != null) syncSelect(el, v, !!props.multiple);
}

function removeClearedProps(
  el: Element,
  state: HostState,
  oldProps: Record<string, unknown>,
  newProps: Record<string, unknown>,
): void {
  // Remove props gone or explicitly cleared to `undefined`. (`for…in` + own-key check:
  // Object.keys' keys, in its order, without the array — applyProps runs for every element.)
  for (const name in oldProps) {
    if (!hasOwn.call(oldProps, name) || isReconcilerProp(name)) continue;
    if (hasOwn.call(newProps, name) && newProps[name] !== undefined) continue;
    if (oldProps[name] !== undefined) removeProp(el, state, name, oldProps[name]);
  }
}

export function applyProps(
  el: Element,
  state: HostState,
  oldProps: Record<string, unknown>,
  newProps: Record<string, unknown>,
  onError: ErrorRouter,
  attachRef = true,
  hydrating = false,
): void {
  if (!hydrating) removeClearedProps(el, state, oldProps, newProps);
  // Refs: attach/detach with React-19 semantics (support cleanup-returning callback refs;
  // detach the old ref when it changes). Handled outside the loop so the previous and next
  // ref can be compared. A fresh MOUNT skips this (`attachRef: false`) and defers the ref to
  // the commit phase (see `RefAttach`) — a ref callback must not fire during `completeWork`.
  if (attachRef) updateRef(state, oldProps.ref, newProps.ref, el);
  for (const name in newProps) {
    if (!hasOwn.call(newProps, name) || isReconcilerProp(name)) continue;
    const next = newProps[name];
    if (next === undefined) continue;
    setProp(el, state, name, next, oldProps[name], onError, hydrating);
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

/** The props of an element that had none (a fresh mount's "old" props); never written. */
export const NO_PROPS: Record<string, unknown> = Object.freeze({});

/** Where a function-valued form action is set: its action, error route and host state. */
export type FormActionSite = readonly [(payload: unknown) => void, ErrorRouter, HostState];

/** A form or submit button carrying a function-valued action. */
type ActionEl = Element & { __dnxFA?: FormActionSite; form?: ArmedForm | null };

/** A form whose submit denext intercepts (one listener per form, however many actions). */
type ArmedForm = HTMLFormElement & { __dnxFA?: FormActionSite; __dnxFS?: true };

/** A submit that waited for the form-action runtime: what was submitted, taken at the submit. */
export interface HeldSubmit {
  /** The submitted `FormData` (the submitter's name/value included), or undefined. */
  readonly data: unknown;
}

/** Runs one submit of a function-valued form action (form-action.ts's `runFormAction`). */
export type FormActionRunner = (
  event: Event,
  form: HTMLFormElement,
  site: FormActionSite,
  held?: HeldSubmit,
) => void;

/**
 * The form-action runtime, installed by form-action.ts when it loads. Null until a
 * function-valued `action` first renders: an app with no such form never loads it.
 */
let runFormAction: FormActionRunner | null = null;
let formActionLoad: Promise<void> | undefined;

/** Install (or clear, with `null`) the form-action runtime. */
export function setFormActionRunner(runner: FormActionRunner | null): void {
  runFormAction = runner;
  if (!runner) formActionLoad = undefined;
}

/**
 * Load and install the form-action runtime (form-action.ts): one coalesced import, retried on
 * the next use after a failure. Rendering a function-valued `action` calls it; a test that
 * submits right after its first render awaits it up front.
 *
 * @returns Resolves once the runtime is installed.
 */
export function installFormActions(): Promise<void> {
  formActionLoad ??= import("./form-action.ts").then((m) => {
    runFormAction = m.runFormAction;
  }, (err) => {
    formActionLoad = undefined;
    throw err;
  });
  return formActionLoad;
}

/**
 * Wire a function-valued form `action` / `formAction`. The submit is always intercepted, at the
 * form (the submit event fires there, never at a button): a form's own action arms the form; a
 * submit button's `formAction` arms its form once the button is in it (after this commit) and
 * again on a click, so a submit through the button runs the button's action however it starts
 * (a click, Enter, `form.requestSubmit(button)`). The call itself is the on-demand
 * form-action.ts, whose load starts as soon as such an action renders.
 */
function setFormAction(
  el: Element,
  state: HostState,
  action: (payload: unknown) => void,
  onError: ErrorRouter,
): void {
  removeFormAction(el, state);
  if (!runFormAction) installFormActions().catch(() => {}); // a submit retries and reports it
  (el as ActionEl).__dnxFA = [action, onError, state];
  if (el.tagName == "FORM") return armForm(el as ArmedForm);
  const arm = () => armForm((el as ActionEl).form ?? (el.closest?.("form") as ArmedForm | null));
  queueMicrotask(arm);
  el.addEventListener("click", arm);
  (state.listeners ??= new Map()).set("submit", arm);
}

/** Listen for `form`'s submits (once). */
function armForm(form: ArmedForm | null | undefined): void {
  if (!form || form.__dnxFS) return;
  form.__dnxFS = true;
  form.addEventListener("submit", (event) => formSubmit(event, form));
}

/**
 * An armed form's submit: the submitting button's `formAction`, else the form's own `action`
 * (React's rule); neither leaves the submit native. A submit that beats the form-action runtime
 * is held for it (never sent natively), with its `FormData` and its form's `useFormStatus` pending
 * state taken now.
 */
function formSubmit(event: Event, form: ArmedForm): void {
  const submitter = (event as SubmitEvent).submitter as ActionEl | null;
  const raw = submitter?.__dnxFA ?? form.__dnxFA;
  if (!raw) return;
  const formState = fiberForNode(form) as HostState | undefined;
  const site: FormActionSite = formState?.ext?.formStatus ? [raw[0], raw[1], formState] : raw;
  event.preventDefault();
  if (runFormAction) return runFormAction(event, form, site);
  let data: unknown;
  try {
    data = new FormData(form, submitter as HTMLElement | null);
  } catch { /* no FormData here (a test shim) */ }
  const sig = site[2].ext?.formStatus;
  const pending = (by: number) => {
    if (!sig) return;
    sig.pending += by;
    sig.listeners.forEach((l) => l());
  };
  pending(1);
  installFormActions().then(() => runFormAction!(event, form, site, { data }), (err) => {
    pending(-1);
    site[1](err);
  });
}

/**
 * Attach `newRef` to `el` and detach `oldRef`, following React 19 ref semantics:
 * a callback ref may return a cleanup function (invoked on detach instead of
 * calling the ref with `null`); object refs get `.current` set/cleared. No-ops
 * when the ref is unchanged, so the same ref stays attached across re-renders.
 */
export function updateRef(state: HostState, oldRef: unknown, newRef: unknown, el: Element): void {
  if (Object.is(oldRef, newRef)) return;
  detachRef(state);
  if (newRef == null) return;
  if (typeof newRef === "function") {
    const cleanup = newRef(el);
    state.refCleanup = typeof cleanup === "function" ? cleanup : undefined;
  } else if (typeof newRef === "object") {
    (newRef as { current: unknown }).current = el;
  }
  state.attachedRef = newRef;
}

/** Detach the ref currently attached to `state` (cleanup fn, or clear/null it). */
export function detachRef(state: HostState): void {
  const ref = state.attachedRef;
  if (ref == null) return;
  if (typeof state.refCleanup === "function") {
    state.refCleanup();
  } else if (typeof ref === "function") {
    ref(null);
  } else if (typeof ref === "object") {
    (ref as { current: unknown }).current = null;
  }
  state.refCleanup = undefined;
  state.attachedRef = undefined;
}

/**
 * React's event-prop names don't always match DOM event types. Map the ones that
 * differ (keyed by the lowercased React name, minus `on`/`Capture`): React's
 * `onChange` is the DOM **`input`** event (fires per keystroke, not on blur),
 * `onDoubleClick` is `dblclick`, and `onFocus` / `onBlur` are the bubbling `focusin` /
 * `focusout` (React 17+). Everything else lowercases directly.
 */
const REACT_EVENT_MAP: Record<string, string> = {
  change: "input",
  doubleclick: "dblclick",
  focus: "focusin",
  blur: "focusout",
};

interface ParsedEvent {
  /** The DOM event type to (un)register. */
  type: string;
  /** Whether this is a capture-phase handler (`on*Capture`). */
  capture: boolean;
}

/** Parse an `on*` prop into its DOM event type and capture flag. */
function parseEvent(prop: string): ParsedEvent {
  let name = prop.slice(2); // strip "on"
  let capture = false;
  if (name.endsWith("Capture")) {
    capture = true;
    name = name.slice(0, -"Capture".length);
  }
  const lower = name.toLowerCase();
  return { type: REACT_EVENT_MAP[lower] ?? lower, capture };
}

/**
 * `handler` wrapped so a throw in it routes to the nearest error boundary (React can't catch
 * event-handler errors; denext can). Built here rather than inline in {@linkcode setListener},
 * which runs for every `on*` prop — delegated ones included — and would otherwise allocate
 * the closure's context on each call.
 */
function guardedListener(handler: EventListener, onError: ErrorRouter): EventListener {
  return (event) => {
    // A state update enqueued synchronously in a DOM event handler is urgent and
    // must keep its priority even while an async transition is pending, and one from a
    // discrete event (a click, a key press) runs its effects before the next input — see
    // event-priority.ts + the reconciler's scheduleUpdate.
    const d = beginEventDispatch(event.type);
    try {
      addSyntheticEventMembers(event);
      const r = handler(event) as unknown;
      if (r && typeof (r as { then?: unknown }).then === "function") {
        (r as Promise<unknown>).then(undefined, (err) => onError(err));
      }
    } catch (err) {
      onError(err);
    } finally {
      endEventDispatch(d);
    }
  };
}

function setListener(
  el: Element,
  state: HostState,
  prop: string,
  handler: EventListener | undefined,
  onError: ErrorRouter,
): void {
  const ev = parseEvent(prop);
  const key = prop; // key by React prop name so distinct props never collide
  const existing = state.listeners?.get(key);
  if (existing) el.removeEventListener(ev.type, existing, ev.capture);
  if (typeof handler === "function") {
    // A bubbling event (touch and wheel included) is dispatched from the root / portal
    // container (fiber/events.ts), which reads the element's committed props: nothing to
    // attach here.
    if (delegates(ev.type, ev.capture, prop)) return;
    const wrapped = guardedListener(handler, onError);
    el.addEventListener(ev.type, wrapped, ev.capture);
    (state.listeners ??= new Map()).set(key, wrapped);
  } else if (existing) {
    state.listeners!.delete(key);
  }
}

function removeListener(el: Element, state: HostState, prop: string): void {
  const ev = parseEvent(prop);
  const key = prop; // key by React prop name so distinct props never collide
  const existing = state.listeners?.get(key);
  if (existing) {
    el.removeEventListener(ev.type, existing, ev.capture);
    state.listeners!.delete(key);
  }
}

/**
 * On-demand SVG/MathML attribute runtime (`svg-runtime.ts`). In production builds
 * (`__DENEXT_DEV__ === false`), null until the first `<svg>` or `<math>` triggers
 * {@linkcode loadSvgRuntime}; in dev/test, initialized synchronously on first use without
 * statically importing `svg-runtime.ts` (which would hoist the chunk into the startup graph).
 */
let svgRuntime: SvgRuntime | null = null;
let svgRuntimeLoad: Promise<void> | undefined;

const FALLBACK_SVG: SvgRuntime = {
  attrName: (_el, name) => name,
  writeAttr: (el, attr, value) => el.setAttribute(attr, value),
  removeAttr: (el, attr) => el.removeAttribute(attr),
};

/** Install (or clear, with `null`) the SVG/MathML attribute runtime. */
export function setSvgRuntime(rt: SvgRuntime | null): void {
  svgRuntime = rt;
  if (!rt) svgRuntimeLoad = undefined;
}

/** Whether the SVG/MathML attribute runtime is currently installed. */
export function hasSvgRuntime(): boolean {
  return svgRuntime !== null;
}

/**
 * Load and install the on-demand SVG/MathML attribute runtime (`svg-runtime-*` chunk).
 * Coalesced into one import; a failed load installs a plain-attribute fallback so the
 * suspended render retries instead of suspending forever.
 */
export function loadSvgRuntime(): Promise<void> {
  svgRuntimeLoad ??= import("./svg-runtime.ts").then((m) => {
    svgRuntime = m.svgRuntime;
  }, () => {
    svgRuntime = FALLBACK_SVG;
  });
  return svgRuntimeLoad;
}

/** Dev/test-only eager SVG runtime (dead-code-eliminated when `__DENEXT_DEV__ === false`). */
function createDevSvgRuntime(): SvgRuntime {
  const svgNs = "http://www.w3.org/2000/svg";
  const nsUris: Record<string, string> = {
    xlink: "http://www.w3.org/1999/xlink",
    xml: "http://www.w3.org/XML/1998/namespace",
    xmlns: "http://www.w3.org/2000/xmlns/",
  };
  const nsAlias = /^(xlink|xmlns|xml)([A-Z][a-z]+)$/;
  const keepCamel = new Set(
    ("viewBox preserveAspectRatio attributeName attributeType baseFrequency baseProfile " +
      "calcMode clipPathUnits diffuseConstant edgeMode filterUnits gradientTransform " +
      "gradientUnits kernelMatrix kernelUnitLength keyPoints keySplines keyTimes lengthAdjust " +
      "limitingConeAngle markerHeight markerUnits markerWidth maskContentUnits maskUnits " +
      "numOctaves pathLength patternContentUnits patternTransform patternUnits pointsAtX " +
      "pointsAtY pointsAtZ primitiveUnits refX refY repeatCount repeatDur requiredExtensions " +
      "specularConstant specularExponent spreadMethod startOffset stdDeviation stitchTiles " +
      "surfaceScale systemLanguage tableValues targetX targetY textLength viewTarget " +
      "xChannelSelector yChannelSelector zoomAndPan").split(" "),
  );
  return {
    attrName(el, name) {
      const m = nsAlias.exec(name);
      if (m) return `${m[1]}:${m[2].toLowerCase()}`;
      if (name.includes(":")) return name;
      if (
        el.namespaceURI === svgNs && /[a-z][A-Z]/.test(name) &&
        !keepCamel.has(name) && !name.startsWith("data") && !name.startsWith("aria")
      ) {
        return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
      }
      return name;
    },
    writeAttr(el, attr, value) {
      const i = attr.indexOf(":");
      const ns = i > 0 ? nsUris[attr.slice(0, i)] : undefined;
      if (ns && el.setAttributeNS) el.setAttributeNS(ns, attr, value);
      else el.setAttribute(attr, value);
    },
    removeAttr(el, attr) {
      const i = attr.indexOf(":");
      const ns = i > 0 ? nsUris[attr.slice(0, i)] : undefined;
      if (ns && el.removeAttributeNS) el.removeAttributeNS(ns, attr.slice(i + 1));
      else el.removeAttribute(attr);
    },
  };
}

function activeSvgRuntime(): SvgRuntime | null {
  if (svgRuntime) return svgRuntime;
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    return (svgRuntime = createDevSvgRuntime());
  }
  return null;
}

/** Set a DOM attribute, using `*AttributeNS` when the SVG runtime is installed. */
function writeDomAttribute(el: Element, attr: string, value: string): void {
  const rt = activeSvgRuntime();
  if (rt) rt.writeAttr(el, attr, value);
  else el.setAttribute(attr, value);
}

function removeDomAttribute(el: Element, attr: string): void {
  const rt = activeSvgRuntime();
  if (rt) rt.removeAttr(el, attr);
  else el.removeAttribute(attr);
}

/**
 * Map a React prop name to the actual DOM attribute name for `el`. Handles
 * `className`/`htmlFor`, and — on SVG/MathML elements — converts React's camelCase
 * presentation attributes to the hyphenated names SVG expects (keeping the structural
 * camelCase attributes like `viewBox` as-is).
 */
export function domAttrName(el: Element, name: string): string {
  if (name === "className") return "class";
  if (name === "htmlFor") return "for";
  const rt = activeSvgRuntime();
  return rt ? rt.attrName(el, name) : name;
}

function shouldDropAttr(name: string, value: unknown, tag: string): boolean {
  if (value == null || value === false) return true;
  if ((name === "src" || name === "href") && typeof value === "boolean") return true;
  return dropsEmptyUrl(name, value, tag);
}

function setBoolAttr(el: Element, attr: string, on: boolean, hydrating: boolean): void {
  const isChecked = attr === "checked" && "checked" in el;
  if (hydrating) {
    const domOn = on ? el.getAttribute(attr) === "" : !el.hasAttribute(attr);
    const propOk = !isChecked || Boolean((el as unknown as { checked: boolean }).checked) === on;
    if (domOn && propOk) return;
  }
  if (isChecked) (el as unknown as { checked: boolean }).checked = on;
  if (on) writeDomAttribute(el, attr, "");
  else removeDomAttribute(el, attr);
}

function setValueAttr(
  el: Element,
  tag: string,
  value: unknown,
  str: string,
  hydrating: boolean,
): boolean {
  if (tag === "select") {
    syncSelect(el, value, Array.isArray(value));
    return true;
  }
  const hasVal = "value" in el;
  if (
    hydrating && el.getAttribute("value") === str &&
    (!hasVal || String((el as unknown as { value: unknown }).value ?? "") === str)
  ) return true;
  if (hasVal) (el as unknown as { value: unknown }).value = value;
  return false;
}

function setStringAttr(
  el: Element,
  tag: string,
  attr: string,
  value: unknown,
  hydrating: boolean,
): void {
  const str = String(value);
  if (attr === "value" && setValueAttr(el, tag, value, str, hydrating)) return;
  if (refusesUrlAttr(tag, attr, str)) {
    if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) devWarnings?.url(attr, str);
    return removeDomAttribute(el, attr);
  }
  if (!hydrating || el.getAttribute(attr) !== str) writeDomAttribute(el, attr, str);
}

function setAttribute(el: Element, name: string, value: unknown, hydrating = false): void {
  const attr = domAttrName(el, name);
  if (!isValidAttrName(attr)) return;
  if (typeof value === "boolean" && isBooleanishAttr(name)) value = String(value);
  const tag = el.tagName.toLowerCase();
  if (shouldDropAttr(name, value, tag)) return setBoolAttr(el, attr, false, hydrating);
  if (value === true) return setBoolAttr(el, attr, true, hydrating);
  setStringAttr(el, tag, attr, value, hydrating);
}

/**
 * Apply a React `style` object to an element's inline style **per property**, diffing
 * against the previous style object, instead of rewriting the whole `style` attribute.
 *
 * This mirrors react-dom (which patches individual style properties and never touches
 * `style` wholesale) and is load-bearing for interop: libraries such as floating-ui set
 * CSS custom properties directly on the element (`element.style.setProperty('--available-height', …)`)
 * OUTSIDE of the render, and rely on React never clobbering them. A wholesale
 * `setAttribute("style", …)` on every commit erased those vars, which changed the
 * element's size (`max-height: var(--available-height)`), which fired floating-ui's
 * ResizeObserver, which repositioned and re-rendered — an infinite reposition loop that
 * made a popup flicker. Touching only the keys denext manages leaves foreign inline
 * properties intact, so positioning settles.
 */
export function patchStyle(
  el: Element,
  oldStyle: Record<string, unknown> | undefined,
  newStyle: Record<string, unknown> | undefined,
): void {
  const style = (el as unknown as { style?: CSSStyleDeclaration }).style;
  // No live CSSStyleDeclaration (e.g. a minimal test shim): fall back to the whole
  // attribute — the per-property preservation only matters against a real DOM anyway.
  if (!style || typeof style.setProperty !== "function") return setStyleAttribute(el, newStyle);
  removeStaleStyle(style, oldStyle ?? NO_PROPS, newStyle);
  applyChangedStyle(style, oldStyle, newStyle ?? NO_PROPS);
}

function setStyleAttribute(el: Element, newStyle: Record<string, unknown> | undefined): void {
  if (newStyle) el.setAttribute("style", serializeStyle(newStyle));
  else el.removeAttribute("style");
}

/** Remove properties that were set before but are gone now. */
function removeStaleStyle(
  style: CSSStyleDeclaration,
  oldStyle: Record<string, unknown>,
  newStyle: Record<string, unknown> | undefined,
): void {
  for (const prop in oldStyle) {
    if (!hasOwn.call(oldStyle, prop)) continue;
    if (!newStyle || !(prop in newStyle)) style.removeProperty(cssPropertyName(prop));
  }
}

/** Set changed/added properties (skip unchanged ones so we don't restart transitions). */
function applyChangedStyle(
  style: CSSStyleDeclaration,
  oldStyle: Record<string, unknown> | undefined,
  newStyle: Record<string, unknown>,
): void {
  for (const prop in newStyle) {
    if (!hasOwn.call(newStyle, prop)) continue;
    const value = newStyle[prop];
    if (oldStyle && oldStyle[prop] === value) continue;
    const name = cssPropertyName(prop);
    const css = cssPropertyValue(prop, value);
    if (css === null) style.removeProperty(name);
    else style.setProperty(name, css);
  }
}
