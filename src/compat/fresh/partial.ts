/**
 * `denext/fresh/partial` — Fresh's `<Partial>` and its client navigation on denext. A migrated
 * app imports `Partial` through `fresh/runtime`; `denext migrate` points that at an app module
 * that re-exports it from a `"use client"` file, so each `<Partial>` is a client component the
 * page's Flight payload carries with its server-rendered children.
 *
 * In the browser, inside an element with `f-client-nav` (and not under `f-client-nav="false"`):
 *
 * - a same-origin link fetches its `f-partial` URL (else its `href`) with `?fresh-partial=true`
 *   and swaps only the `<Partial>` regions the answer holds, then pushes `href`;
 * - a `<button f-partial="…">` that submits no form fetches that URL and swaps its partials,
 *   with no history entry;
 * - a `<form>` with an explicit `f-partial`, `action` or submitter `formaction` submits (GET or
 *   POST) to it and swaps the partials of the answer.
 *
 * Each region applies the answer's `mode`: `replace` (default) swaps the children, `append` and
 * `prepend` add them after or before what the region holds. An answer with no partials falls
 * back to a whole-page navigation. The request carries `x-denext-nav`, so denext answers with the
 * page's Flight payload, parsed through the app's client registry (the islands in a swapped
 * region hydrate as on any navigation).
 *
 * As in Fresh, the answer's head is merged into the page's before the regions swap (the tags its
 * tree rendered, which the server hoists out of the Flight tree and sends beside it): its
 * `<title>`, each `<meta>` (by `name`, `property`, `http-equiv` or `itemprop`; `charset` is left
 * alone) updated or added, each stylesheet `<link>` the page lacks added and loaded first, each
 * data `<script>` (JSON-LD and the like; never an executable one) added or updated, and each
 * `<style>` without an `id` added; nothing the page has is removed. Under an element with
 * `f-view-transition`, the swap runs inside `document.startViewTransition` where the browser has
 * it. Browser back / forward between the entries partial navigation made restores each region as
 * that entry left it (an `append` / `prepend` history included), its title and `<meta>` values,
 * and the entry's scroll position;
 * an entry this page load holds no record of (after a reload) is fetched as a partial request
 * whose regions apply in their modes, as Fresh's `popstate` handler does.
 *
 * @module
 */

import { Fragment, h } from "../../jsx/jsx-runtime.ts";
import type { VNode, VNodeChildren } from "../../jsx/types.ts";
import { useEffect, useRef, useState } from "../../runtime/hooks.ts";
import { emit, navigate, setSoftNavBlocker, subscribeLocation } from "../../client/navigation.ts";
import { flightParser } from "../../client/flight-nav.ts";
import { flushSync } from "../../client/reconciler.ts";
import {
  CLIENT_NAV_ATTR,
  PARTIAL_ATTR,
  PARTIAL_SEARCH_PARAM,
  VIEW_TRANSITION_ATTR,
} from "./constants.ts";

/** How a partial update merges into a region. */
export type PartialMode = "replace" | "prepend" | "append";

/** Props of {@link Partial}. */
export interface PartialProps {
  /** The region's name: an answer's `<Partial name>` replaces the region of that name. */
  name: string;
  /** How an update merges: replace the children (default), or add after / before them. */
  mode?: PartialMode;
  /** The region's content. */
  children?: VNodeChildren;
}

/** One block of a region's content: the server-rendered children, or one update. */
interface Chunk {
  key: string;
  children: VNodeChildren;
}

/** A region's updates, over the page generation & base children they were applied to. */
interface RegionState {
  gen: number;
  base: VNodeChildren;
  chunks: Chunk[];
}

/** A mounted region, by name. */
interface ActiveRegion {
  apply(mode: PartialMode, children: VNodeChildren, key: string | null): void;
  /** The updates the region shows (null: its server-rendered children). */
  snapshot(): RegionState | null;
  /** Whether {@link restore} can show `state` (its updates were made over these children). */
  canRestore(state: RegionState | null): boolean;
  /** Show a {@link snapshot} again. */
  restore(state: RegionState | null): void;
}

const ACTIVE = new Map<string, ActiveRegion>();
let updates = 0;
/** Incremented on every non-partial full-page navigation so regions reset across pages. */
let pageGen = 0;
/** True while `pushNavigation()` calls `emit()` so partial nav does not bump `pageGen`. */
let inPartialEmit = false;

function isVNodeLike(v: object): v is VNode {
  return "type" in v && "props" in v;
}

function sameProps(
  pa: Record<string, unknown>,
  pb: Record<string, unknown>,
  depth: number,
): boolean {
  const ka = Object.keys(pa);
  if (ka.length !== Object.keys(pb).length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(pb, k)) return false;
    const eq = k === "children" ? sameChildren(pa[k], pb[k], depth + 1) : Object.is(pa[k], pb[k]);
    if (!eq) return false;
  }
  return true;
}

/** Structural equality for VNode children so parent re-renders preserve partial regions. */
function sameChildren(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 16 || typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, idx) => sameChildren(item, b[idx], depth + 1));
  }
  if (!isVNodeLike(a) || !isVNodeLike(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  return sameProps(
    (a.props ?? {}) as Record<string, unknown>,
    (b.props ?? {}) as Record<string, unknown>,
    depth,
  );
}

/** Whether `state` still applies to the current page generation & base children. */
function matchesBase(state: RegionState, base: VNodeChildren): boolean {
  return state.gen === pageGen && sameChildren(state.base, base);
}

/** A region's content with one update merged in, the way `mode` says. */
function merged(
  prev: RegionState | null,
  base: VNodeChildren,
  mode: PartialMode,
  children: VNodeChildren,
  key: string | null,
): RegionState {
  const current = prev && matchesBase(prev, base) ? prev.chunks : [{ key: "", children: base }];
  if (mode === "replace") return { gen: pageGen, base, chunks: [{ key: key ?? "", children }] };
  const chunk = { key: key ?? `u${++updates}`, children };
  return {
    gen: pageGen,
    base,
    chunks: mode === "append" ? [...current, chunk] : [chunk, ...current],
  };
}

/**
 * Fresh's `<Partial>`: a named region of the page that partial navigation updates in place. It
 * renders its children; a navigation that re-renders the page (a full-page soft navigation)
 * resets it to the new children.
 *
 * @param props The region's name, merge mode and content.
 * @returns The region's content.
 */
export function Partial(props: PartialProps): VNode {
  const [state, setState] = useState<RegionState | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const shown = state && matchesBase(state, props.children) ? state : null;
  const committed = useRef(shown);
  committed.current = shown;
  useEffect(() => {
    installPartialNavigation();
    const canRestore = (s: RegionState | null) =>
      s === null || matchesBase(s, latest.current.children);
    const region: ActiveRegion = {
      apply: (mode, children, key) =>
        setState((prev) => merged(prev, latest.current.children, mode, children, key)),
      snapshot: () => committed.current,
      canRestore,
      restore: (s) => setState(s),
    };
    ACTIVE.set(props.name, region);
    return () => {
      if (ACTIVE.get(props.name) === region) ACTIVE.delete(props.name);
    };
  }, [props.name]);
  const chunks = shown ? shown.chunks : [{ key: "", children: props.children }];
  return h(Fragment, null, chunks.map((c) => h(Fragment, { key: c.key }, c.children)));
}

// ── The browser side ─────────────────────────────────────────────────────────

/** Whether client navigation is on for `el`: under `f-client-nav`, not `f-client-nav="false"`. */
function clientNavEnabled(el: Element): boolean {
  const setting = el.closest(`[${CLIENT_NAV_ATTR}]`);
  return setting !== null && setting.getAttribute(CLIENT_NAV_ATTR) !== "false";
}

/** A `<Partial>` in a parsed payload, with what it carries. */
interface FoundPartial {
  name: string;
  mode: PartialMode;
  key: string | null;
  children: VNodeChildren;
}

/**
 * The head elements an answer merges into the page's head (`<title>` travels as its title):
 * `<meta>` and `<link>` wherever they are (denext hoists them into the head), `<script>` and
 * `<style>` inside the answer's `<head>`, as Fresh reads them from the parsed document's head.
 */
const HEAD_TAGS = new Set(["meta", "link"]);
const HEAD_ONLY_TAGS = new Set(["script", "style"]);

/** Whether a head element of an answer is one {@link mergeHead} merges. */
function isMergedHeadTag(tag: string, inHead: boolean): boolean {
  return HEAD_TAGS.has(tag) || (inHead && HEAD_ONLY_TAGS.has(tag));
}

/**
 * The outermost `<Partial>` elements of a parsed tree, in document order, and (into `head`) the
 * head elements outside them (an `<svg>`'s content is not searched).
 */
function collectPartials(
  node: unknown,
  out: FoundPartial[],
  head?: VNode[],
  inHead = false,
): FoundPartial[] {
  if (Array.isArray(node)) {
    for (const child of node) collectPartials(child, out, head, inHead);
  } else if (node !== null && typeof node === "object" && "props" in node) {
    collectElement(node as VNode, out, head, inHead);
  }
  return out;
}

/** {@link collectPartials} for one element: a `<Partial>`, a head element, or its children. */
function collectElement(v: VNode, out: FoundPartial[], head: VNode[] | undefined, inHead: boolean) {
  const props = v.props as { name?: unknown; mode?: PartialMode; children?: VNodeChildren };
  if (v.type === Partial && typeof props.name === "string") {
    out.push({
      name: props.name,
      mode: props.mode ?? "replace",
      key: v.key == null ? null : String(v.key),
      children: props.children,
    });
  } else if (typeof v.type === "string" && isMergedHeadTag(v.type, inHead)) {
    head?.push(v);
  } else if (v.type !== "svg") {
    collectPartials(props.children, out, head, inHead || v.type === "head");
  }
}

// ── The answer's head ────────────────────────────────────────────────────────

/** JSX prop names whose attribute is spelled otherwise. */
const ATTR_NAMES: Record<string, string> = {
  charSet: "charset",
  className: "class",
  crossOrigin: "crossorigin",
  fetchPriority: "fetchpriority",
  hrefLang: "hreflang",
  httpEquiv: "http-equiv",
  itemProp: "itemprop",
  referrerPolicy: "referrerpolicy",
};

/** Props that are never attributes. */
const SKIPPED_PROPS = new Set(["children", "key", "ref"]);

/** A prop's attribute value: null for children, handlers and values that set none. */
function attrValue(name: string, value: unknown): string | null {
  if (SKIPPED_PROPS.has(name) || name.toLowerCase().startsWith("on")) return null;
  if (value === true) return "";
  return typeof value === "string" || typeof value === "number" ? `${value}` : null;
}

/** A head element's attributes, from its props. */
function attributesOf(props: Record<string, unknown>): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(props)) {
    const value = attrValue(k, v);
    if (value !== null) out.push([ATTR_NAMES[k] ?? k, value]);
  }
  return out;
}

/** A new head element with `attrs`. */
function headElement(tag: string, attrs: [string, string][]): Element {
  const el = document.createElement(tag);
  for (const [k, v] of attrs) el.setAttribute(k, v);
  return el;
}

/** The attributes a `<meta>` is matched by, in order (Fresh's `name`, then `property`). */
const META_KEYS = ["name", "property", "http-equiv", "itemprop"];

/** Update the page's `<meta>` of the same key, or add one. A `charset` is left alone. */
function mergeMeta(head: HTMLHeadElement, attrs: [string, string][]): void {
  const get = (name: string) => attrs.find(([k]) => k === name)?.[1] ?? null;
  const keyName = META_KEYS.find((k) => get(k) !== null);
  if (get("charset") !== null || keyName === undefined) return;
  const value = get(keyName);
  const existing = [...head.querySelectorAll("meta")].find((m) =>
    m.getAttribute(keyName) === value
  );
  const content = get("content");
  if (!existing) head.appendChild(headElement("meta", attrs));
  else if (content !== null && existing.getAttribute("content") !== content) {
    existing.setAttribute("content", content);
  }
}

/** The longest a navigation waits for a new stylesheet before swapping its regions anyway. */
const STYLESHEET_WAIT_MS = 3000;

/** Add a stylesheet `<link>` the page lacks; resolves once it loads (or fails, or times out). */
function mergeStylesheet(head: HTMLHeadElement, attrs: [string, string][]): Promise<void> | null {
  const get = (name: string) => attrs.find(([k]) => k === name)?.[1] ?? null;
  const href = get("href");
  const rels = (get("rel") ?? "").toLowerCase().split(/\s+/);
  if (href === null || !rels.includes("stylesheet")) return null;
  const abs = (raw: string | null) => raw === null ? null : new URL(raw, location.href).href;
  const wanted = abs(href);
  if ([...head.querySelectorAll("link")].some((l) => abs(l.getAttribute("href")) === wanted)) {
    return null;
  }
  const link = headElement("link", attrs);
  const loaded = new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      link.removeEventListener?.("load", done);
      link.removeEventListener?.("error", done);
      resolve();
    };
    const timer = setTimeout(done, STYLESHEET_WAIT_MS);
    link.addEventListener("load", done);
    link.addEventListener("error", done);
  });
  head.appendChild(link);
  return loaded;
}

/** The text an element's children hold (a `<script>` / `<style>` body). */
function textOf(children: unknown): string {
  if (children == null || typeof children === "boolean") return "";
  if (Array.isArray(children)) return children.map(textOf).join("");
  return typeof children === "object" ? "" : String(children);
}

/** A `<script>` / `<style>` element's body: its `dangerouslySetInnerHTML`, else its text. */
function bodyOf(props: Record<string, unknown>): string {
  const raw = (props.dangerouslySetInnerHTML as { __html?: unknown } | undefined)?.__html;
  return typeof raw === "string" ? raw : textOf(props.children);
}

/** Non-executable data script MIME types safe to merge into `<head>` during partial navigation. */
const SAFE_DATA_SCRIPT_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "text/plain",
]);

/**
 * Merge a data `<script>` (JSON-LD, a JSON blob) as Fresh does: one with the same type and `id`
 * (or, without an `id`, the same type and content) is updated, else it is added. Executable and
 * unrecognized script MIME types are skipped (allowlist — never a case-sensitive denylist).
 */
function mergeDataScript(head: HTMLHeadElement, attrs: [string, string][], text: string): void {
  const rawType = attrs.find(([k]) => k.toLowerCase() === "type")?.[1] ?? "";
  const mediaType = rawType.split(";")[0].trim().toLowerCase();
  if (!SAFE_DATA_SCRIPT_TYPES.has(mediaType) || attrs.some(([k]) => k.toLowerCase() === "src")) {
    return;
  }
  const type = rawType;
  const id = attrs.find(([k]) => k === "id")?.[1] ?? "";
  const existing = [...head.querySelectorAll("script")].find((el) =>
    el.getAttribute("type") === type &&
    (id ? el.getAttribute("id") === id : el.textContent === text)
  );
  if (existing) {
    if (existing.textContent !== text) existing.textContent = text;
    return;
  }
  const script = headElement("script", attrs);
  script.textContent = text;
  head.appendChild(script);
}

/** A document whose `adoptedStyleSheets` can hold a constructed sheet. */
type SheetDocument = Document & { adoptedStyleSheets?: CSSStyleSheet[] };

/**
 * Add a `<style>` without an `id` as Fresh does (one with an `id` is the page's own, kept as it
 * is). When the page's Content-Security-Policy does not allow its text (it hashes the styles of
 * the document it was served with), the rules apply through a constructed style sheet instead.
 */
function mergeStyle(head: HTMLHeadElement, attrs: [string, string][], text: string): void {
  if (attrs.some(([k, v]) => k === "id" && v !== "")) return;
  const style = headElement("style", attrs);
  style.textContent = text;
  head.appendChild(style);
  const sheet = (style as HTMLStyleElement).sheet;
  if (text.trim() === "" || (sheet && sheet.cssRules.length > 0)) return;
  const doc = document as SheetDocument;
  if (typeof CSSStyleSheet !== "function" || !doc.adoptedStyleSheets) return;
  try {
    const constructed = new CSSStyleSheet();
    constructed.replaceSync(text);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, constructed];
  } catch {
    // Not a style sheet the browser can parse: nothing to apply.
  }
}

/**
 * Merge an answer's head elements into the page's, as Fresh does: `<meta>` updated or added,
 * new stylesheets added, data `<script>`s added or updated and `<style>`s added. Nothing the
 * page has is removed (Fresh's `applyPartials` removes nothing either).
 *
 * @returns The new stylesheets' loads (the regions swap once they settle).
 */
function mergeHead(nodes: VNode[]): Promise<void>[] {
  const head = document.head;
  const waits: Promise<void>[] = [];
  if (!head) return waits;
  for (const node of nodes) {
    const props = node.props as Record<string, unknown>;
    const attrs = attributesOf(props);
    if (node.type === "meta") mergeMeta(head, attrs);
    else if (node.type === "script") mergeDataScript(head, attrs, bodyOf(props));
    else if (node.type === "style") mergeStyle(head, attrs, bodyOf(props));
    else {
      const wait = mergeStylesheet(head, attrs);
      if (wait) waits.push(wait);
    }
  }
  return waits;
}

/**
 * The `<meta>` and `<link>` tags the server hoisted out of the answer's tree (the payload's
 * `head`, HTML), as elements {@link mergeHead} merges. Parsed inert, in a `<template>`.
 */
function hoistedHead(html: string | undefined): VNode[] {
  if (!html) return [];
  const template = document.createElement("template");
  template.innerHTML = html;
  const out: VNode[] = [];
  for (const el of template.content.querySelectorAll("meta, link")) {
    const props: Record<string, string> = {};
    for (const attr of el.attributes) props[attr.name] = attr.value;
    out.push(h(el.localName, props));
  }
  return out;
}

/** A partial request's parsed answer. */
interface PartialAnswer {
  found: FoundPartial[];
  head: VNode[];
  title: string | null;
}

/**
 * Parse a partial request's answer: its partials, head elements and title.
 *
 * @param res The answer (denext's Flight navigation payload).
 * @returns The answer, or null when it is not a payload this can apply.
 */
async function readAnswer(res: Response): Promise<PartialAnswer | null> {
  const parse = flightParser;
  if (!parse || res.headers.get("x-denext-flight") !== "1") return null;
  const payload = JSON.parse(await res.text()) as {
    flight: unknown;
    title?: string | null;
    head?: string;
  };
  const head: VNode[] = hoistedHead(payload.head);
  const found = collectPartials(await parse(payload.flight), [], head);
  return { found, head, title: payload.title ?? null };
}

/** Apply found partials to the regions of the same names, each in its mode. */
function applyFound(found: FoundPartial[]): void {
  for (const p of found) {
    const region = ACTIVE.get(p.name);
    if (region) region.apply(p.mode, p.children, p.key);
    else console.warn(`denext/fresh: partial "${p.name}" is not on this page; skipped`);
  }
}

/** A document that may have the View Transitions API. */
type TransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { updateCallbackDone: Promise<void> };
};

/**
 * Run a region swap: inside `document.startViewTransition` (flushed, so the browser captures
 * the new state) when `transition` asks and the browser has it, else at once.
 */
async function swap(update: () => void, transition: boolean): Promise<void> {
  const doc = document as TransitionDocument;
  if (!transition || typeof doc.startViewTransition !== "function") return update();
  const vt = doc.startViewTransition(() => void flushSync(update));
  await vt.updateCallbackDone.catch(() => {});
}

/** Whether `el` is under an element with `f-view-transition` (Fresh's opt-in). */
function viewTransitionFor(el: Element | null): boolean {
  return el?.closest?.(`[${VIEW_TRANSITION_ATTR}]`) != null;
}

/**
 * Apply the `<Partial>` regions of a rendered tree (a partial request's parsed answer) to the
 * regions of the same names on the page, each in its `mode`. A nested `<Partial>` travels with
 * the outer one.
 *
 * @param tree The tree.
 * @returns How many partials the tree held.
 */
export function applyPartialTree(tree: unknown): number {
  const found = collectPartials(tree, []);
  applyFound(found);
  return found.length;
}

/** A partial request. */
interface PartialRequest {
  /** The URL the page shows afterwards (a navigation pushes it). */
  url: URL;
  /** The URL the partials are fetched from. */
  partial: URL;
  /** Show `url` afterwards (a link or a form; not a button). */
  navigate: boolean;
  /** Replace the history entry instead of pushing one (a form, as Fresh does). */
  replace?: boolean;
  /** The method and body (a POST form). */
  init?: RequestInit;
  /** Swap inside a view transition (the element is under `f-view-transition`). */
  transition?: boolean;
}

/** Monotonic navigation token and active AbortController so overlapping fetches cannot race. */
let partialNavSeq = 0;
let activePartialController: AbortController | null = null;

/** Cancel any in-flight partial navigation and advance the monotonic token. */
function beginPartialNav(): { token: number; controller: AbortController } {
  activePartialController?.abort();
  const controller = new AbortController();
  activePartialController = controller;
  return { token: ++partialNavSeq, controller };
}

/**
 * Fetch a partial request and apply its partials. An answer with no partials follows the redirect
 * it took, else navigates the whole page instead (a link or a GET form), as a full load would.
 * Returns `true` when this navigation committed, `false` when superseded or redirected away.
 */
async function fetchPartials(req: PartialRequest): Promise<boolean> {
  const { token, controller } = beginPartialNav();
  const partial = new URL(req.partial);
  partial.searchParams.set(PARTIAL_SEARCH_PARAM, "true");
  let res: Response;
  try {
    res = await fetch(partial, {
      ...req.init,
      signal: controller.signal,
      headers: { "x-denext-nav": "1" },
    });
  } catch (err) {
    if (token !== partialNavSeq || controller.signal.aborted) return false;
    throw err;
  }
  if (token !== partialNavSeq || controller.signal.aborted) {
    void res.body?.cancel();
    return false;
  }
  if (loadedElsewhere(res)) return false;
  const url = landedUrl(req.url, res);
  const answer = await readAnswer(res);
  if (token !== partialNavSeq || controller.signal.aborted) return false;
  if (answer && answer.found.length > 0) return await commitAnswer(req, url, answer, token);
  if (res.redirected) {
    location.href = url.href;
    return false;
  }
  if (req.navigate && req.init?.method !== "post") {
    await navigate(url.href);
    return false;
  }
  throw new Error(`denext/fresh: no <Partial> in the answer from ${partial.pathname}`);
}

/**
 * A redirect that landed on another origin is not a page of this app: its answer is never
 * applied (its partials and head tags would run as this origin). The browser loads that URL
 * instead, as a full navigation would. Returns whether it did.
 */
function loadedElsewhere(res: Response): boolean {
  if (!res.redirected || !res.url) return false;
  const landed = new URL(res.url);
  if (landed.origin === location.origin) return false;
  void res.body?.cancel();
  landed.searchParams.delete(PARTIAL_SEARCH_PARAM);
  location.href = landed.href;
  return true;
}

/** The URL the page shows after `res`: the same-origin URL a redirect landed on, else `url`. */
function landedUrl(url: URL, res: Response): URL {
  const landed = res.redirected ? new URL(res.url) : null;
  const shown = landed && landed.origin === location.origin ? landed : url;
  shown.searchParams.delete(PARTIAL_SEARCH_PARAM);
  return shown;
}

/**
 * Whether a partial URL is this page's origin. An `f-partial` naming another origin is never
 * fetched: its answer would be swapped into the page, and a form's fields (a CSRF token among
 * them) sent there. The element then does what it would with no `f-partial`.
 */
function sameOrigin(url: URL): boolean {
  return url.origin === location.origin;
}

/**
 * Commit an answer: record the regions and head of the entry a push leaves, merge its head
 * (waiting for new stylesheets), swap the regions (in a view transition when asked), then the history entry.
 */
async function commitAnswer(
  req: PartialRequest,
  url: URL,
  answer: PartialAnswer,
  token: number,
): Promise<boolean> {
  if (token !== partialNavSeq) return false;
  // The entry a push leaves is recorded before the head merges: its title and metas as it showed.
  const entry = markEntry();
  if (req.navigate && !req.replace && url.href !== location.href) remember(entry);
  await Promise.all(mergeHead(answer.head));
  if (token !== partialNavSeq) return false;
  await swap(() => {
    if (token !== partialNavSeq) return;
    applyFound(answer.found);
    if (answer.title) document.title = answer.title;
  }, req.transition === true);
  if (token !== partialNavSeq) return false;
  pushNavigation(req, url, entry);
  return true;
}

/** A navigation's history entry (a new URL only) and the location hooks' update. */
function pushNavigation(req: PartialRequest, url: URL, fromEntry: string): void {
  if (!req.navigate) return;
  const emitPartial = () => {
    inPartialEmit = true;
    try {
      emit();
    } finally {
      inPartialEmit = false;
    }
  };
  if (url.href === location.href) return emitPartial();
  const baseEntry = currentEntry ?? fromEntry;
  if (req.replace) history.replaceState(entryState(baseEntry), "", url.href);
  else {
    // As Fresh does: the entry left keeps its scroll position, the new one starts at the top.
    history.replaceState(entryState(baseEntry, scrollPosition()), "", location.href);
    history.pushState(entryState(currentEntry = newEntryId(), { x: 0, y: 0 }), "", url.href);
  }
  emitPartial();
}

/** The window's scroll position. */
function scrollPosition(): { x: number; y: number } {
  return { x: globalThis.scrollX ?? 0, y: globalThis.scrollY ?? 0 };
}

/** The `history.state` key holding an entry's scroll position. */
const SCROLL_KEY = "denextFreshScroll";

/** Scroll to the position a popped entry recorded (Fresh's `state.scrollX` / `scrollY`). */
function restoreScroll(state: unknown): void {
  const pos = state !== null && typeof state === "object"
    ? (state as Record<string, unknown>)[SCROLL_KEY] as { x?: number; y?: number } | undefined
    : undefined;
  if (typeof scrollTo !== "function") return;
  scrollTo({ left: pos?.x ?? 0, top: pos?.y ?? 0, behavior: "instant" });
}

// ── Back / forward ───────────────────────────────────────────────────────────

/** The `history.state` key naming an entry partial navigation made or marked. */
const ENTRY_KEY = "denextFreshEntry";

/**
 * What an entry showed when the page left it: each region's updates, by name, and the head a
 * partial answer merges (the title and every keyed `<meta>`'s attributes).
 */
interface RegionsSnapshot {
  regions: Map<string, RegionState | null>;
  title: string;
  metas: [string, string][][];
}

/** The entries this page load left, newest last (bounded). */
const SNAPSHOTS = new Map<string, RegionsSnapshot>();
const MAX_SNAPSHOTS = 50;

/** The entry the page shows, when partial navigation marked it. */
let currentEntry: string | null = null;
let entries = 0;

/** A new entry id, unique to this page load. */
function newEntryId(): string {
  return `${Date.now().toString(36)}.${++entries}`;
}

/** An entry's partial-navigation id, from its `history.state`. */
function entryOf(state: unknown): string | null {
  const id = state !== null && typeof state === "object"
    ? (state as Record<string, unknown>)[ENTRY_KEY]
    : null;
  return typeof id === "string" ? id : null;
}

/** A `history.state` naming `id`, keeping what the current state holds otherwise. */
function entryState(id: string, scroll?: { x: number; y: number }): Record<string, unknown> {
  const state = history.state;
  const base = state !== null && typeof state === "object" ? state as Record<string, unknown> : {};
  return { ...base, [ENTRY_KEY]: id, ...(scroll ? { [SCROLL_KEY]: scroll } : {}) };
}

/** Mark the entry the page shows (once), so a back / forward to it can restore its regions. */
function markEntry(): string {
  const id = entryOf(history.state);
  if (id !== null) return (currentEntry = id);
  currentEntry = newEntryId();
  history.replaceState(entryState(currentEntry), "", location.href);
  return currentEntry;
}

/** Record what the mounted regions show, as the entry `id`'s. */
function remember(id: string): void {
  const regions = new Map<string, RegionState | null>();
  for (const [name, region] of ACTIVE) regions.set(name, region.snapshot());
  const metas = [...document.head?.querySelectorAll("meta") ?? []]
    .filter((m) => META_KEYS.some((k) => m.hasAttribute(k)))
    .map((m) => [...m.attributes].map((a): [string, string] => [a.name, a.value]));
  const snap: RegionsSnapshot = { regions, title: document.title, metas };
  SNAPSHOTS.delete(id);
  SNAPSHOTS.set(id, snap);
  if (SNAPSHOTS.size > MAX_SNAPSHOTS) SNAPSHOTS.delete(SNAPSHOTS.keys().next().value!);
}

/**
 * Show a recorded entry's regions and head (its title, its `<meta>` values) again; false when
 * this page no longer holds its regions.
 */
function restoreRegions(snap: RegionsSnapshot): boolean {
  for (const [name, state] of snap.regions) {
    if (!ACTIVE.get(name)?.canRestore(state)) return false;
  }
  for (const [name, state] of snap.regions) ACTIVE.get(name)!.restore(state);
  const head = document.head;
  if (head) {
    for (const attrs of snap.metas) mergeMeta(head, attrs);
  }
  document.title = snap.title;
  return true;
}

/**
 * The router's back / forward claim: an entry partial navigation made is shown by its regions,
 * restored as the page left it, or (no record of it in this page load: after a reload) fetched as
 * a partial request whose regions apply in their own modes, as Fresh's `popstate` handler does;
 * an answer with no partials renders the whole page. The entry's scroll position is restored.
 * Any other entry, or one whose page was re-rendered since, is left to the router (a whole-page
 * navigation, which Fresh makes a document load: either way the page renders as its URL's).
 *
 * @returns Whether the pop was claimed.
 */
function claimPop(href: string, event: Event): boolean {
  const state = (event as PopStateEvent).state;
  const id = entryOf(state);
  if (id === null) return false;
  // Supersede any in-flight partial fetch before restoring or re-fetching the popped entry.
  activePartialController?.abort();
  activePartialController = null;
  partialNavSeq++;
  if (currentEntry !== null && entryOf(history.state) !== currentEntry) remember(currentEntry);
  const snap = SNAPSHOTS.get(id);
  if (snap) {
    if (!restoreRegions(snap)) return false;
    currentEntry = id;
    restoreScroll(state);
    return true;
  }
  currentEntry = id;
  const url = new URL(href);
  void fetchPartials({ url, partial: url, navigate: false }).then(
    (committed) => {
      if (committed) restoreScroll(state);
    },
    () => navigate(href, { history: false, scroll: false }),
  );
  return true;
}

/**
 * Take the router's `__dnxPop` hook, asking whatever claims it after (a stack layout) when this
 * declines.
 */
function installPopClaim(): void {
  const g = globalThis as { __dnxPop?: (href: string, event: Event) => unknown };
  let next = g.__dnxPop;
  const claim = (href: string, event: Event) => claimPop(href, event) || next?.(href, event);
  Object.defineProperty(g, "__dnxPop", {
    configurable: true,
    get: () => claim,
    set: (fn) => (next = fn),
  });
}

/** The link a click inside a client-nav subtree claimed, until denext's navigation asks. */
let claimed: { href: string; partial: string | null; transition: boolean } | null = null;
let claimedTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * A click on a same-origin link in a client-nav subtree: claim it. denext's own link handling
 * runs next (after the page's handlers, which may still cancel it) and asks the soft-nav blocker
 * before it navigates; the blocker answers the claimed link with a partial navigation instead.
 */
function onClickCapture(e: MouseEvent): void {
  if (
    e.defaultPrevented ||
    (e.button !== undefined && e.button !== 0) ||
    e.metaKey || e.ctrlKey || e.shiftKey || e.altKey
  ) {
    return;
  }
  const a = (e.target as Element | null)?.closest?.("a");
  const raw = a?.getAttribute("href");
  if (!a || raw == null || raw.startsWith("#") || !clientNavEnabled(a)) return;
  if (claimedTimer !== undefined) clearTimeout(claimedTimer);
  claimed = {
    href: a.href,
    partial: a.getAttribute(PARTIAL_ATTR),
    transition: viewTransitionFor(a),
  };
  claimedTimer = setTimeout(() => {
    claimed = null;
    claimedTimer = undefined;
  }, 0);
}

/** denext's soft-nav blocker: a claimed link navigates by its partials. */
function partialLinkBlocker(href: string): boolean {
  const link = claimed;
  if (link === null || link.href !== href) return false;
  claimed = null;
  if (claimedTimer !== undefined) {
    clearTimeout(claimedTimer);
    claimedTimer = undefined;
  }
  const url = new URL(href);
  const partial = new URL(link.partial ?? href, location.href);
  if (!sameOrigin(partial) || !sameOrigin(url)) return false;
  void fetchPartials({ url, partial, navigate: true, transition: link.transition })
    .then(
      (committed) => {
        if (committed) scrollTo({ left: 0, top: 0, behavior: "instant" });
      },
      () => (location.href = href), // the fetch failed: load the page in full
    );
  return true;
}

/** A `<button f-partial>` that submits no form: fetch its partials, without navigating. */
function onClick(e: MouseEvent): void {
  if (e.defaultPrevented) return;
  const target = e.target as Element | null;
  if (target?.closest?.("a")) return;
  const button = target?.closest?.("button");
  if (!button || (button.type === "submit" && button.form !== null)) return;
  const partial = button.getAttribute(PARTIAL_ATTR);
  if (partial === null || !clientNavEnabled(button)) return;
  const url = new URL(partial, location.href);
  if (!sameOrigin(url)) return;
  void fetchPartials({
    url,
    partial: url,
    navigate: false,
    transition: viewTransitionFor(button),
  }).catch(() => {});
}

/** A form submission a partial request takes: its method, partial URL and action URL. */
interface FormTarget {
  method: "get" | "post";
  partial: URL;
  url: URL;
}

/**
 * Where a client-nav form submits as a partial request, as Fresh decides it: only a form (or
 * submitter) naming a target (`f-partial`, `action`, `formaction`), by GET or POST. Null: the
 * browser submits it.
 */
function formTarget(form: HTMLFormElement, submitter: HTMLElement | null): FormTarget | null {
  if (![form, submitter].every((el) => el === null || clientNavEnabled(el))) return null;
  const attr = (name: string) => submitter?.getAttribute(name) ?? null;
  const method = (attr("formmethod") ?? form.method).toLowerCase();
  const raw = [
    attr(PARTIAL_ATTR),
    attr("formaction"),
    form.getAttribute(PARTIAL_ATTR),
    form.getAttribute("action"),
  ].find((v) => v !== null);
  if (!FORM_METHODS.has(method) || !raw) return null;
  const url = new URL(attr("formaction") ?? form.action, location.href);
  const partial = new URL(raw, location.href);
  if (!sameOrigin(partial) || !sameOrigin(url)) return null;
  return { method: method as FormTarget["method"], partial, url };
}

/** The methods a partial form request takes (others submit as the browser does). */
const FORM_METHODS = new Set(["get", "post"]);

/** A form in a client-nav subtree with an explicit target: submit it as a partial request. */
function onSubmit(e: SubmitEvent): void {
  const form = e.target;
  if (!(form instanceof HTMLFormElement) || e.defaultPrevented) return;
  const submitter = e.submitter;
  const target = formTarget(form, submitter);
  if (!target) return;
  e.preventDefault();
  const { method, partial, url } = target;
  const data = new FormData(form, submitter);
  const transition = viewTransitionFor(submitter) || viewTransitionFor(form);
  if (method === "post") {
    const init = { method: "post", body: data };
    void fetchPartials({ url, partial, navigate: true, replace: true, init, transition })
      .catch(() => {});
    return;
  }
  for (const [k, v] of data) if (typeof v === "string") partial.searchParams.append(k, v);
  void fetchPartials({ url, partial, navigate: true, replace: true, transition })
    .catch(() => {});
}

let installed = false;

/** Install the document listeners (once, in the browser, when a region first mounts). */
function installPartialNavigation(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("click", onClickCapture, true);
  document.addEventListener("click", onClick);
  document.addEventListener("submit", onSubmit);
  setSoftNavBlocker(partialLinkBlocker);
  installPopClaim();
  // Any other navigation (the router's own) moves to an entry this did not mark, or re-marks it.
  subscribeLocation(() => {
    if (inPartialEmit) return;
    if (currentEntry !== null && entryOf(history.state) === currentEntry) return;
    pageGen++;
    activePartialController?.abort();
    activePartialController = null;
    partialNavSeq++;
    if (entryOf(history.state) !== currentEntry) currentEntry = entryOf(history.state);
  });
}
