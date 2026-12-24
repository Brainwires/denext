// Server-only leak detection for a browser bundle — a leaf module (no framework imports),
// shared by the bundler (`bundle.ts`, which fails a bundle that shipped a leak) and the
// hydration scan (`hydration.ts`, which reuses the literal stripper).
//
// A hydrating route with no `"use client"` boundary bundles its WHOLE tree — page, layouts
// and everything they import — for the browser, and a `"use client"` island ships with its
// imports. `deno bundle --platform=browser` emits a `node:` import or a `Deno.env.get`
// verbatim, so a `lib/db.ts` reached from either graph ships to the browser and fails only
// when the page runs there. These helpers make that a build-time error naming the module,
// the entry that pulled it in, and the fix.

import { relative, SEPARATOR } from "@std/path";
import { canonicalPath } from "./canonical-path.ts";

// ---- Literal / comment stripping -----------------------------------------------------------

// Previous-token context in which a `/` legally begins a REGEX literal (rather than
// division), and a `<` legally begins a JSX element (rather than a comparison or a type
// argument). Deliberately excludes `<`, `>`, and `}` so JSX `</div>`, `/>`, and
// `{a}/{b}` are never misread as a regex — the safe direction is to treat an
// ambiguous `/` as division (emit it as code) rather than blank real markup.
const REGEX_PREV_CHARS = new Set(
  ["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "+", "-", "*", "%", "^", "~"],
);
// Keywords after which a `/` begins a regex (e.g. `return /re/`) or a `<` a JSX element.
const REGEX_PREV_KEYWORDS = new Set(
  [
    "return",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "do",
    "else",
    "yield",
    "await",
    "case",
  ],
);
/** `prevSig` after an arrow `=>`: an expression (a regex, a JSX element) may follow it. */
const ARROW = "=>";

/**
 * What the stripper is inside of. `code` frames are code (a `{` block, a template's
 * `${…}`, a JSX attribute's or child's `{…}`); `tpl` is template text, `tag` is the inside
 * of a JSX `<…>`, and `children` is JSX text between an element's tags.
 */
type FrameKind = "brace" | "tpl" | "tplExpr" | "tag" | "attrExpr" | "children" | "childExpr";

interface Frame {
  readonly k: FrameKind;
  /** Open elements under a `children` frame (a closing tag at depth 1 ends the tree). */
  depth: number;
}

/** The stripper's cursor + regex-vs-division / JSX disambiguation state. */
interface StripState {
  readonly src: string;
  readonly n: number;
  i: number;
  /** Start of the current verbatim span `[codeStart, i)`, or -1 when not in a verbatim span. */
  codeStart: number;
  readonly out: string[];
  /** Whether `<` at an expression position can open a JSX element. */
  readonly jsx: boolean;
  /** The open template / JSX / brace frames, innermost last. */
  readonly stack: Frame[];
  /** The last significant (non-space) code char emitted (or {@link ARROW}). */
  prevSig: string;
  /** Start index of the identifier currently being scanned, or -1. */
  wordStart: number;
  /** Span `[lastWordStart, lastWordEnd)` of the most recent identifier token (for keyword checks). */
  lastWordStart: number;
  lastWordEnd: number;
}

function isIdentChar(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") ||
    ch === "_" || ch === "$";
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && isIdentChar(ch) && !(ch >= "0" && ch <= "9");
}

function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** Flush any active verbatim span `[codeStart, i)` into `out` as one contiguous slice. */
function flushCode(st: StripState): void {
  if (st.codeStart !== -1) {
    if (st.i > st.codeStart) st.out.push(st.src.slice(st.codeStart, st.i));
    st.codeStart = -1;
  }
}

/** Include `[st.i, st.i + len)` in the active verbatim span and advance `st.i`. */
function keepSpan(st: StripState, len: number): void {
  if (st.codeStart === -1) st.codeStart = st.i;
  st.i += len;
}

/** Blank `[from, to)` to spaces, keeping newlines so line numbers survive (span-batched). */
function blank(st: StripState, from: number, to: number): void {
  let pos = from;
  while (pos < to) {
    const nl = st.src.indexOf("\n", pos);
    if (nl === -1 || nl >= to) {
      st.out.push(" ".repeat(to - pos));
      break;
    }
    if (nl > pos) st.out.push(" ".repeat(nl - pos));
    st.out.push("\n");
    pos = nl + 1;
  }
}

/** Reset token state after a value (a literal, a closed JSX element): `/` is division. */
function afterValue(st: StripState, sig: string): void {
  st.prevSig = sig;
  st.wordStart = -1;
  st.lastWordStart = -1;
  st.lastWordEnd = -1;
}

/**
 * A comment is transparent to token state (it separates tokens like whitespace), so it
 * ends the current word but keeps prevSig/lastWord.
 */
function stripLineComment(st: StripState): void {
  flushCode(st);
  const start = st.i;
  const nl = st.src.indexOf("\n", st.i + 2);
  st.i = nl === -1 ? st.n : nl;
  blank(st, start, st.i);
  st.wordStart = -1;
}

function stripBlockComment(st: StripState): void {
  flushCode(st);
  const start = st.i;
  const close = st.src.indexOf("*/", st.i + 2);
  st.i = close === -1 ? st.n : close + 2;
  blank(st, start, st.i);
  st.wordStart = -1;
}

/**
 * The index just past a regex literal's closing `/` + flags when one starts at `i`, or
 * -1 when no closing `/` occurs on the line (it was division after all). Tracks `[…]`
 * classes (a `/` inside one does not close) and `\\` escapes.
 */
function regexEnd(src: string, i: number): number {
  const n = src.length;
  let j = i + 1;
  let inClass = false;
  while (j < n) {
    const ch = src[j];
    if (ch === "\n") return -1; // a regex literal cannot span a line
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (inClass) inClass = ch !== "]";
    else if (ch === "[") inClass = true;
    else if (ch === "/") return skipRegexFlags(src, j + 1);
    j++;
  }
  return -1;
}

/** The index past the trailing regex flags starting at `j`. */
function skipRegexFlags(src: string, j: number): number {
  while (j < src.length && isIdentChar(src[j])) j++;
  return j;
}

/** Whether the previous token puts the cursor at the start of an expression. */
function atExpressionStart(st: StripState): boolean {
  const { prevSig } = st;
  if (prevSig === "" || prevSig === ARROW || REGEX_PREV_CHARS.has(prevSig)) return true;
  if (!isIdentChar(prevSig) || st.lastWordStart === -1) return false;
  const len = st.lastWordEnd - st.lastWordStart;
  return len >= 2 && len <= 10 &&
    REGEX_PREV_KEYWORDS.has(st.src.slice(st.lastWordStart, st.lastWordEnd));
}

/**
 * Regex literal — only where a `/` can legally begin one (never a JSX `</`, `/>`, or a
 * division). Its interior is blanked like a string so an interactivity token, or a
 * stray quote, inside it can't leak into the scan. Returns false to fall through (the
 * `/` is division).
 */
function tryStripRegex(st: StripState): boolean {
  if (!atExpressionStart(st)) return false;
  const end = regexEnd(st.src, st.i);
  if (end === -1) return false;
  flushCode(st);
  blank(st, st.i, end);
  afterValue(st, ")"); // a regex is a value → a following `/` is division
  st.i = end;
  return true;
}

/** A `'`/`"` string literal: keep the quotes, blank the interior (escape pairs too). */
function stripStringLiteral(st: StripState): void {
  const { src, n } = st;
  const quote = src[st.i];
  keepSpan(st, 1); // keep opening quote with any preceding code span
  flushCode(st);
  const innerStart = st.i;
  let closed = false;
  while (st.i < n) {
    const ch = src[st.i];
    if (ch === "\\") {
      st.i = Math.min(n, st.i + 2);
    } else if (ch === quote) {
      closed = true;
      break;
    } else {
      st.i++;
    }
  }
  blank(st, innerStart, st.i);
  if (closed) keepSpan(st, 1);
  afterValue(st, quote); // the string is a value → a following `/` is division
}

/** Emit one code char, tracking token state for the regex / JSX checks. */
function emitCodeChar(st: StripState, c: string): void {
  if (st.codeStart === -1) st.codeStart = st.i;
  if (isSpace(c)) {
    st.wordStart = -1; // whitespace ends the current word; prevSig/lastWord persist
  } else if (isIdentChar(c)) {
    if (st.wordStart === -1) st.wordStart = st.i;
    st.lastWordStart = st.wordStart;
    st.lastWordEnd = st.i + 1;
    st.prevSig = c;
  } else {
    // `=>` (adjacent) is an arrow: what follows it starts an expression.
    st.prevSig = c === ">" && st.prevSig === "=" && st.src[st.i - 1] === "=" ? ARROW : c;
    st.wordStart = -1;
    st.lastWordStart = -1;
    st.lastWordEnd = -1;
  }
  st.i++;
}

/** Enter a frame whose content is code (`{`, `${`): push the opener, reset token state. */
function openCodeFrame(st: StripState, k: FrameKind, opener: string): void {
  keepSpan(st, opener.length);
  st.stack.push({ k, depth: 0 });
  afterValue(st, "{");
}

/** A `}` in code: close the innermost code frame, resuming its template / JSX owner. */
function closeBrace(st: StripState): void {
  const top = st.stack[st.stack.length - 1];
  if (top === undefined || top.k === "brace") {
    if (top) st.stack.pop();
    emitCodeChar(st, "}");
    return;
  }
  st.stack.pop(); // a tplExpr / attrExpr / childExpr: its owner frame is on top again
  keepSpan(st, 1);
}

/**
 * Whether the `<` at `i` (at an expression position) opens a JSX element: a fragment
 * `<>`, or a tag name followed by what a tag allows (`>`, `/>`, `{`, or space then an
 * attribute). A TSX generic arrow — `<T,>(…)`, `<T extends U>(…)`, `<T = X>` — is not.
 */
function opensJsxElement(src: string, i: number): boolean {
  let j = i + 1;
  if (src[j] === ">") return true;
  if (!isIdentStart(src[j])) return false;
  while (
    j < src.length && (isIdentChar(src[j]) || src[j] === "." || src[j] === ":" || src[j] === "-")
  ) {
    j++;
  }
  const after = src[j];
  if (after === ">" || after === "{") return true;
  if (after === "/") return src[j + 1] === ">";
  if (!isSpace(after)) return false;
  while (isSpace(src[j])) j++;
  if (src[j] === ">" || src[j] === "{" || src[j] === "/") return true;
  if (!isIdentStart(src[j])) return false;
  const word = /^[A-Za-z_$][\w$-]*/.exec(src.slice(j, j + 32))?.[0];
  return word !== "extends";
}

/** Inside a JSX tag (`<Name attr="…" {...x}`): attribute strings are blanked, `{…}` is code. */
function stepTag(st: StripState): void {
  while (st.i < st.n) {
    if (tagToken(st)) return;
  }
}

/** One token inside a JSX tag; `true` once it leaves the tag (`{`, `/>`, or `>`). */
function tagToken(st: StripState): boolean {
  const c = st.src[st.i];
  const next = st.src[st.i + 1];
  if (c === "{") {
    openCodeFrame(st, "attrExpr", "{");
    return true;
  }
  if (c === '"' || c === "'") stripJsxAttrString(st);
  else if (c === "/" && next === "*") stripBlockComment(st);
  else if (c === "/" && next === "/") stripLineComment(st);
  else if (c === "/" && next === ">") {
    endTag(st, 2);
    closeElementValue(st);
    return true;
  } else if (c === ">") {
    endTag(st, 1);
    const parent = st.stack[st.stack.length - 1];
    if (parent?.k === "children") parent.depth++;
    else st.stack.push({ k: "children", depth: 1 });
    return true;
  } else {
    keepSpan(st, 1);
  }
  return false;
}

/** Emit a tag's closer and pop the `tag` frame. */
function endTag(st: StripState, closerLen: number): void {
  keepSpan(st, closerLen);
  st.stack.pop();
}

/** A JSX attribute string: no escapes in JSX, so it ends at the matching quote. */
function stripJsxAttrString(st: StripState): void {
  const quote = st.src[st.i];
  const close = st.src.indexOf(quote, st.i + 1);
  const end = close === -1 ? st.n : close;
  keepSpan(st, 1);
  flushCode(st);
  blank(st, st.i, end);
  if (close !== -1) {
    st.i = close;
    keepSpan(st, 1);
  } else {
    st.i = st.n;
  }
}

/** A self-closed / closed element: inside children it is a sibling; at the top, a value. */
function closeElementValue(st: StripState): void {
  if (st.stack[st.stack.length - 1]?.k !== "children") afterValue(st, ")");
}

/**
 * JSX children: text is prose, not code (an apostrophe in `It's` is not a quote), so it
 * is blanked; `{…}` re-enters code, `<` opens a nested element and `</…>` closes one.
 */
function stepChildren(st: StripState, frame: Frame): void {
  flushCode(st);
  const { src, n } = st;
  const textStart = st.i;
  while (st.i < n) {
    const c = src[st.i];
    if (c === "{") {
      blank(st, textStart, st.i);
      return openCodeFrame(st, "childExpr", "{");
    }
    if (c === "<") {
      blank(st, textStart, st.i);
      return childTag(st, frame);
    }
    st.i++;
  }
  blank(st, textStart, st.i);
}

/** A `<` among JSX children: a nested element's opening tag, or a closing `</…>`. */
function childTag(st: StripState, frame: Frame): void {
  const { src, n } = st;
  let j = st.i + 1;
  while (isSpace(src[j])) j++;
  if (src[j] !== "/") {
    keepSpan(st, 1);
    st.stack.push({ k: "tag", depth: 0 });
    return;
  }
  const close = src.indexOf(">", j);
  const end = close === -1 ? n : close + 1;
  keepSpan(st, end - st.i);
  if (--frame.depth === 0) {
    st.stack.pop();
    closeElementValue(st);
  }
}

/** Template text: blanked; `${…}` is code (it may nest templates, strings and JSX). */
function stepTemplate(st: StripState): void {
  flushCode(st);
  const { src, n } = st;
  const textStart = st.i;
  while (st.i < n) {
    const c = src[st.i];
    if (c === "\\") {
      st.i = Math.min(n, st.i + 2);
    } else if (c === "`") {
      blank(st, textStart, st.i);
      keepSpan(st, 1);
      st.stack.pop();
      return afterValue(st, "`");
    } else if (c === "$" && src[st.i + 1] === "{") {
      blank(st, textStart, st.i);
      return openCodeFrame(st, "tplExpr", "${");
    } else {
      st.i++;
    }
  }
  blank(st, textStart, st.i);
}

/** One code token: a comment, a literal, a brace, a JSX element's `<`, or a plain char. */
function stepCode(st: StripState): void {
  const c = st.src[st.i];
  const next = st.src[st.i + 1];
  if (c === "/" && next === "/") stripLineComment(st);
  else if (c === "/" && next === "*") stripBlockComment(st);
  else if (c === "/" && tryStripRegex(st)) return;
  else if (c === '"' || c === "'") stripStringLiteral(st);
  else if (c === "`") {
    keepSpan(st, 1);
    st.stack.push({ k: "tpl", depth: 0 });
  } else if (c === "{") {
    st.stack.push({ k: "brace", depth: 0 });
    emitCodeChar(st, c);
  } else if (c === "}") closeBrace(st);
  else if (
    c === "<" && st.jsx && atExpressionStart(st) && opensJsxElement(st.src, st.i)
  ) {
    keepSpan(st, 1);
    st.stack.push({ k: "tag", depth: 0 });
  } else emitCodeChar(st, c);
}

/** Options for {@linkcode stripLiteralsAndComments}. */
export interface StripOptions {
  /**
   * Whether the source may contain JSX (default `true`). Pass `false` for a `.ts`
   * module, where `<T>expr` is a type assertion rather than an element; see
   * {@linkcode sourceMayContainJsx}.
   */
  jsx?: boolean;
}

/**
 * Whether a module's path admits JSX: everything but `.ts` / `.mts` / `.cts` (where a
 * `<T>x` type assertion would otherwise read as an element).
 *
 * @param path A module path or URL.
 */
export function sourceMayContainJsx(path: string): boolean {
  return !/\.[cm]?ts$/i.test(path);
}

/**
 * Blank the CONTENT of string/template literals, comments, and JSX text (preserving
 * structure), so a source scan — the hydration check, the server-only signals — never
 * trips on a token that only appears inside a string or prose, e.g. a documentation page
 * rendering a `"use client"` / `onClick=` / `node:sqlite` code sample through a
 * `<Code>{`…`}</Code>` literal. Real code (a hook, a JSX event prop, a `node:` import, a
 * `Deno.` access, a template's `${…}`) survives, so a scan stays conservative for it.
 * Every blanked span keeps its length, so an offset into the result indexes the original
 * source.
 *
 * It is a small tokenizer, not a parser: it tracks template `${}` nesting, regex literals
 * vs division, and — with `jsx` — JSX text vs `{…}` expressions, so an apostrophe in
 * prose (`<p>It's ready</p>`) is never read as a string delimiter.
 *
 * The stripper errs toward blanking: an unterminated literal blanks to end-of-input.
 * That can only REMOVE a signal from a stretch the author wrote as a string anyway,
 * never fabricate one, so a genuinely interactive module is never hidden by it.
 *
 * @param src Module source text.
 * @param options `jsx: false` for a source that cannot contain JSX.
 * @returns The source with literal/comment/JSX-text interiors replaced by spaces
 *   (newlines kept).
 */
export function stripLiteralsAndComments(src: string, options: StripOptions = {}): string {
  const st: StripState = {
    src,
    n: src.length,
    i: 0,
    codeStart: -1,
    out: [],
    jsx: options.jsx ?? true,
    stack: [],
    prevSig: "",
    wordStart: -1,
    lastWordStart: -1,
    lastWordEnd: -1,
  };
  while (st.i < st.n) {
    const top = st.stack[st.stack.length - 1];
    if (top?.k === "tpl") stepTemplate(st);
    else if (top?.k === "tag") stepTag(st);
    else if (top?.k === "children") stepChildren(st, top);
    else stepCode(st);
  }
  flushCode(st);
  return st.out.length === 1 ? st.out[0] : st.out.join("");
}

// ---- Server-only signals --------------------------------------------------------------------

/** Why a module is server-only (see {@link serverOnlySignals}). */
export type ServerOnlySignal = "node-import" | "server-only-marker" | "deno-global";

/** `import`/`export` keywords — the statement heads {@link staticImportSpecifiers} walks. */
const STATEMENT_HEAD = /\b(import|export)\b/g;

/**
 * The specifier of every STATIC import / re-export in a module: `import … from "x"`,
 * `import "x"`, `export … from "x"`. A type-only statement (`import type`, or an import
 * list whose every name is `type`-prefixed) is elided by the bundler and is not reported;
 * a dynamic `import("x")` is skipped too (it loads nothing at link time, and a guarded one
 * is the idiomatic isomorphic pattern). `code` is `src` with literal/comment interiors
 * blanked (same length), so a specifier is read from `src` only where `code` shows a
 * real import — one quoted inside a string or comment is never seen.
 */
function staticImportSpecifiers(src: string, code: string): string[] {
  const heads = [...code.matchAll(STATEMENT_HEAD)];
  const out: string[] = [];
  heads.forEach((m, i) => {
    const at = m.index + m[1].length;
    // The statement's own text: up to its `;` or the next statement head (ASI style).
    const semi = code.indexOf(";", at);
    const nextHead = heads[i + 1]?.index ?? code.length;
    const stmt = code.slice(at, Math.min(nextHead, semi === -1 ? code.length : semi));
    const quote = importQuoteIndex(stmt, m[1] === "import");
    if (quote === -1) return;
    const q = at + quote;
    const end = src.indexOf(src[q], q + 1);
    if (end > q) out.push(src.slice(q + 1, end));
  });
  return out;
}

/**
 * Where the specifier's opening quote sits in one import/export statement's text, or -1
 * when the statement imports no runtime value: a bare `import "x"` (side effect), or a
 * `from "x"` clause — unless the statement is `import type` / `export type`, or its
 * `{ … }` list names only `type` members.
 */
function importQuoteIndex(stmt: string, isImport: boolean): number {
  const body = stmt.replace(/^\s+/, "");
  const lead = stmt.length - body.length;
  if (isImport && (body[0] === '"' || body[0] === "'")) return lead;
  if (/^type[\s{]/.test(body)) return -1;
  const from = /\bfrom\s*(["'])/.exec(body);
  if (!from) return -1;
  const list = /\{([^}]*)\}/.exec(body.slice(0, from.index));
  if (list) {
    const names = list[1].split(",").map((n) => n.trim()).filter(Boolean);
    if (names.length > 0 && names.every((n) => /^type\s/.test(n))) return -1;
  }
  return lead + from.index + from[0].length - 1;
}

/**
 * `server-only` in every spelling denext resolves: the bare package (`server-only` /
 * `npm:server-only`), `denext/server-only`, `@denext/denext/server-only` (with or without
 * `jsr:` / version), or its module path (`…/compat/server-only.ts`). Third-party browser-safe
 * subpath helpers such as `remix-utils/server-only` (`<ServerOnly>`) are not poison markers.
 */
function isServerOnlyMarker(spec: string): boolean {
  return spec === "server-only" ||
    spec === "denext/server-only" ||
    /^npm:server-only(?:@|$)/.test(spec) ||
    /^(?:jsr:)?@denext\/denext(?:@[^/]+)?\/server-only$/.test(spec) ||
    spec.endsWith("/compat/server-only.ts");
}

/**
 * The server-only signals in a module's source: a static `node:` import (a type-only one
 * is elided by the bundler and does not count), the `server-only` marker (`import
 * "server-only"` / `denext/server-only`, or a `serverOnly()` call), and an unguarded
 * `Deno.` member access — a module that tests `typeof Deno` is isomorphic by intent and
 * is exempt. Strings and comments are blanked first, so a docs page quoting `node:sqlite`
 * or `Deno.env` in a code sample is clean.
 *
 * @param src Module source text.
 * @param options `jsx: false` for a source that cannot contain JSX (a `.ts` module).
 * @returns The distinct signals found (empty for a browser-safe module).
 */
export function serverOnlySignals(
  src: string,
  options: StripOptions = {},
): ServerOnlySignal[] {
  const code = stripLiteralsAndComments(src, options);
  const out = new Set<ServerOnlySignal>();
  for (const spec of staticImportSpecifiers(src, code)) {
    if (spec.startsWith("node:")) out.add("node-import");
    else if (isServerOnlyMarker(spec)) out.add("server-only-marker");
  }
  if (/\bserverOnly\s*\(/.test(code)) out.add("server-only-marker");
  if (/\bDeno\./.test(code) && !/\btypeof\s+Deno\b/.test(code)) out.add("deno-global");
  return [...out];
}

// ---- Leaks in a bundle ----------------------------------------------------------------------

/** A server-only module that a browser bundle shipped. */
export interface ServerOnlyLeak {
  /** Absolute path of the server-only module. */
  module: string;
  /** Why it is server-only. */
  signals: ServerOnlySignal[];
}

/**
 * Whether a shipped source is one of the app's own modules — under `projectDir` (both
 * canonical, see ./canonical-path.ts) and not a vendored `node_modules` package. Framework source, npm/jsr caches,
 * and the bundler's temp entry/stub files all fall outside.
 */
function isAppModule(path: string, projectDir: string): boolean {
  return path.startsWith(projectDir + SEPARATOR) &&
    !path.includes(`${SEPARATOR}node_modules${SEPARATOR}`);
}

/**
 * The server-only modules a browser bundle shipped: every app module among `shipped` (the
 * bundle's source-map `sources` — what survived tree-shaking, so a pure helper the entry
 * never used is not a leak) whose source carries a {@link ServerOnlySignal}.
 *
 * @param shipped Absolute paths of the modules the bundle emitted (in any spelling).
 * @param projectDir The app's project directory (the boundary of "app module").
 * @param readFile Read a module's source (defaults to `Deno.readTextFile`).
 * @returns The leaks, in `shipped` order.
 */
export async function findServerOnlyLeaks(
  shipped: Iterable<string>,
  projectDir: string,
  readFile: (path: string) => Promise<string> = Deno.readTextFile,
): Promise<ServerOnlyLeak[]> {
  // Both sides canonical: a project or a shipped path named through a symlink (macOS `/var` →
  // `/private/var`) is still the app's own, so its leak is still caught.
  const root = canonicalPath(projectDir);
  const leaks: ServerOnlyLeak[] = [];
  for (const path of shipped) {
    if (!isAppModule(canonicalPath(path), root)) continue;
    let src: string;
    try {
      src = await readFile(path);
    } catch {
      continue;
    }
    const signals = serverOnlySignals(src, { jsx: sourceMayContainJsx(path) });
    if (signals.length > 0) leaks.push({ module: path, signals });
  }
  return leaks;
}

/** A one-phrase reading of each signal for the leak report. */
const SIGNAL_TEXT: Record<ServerOnlySignal, string> = {
  "node-import": "imports a node: built-in",
  "server-only-marker": "is marked server-only",
  "deno-global": "uses the Deno global",
};

/**
 * The error message for a bundle's leaks: each module, why it is server-only, which entries
 * shipped it, and the fix. Paths are shown relative to `projectDir`.
 *
 * @param leaks Module path → its leak and the labels of the entries that shipped it.
 * @param projectDir The directory paths are made relative to.
 */
export function formatServerOnlyLeaks(
  leaks: Map<string, { leak: ServerOnlyLeak; entries: string[] }>,
  projectDir: string,
): string {
  // A shipped module is named by its real path (the bundle's sources, the dev crawl), which a
  // project reached through a symlink (macOS's `/var` → `/private/var`) spells differently: relate
  // the two canonically when the spellings alone don't.
  const show = (p: string) => {
    const rel = relative(projectDir, p);
    if (!rel.startsWith("..")) return rel;
    const real = relative(canonicalPath(projectDir), canonicalPath(p));
    return real.startsWith("..") ? p : real;
  };
  const lines = [...leaks.values()].map(({ leak, entries }) =>
    `  ${show(leak.module)} — ${leak.signals.map((s) => SIGNAL_TEXT[s]).join("; ")}\n` +
    `    shipped by ${entries.join(", ")}`
  );
  return `denext: server-only code would ship to the browser.\n\n${lines.join("\n")}\n\n` +
    `A route with a hook or event handler and no "use client" boundary hydrates as a whole, ` +
    `so its page, layouts and everything they import are bundled for the browser; a ` +
    `"use client" island ships with its imports too. Fix: move the interactive part into ` +
    `a "use client" component so the route stays a Server Component (its imports then never ` +
    `leave the server), and keep the module marked server-only — \`import "server-only"\` ` +
    `at its top, or \`serverOnly()\` from denext — so a future leak fails here too.`;
}
