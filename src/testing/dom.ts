// A tiny in-memory DOM for component testing — just enough for denext's reconciler
// to mount into, plus real event bubbling and a tree the query helpers walk. Kept
// dependency-free (no third-party DOM) and internal; the public surface is the
// {@linkcode TestElement} shape returned by queries.

import { attributeOf, compileSelector } from "./selector.ts";

/** The read-only shape of a rendered element that query helpers return. */
export interface TestElement {
  /**
   * The tag name: upper-cased for an HTML element (`"BUTTON"`), as written for an SVG or MathML
   * one (`"svg"`, `"linearGradient"`), as in a browser.
   */
  readonly tagName: string;
  /** The local name (`"button"`, `"linearGradient"`). */
  readonly localName: string;
  /** The namespace: HTML's, SVG's (`<svg>` and its content) or MathML's (`<math>`). */
  readonly namespaceURI: string | null;
  /** The element's `node.nodeType` (`1` for elements). */
  readonly nodeType: number;
  /** Concatenated visible text of this element and its descendants. */
  readonly textContent: string;
  /** Serialized inner markup. */
  readonly innerHTML: string;
  /** Serialized markup including this element's own tag. */
  readonly outerHTML: string;
  /** Current form value (for inputs/textareas/selects). */
  readonly value: string;
  /** Whether a checkbox/radio is checked. */
  readonly checked: boolean;
  /** Child element nodes (text nodes omitted). */
  readonly children: TestElement[];
  /** Read an attribute, or `null` if absent. */
  getAttribute(name: string): string | null;
  /** Whether an attribute is present. */
  hasAttribute(name: string): boolean;
  /** Read an attribute by namespace and local name (`xlink:href`), or `null` if absent. */
  getAttributeNS(namespace: string | null, localName: string): string | null;
  /** The `class` attribute (`""` when absent). */
  readonly className: string;
  /**
   * The first descendant matching a CSS selector list, or `null` (the supported subset: type,
   * `#id`, `.class`, attribute selectors, the four combinators, `:not()`, `:first-child`,
   * `:last-child`, `:only-child`, `:empty`, `:checked`, `:disabled`, `:enabled`; anything else
   * throws a `SyntaxError` `DOMException`).
   */
  querySelector(selectors: string): TestElement | null;
  /** Every descendant matching a CSS selector list, in document order (an array, not a NodeList). */
  querySelectorAll(selectors: string): TestElement[];
  /**
   * Focus the element when it is focusable (a form control that is not disabled, a link with
   * `href`, an element with `tabindex` or `contenteditable`): the previous element gets `blur` and
   * `focusout`, this one `focus` and `focusin`, and it becomes `ownerDocument.activeElement`.
   */
  focus(): void;
  /** Take focus away from the element when it has it (`blur`, `focusout`). */
  blur(): void;
  /** The document the element was made in (`activeElement` is the focused element). */
  readonly ownerDocument: TestDocument | null;
}

/** The document of a rendered tree, as {@linkcode TestElement.ownerDocument} exposes it. */
export interface TestDocument {
  /** The focused element, or `null` when none is (a browser would answer `<body>`). */
  readonly activeElement: TestElement | null;
}

/** A synthetic event passed to handlers during {@linkcode fireEventOn}. */
export interface TestEvent {
  /** The event type (e.g. `"click"`, `"input"`). */
  type: string;
  /** The element the event was dispatched on. */
  target: DomEl;
  /** The element whose listener is currently running. */
  currentTarget: DomEl;
  /** Whether the event bubbles (all but focus/blur/enter/leave/load/error/scroll here). */
  bubbles: boolean;
  /** Set once `stopPropagation()` is called (the DOM's stop-propagation flag). */
  cancelBubble: boolean;
  /** Whether `preventDefault()` was called. */
  defaultPrevented: boolean;
  /** Mark the event's default action as prevented. */
  preventDefault(): void;
  /** Stop the event propagating further up (or down) the tree. */
  stopPropagation(): void;
  /** Arbitrary extra fields provided at dispatch time. */
  [key: string]: unknown;
}

type Listener = (event: TestEvent) => void;

// ---- Tree and listener primitives, shared with the repo's reconciler test fakes -------------

/** The node shape the primitives below work on. */
export interface TreeNode {
  parentNode: unknown;
  childNodes: unknown[];
  remove(): void;
}

/** DOM `insertBefore` (`ref` null or not a child: append): move `node` under `parent`. */
export function insertChild<N extends TreeNode>(parent: TreeNode, node: N, ref: unknown): N {
  node.remove();
  node.parentNode = parent;
  const idx = ref === null ? -1 : parent.childNodes.indexOf(ref);
  if (idx === -1) parent.childNodes.push(node);
  else parent.childNodes.splice(idx, 0, node);
  return node;
}

/** DOM `removeChild`: detach `node` from `parent`. */
export function detachChild<N extends TreeNode>(parent: TreeNode, node: N): N {
  const idx = parent.childNodes.indexOf(node);
  if (idx !== -1) parent.childNodes.splice(idx, 1);
  node.parentNode = null;
  return node;
}

/** Detach every child of `parent` (what assigning `innerHTML`/`textContent` starts with). */
export function clearChildren(parent: { childNodes: unknown[] }): void {
  for (const child of parent.childNodes.splice(0)) (child as TreeNode).parentNode = null;
}

// ---- innerHTML: markup parsed into child nodes, as a browser does ----------------------------

/** How {@link parseHtmlInto} builds the nodes it parses: an element or a text node at a time. */
interface HtmlNodeBuilder {
  /**
   * A new element named `tag`, with no attributes or children: lower-case HTML, or — with `ns`, the
   * SVG or MathML namespace — an SVG / MathML element, its name in SVG's case (`foreignObject`).
   */
  element(tag: string, ns?: string): TreeNode & { setAttribute(name: string, value: string): void };
  /** A new text node holding `value` (character references already decoded). */
  text(value: string): TreeNode;
}

/** Elements with no content or end tag. */
const VOID_ELEMENTS = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
/**
 * SVG element names with capitals: HTML's tokenizer lower-cases a tag name, and its tree builder
 * restores these inside `<svg>` (the "adjust SVG tag name" table).
 */
const SVG_TAG_NAMES = new Map(
  ("altGlyph altGlyphDef altGlyphItem animateColor animateMotion animateTransform clipPath " +
    "feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting " +
    "feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR " +
    "feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight " +
    "feSpecularLighting feSpotLight feTile feTurbulence foreignObject glyphRef linearGradient " +
    "radialGradient textPath").split(" ").map((name) => [name.toLowerCase(), name]),
);
/** The namespace an element named `name` opens inside an element of namespace `parent`. */
function childNamespace(name: string, parent: string, parentName: string): string {
  if (name === "svg") return SVG_NAMESPACE;
  if (name === "math") return MATHML_NAMESPACE;
  // A <foreignObject>'s content (and MathML's text-integration points') is HTML again.
  if (parent === SVG_NAMESPACE && parentName === "foreignobject") return HTML_NAMESPACE;
  return parent;
}
/** Whether a start tag opens no content: an HTML void element, or a self-closed SVG / MathML one. */
function hasNoContent(name: string, ns: string, selfClosing: boolean): boolean {
  return ns === HTML_NAMESPACE ? VOID_ELEMENTS.has(name) : selfClosing;
}
/** Elements whose content is text up to their end tag (never parsed as markup). */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);
/**
 * How deep parsed elements nest: deeper ones are added beside the deepest open element instead,
 * as Blink's parser does (its limit is 512), so a hostile `<div><div>…` stays serializable.
 */
const MAX_PARSE_DEPTH = 512;
/** HTML's whitespace, which separates a tag's name and attributes. */
const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
/** An ASCII letter, the only thing that opens a tag after `<` or `</`. */
const isAlpha = (c: string | undefined) =>
  c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));

/** One tokenized tag. */
interface Tag {
  readonly end: boolean;
  readonly name: string;
  readonly attrs: ReadonlyArray<readonly [string, string]>;
  readonly selfClosing: boolean;
  /** The index just past its `>`. */
  readonly next: number;
}

/**
 * The tag at `lt` (a `<` followed by a letter, or `</` and a letter), tokenized as HTML's tag
 * states do: the name and each attribute name run to whitespace, `/` or `>` (an attribute's also to
 * `=`), a value is quoted (and may hold `>`) or runs to whitespace or `>`, a stray `/` is skipped,
 * and the first of a repeated attribute wins. One pass, never re-read: `null` only when the input
 * ends inside the tag.
 */
function scanTag(html: string, lt: number): Tag | null {
  return new TagScanner(html, lt).scan();
}

/** One {@link scanTag}: a cursor over the tag's characters. */
class TagScanner {
  #i: number;
  readonly #end: boolean;
  readonly #attrs: Array<readonly [string, string]> = [];
  readonly #seen = new Set<string>();

  constructor(readonly html: string, lt: number) {
    this.#end = html[lt + 1] === "/";
    this.#i = lt + (this.#end ? 2 : 1);
  }

  scan(): Tag | null {
    const { html } = this;
    const name = this.#runTo((c) => isSpace(c) || c === "/" || c === ">").toLowerCase();
    let selfClosing = false;
    while (this.#i < html.length) {
      const c = html[this.#i];
      if (c === ">") {
        return { end: this.#end, name, attrs: this.#attrs, selfClosing, next: this.#i + 1 };
      }
      selfClosing = c === "/" && html[this.#i + 1] === ">";
      if (isSpace(c) || c === "/") this.#i++;
      else if (!this.#attribute()) return null;
    }
    return null;
  }

  /** The characters from the cursor up to one `stop` accepts (or the end). */
  #runTo(stop: (c: string) => boolean): string {
    const from = this.#i;
    while (this.#i < this.html.length && !stop(this.html[this.#i])) this.#i++;
    return this.html.slice(from, this.#i);
  }

  #skipSpace(): void {
    while (this.#i < this.html.length && isSpace(this.html[this.#i])) this.#i++;
  }

  /** One attribute (its name may start with `=`); `false` when the input ends in its value. */
  #attribute(): boolean {
    const first = this.html[this.#i++];
    const name = first + this.#runTo((c) => isSpace(c) || c === "/" || c === ">" || c === "=");
    const after = this.#i;
    this.#skipSpace();
    let value: string | null = "";
    if (this.html[this.#i] === "=") {
      this.#i++;
      value = this.#value();
    } else this.#i = after;
    if (value === null) return false;
    if (!this.#seen.has(name)) {
      this.#seen.add(name);
      this.#attrs.push([name, decodeRefs(value)]);
    }
    return true;
  }

  /** An attribute value after its `=`: quoted, or up to whitespace or `>`; `null` at the end. */
  #value(): string | null {
    this.#skipSpace();
    const q = this.html[this.#i];
    if (q !== '"' && q !== "'") return this.#runTo((c) => isSpace(c) || c === ">");
    const close = this.html.indexOf(q, this.#i + 1);
    if (close === -1) return null;
    const value = this.html.slice(this.#i + 1, close);
    this.#i = close + 1;
    return value;
  }
}

const NAMED_REFS: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/** Decode the character references a browser would (`&amp;`, `&#38;`, `&#x26;`, …). */
function decodeRefs(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (ref, body: string) => {
    if (body[0] !== "#") return NAMED_REFS[body.toLowerCase()] ?? ref;
    const hex = body[1] === "x" || body[1] === "X";
    const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

/**
 * Parse `html` into child nodes of `parent`, as assigning `innerHTML` does in a browser: elements
 * with their attributes, text with character references decoded, void elements (`<br>`,
 * `<input>`) closed, the text of `<script>` / `<style>` / `<textarea>` / `<title>` left
 * unparsed, comments dropped, an end tag closing up to its open element (a stray one is
 * ignored), and a `<` that starts no tag kept as text. Shared by the `denext/testing` DOM and
 * the repo's reconciler test fakes, so a reconciler that prunes nodes it does not own removes
 * injected markup in a test exactly as it would in a page.
 *
 * @param parent The node the parsed nodes are appended to (its children are not cleared).
 * @param html The markup.
 * @param build Creates the element and text nodes.
 */
function parseHtmlInto(parent: TreeNode, html: string, build: HtmlNodeBuilder): void {
  new HtmlFragmentParser(html, build, parent).run();
}

/** The state of one {@link parseHtmlInto}: the input, the open elements and pending text. */
class HtmlFragmentParser {
  #i = 0;
  #text = "";
  readonly #open: TreeNode[];
  readonly #names: string[] = [""];
  /** The namespace of each open element (the parent's is HTML). */
  readonly #namespaces: string[] = [HTML_NAMESPACE];
  /** How many elements of each name are open (a stray end tag is then found without a search). */
  readonly #openCount = new Map<string, number>();

  constructor(readonly html: string, readonly build: HtmlNodeBuilder, parent: TreeNode) {
    this.#open = [parent];
  }

  run(): void {
    const { html } = this;
    while (this.#i < html.length) {
      const lt = html.indexOf("<", this.#i);
      const end = lt === -1 ? html.length : lt;
      this.#text += html.slice(this.#i, end);
      this.#i = end;
      if (lt !== -1) this.#markup(lt);
    }
    this.#flush();
  }

  /** The markup at `lt` (a `<`): a comment, a tag, or a `<` that is only text. */
  #markup(lt: number): void {
    const { html } = this;
    if (html.startsWith("<!--", lt)) {
      this.#flush();
      const end = html.indexOf("-->", lt + 4);
      this.#i = end === -1 ? html.length : end + 3;
      return;
    }
    if (!isAlpha(html[lt + (html[lt + 1] === "/" ? 2 : 1)])) {
      this.#text += "<";
      this.#i = lt + 1;
      return;
    }
    const tag = scanTag(html, lt);
    if (tag === null) {
      // The input ends inside the tag: what is left stays text (it is never re-scanned).
      this.#text += html.slice(lt);
      this.#i = html.length;
      return;
    }
    this.#flush();
    this.#i = tag.next;
    if (tag.end) this.#close(tag.name);
    else this.#start(tag.name, tag.attrs, tag.selfClosing);
  }

  /** A start tag: the element, its attributes, then its content (unless void or raw text). */
  #start(name: string, attrs: Tag["attrs"], selfClosing: boolean): void {
    const top = this.#open.length - 1;
    const ns = childNamespace(name, this.#namespaces[top], this.#names[top]);
    const el = this.#element(name, ns);
    for (const [attr, value] of attrs) el.setAttribute(attr, value);
    insertChild(this.#current(), el, null);
    if (ns === HTML_NAMESPACE && RAW_TEXT_ELEMENTS.has(name)) this.#rawText(name, el);
    else if (!hasNoContent(name, ns, selfClosing) && this.#open.length < MAX_PARSE_DEPTH) {
      this.#open.push(el);
      this.#names.push(name);
      this.#namespaces.push(ns);
      this.#openCount.set(name, (this.#openCount.get(name) ?? 0) + 1);
    }
  }

  /** A new element named `name` (lower-cased by the tokenizer) in `ns`. */
  #element(name: string, ns: string): ReturnType<HtmlNodeBuilder["element"]> {
    if (ns === HTML_NAMESPACE) return this.build.element(name);
    return this.build.element(ns === SVG_NAMESPACE ? SVG_TAG_NAMES.get(name) ?? name : name, ns);
  }

  /** An end tag closes its open element and every one inside it; a stray one is ignored. */
  #close(name: string): void {
    if (!this.#openCount.get(name)) return;
    const at = this.#names.lastIndexOf(name);
    for (const closed of this.#names.splice(at)) {
      this.#openCount.set(closed, this.#openCount.get(closed)! - 1);
    }
    this.#open.length = at;
    this.#namespaces.length = at;
  }

  /** A raw-text element's content, as one text node, through its end tag. */
  #rawText(name: string, el: TreeNode): void {
    const { html } = this;
    const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />]|$)`, "gi");
    endTag.lastIndex = this.#i;
    const close = endTag.exec(html)?.index ?? -1;
    const body = html.slice(this.#i, close === -1 ? html.length : close);
    const escapable = name === "textarea" || name === "title";
    if (body !== "") insertChild(el, this.build.text(escapable ? decodeRefs(body) : body), null);
    const gt = close === -1 ? -1 : html.indexOf(">", close);
    this.#i = gt === -1 ? html.length : gt + 1;
  }

  #current(): TreeNode {
    return this.#open[this.#open.length - 1];
  }

  /** Append the pending text as one text node. */
  #flush(): void {
    if (this.#text !== "") {
      insertChild(this.#current(), this.build.text(decodeRefs(this.#text)), null);
    }
    this.#text = "";
  }
}

/**
 * Replace `el`'s children with `html` parsed (an `innerHTML` assignment), elements made through
 * `el`'s document when it has one.
 */
export function replaceWithMarkup<
  E extends TreeNode & { setAttribute(n: string, v: string): void },
>(
  el: TreeNode & {
    ownerDocument:
      | { createElement(tag: string): E; createElementNS?(ns: string, tag: string): E }
      | null;
  },
  html: string,
  make: { element(tag: string, ns?: string): E; text(value: string): TreeNode },
): void {
  clearChildren(el);
  const doc = el.ownerDocument;
  parseHtmlInto(el, html, {
    element: (tag, ns) =>
      ns === undefined
        ? doc?.createElement(tag) ?? make.element(tag)
        : doc?.createElementNS?.(ns, tag) ?? make.element(tag, ns),
    text: make.text,
  });
}

/** Replace `el`'s children with one text node holding `value` (a `textContent` assignment). */
export function replaceWithText(el: TreeNode, value: string, text: (v: string) => TreeNode): void {
  clearChildren(el);
  if (value !== "") insertChild(el, text(value), null);
}

/** An element's listener sets, bubble and capture phase, by event type. */
interface ListenerMaps<F> {
  listeners: Map<string, Set<F>>;
  captureListeners: Map<string, Set<F>>;
}

/** The listener methods an element class declares (see {@link listenerMethods}). */
export interface ListenerMethods<F> {
  addEventListener(type: string, fn: F, options?: ListenerOptions): void;
  removeEventListener(type: string, fn: F, options?: ListenerOptions): void;
}

/** The DOM's third listener argument: `useCapture`, or an options bag (only `capture` is read). */
type ListenerOptions = boolean | { capture?: boolean; once?: boolean; passive?: boolean };

/** The listener map `options` selects: capture phase for `true` / `{ capture: true }`. */
function phaseMap<F>(maps: ListenerMaps<F>, options: ListenerOptions | undefined) {
  const capture = typeof options === "boolean" ? options : options?.capture === true;
  return capture ? maps.captureListeners : maps.listeners;
}

/**
 * DOM `addEventListener`/`removeEventListener` over {@link ListenerMaps}, mounted onto an element
 * class's prototype (`Object.assign(Cls.prototype, listenerMethods)`, with the class declaring
 * {@link ListenerMethods} through interface merging).
 */
export const listenerMethods: ListenerMethods<unknown> = {
  addEventListener(this: ListenerMaps<unknown>, type: string, fn: unknown, options?) {
    const map = phaseMap(this, options);
    if (!map.has(type)) map.set(type, new Set());
    map.get(type)!.add(fn);
  },
  removeEventListener(this: ListenerMaps<unknown>, type: string, fn: unknown, options?) {
    phaseMap(this, options).get(type)?.delete(fn);
  },
};

/** Base DOM node. */
class DomNode {
  nodeType = 0;
  parentNode: DomEl | null = null;
  childNodes: DomNode[] = [];

  appendChild(node: DomNode): DomNode {
    return insertChild(this, node, null);
  }

  insertBefore(node: DomNode, ref: DomNode | null): DomNode {
    return insertChild(this, node, ref);
  }

  removeChild(node: DomNode): DomNode {
    return detachChild(this, node);
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

/** A text node. */
export class DomText extends DomNode {
  override nodeType = 3;
  nodeValue: string;
  constructor(value: string) {
    super();
    this.nodeValue = value;
  }
}

/** The HTML namespace, the one {@linkcode DomDocument.createElement} makes elements in. */
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
/** The SVG namespace: `<svg>` and everything inside it but a `<foreignObject>`'s content. */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** The MathML namespace: `<math>` and everything inside it. */
const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML";

/** An element node with attributes, listeners, and a value. */
export class DomEl extends DomNode implements TestElement {
  override nodeType = 1;
  /**
   * The tag name: upper-cased for an HTML element (`"BUTTON"`), as written for an SVG or MathML
   * one (`"svg"`, `"foreignObject"`, `"linearGradient"`), as in a browser's HTML document.
   */
  tagName: string;
  /** The element's local name (`"div"`, `"linearGradient"`), without a prefix. */
  localName: string;
  /** The element's namespace (`HTML_NAMESPACE` for a plain HTML element, `null` for none). */
  namespaceURI: string | null;
  attributes = new Map<string, string>();
  /** The namespace of each attribute set with `setAttributeNS` (by qualified name). */
  readonly attributeNamespaces = new Map<string, string>();
  listeners = new Map<string, Set<Listener>>();
  captureListeners = new Map<string, Set<Listener>>();
  checked = false;
  ownerDocument: DomDocument | null = null;
  readonly #qualifiedName: string;
  /** The value of a non-`<select>`, non-`<option>` field. */
  #value = "";
  /** An `<option>`'s selectedness once script set it (`null`: its `selected` attribute's). */
  #selected: boolean | null = null;
  /** Set on a `<select>` once script picked its options (no implicit first option then). */
  #picked = false;

  /**
   * @param tagName The qualified name (an HTML one is matched case-insensitively, as by
   *   `createElement`).
   * @param namespaceURI The namespace, the HTML one by default.
   */
  constructor(tagName: string, namespaceURI: string | null = HTML_NAMESPACE) {
    super();
    const html = namespaceURI === HTML_NAMESPACE;
    this.namespaceURI = namespaceURI;
    this.#qualifiedName = html ? tagName.toLowerCase() : tagName;
    this.localName = this.#qualifiedName.slice(this.#qualifiedName.indexOf(":") + 1);
    this.tagName = html ? tagName.toUpperCase() : tagName;
  }

  /**
   * The form value. A `<select>`'s is its first selected option's (`""` with none), and
   * assigning one selects the option with that value (none when nothing matches); an
   * `<option>`'s is its `value` attribute, else its text, as in a browser.
   */
  get value(): string {
    if (this.tagName === "SELECT") return this.selectedOptions[0]?.value ?? "";
    if (this.tagName === "OPTION") {
      return this.attributes.get("value") ?? this.textContent.replace(/\s+/g, " ").trim();
    }
    return this.#value;
  }
  set value(value: string) {
    const v = String(value);
    if (this.tagName === "OPTION") this.setAttribute("value", v);
    else if (this.tagName !== "SELECT") this.#value = v;
    else {
      let found = false;
      for (const o of this.options) {
        const on: boolean = o.value === v && (!found || this.#multiple());
        found ||= on;
        o.#selected = on;
      }
      this.#picked = true;
    }
  }

  /** A `<select>`'s `<option>`s in tree order (those in an `<optgroup>` too); `[]` otherwise. */
  get options(): DomEl[] {
    const out: DomEl[] = [];
    if (this.tagName !== "SELECT") return out;
    const walk = (el: DomEl) => {
      for (const c of el.children) c.tagName === "OPTION" ? out.push(c) : walk(c);
    };
    walk(this);
    return out;
  }

  /**
   * A `<select>`'s selected options: the ones selected by attribute or script; a single-choice
   * select shows its last such option, else (until script picks) its first enabled one.
   */
  get selectedOptions(): DomEl[] {
    const options = this.options;
    const chosen = options.filter((o) => o.#selected ?? o.hasAttribute("selected"));
    if (this.#multiple()) return chosen;
    if (chosen.length) return [chosen[chosen.length - 1]];
    if (this.#picked || Number(this.getAttribute("size")) > 1) return [];
    const first = options.find((o) => !o.hasAttribute("disabled"));
    return first ? [first] : [];
  }

  /** A `<select>`'s first selected option's index, `-1` with none; assigning one selects it. */
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  get selectedIndex(): number {
    const first = this.selectedOptions[0];
    return first ? this.options.indexOf(first) : -1;
  }
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  set selectedIndex(index: number) {
    this.options.forEach((o, i) => o.#selected = i === index);
    this.#picked = true;
  }

  /** Whether an `<option>` is selected; selecting one in a single-choice select drops the rest. */
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  get selected(): boolean {
    const select = this.#ownerSelect();
    if (select) return select.selectedOptions.includes(this);
    return this.#selected ?? this.hasAttribute("selected");
  }
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  set selected(on: boolean) {
    const select = this.#ownerSelect();
    if (select && on && !select.#multiple()) {
      for (const o of select.options) o.#selected = false;
    }
    if (select) select.#picked = true;
    this.#selected = Boolean(on);
  }

  /** The `<select>` an `<option>` belongs to (its parent, or its `<optgroup>`'s), if any. */
  #ownerSelect(): DomEl | null {
    let p = this.parentNode;
    if (p?.tagName === "OPTGROUP") p = p.parentNode;
    return p?.tagName === "SELECT" ? p : null;
  }
  /** Whether a `<select>` takes several options (its `multiple` attribute or property). */
  #multiple(): boolean {
    return this.hasAttribute("multiple") ||
      (this as unknown as { multiple?: unknown }).multiple === true;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "value" && this.tagName !== "SELECT" && this.tagName !== "OPTION") {
      this.#value = value;
    }
    if (name === "checked") this.checked = true;
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    this.attributeNamespaces.delete(name);
    if (name === "checked") this.checked = false;
  }

  /**
   * Set an attribute in a namespace (`xlink:href` in the XLink one): an attribute with the same
   * namespace and local name is replaced, whatever its prefix. A prefix needs a namespace.
   */
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  setAttributeNS(namespace: string | null, qualifiedName: string, value: string): void {
    if (!namespace && qualifiedName.includes(":")) {
      throw new DOMException(`"${qualifiedName}" has a prefix but no namespace`, "NamespaceError");
    }
    const local = qualifiedName.slice(qualifiedName.indexOf(":") + 1);
    const existing = this.#namespacedName(namespace, local);
    if (existing !== null && existing !== qualifiedName) this.removeAttribute(existing);
    this.setAttribute(qualifiedName, value);
    if (namespace) this.attributeNamespaces.set(qualifiedName, namespace);
  }
  /** The attribute with `namespace` and `localName`, or `null` if absent. */
  getAttributeNS(namespace: string | null, localName: string): string | null {
    const name = this.#namespacedName(namespace, localName);
    return name === null ? null : this.attributes.get(name)!;
  }
  /** Whether the element has an attribute with `namespace` and `localName`. */
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  hasAttributeNS(namespace: string | null, localName: string): boolean {
    return this.#namespacedName(namespace, localName) !== null;
  }
  /** Remove the attribute with `namespace` and `localName`, if present. */
  // fallow-ignore-next-line unused-class-member -- the DOM API a component under test calls
  removeAttributeNS(namespace: string | null, localName: string): void {
    const name = this.#namespacedName(namespace, localName);
    if (name !== null) this.removeAttribute(name);
  }
  /** The qualified name of the attribute with `namespace` and `localName`, or `null`. */
  #namespacedName(namespace: string | null, localName: string): string | null {
    for (const name of this.attributes.keys()) {
      const ns = this.attributeNamespaces.get(name) ?? null;
      if (ns !== (namespace || null)) continue;
      if ((ns === null ? name : name.slice(name.indexOf(":") + 1)) === localName) return name;
    }
    return null;
  }

  /** The `class` attribute (`""` when absent); assigning it sets the attribute. */
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(value: string) {
    this.setAttribute("class", String(value));
  }

  /** The first descendant matching `selectors` (see {@linkcode TestElement.querySelector}). */
  querySelector(selectors: string): DomEl | null {
    const matches = compileSelector(selectors);
    return walkElements(this).find((el) => el !== this && matches(el)) ?? null;
  }
  /** Every descendant matching `selectors`, in document order. */
  querySelectorAll(selectors: string): DomEl[] {
    const matches = compileSelector(selectors);
    return walkElements(this).filter((el) => el !== this && matches(el));
  }

  /** Focus the element if it is focusable (see {@linkcode TestElement.focus}). */
  focus(): void {
    const doc = this.ownerDocument;
    if (!doc || doc.activeElement === this || !isFocusable(this)) return;
    const previous = doc.activeElement;
    if (previous) {
      doc.activeElement = null;
      fireEventOn(previous, "blur", { relatedTarget: this });
      fireEventOn(previous, "focusout", { relatedTarget: this });
    }
    doc.activeElement = this;
    fireEventOn(this, "focus", { relatedTarget: previous });
    fireEventOn(this, "focusin", { relatedTarget: previous });
  }
  /** Take focus away from the element when it has it. */
  blur(): void {
    const doc = this.ownerDocument;
    if (doc?.activeElement !== this) return;
    doc.activeElement = null;
    fireEventOn(this, "blur", { relatedTarget: null });
    fireEventOn(this, "focusout", { relatedTarget: null });
  }

  /** Element children only (text nodes omitted). */
  get children(): DomEl[] {
    return this.childNodes.filter((n): n is DomEl => n.nodeType === 1);
  }

  get outerHTML(): string {
    const attrs = [...this.attributes.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
    const tag = this.#qualifiedName;
    return `<${tag}${attrs}>${this.innerHTML}</${tag}>`;
  }
  get innerHTML(): string {
    return this.childNodes.map(serialize).join("");
  }
  /** Assigning innerHTML replaces the children with the parsed markup, as a browser does. */
  set innerHTML(html: string) {
    replaceWithMarkup(this, html, DOM_NODES);
  }
  get textContent(): string {
    return this.childNodes.map(textOf).join("");
  }
  set textContent(value: string) {
    replaceWithText(this, value, DOM_NODES.text);
  }
}

/** How this DOM's elements and text nodes are made outside a document. */
const DOM_NODES = {
  element: (tag: string, ns?: string) => new DomEl(tag, ns),
  text: (value: string) => new DomText(value),
};

// The listener methods (declared on the class through the merged interface below).
Object.assign(DomEl.prototype, listenerMethods);
export interface DomEl extends ListenerMethods<Listener> {}

function serialize(node: DomNode): string {
  if (node instanceof DomText) return escapeHtml(node.nodeValue);
  if (node instanceof DomEl) return node.outerHTML;
  return "";
}
function textOf(node: DomNode): string {
  if (node instanceof DomText) return node.nodeValue;
  return node.childNodes.map(textOf).join("");
}
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A minimal document the reconciler creates nodes through. */
export class DomDocument implements TestDocument {
  /** The focused element ({@linkcode DomEl.focus}), or `null`. */
  activeElement: DomEl | null = null;
  createElement(tag: string): DomEl {
    return this.createElementNS(HTML_NAMESPACE, tag.toLowerCase());
  }
  /**
   * Create an element in `namespace` (`SVG_NAMESPACE` for `<svg>` and its content), its tag name
   * kept as written (`"foreignObject"`); the reconciler makes SVG and MathML elements this way.
   */
  createElementNS(namespace: string | null, qualifiedName: string): DomEl {
    const el = new DomEl(qualifiedName, namespace);
    el.ownerDocument = this;
    return el;
  }
  createTextNode(value: string): DomText {
    return new DomText(value);
  }
  #byId = new Map<string, DomEl>();
  register(id: string, el: DomEl): void {
    this.#byId.set(id, el);
  }
  getElementById(id: string): DomEl | null {
    return this.#byId.get(id) ?? null;
  }
}

/** Event types that do not bubble (they still run capture listeners on the way down). */
const NON_BUBBLING = new Set(
  "focus blur mouseenter mouseleave pointerenter pointerleave load error scroll".split(" "),
);

/** A node an event visits: its bubble- and capture-phase listener sets, by event type. */
export type ListenerTarget = ListenerMaps<(event: never) => void>;

/**
 * Build an event and propagate it along `path` (the target first, then each ancestor up to the
 * top, which may be a document) as a browser does: a capture phase from the top down, then — for
 * a bubbling type — a bubble phase from the target back up (just the target otherwise).
 * `stopPropagation()` (or setting `cancelBubble`) stops it between nodes. Shared by
 * {@linkcode fireEventOn} and the repo's reconciler test fakes.
 *
 * @param path The propagation path, target first; `path[0]` is the event's `target`.
 * @param type The event type (e.g. `"click"`).
 * @param init Extra fields merged onto the event (they may override `target`).
 * @returns The event, after propagation (`defaultPrevented` tells whether a listener prevented it).
 */
export function propagateEvent(
  path: readonly ListenerTarget[],
  type: string,
  init: Record<string, unknown> = {},
): TestEvent {
  // The canceled flag lives outside the event, as a browser keeps it internal: a dispatcher that
  // shadows `defaultPrevented` for its handlers and restores the property after (denext's
  // delegated dispatch does) must not lose a `preventDefault()` made while it was shadowed.
  let canceled = false;
  const event: TestEvent = {
    type,
    target: path[0] as DomEl,
    currentTarget: path[0] as DomEl,
    bubbles: !NON_BUBBLING.has(type),
    cancelBubble: false,
    get defaultPrevented(): boolean {
      return canceled;
    },
    set defaultPrevented(value: boolean) {
      canceled = value;
    },
    preventDefault() {
      canceled = true;
      // Also through the property: a shadow in place reads true for the rest of its dispatch.
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.cancelBubble = true;
    },
    ...init,
  };
  const run = (node: ListenerTarget, map: ListenerTarget["listeners"]) => {
    event.currentTarget = node as DomEl;
    map.get(type)?.forEach((fn) => (fn as (event: TestEvent) => void)(event));
  };
  // Capture: top → target.
  for (let i = path.length - 1; i >= 0 && !event.cancelBubble; i--) {
    run(path[i], path[i].captureListeners);
  }
  // Bubble: target → top (just the target for a non-bubbling type).
  const last = event.bubbles ? path.length : 1;
  for (let i = 0; i < last && !event.cancelBubble; i++) run(path[i], path[i].listeners);
  return event;
}

/**
 * Dispatch an event on `target`, propagating through the tree exactly as a browser
 * would: a capture phase from the root down, then a bubble phase from the target
 * up. denext dispatches most handlers from the root container (event delegation), so
 * this drives both the target's handler and any ancestor handlers.
 *
 * A `click` nothing prevented then runs a submit button's activation, as a browser does: the
 * button's form (its `form` attribute's, else its nearest `<form>`) gets a `submit` event whose
 * `submitter` is the button. A disabled button, or one whose `type` is not `submit`, submits
 * nothing.
 *
 * @param target The element to dispatch on.
 * @param type The event type (e.g. `"click"`).
 * @param init Extra fields merged onto the event (e.g. `{ key: "Enter" }`).
 * @returns The event, after propagation.
 */
export function fireEventOn(
  target: DomEl,
  type: string,
  init: Record<string, unknown> = {},
): TestEvent {
  const path: DomEl[] = [];
  for (let n: DomEl | null = target; n; n = n.parentNode) path.push(n);
  const event = propagateEvent(path, type, init);
  if (type === "click" && !event.defaultPrevented) activateSubmitter(target);
  return event;
}

/** The submit button `target` is (or sits in), when a click on it submits a form. */
function submitterOf(target: DomEl): DomEl | null {
  for (let n: DomEl | null = target; n; n = n.parentNode) {
    if (n.tagName === "BUTTON" || n.tagName === "INPUT") return isSubmitButton(n) ? n : null;
  }
  return null;
}

/** Whether a `<button>` / `<input>` submits its form when clicked (by its `type`, not disabled). */
function isSubmitButton(el: DomEl): boolean {
  const own = (el as unknown as { type?: unknown }).type;
  const type = (typeof own === "string" ? own : el.getAttribute("type") ?? "").toLowerCase();
  const submits = el.tagName === "BUTTON"
    ? !BUTTON_TYPES.has(type)
    : type === "submit" || type === "image";
  return submits && !el.hasAttribute("disabled") &&
    (el as unknown as { disabled?: unknown }).disabled !== true;
}

/** The `<button>` types that do not submit (an unknown type submits, as in a browser). */
const BUTTON_TYPES = new Set(["button", "reset"]);

/** The form `el` submits: its `form` attribute's (by id in its tree), else its nearest `<form>`. */
function formOwner(el: DomEl): DomEl | null {
  const id = el.getAttribute("form");
  if (id !== null) {
    let top: DomEl = el;
    while (top.parentNode) top = top.parentNode;
    return walkElements(top).find((n) => n.tagName === "FORM" && n.getAttribute("id") === id) ??
      null;
  }
  for (let n = el.parentNode; n; n = n.parentNode) if (n.tagName === "FORM") return n;
  return null;
}

/** A submit button's activation: `submit` at its form, the button as the `submitter`. */
function activateSubmitter(target: DomEl): void {
  const submitter = submitterOf(target);
  const form = submitter && formOwner(submitter);
  if (form) fireEventOn(form, "submit", { submitter });
}

/** Whether `el.focus()` moves focus to it (a subset of HTML's focusable areas). */
function isFocusable(el: DomEl): boolean {
  if (attributeOf(el, "tabindex") !== null) return true;
  const editable = attributeOf(el, "contenteditable");
  if (editable === "" || editable === "true") return true;
  if (el.tagName === "A" || el.tagName === "AREA") return el.hasAttribute("href");
  if (!FOCUSABLE_CONTROLS.has(el.tagName) || el.hasAttribute("disabled")) return false;
  return el.tagName !== "INPUT" || el.getAttribute("type")?.toLowerCase() !== "hidden";
}

/** The form controls that take focus unless disabled. */
const FOCUSABLE_CONTROLS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA"]);

/** Depth-first walk of every element under (and including) `root`. */
export function walkElements(root: DomNode): DomEl[] {
  const out: DomEl[] = [];
  const visit = (n: DomNode) => {
    if (n instanceof DomEl) out.push(n);
    for (const c of n.childNodes) visit(c);
  };
  visit(root);
  return out;
}
