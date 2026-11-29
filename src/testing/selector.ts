// CSS selectors for the `denext/testing` DOM's `querySelector` / `querySelectorAll`: a small,
// dependency-free subset of Selectors Level 4 — type (`button`, `*`), `#id`, `.class`, attribute
// (`[name]`, `[type="submit"]`, `~=` `|=` `^=` `$=` `*=`, an `i` flag), the combinators (descendant,
// `>`, `+`, `~`), selector lists (`a, b`), and the pseudo-classes `:not(…)`, `:first-child`,
// `:last-child`, `:only-child`, `:empty`, `:checked`, `:disabled` and `:enabled`. Anything else is a
// `SyntaxError` `DOMException`, as a browser throws for a selector it can't parse.

/** The element shape matching needs (the test DOM's `DomEl` has it). */
export interface SelectableElement {
  readonly nodeType: number;
  readonly localName: string;
  readonly namespaceURI: string | null;
  readonly parentNode: unknown;
  readonly childNodes: readonly unknown[];
  readonly checked: boolean;
  /** The attributes by name, as set (an HTML element's are matched case-insensitively). */
  readonly attributes: ReadonlyMap<string, string>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

/**
 * An attribute's value, or `null`: by exact name, else — on an HTML element, whose attribute
 * names a browser lower-cases — whatever case it was set in (`tabIndex` for `[tabindex]`).
 *
 * @param el The element.
 * @param name The attribute name.
 * @returns The value, or `null` when absent.
 */
export function attributeOf(el: SelectableElement, name: string): string | null {
  const exact = el.getAttribute(name);
  if (exact !== null || el.namespaceURI !== HTML_NAMESPACE) return exact;
  const lower = name.toLowerCase();
  for (const [key, value] of el.attributes) if (key.toLowerCase() === lower) return value;
  return null;
}

/** An attribute selector's operator (`""`: presence only). */
type AttrOp = "" | "=" | "~=" | "|=" | "^=" | "$=" | "*=";

interface AttrTest {
  readonly name: string;
  readonly op: AttrOp;
  readonly value: string;
  readonly caseless: boolean;
}

type Pseudo =
  | { readonly kind: "not"; readonly list: readonly Complex[] }
  | { readonly kind: (typeof SIMPLE_PSEUDOS)[number] };

/** One compound selector: everything between two combinators. */
interface Compound {
  tag: string | null;
  readonly ids: string[];
  readonly classes: string[];
  readonly attrs: AttrTest[];
  readonly pseudos: Pseudo[];
}

/** Compound selectors joined by combinators (`combinators[i]` sits between `i` and `i + 1`). */
interface Complex {
  readonly compounds: Compound[];
  readonly combinators: string[];
}

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const SIMPLE_PSEUDOS = [
  "first-child",
  "last-child",
  "only-child",
  "empty",
  "checked",
  "disabled",
  "enabled",
] as const;
/** The elements `:disabled` / `:enabled` apply to. */
const DISABLEABLE = new Set(["button", "input", "select", "textarea", "option", "fieldset"]);
/** A character that may appear in an identifier unescaped. */
const IDENT_CHAR = /[A-Za-z0-9_\- -￿]/;

/** Parses one selector list, a cursor over its characters. */
class SelectorParser {
  #i = 0;

  constructor(readonly src: string) {}

  /** The whole input as a selector list (nothing may follow it). */
  parse(): Complex[] {
    const list = this.#list();
    if (this.#i < this.src.length) this.#fail();
    return list;
  }

  #list(): Complex[] {
    const out = [this.#complex()];
    while (this.src[this.#i] === ",") {
      this.#i++;
      out.push(this.#complex());
    }
    return out;
  }

  #complex(): Complex {
    this.#ws();
    const compounds = [this.#compound()];
    const combinators: string[] = [];
    for (;;) {
      const spaced = this.#ws();
      const c = this.src[this.#i];
      if (c === undefined || c === "," || c === ")") break;
      let combinator = " ";
      if (c === ">" || c === "+" || c === "~") {
        combinator = c;
        this.#i++;
        this.#ws();
      } else if (!spaced) this.#fail();
      combinators.push(combinator);
      compounds.push(this.#compound());
    }
    return { compounds, combinators };
  }

  #compound(): Compound {
    const c: Compound = { tag: null, ids: [], classes: [], attrs: [], pseudos: [] };
    let any = false;
    if (this.src[this.#i] === "*") {
      this.#i++;
      any = true;
    } else {
      const name = this.#ident();
      if (name) [c.tag, any] = [name, true];
    }
    while (this.#simple(c)) any = true;
    if (!any) this.#fail();
    return c;
  }

  /** One `#id`, `.class`, `[attr]` or `:pseudo` onto `c`; `false` when none starts here. */
  #simple(c: Compound): boolean {
    const ch = this.src[this.#i];
    if (ch === "[") c.attrs.push(this.#attr());
    else if (ch === ":") c.pseudos.push(this.#pseudo());
    else if (ch === "#" || ch === ".") {
      this.#i++;
      (ch === "#" ? c.ids : c.classes).push(this.#ident(true));
    } else return false;
    return true;
  }

  /** `[name]`, `[name op value]` and an optional `i` / `s` flag. */
  #attr(): AttrTest {
    this.#i++;
    this.#ws();
    const name = this.#ident(true);
    this.#ws();
    let op: AttrOp = "";
    let value = "";
    let caseless = false;
    const two = this.src.slice(this.#i, this.#i + 2);
    if (["~=", "|=", "^=", "$=", "*="].includes(two)) op = two as AttrOp;
    else if (this.src[this.#i] === "=") op = "=";
    if (op) {
      this.#i += op.length;
      this.#ws();
      value = this.#string() ?? this.#ident(true);
      this.#ws();
      const flag = this.src[this.#i]?.toLowerCase();
      if (flag === "i" || flag === "s") {
        caseless = flag === "i";
        this.#i++;
        this.#ws();
      }
    }
    if (this.src[this.#i] !== "]") this.#fail();
    this.#i++;
    return { name, op, value, caseless };
  }

  /** `:not(<list>)` or one of {@link SIMPLE_PSEUDOS}. */
  #pseudo(): Pseudo {
    this.#i++;
    const name = this.#ident(true).toLowerCase();
    if (name === "not") {
      if (this.src[this.#i] !== "(") this.#fail();
      this.#i++;
      const list = this.#list();
      this.#ws();
      if (this.src[this.#i] !== ")") this.#fail();
      this.#i++;
      return { kind: "not", list };
    }
    const simple = SIMPLE_PSEUDOS.find((p) => p === name);
    if (!simple) this.#fail();
    return { kind: simple };
  }

  /** A quoted string (`"…"` / `'…'`, backslash escapes), or `null` when none starts here. */
  #string(): string | null {
    const q = this.src[this.#i];
    if (q !== '"' && q !== "'") return null;
    let out = "";
    for (this.#i++; this.#i < this.src.length; this.#i++) {
      const c = this.src[this.#i];
      if (c === q) {
        this.#i++;
        return out;
      }
      out += c === "\\" ? this.src[++this.#i] ?? "" : c;
    }
    return this.#fail();
  }

  /** An identifier (backslash escapes taken literally); `""`, or a failure when `required`. */
  #ident(required = false): string {
    let out = "";
    while (this.#i < this.src.length) {
      const c = this.src[this.#i];
      if (c === "\\" && this.#i + 1 < this.src.length) {
        out += this.src[this.#i + 1];
        this.#i += 2;
      } else if (IDENT_CHAR.test(c)) {
        out += c;
        this.#i++;
      } else break;
    }
    if (required && out === "") this.#fail();
    return out;
  }

  /** Skip whitespace; whether there was any. */
  #ws(): boolean {
    const from = this.#i;
    while (/\s/.test(this.src[this.#i] ?? "")) this.#i++;
    return this.#i > from;
  }

  #fail(): never {
    throw new DOMException(`'${this.src}' is not a valid selector`, "SyntaxError");
  }
}

/**
 * Parse a selector list, throwing a `SyntaxError` `DOMException` for one outside the supported
 * subset (see the module comment).
 *
 * @param selectors The selector list (`"form button[type=submit], #save"`).
 * @returns A matcher: whether an element matches any selector of the list.
 */
export function compileSelector(selectors: string): (el: SelectableElement) => boolean {
  const list = new SelectorParser(selectors).parse();
  return (el) => matchesList(el, list);
}

function matchesList(el: SelectableElement, list: readonly Complex[]): boolean {
  return list.some((cx) => matchFrom(el, cx, cx.compounds.length - 1));
}

/** Whether `el` matches `cx` up to compound `i`, walking the tree right to left. */
function matchFrom(el: SelectableElement, cx: Complex, i: number): boolean {
  if (!matchesCompound(el, cx.compounds[i])) return false;
  if (i === 0) return true;
  const combinator = cx.combinators[i - 1];
  const step = combinator === ">" || combinator === " " ? parentOf : previousSibling;
  for (let n = step(el); n; n = step(n)) {
    if (matchFrom(n, cx, i - 1)) return true;
    if (combinator === ">" || combinator === "+") return false;
  }
  return false;
}

function matchesCompound(el: SelectableElement, c: Compound): boolean {
  if (c.tag !== null && !matchesTag(el, c.tag)) return false;
  if (c.ids.some((id) => el.getAttribute("id") !== id)) return false;
  if (c.classes.length > 0) {
    const classes = (el.getAttribute("class") ?? "").split(/\s+/);
    if (c.classes.some((name) => !classes.includes(name))) return false;
  }
  return c.attrs.every((a) => matchesAttr(el, a)) && c.pseudos.every((p) => matchesPseudo(el, p));
}

/** A type selector: case-insensitive for an HTML element, exact for SVG / MathML. */
function matchesTag(el: SelectableElement, tag: string): boolean {
  return el.namespaceURI === HTML_NAMESPACE
    ? el.localName === tag.toLowerCase()
    : el.localName === tag;
}

/** Each attribute operator's test of the actual value against the wanted one. */
const ATTR_OPS: Record<AttrOp, (actual: string, want: string) => boolean> = {
  "": () => true,
  "=": (actual, want) => actual === want,
  "~=": (actual, want) => want !== "" && actual.split(/\s+/).includes(want),
  "|=": (actual, want) => actual === want || actual.startsWith(want + "-"),
  "^=": (actual, want) => want !== "" && actual.startsWith(want),
  "$=": (actual, want) => want !== "" && actual.endsWith(want),
  "*=": (actual, want) => want !== "" && actual.includes(want),
};

function matchesAttr(el: SelectableElement, a: AttrTest): boolean {
  const raw = attributeOf(el, a.name);
  if (raw === null) return false;
  return a.caseless
    ? ATTR_OPS[a.op](raw.toLowerCase(), a.value.toLowerCase())
    : ATTR_OPS[a.op](raw, a.value);
}

/** Each simple pseudo-class's test. */
const PSEUDO_TESTS: Record<(typeof SIMPLE_PSEUDOS)[number], (el: SelectableElement) => boolean> = {
  "first-child": (el) => previousSibling(el) === null,
  "last-child": (el) => nextSibling(el) === null,
  "only-child": (el) => previousSibling(el) === null && nextSibling(el) === null,
  empty: (el) => el.childNodes.every((n) => !isElement(n) && textOf(n) === ""),
  checked: (el) => el.checked || (el.localName === "option" && isSelectedOption(el)),
  disabled: (el) => DISABLEABLE.has(el.localName) && attributeOf(el, "disabled") !== null,
  enabled: (el) => DISABLEABLE.has(el.localName) && attributeOf(el, "disabled") === null,
};

function matchesPseudo(el: SelectableElement, p: Pseudo): boolean {
  return p.kind === "not" ? !matchesList(el, p.list) : PSEUDO_TESTS[p.kind](el);
}

function isElement(n: unknown): n is SelectableElement {
  return (n as { nodeType?: number } | null)?.nodeType === 1;
}

function textOf(n: unknown): string {
  return String((n as { nodeValue?: unknown }).nodeValue ?? "");
}

function isSelectedOption(el: SelectableElement): boolean {
  return (el as { selected?: unknown }).selected === true;
}

function parentOf(el: SelectableElement): SelectableElement | null {
  return isElement(el.parentNode) ? el.parentNode : null;
}

/** The element sibling `delta` places away (`-1` before, `1` after), or `null`. */
function elementSibling(el: SelectableElement, delta: -1 | 1): SelectableElement | null {
  const siblings = (el.parentNode as { childNodes?: readonly unknown[] } | null)?.childNodes;
  if (!siblings) return null;
  for (let i = siblings.indexOf(el) + delta; i >= 0 && i < siblings.length; i += delta) {
    if (isElement(siblings[i])) return siblings[i] as SelectableElement;
  }
  return null;
}

function previousSibling(el: SelectableElement): SelectableElement | null {
  return elementSibling(el, -1);
}

function nextSibling(el: SelectableElement): SelectableElement | null {
  return elementSibling(el, 1);
}
