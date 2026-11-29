// CSS `@import` inlining: a stylesheet's local `@import`s are replaced by the imported files' rules,
// as Vite's build does (postcss-import), so the one stylesheet the app links holds them. Left in
// place, a relative `@import "./theme.css"` resolved against the bundled stylesheet's URL (the
// client directory) and fetched nothing, and an `@import` concatenated after another sheet's
// rules is invalid CSS a browser ignores.
//
// Only the statement block at the top of a sheet is read (`@charset`, `@layer a, b;` and
// `@import`, with comments between them), the only place CSS allows an `@import`. A local import
// (relative, absolute, or a package's file under `node_modules`) is replaced by its file's text,
// itself inlined first, wrapped in the import's conditions: `layer` / `layer(name)` →
// `@layer`, `supports(…)` → `@supports`, a media query list → `@media`. A file already inlined
// into the same sheet is not inlined again (an import cycle included). A remote import
// (`https://…`, `//…`, `data:`) and one that resolves to no file stay `@import`s, hoisted to the
// top of the result so they stay valid.

import { dirname, isAbsolute, join, resolve } from "@std/path";

/** One `@import` statement, parsed. */
interface ImportRule {
  /** The statement as written, through its `;`. */
  readonly text: string;
  /** The imported URL. */
  readonly url: string;
  /** `layer` → `""`, `layer(name)` → `name`; absent without one. */
  readonly layer?: string;
  /** The `supports(…)` condition's inside. */
  readonly supports?: string;
  /** The media query list. */
  readonly media?: string;
}

/** What {@linkcode inlineCssImports} produced. */
export interface InlinedCss {
  /** The stylesheet with its local imports inlined and the rest hoisted to the top. */
  readonly css: string;
  /** Every file inlined into it (absolute paths, first inlining order). */
  readonly files: readonly string[];
}

/** Options for {@linkcode inlineCssImports}. */
export interface InlineCssOptions {
  /** Applied to each imported file's text before it is read (e.g. dropping Tailwind's inputs). */
  readonly preprocess?: (css: string) => string;
  /** Reads a file (default: `Deno.readTextFile`); rejects when it cannot. */
  readonly read?: (path: string) => Promise<string>;
}

/** A remote (or inline) URL a browser fetches itself: never inlined. */
const REMOTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** Leading whitespace and comments. */
const GAP = /^(?:\s+|\/\*[\s\S]*?\*\/)*/;

/**
 * One top-of-sheet statement: an at-keyword, then quoted strings, `url(…)` / parenthesized groups
 * or plain characters, through `;`.
 */
const STATEMENT =
  /^@([\w-]+)((?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\([^()]*(?:\([^()]*\))*[^()]*\)|[^;"'(){}])*);/;

/**
 * Parse an `@import` statement's prelude (`"x.css" layer(a) supports(display:grid) screen`).
 *
 * @param text The whole statement, for {@linkcode ImportRule.text}.
 * @param prelude What follows `@import`, without the `;`.
 * @returns The rule, or null when no URL can be read.
 */
export function parseImportRule(text: string, prelude: string): ImportRule | null {
  let rest = prelude.trim();
  const m =
    /^(?:url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)\s]*))\s*\)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/i
      .exec(rest);
  if (!m) return null;
  const url = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "";
  rest = rest.slice(m[0].length).trim();
  let layer: string | undefined;
  const layerMatch = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$|supports\()/i.exec(rest);
  if (layerMatch) {
    layer = layerMatch[1] ?? "";
    rest = rest.slice(layerMatch[0].length).trim();
  }
  let supports: string | undefined;
  if (/^supports\(/i.test(rest)) {
    const end = matchingParen(rest, "supports".length);
    if (end < 0) return null;
    supports = rest.slice("supports(".length, end).trim();
    rest = rest.slice(end + 1).trim();
  }
  return { text, url, layer, supports, media: rest || undefined };
}

/** The index of the `)` closing the `(` at `open` in `s`, or -1. */
function matchingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** A sheet's leading statement block, split: the `@import`s, the other statements, the rest. */
interface SheetHead {
  readonly imports: ImportRule[];
  /** `@layer a, b;` statements (kept in place, ahead of the body). `@charset` is dropped. */
  readonly statements: string[];
  readonly body: string;
}

/** One statement of a sheet's leading block: its lower-cased at-keyword, text and prelude. */
interface LeadingStatement {
  readonly name: string;
  readonly text: string;
  readonly prelude: string;
}

/**
 * Peel `css`'s leading statements whose at-keyword is in `names` (comments and whitespace between
 * them dropped), stopping at the first other content.
 *
 * @returns The statements and what follows them.
 */
function leadingStatements(
  css: string,
  names: ReadonlySet<string>,
): { statements: LeadingStatement[]; rest: string } {
  const statements: LeadingStatement[] = [];
  let rest = css.replace(/^\uFEFF/, "");
  for (;;) {
    const gap = GAP.exec(rest)?.[0] ?? "";
    const m = STATEMENT.exec(rest.slice(gap.length));
    const name = m?.[1].toLowerCase();
    if (!m || !name || !names.has(name)) return { statements, rest };
    statements.push({ name, text: m[0], prelude: m[2] });
    rest = rest.slice(gap.length + m[0].length);
  }
}

/** The at-keywords of a sheet's head: what may precede (and include) its `@import`s. */
const HEAD = new Set(["import", "charset", "layer"]);

/** Split `css`'s top-of-sheet statements from its body ({@linkcode SheetHead}). */
function splitHead(css: string): SheetHead {
  const imports: ImportRule[] = [];
  const statements: string[] = [];
  const head = leadingStatements(css, HEAD);
  for (const { name, text, prelude } of head.statements) {
    const rule = name === "import" ? parseImportRule(text, prelude) : null;
    if (rule) imports.push(rule);
    else if (name !== "charset") statements.push(text);
  }
  return { imports, statements, body: head.rest };
}

/**
 * Where a local import's file is: relative to `from`'s directory, absolute, or (a bare
 * specifier) a package's file under the nearest `node_modules` — `pkg/file.css` directly, or a
 * bare `pkg`'s `style` field (else a `.css` `main`). Null when nothing is found.
 */
async function resolveImport(url: string, from: string): Promise<string | null> {
  const spec = url.replace(/[?#].*$/, "");
  if (spec === "") return null;
  if (spec.startsWith(".") || isAbsolute(spec)) {
    const path = isAbsolute(spec) ? spec : resolve(dirname(from), spec);
    return await isFile(path) ? path : null;
  }
  return await resolvePackageFile(spec, dirname(from));
}

/** A bare `spec` under the nearest `node_modules` up from `dir` (a file, or a package's style). */
async function resolvePackageFile(spec: string, dir: string): Promise<string | null> {
  for (let at = dir;; at = dirname(at)) {
    const base = join(at, "node_modules", spec);
    const found = await isFile(base) ? base : await packageStyle(base);
    if (found) return found;
    if (dirname(at) === at) return null;
  }
}

/** A package directory's stylesheet entry (`style`, else a `.css` `main`), when it exists. */
async function packageStyle(pkgDir: string): Promise<string | null> {
  let pkg: { style?: unknown; main?: unknown };
  try {
    pkg = JSON.parse(await Deno.readTextFile(join(pkgDir, "package.json")));
  } catch {
    return null;
  }
  for (const field of [pkg.style, pkg.main]) {
    if (typeof field !== "string" || !field.endsWith(".css")) continue;
    const path = join(pkgDir, field);
    if (await isFile(path)) return path;
  }
  return null;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** `css` wrapped in an import's conditions (media outermost, then supports, then layer). */
function wrapInConditions(css: string, rule: ImportRule): string {
  let out = css;
  if (rule.layer !== undefined) out = `@layer${rule.layer ? ` ${rule.layer}` : ""} {\n${out}\n}`;
  if (rule.supports !== undefined) out = `@supports (${rule.supports}) {\n${out}\n}`;
  if (rule.media !== undefined) out = `@media ${rule.media} {\n${out}\n}`;
  return out;
}

/** The inlining walk's state across one sheet. */
interface Walk {
  readonly seen: Set<string>;
  readonly hoisted: string[];
  readonly files: string[];
  readonly options: InlineCssOptions;
}

/** `css` (the text of `file`) with its imports inlined, recursively; hoisted ones collected. */
async function inlineInto(css: string, file: string, walk: Walk): Promise<string> {
  const head = splitHead(css);
  if (head.imports.length === 0) return css;
  const parts: string[] = [];
  for (const rule of head.imports) {
    const path = REMOTE.test(rule.url) ? null : await resolveImport(rule.url, file);
    if (path === null) {
      walk.hoisted.push(rule.text);
      continue;
    }
    const key = resolve(path);
    if (walk.seen.has(key)) continue;
    walk.seen.add(key);
    walk.files.push(key);
    const read = walk.options.read ?? Deno.readTextFile;
    let text: string;
    try {
      text = await read(key);
    } catch {
      walk.hoisted.push(rule.text);
      continue;
    }
    const prepared = walk.options.preprocess ? walk.options.preprocess(text) : text;
    parts.push(wrapInConditions((await inlineInto(prepared, key, walk)).trim(), rule));
  }
  return [...head.statements, ...parts, head.body.replace(/^\s*\n/, "")].join("\n");
}

/**
 * Inline `css`'s local `@import`s (see the module comment).
 *
 * @param css The stylesheet's text.
 * @param file Its absolute path (relative imports resolve against its directory).
 * @param options How imported files are read and prepared.
 * @returns The inlined stylesheet and the files it took in.
 */
export async function inlineCssImports(
  css: string,
  file: string,
  options: InlineCssOptions = {},
): Promise<InlinedCss> {
  if (!/@import\b/i.test(css)) return { css, files: [] };
  const walk: Walk = { seen: new Set([resolve(file)]), hoisted: [], files: [], options };
  const body = await inlineInto(css, file, walk);
  const hoisted = [...new Set(walk.hoisted)];
  return { css: hoisted.length > 0 ? `${hoisted.join("\n")}\n${body}` : body, files: walk.files };
}

/** What leads a transformed sheet that the concatenation lifts out. */
const IMPORTS = new Set(["import", "charset"]);

/**
 * Concatenate stylesheets in the given order, moving every leading `@import` (left by
 * {@linkcode inlineCssImports}: remote or unresolved) to the top of the result — an `@import`
 * after another sheet's rules is invalid and ignored — once each.
 *
 * @param sheets The stylesheets, in the order their rules must apply.
 * @returns One stylesheet.
 */
export function concatCssInOrder(sheets: readonly string[]): string {
  const imports: string[] = [];
  const bodies: string[] = [];
  for (const sheet of sheets) {
    const { statements, rest } = leadingStatements(sheet, IMPORTS);
    for (const { name, text } of statements) {
      if (name === "import" && !imports.includes(text)) imports.push(text);
    }
    if (rest.trim().length > 0) bodies.push(rest.trim());
  }
  return [...imports, ...bodies].join("\n");
}
