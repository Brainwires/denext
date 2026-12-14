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
} from "../jsx/render-to-string.ts";
import {
  cssPropertyName,
  cssPropertyValue,
  dropsEmptyUrl,
  isBooleanishAttr,
  serializeStyle,
} from "../jsx/dom-attributes.ts";
import type { FormStatusSignal } from "../runtime/form-status.ts";
import { beginEventDispatch, endEventDispatch } from "./event-priority.ts";
import { addSyntheticEventMembers, delegates } from "./fiber/events.ts";
import { SVG_NAMESPACE } from "./fiber/fiber-utils.ts";
import { ERR_FORM_ACTIONS_OFF, reconcilerError } from "./fiber/errors.ts";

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
  devWarnings = on ? { html: warnDangerousHtml, url: warnRefusedUrl } : null;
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
  devWarnings?.html(el.tagName.toLowerCase());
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
  if (oldValue !== value) setValue(el, name, value, oldValue);
}

/** A changed non-function prop: a form default, a style object, else an attribute. */
function setValue(el: Element, name: string, value: unknown, oldValue: unknown): void {
  if (name === "defaultValue" || name === "defaultChecked") {
    return setFormDefault(el, name, value, oldValue);
  }
  // Style objects are patched per-property (diffed against the old object) so foreign
  // inline properties — floating-ui's `--available-*`/`--anchor-*` vars, any imperative
  // `element.style` write — survive re-renders. A whole-attribute rewrite would wipe them
  // and drive a reposition loop. String styles fall through to setAttribute.
  if (name === "style" && (value === null || typeof value === "object")) {
    const prev = oldValue !== null && typeof oldValue === "object"
      ? oldValue as Record<string, unknown>
      : undefined;
    return patchStyle(el, prev, (value ?? undefined) as Record<string, unknown> | undefined);
  }
  setAttribute(el, name, value);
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

/**
 * Select a freshly mounted `<select>`'s options from its `value` (else `defaultValue`), once
 * its options are in it — react-dom's postMountWrapper. Later `defaultValue` changes don't apply.
 */
export function initSelect(el: Element, props: Record<string, unknown>): void {
  const v = props.value ?? props.defaultValue;
  if (v == null) return;
  const want = [v].flat().map(String);
  for (const o of (el as HTMLSelectElement).options) {
    const on = want.includes(o.value);
    if (on || props.multiple) o.selected = on;
  }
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
): void {
  removeClearedProps(el, state, oldProps, newProps);
  // Refs: attach/detach with React-19 semantics (support cleanup-returning callback refs;
  // detach the old ref when it changes). Handled outside the loop so the previous and next
  // ref can be compared. A fresh MOUNT skips this (`attachRef: false`) and defers the ref to
  // the commit phase (see `RefAttach`) — a ref callback must not fire during `completeWork`.
  if (attachRef) updateRef(state, oldProps.ref, newProps.ref, el);
  for (const name in newProps) {
    if (!hasOwn.call(newProps, name) || isReconcilerProp(name)) continue;
    const next = newProps[name];
    if (next === undefined) continue;
    setProp(el, state, name, next, oldProps[name], onError);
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
  const arm = () => armForm((el as ActionEl).form);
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
  const site = submitter?.__dnxFA ?? form.__dnxFA;
  if (!site) return;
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

const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";

/** React camelCase aliases for XML/XLink namespaced SVG attributes. */
const NAMESPACED_ATTR_ALIASES: Readonly<Record<string, string>> = {
  xlinkActuate: "xlink:actuate",
  xlinkArcrole: "xlink:arcrole",
  xlinkHref: "xlink:href",
  xlinkRole: "xlink:role",
  xlinkShow: "xlink:show",
  xlinkTitle: "xlink:title",
  xlinkType: "xlink:type",
  xmlBase: "xml:base",
  xmlLang: "xml:lang",
  xmlSpace: "xml:space",
  xmlnsXlink: "xmlns:xlink",
};

/** Namespace URI for a prefixed XML/XLink attribute name, or null for unprefixed attributes. */
function attrNamespace(attr: string): string | null {
  if (attr.startsWith("xlink:")) return XLINK_NAMESPACE;
  if (attr.startsWith("xml:")) return XML_NAMESPACE;
  if (attr.startsWith("xmlns:")) return XMLNS_NAMESPACE;
  return null;
}

/** Set an attribute (using `setAttributeNS` for `xlink:`/`xml:`/`xmlns:` namespaced attrs). */
function writeDomAttribute(el: Element, attr: string, value: string): void {
  const ns = attrNamespace(attr);
  if (ns && typeof el.setAttributeNS === "function") el.setAttributeNS(ns, attr, value);
  else el.setAttribute(attr, value);
}

/** Remove an attribute (using `removeAttributeNS` for `xlink:`/`xml:`/`xmlns:` namespaced attrs). */
function removeDomAttribute(el: Element, attr: string): void {
  const ns = attrNamespace(attr);
  if (ns && typeof el.removeAttributeNS === "function") {
    el.removeAttributeNS(ns, attr.slice(attr.indexOf(":") + 1));
  } else el.removeAttribute(attr);
}

function normalizeAttr(name: string): string {
  if (name === "className") return "class";
  if (name === "htmlFor") return "for";
  if (hasOwn.call(NAMESPACED_ATTR_ALIASES, name)) return NAMESPACED_ATTR_ALIASES[name];
  return name;
}

// SVG attributes that are genuinely camelCase in the DOM and must NOT be kebab-cased.
// Everything else camelCase on an SVG element is a React-style presentation attribute
// (strokeWidth → stroke-width, strokeLinecap → stroke-linecap, …) that SVG spells with
// hyphens; without the conversion the attribute is ignored and the graphic renders with
// the wrong (default) stroke/fill/etc — e.g. lucide icons come out hairline-thin.
const SVG_KEEP_CAMELCASE = /* @__PURE__ */ new Set(
  // One space-separated string: a fraction of an array literal's bytes in every bundle.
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

/**
 * Map a React prop name to the actual DOM attribute name for `el`. Handles
 * `className`/`htmlFor`, and — on SVG/MathML elements — converts React's camelCase
 * presentation attributes to the hyphenated names SVG expects (keeping the structural
 * camelCase attributes like `viewBox` as-is).
 */
export function domAttrName(el: Element, name: string): string {
  const base = normalizeAttr(name);
  if (base.includes(":")) return base;
  if (
    el.namespaceURI === SVG_NAMESPACE && /[a-z][A-Z]/.test(base) &&
    !SVG_KEEP_CAMELCASE.has(base) && !base.startsWith("data") && !base.startsWith("aria")
  ) {
    return base.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  }
  return base;
}

/** Sync a controlled `<select>`'s selected `<option>`s from a scalar or array `value`. */
function setSelectValue(el: Element, value: unknown): void {
  const sel = el as HTMLSelectElement;
  if (Array.isArray(value)) {
    const want = value.map(String);
    if (sel.options) {
      for (const o of sel.options) o.selected = want.includes(o.value);
    }
    return;
  }
  if ("value" in el) (el as unknown as { value: unknown }).value = value;
  if (sel.options) {
    const str = String(value);
    for (const o of sel.options) {
      if (o.value === str) o.selected = true;
    }
  }
}

function shouldDropAttr(name: string, value: unknown, tag: string): boolean {
  if (value == null || value === false) return true;
  if ((name === "src" || name === "href") && typeof value === "boolean") return true;
  return dropsEmptyUrl(name, value, tag);
}

function syncCheckedProp(el: Element, attr: string, checked: boolean): void {
  if (attr === "checked" && "checked" in el) {
    (el as unknown as { checked: boolean }).checked = checked;
  }
}

function setAttribute(el: Element, name: string, value: unknown): void {
  const attr = domAttrName(el, name);
  // Skip unsafe names: the DOM throws on them, and they must not reach markup.
  if (!isValidAttrName(attr)) return;
  // Booleanish attributes (`aria-*`, `data-*`, `draggable`, `spellCheck`, …) take a boolean
  // as the string "true"/"false", as React does (`<input spellCheck={false}>` must write
  // `spellcheck="false"`, not drop the attribute). Tested on the prop name, as SSR does.
  if (typeof value === "boolean" && isBooleanishAttr(name)) value = String(value);
  const tag = el.tagName.toLowerCase();
  // React removes a boolean or an empty `src`/`href` (except `<a href="">`, a reload link).
  if (shouldDropAttr(name, value, tag)) {
    syncCheckedProp(el, attr, false);
    removeDomAttribute(el, attr);
    return;
  }
  if (value === true) {
    syncCheckedProp(el, attr, true);
    writeDomAttribute(el, attr, "");
    return;
  }
  if (attr === "style" && typeof value === "object") {
    // Patch per-property (preserving foreign inline props) rather than rewriting the
    // whole attribute. applyProps handles the diff against the old style; a direct
    // caller lands here with no previous object, so this only adds/updates keys.
    patchStyle(el, undefined, value as Record<string, unknown>);
    return;
  }
  if (attr === "value") {
    if (tag === "select") {
      setSelectValue(el, value);
      return;
    }
    // Reflect form values onto the property too so inputs stay controlled.
    if ("value" in el) (el as unknown as { value: unknown }).value = value;
  }
  // Drop a dangerous URL scheme (javascript:/vbscript:/executable data:) before
  // it reaches a URL-bearing attribute — the same guard the SSR serializer applies.
  const str = String(value);
  if (refusesUrlAttr(tag, attr, str)) {
    devWarnings?.url(attr, str);
    removeDomAttribute(el, attr);
    return;
  }
  writeDomAttribute(el, attr, str);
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
