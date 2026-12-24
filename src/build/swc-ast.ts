// Shared swc (@denext/swc) AST primitives for denext's build-time source
// transforms (the auto-memo compiler and the `"use cache"` rewrite).
//
// denext owns no transpile hook — `deno bundle` runs swc internally — so a
// build-time pass that needs to *rewrite* user source parses it with the vendored
// `@denext/swc` and splices edits back in **byte space** (swc spans are UTF-8
// byte offsets, which differ from JS string indices whenever the source has
// multi-byte characters). These helpers are the shared substrate: parse once,
// walk the AST, and apply non-overlapping byte-offset edits.

import { ensureDir } from "@std/fs";
import { dirname, fromFileUrl, join, toFileUrl } from "@std/path";
import { inRootContext } from "../server/root-context.ts";

// deno-lint-ignore no-explicit-any -- swc's AST is an untyped node graph.
export type Node = any;

type SwcModule = typeof import("@denext/swc");
let swcModule: Promise<SwcModule> | null = null;
const swcParsers = new Map<boolean, Promise<(src: string) => Promise<Node>>>();

/**
 * Initialize `@denext/swc` once (process-wide) and return a bound `parse` that
 * accepts TSX source. The wasm module is loaded and initialized lazily on first
 * use and the resulting parser is memoized.
 *
 * @param decorators Also accept decorator syntax (`@d class C {}`). Off by default, so a
 *   transform that can't reason about decorators sees the module as unparseable and leaves it.
 */
export function swcParse(decorators = false): Promise<(src: string) => Promise<Node>> {
  let parser = swcParsers.get(decorators);
  if (!parser) {
    // Shared wasm init, memoized: created outside the request that first needs it.
    swcModule ??= inRootContext(() =>
      import("@denext/swc").then(async (mod) => {
        await mod.default(); // initialize the wasm module
        return mod;
      })
    );
    parser = swcModule.then((mod) => (src: string) =>
      mod.parse(src, { syntax: "typescript", tsx: true, decorators, target: "es2022" }) as Promise<
        Node
      >
    );
    swcParsers.set(decorators, parser);
  }
  return parser;
}

/** A source edit: replace `[start, end)` with `text` (insert when start === end). */
export interface Edit {
  start: number;
  end: number;
  text: string;
  /**
   * Tiebreak for two insertions at the same `start` (lower emits first). Lets a
   * caller force, e.g., an injected `import` to precede a wrapper prefix inserted
   * at the same offset. Defaults to 0.
   */
  order?: number;
}

export const encoder = new TextEncoder();
// ignoreBOM: a config that starts with a byte-order mark keeps it through a splice (the
// default decoder silently strips it from every rewritten file).
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Apply non-overlapping edits whose offsets are UTF-8 *byte* positions (swc spans
 * are byte offsets, which differ from JS string indices whenever the source has
 * multi-byte characters). Splicing happens in byte space, then decodes back.
 */
/**
 * Give `edits` the line endings of `source`: in a CRLF file every newline an edit inserts
 * becomes CRLF too, so a splice never leaves the file with mixed endings.
 *
 * @param source The text being edited.
 * @param edits The splices to apply to it.
 * @returns `edits`, with their newlines matched to the file's.
 */
export function matchLineEndings(source: string, edits: Edit[]): Edit[] {
  if (!source.includes("\r\n")) return edits;
  return edits.map((edit) => ({ ...edit, text: edit.text.replace(/\r?\n/g, "\r\n") }));
}

export function applyEdits(bytes: Uint8Array, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || (a.order ?? 0) - (b.order ?? 0));
  const parts: Uint8Array[] = [];
  let pos = 0;
  for (const e of sorted) {
    if (e.start > pos) parts.push(bytes.subarray(pos, e.start));
    parts.push(encoder.encode(e.text));
    pos = e.end;
  }
  if (pos < bytes.length) parts.push(bytes.subarray(pos));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return decoder.decode(out);
}

/** Collect bound names from a binding pattern into `out` (name → true). */
export function collectPatternNames(pat: Node, out: Set<string>): void {
  if (!pat || typeof pat !== "object") return;
  switch (pat.type) {
    case "Identifier":
      out.add(pat.value);
      return;
    case "ObjectPattern":
      for (const p of pat.properties) {
        if (p.type === "AssignmentPatternProperty") out.add(p.key.value);
        else if (p.type === "KeyValuePatternProperty") collectPatternNames(p.value, out);
        else if (p.type === "RestElement") collectPatternNames(p.argument, out);
      }
      return;
    case "ArrayPattern":
      for (const el of pat.elements) if (el) collectPatternNames(el, out);
      return;
    case "AssignmentPattern":
      collectPatternNames(pat.left, out);
      return;
    case "RestElement":
      collectPatternNames(pat.argument, out);
      return;
  }
}

/** Walk a subtree, invoking `visit` on every node (depth-first). */
export function walkAst(node: Node, visit: (n: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visit(node);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) walkAst(c, visit);
    } else if (v && typeof v === "object") {
      walkAst(v, visit);
    }
  }
}

/**
 * The per-module transform context: source text (as bytes) and the span base
 * offset swc reports (span offsets are relative to it).
 *
 * swc reports UTF-8 byte offsets against a per-parse base, but `Module.span` skips
 * leading comments — so it is not a reliable base. Callers prepend a marker token
 * (see {@link MARKER}) so the first AST node sits at byte 0 of the parsed text,
 * giving an exact base regardless of leading trivia.
 */
export interface Ctx {
  bytes: Uint8Array;
  base: number;
}

/** A marker token prepended before parsing so the first real node sits at byte 0. */
export const MARKER = "0;\n";
/** Byte length of {@link MARKER} (ASCII: bytes === chars). */
const MARKER_LEN = MARKER.length;

/** The original-source text of a node (its span, mapped back through the base). */
export const txt = (ctx: Ctx, n: Node): string =>
  decoder.decode(ctx.bytes.subarray(n.span.start - ctx.base, n.span.end - ctx.base));

/** The start byte offset of a node in the original source. */
export const startOf = (ctx: Ctx, n: Node): number => n.span.start - ctx.base;

/** The end byte offset of a node in the original source. */
export const endOf = (ctx: Ctx, n: Node): number => n.span.end - ctx.base;

/** A parsed module: the byte-offset context and its top-level items (the marker dropped). */
export interface ParsedModule {
  ctx: Ctx;
  body: Node[];
}

/**
 * Parse `source` with {@link MARKER} prepended so offsets have an exact base regardless
 * of leading trivia. Returns null for an unparseable or empty module (callers return the
 * source unchanged). `decorators` also accepts decorator syntax (see {@link swcParse}).
 */
export async function parseModule(
  source: string,
  options: { decorators?: boolean } = {},
): Promise<ParsedModule | null> {
  const parse = await swcParse(options.decorators ?? false);
  let ast: Node;
  try {
    ast = await parse(MARKER + source);
  } catch {
    return null;
  }
  if (!ast.body || ast.body.length === 0) return null;
  const base = ast.body[0].span.start; // the marker sits at parsed byte 0
  return {
    ctx: { bytes: encoder.encode(source), base: base + MARKER_LEN },
    body: ast.body.slice(1),
  };
}

/**
 * The byte offset just after the leading directive prologue (`"use client";`, `"use
 * strict";` …) — where an injected `import` belongs so it never precedes a directive.
 */
export function prologueEnd(ctx: Ctx, body: Node[]): number {
  let at = 0;
  for (const item of body) {
    if (item.type !== "ExpressionStatement" || item.expression?.type !== "StringLiteral") break;
    at = endOf(ctx, item);
  }
  return at;
}

const SPAN_ONLY: ReadonlySet<string> = new Set(["span"]);

/** Invoke `fn` on every child node of `node` (array members included), skipping `skip` keys. */
export function forEachChild(
  node: Node,
  fn: (child: Node) => void,
  skip: ReadonlySet<string> = SPAN_ONLY,
): void {
  for (const key of Object.keys(node)) {
    if (skip.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c === "object") fn(c);
    } else if (v && typeof v === "object") {
      fn(v);
    }
  }
}

/**
 * The byte offset at which each line of `bytes` starts (line 1 → `index[0]` → 0). One
 * scan for `\n`; the result is the index {@link positionAt} binary-searches, so build it
 * once per module and reuse it for every position lookup.
 *
 * @param bytes The module source as UTF-8 bytes.
 * @returns The byte offset of every line start, ascending.
 */
export function lineIndex(bytes: Uint8Array): number[] {
  const starts = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) starts.push(i + 1);
  }
  return starts;
}

/**
 * Map a UTF-8 byte offset to a 1-based `{ line, column }`, where the column counts
 * **UTF-16 code units** — the convention the rest of the toolchain uses (`dev-codeframe.ts`
 * carets, `editorCommand()` links, browser stack frames), and the reason a byte offset
 * cannot simply be subtracted: a multi-byte character is one byte offset but one (or two)
 * UTF-16 units. A CRLF line's `\r` belongs to the preceding line, so it never shifts a column.
 *
 * @param bytes The module source as UTF-8 bytes.
 * @param index The line-start index from {@link lineIndex} over the same bytes.
 * @param byteOffset The offset to locate (clamped into the source).
 * @returns The 1-based line and 1-based UTF-16 column of `byteOffset`.
 */
export function positionAt(
  bytes: Uint8Array,
  index: number[],
  byteOffset: number,
): { line: number; column: number } {
  const at = Math.max(0, Math.min(byteOffset, bytes.length));
  let lo = 0;
  let hi = index.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index[mid] <= at) lo = mid;
    else hi = mid - 1;
  }
  const column = decoder.decode(bytes.subarray(index[lo], at)).length + 1;
  return { line: lo + 1, column };
}

/** A `./` or `../` specifier. */
export function isRelativeSpecifier(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../");
}

/** An `import()` call's specifier argument, or null (no argument, or a spread). */
function dynamicImportArg(n: Node): Node | null {
  if (n.type !== "CallExpression" || n.callee?.type !== "Import") return null;
  const arg = n.arguments?.[0];
  return arg && !arg.spread ? arg.expression : null;
}

/** A specifier written as a literal: a string, or a template literal with no substitutions. */
function literalValue(n: Node): string | null {
  if (n?.type === "StringLiteral") return n.value as string;
  if (n?.type === "TemplateLiteral" && (n.expressions?.length ?? 0) === 0) {
    const cooked = n.quasis?.[0]?.cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

/** A module specifier written as a literal: its node (to replace) and its value. */
export interface LiteralSpecifier {
  readonly node: Node;
  readonly value: string;
}

/**
 * Every specifier `body` names as a literal: each static `import` / `export … from` source, and
 * the specifier of each `import()` written as a string (or a template literal with no
 * substitutions), wherever the call sits. A non-literal `import(expr)` is not listed (see
 * {@linkcode pinImportMeta}'s `dynamicImports`).
 *
 * @param body The module's top-level items.
 */
export function literalSpecifiers(body: Node[]): LiteralSpecifier[] {
  const out: LiteralSpecifier[] = [];
  for (const item of body) {
    if (item.source?.type === "StringLiteral") {
      out.push({ node: item.source, value: item.source.value });
    }
  }
  for (const item of body) {
    walkAst(item, (n) => {
      const arg = dynamicImportArg(n);
      const value = arg ? literalValue(arg) : null;
      if (value !== null) out.push({ node: arg, value });
    });
  }
  return out;
}

/**
 * Rewrite the module's relative import/export specifiers — static, and each `import()` written
 * as a literal ({@linkcode literalSpecifiers}) — to absolute URLs (mapped through `resolve`), as
 * edits: a transformed module lives in a temp dir, so relative paths would otherwise break. A
 * bare specifier (an import-map alias) keeps resolving from the copy, so it is rewritten only
 * when `bare` returns a replacement for it. Returns whether any specifier was rewritten.
 */
export function absolutizeSpecifiers(
  ctx: Ctx,
  body: Node[],
  moduleUrl: string,
  edits: Edit[],
  resolve: (absUrl: string) => string = (u) => u,
  bare?: (spec: string) => string | null,
): boolean {
  let any = false;
  for (const { node: src, value: spec } of literalSpecifiers(body)) {
    const text = isRelativeSpecifier(spec)
      ? resolve(new URL(spec, moduleUrl).href)
      : bare?.(spec) ?? null;
    if (text === null) continue;
    edits.push({ start: startOf(ctx, src), end: endOf(ctx, src), text: JSON.stringify(text) });
    any = true;
  }
  return any;
}

/**
 * The specifier a module at `fromUrl` imports `targetUrl` by, relative (`./x.ts`, `../app/x.ts`,
 * `/`-separated): both are `file:` URLs. `null` when no relative path reaches the target (another
 * Windows drive) or either is not a `file:` URL.
 *
 * @param fromUrl The importing module's URL.
 * @param targetUrl The imported module's URL.
 */
export function relativeSpecifier(fromUrl: string, targetUrl: string): string | null {
  if (!fromUrl.startsWith("file:") || !targetUrl.startsWith("file:")) return null;
  const from = new URL(fromUrl);
  const target = new URL(targetUrl);
  if (from.host !== target.host) return null;
  // On the URLs' own (encoded) paths, so the result resolves back to exactly `targetUrl`.
  const dir = from.pathname.split("/").slice(1, -1);
  const segs = target.pathname.split("/").slice(1);
  let common = 0;
  while (common < dir.length && common < segs.length - 1 && dir[common] === segs[common]) common++;
  if (common === 0 && /^[a-zA-Z]:$/.test(segs[0] ?? "")) return null; // another Windows drive
  const up = dir.length - common;
  const rest = segs.slice(common).join("/");
  return (up === 0 ? `./${rest}` : "../".repeat(up) + rest) + target.search + target.hash;
}

/**
 * `source` (a module that will live at `copyUrl`) with every literal `file:` specifier — static,
 * and each `import()` written as a literal — rewritten relative to `copyUrl`, so the module and
 * what it imports can move together (a `deno compile`d app embeds them under another root). A
 * specifier no relative path reaches is kept as written. The source is returned as is when it
 * names no `file:` specifier or does not parse.
 *
 * @param source The module's code.
 * @param copyUrl The `file:` URL the module is written to.
 */
export async function relativizeFileSpecifiers(source: string, copyUrl: string): Promise<string> {
  if (!source.includes("file:")) return source;
  const parsed = await parseModule(source);
  if (!parsed) return source;
  const edits: Edit[] = [];
  for (const { node, value } of literalSpecifiers(parsed.body)) {
    const rel = value.startsWith("file:") ? relativeSpecifier(copyUrl, value) : null;
    if (rel === null) continue;
    edits.push({
      start: startOf(parsed.ctx, node),
      end: endOf(parsed.ctx, node),
      text: JSON.stringify(rel),
    });
  }
  return edits.length === 0 ? source : applyEdits(parsed.ctx.bytes, edits);
}

/** Deterministic short filename for a transformed module URL (djb2 of the URL). */
function hashedModuleFileName(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
  return `m_${h.toString(36)}.tsx`;
}

/** Bounded worker count for parallel module transforms in {@linkcode writeTransformedModules}. */
const TRANSFORM_CONCURRENCY = 12;

/** Transform and write a single module, returning `[originalUrl, outUrl]` or `null` if skipped. */
async function transformOneModule(
  file: string,
  dir: string,
  transform: (source: string, url: string) => Promise<{ code: string; changed: boolean }>,
  readPath: (file: string) => string,
): Promise<[string, string] | null> {
  let source: string;
  try {
    source = await Deno.readTextFile(readPath(file));
  } catch {
    return null;
  }
  const url = toFileUrl(file).href;
  let result: { code: string; changed: boolean };
  try {
    result = await transform(source, url);
  } catch {
    return null; // any failure → leave the original module untouched
  }
  if (!result.changed) return null;
  const out = join(dir, hashedModuleFileName(url));
  await Deno.writeTextFile(out, result.code);
  return [url, toFileUrl(out).href];
}

/**
 * Run `transform` over each source file (with bounded concurrency), writing the changed
 * modules into `dir` and returning an import-map of `original file URL → transformed file URL`.
 * Unreadable or failing modules are left untouched (omitted); so are unchanged ones.
 *
 * `readPath` maps a file to the path actually read (default: the file itself) — a caller that
 * composes over an earlier pass's output points it at the already-transformed file while the
 * map stays keyed by the ORIGINAL file's URL (also the `url` handed to `transform`).
 */
export async function writeTransformedModules(
  files: string[],
  dir: string,
  transform: (source: string, url: string) => Promise<{ code: string; changed: boolean }>,
  readPath: (file: string) => string = (f) => f,
): Promise<Record<string, string>> {
  await ensureDir(dir);
  const map: Record<string, string> = {};
  if (files.length === 0) return map;
  const entries = new Array<[string, string] | null>(files.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) return;
      entries[idx] = await transformOneModule(files[idx], dir, transform, readPath);
    }
  };
  const workers = Math.min(TRANSFORM_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workers }, worker));
  for (const entry of entries) {
    if (entry) map[entry[0]] = entry[1];
  }
  return map;
}

/** The `import.meta` members a copy pins to its original module. */
const PINNED_META = new Set(["url", "filename", "dirname", "resolve"]);

/**
 * `source` (a copy of the module at `originalUrl`, written elsewhere) with its `import.meta.url`,
 * `.filename` and `.dirname` replaced by the original module's, and `import.meta.resolve` of a
 * relative specifier resolved against it: `new URL("./data.txt", import.meta.url)` in a copy keeps
 * reaching the file beside the original. A bare `import.meta` (destructured, passed on) becomes
 * an object with those members pinned. The source is returned as is when it names no
 * `import.meta` (nor, with `dynamicImports`, an `import(`) or does not parse.
 *
 * With `dynamicImports` (a copy Deno loads from disk: the server render's), an `import(expr)`
 * whose specifier is not a literal resolves a relative value against the original too (a literal
 * one is the absolutizing pass's, {@linkcode absolutizeSpecifiers}); any other value is imported
 * as is.
 *
 * Only a copy Deno executes is pinned. A client copy (the platform-file alias copies, the client
 * transforms' output) keeps `import.meta` and `import(expr)` as written: the bundler follows
 * neither, and the browser resolves both against the chunk, exactly as for the module it stands
 * in for — a pinned `file:` URL would ship a build-machine path in the client JS.
 *
 * With `copyUrl` (a relocatable copy: `denext build` writes the server render's, and a
 * `deno compile`d app embeds them under another root), the pins are computed at run time from the
 * copy's own `import.meta.url` and the path from the copy to the original, rather than written as
 * the build machine's absolute path.
 *
 * @param source The copy's code.
 * @param originalUrl The `file:` URL of the module the copy stands in for.
 * @param opts `dynamicImports`: also re-root non-literal `import()` specifiers. `copyUrl`: where
 *   the copy is written, for relocatable pins.
 */
export async function pinImportMeta(
  source: string,
  originalUrl: string,
  opts: { dynamicImports?: boolean; copyUrl?: string } = {},
): Promise<string> {
  const dynamic = opts.dynamicImports === true && source.includes("import(");
  if (!source.includes("import.meta") && !dynamic) return source;
  const parsed = await parseModule(source);
  if (!parsed) return source;
  const { literal, helpers } = pinnedMeta(originalUrl, opts.copyUrl);
  const url = literal.url;
  const relativeTo = `((s) => /^\\.\\.?\\//.test(s) ? new URL(s, ${url}).href : s)`;
  const edits: Edit[] = [];
  const members = new Set<Node>();
  const visit = (n: Node) => {
    const arg = dynamic ? dynamicImportArg(n) : null;
    if (arg && literalValue(arg) === null) {
      edits.push({
        start: startOf(parsed.ctx, arg),
        end: startOf(parsed.ctx, arg),
        text: `${relativeTo}(`,
      });
      edits.push({ start: endOf(parsed.ctx, arg), end: endOf(parsed.ctx, arg), text: ")" });
    }
    if (n.type === "MemberExpression" && n.object?.type === "MetaProperty") {
      members.add(n.object); // `import.meta.main` and the like stay as written
      const name = n.property?.type === "Identifier" ? n.property.value : null;
      if (name && PINNED_META.has(name)) {
        edits.push({
          start: startOf(parsed.ctx, n),
          end: endOf(parsed.ctx, n),
          text: literal[name],
        });
      }
    } else if (n.type === "MetaProperty" && n.kind === "import.meta" && !members.has(n)) {
      const fields = [...PINNED_META].map((k) => `${k}: ${literal[k]}`).join(", ");
      edits.push({
        start: startOf(parsed.ctx, n),
        end: endOf(parsed.ctx, n),
        text: `({ ...import.meta, ${fields} })`,
      });
    }
  };
  for (const item of parsed.body) walkAst(item, visit);
  if (edits.length === 0) return source;
  const code = applyEdits(parsed.ctx.bytes, edits);
  // Imports hoist, so the relocatable pins' helpers can follow the code (a leading one would sit
  // ahead of a `"use server"` / `"use client"` prologue).
  return helpers ? `${code}\n${RELOCATABLE_META_HELPERS}\n` : code;
}

/** The helpers relocatable `import.meta.filename` / `.dirname` pins call. */
const RELOCATABLE_META_HELPERS =
  'import { fileURLToPath as __dnxFileUrlToPath } from "node:url";\n' +
  'import { dirname as __dnxDirname } from "node:path";';

/**
 * The code each pinned `import.meta` member is replaced with: the original's values as literals,
 * or with `copyUrl`, expressions over the copy's own `import.meta.url` (`helpers`: they call
 * {@linkcode RELOCATABLE_META_HELPERS}). A copy no relative path reaches the original from keeps
 * the literals.
 */
function pinnedMeta(
  originalUrl: string,
  copyUrl: string | undefined,
): { readonly literal: Record<string, string>; readonly helpers: boolean } {
  const rel = copyUrl === undefined ? null : relativeSpecifier(copyUrl, originalUrl);
  const url = rel === null
    ? JSON.stringify(originalUrl)
    : `new URL(${JSON.stringify(rel)}, import.meta.url).href`;
  const resolve =
    `((s) => /^\\.\\.?\\//.test(s) ? new URL(s, ${url}).href : import.meta.resolve(s))`;
  if (rel !== null) {
    const filename = `__dnxFileUrlToPath(${url})`;
    return {
      literal: { url, filename, dirname: `__dnxDirname(${filename})`, resolve },
      helpers: true,
    };
  }
  const path = fromFileUrl(originalUrl);
  return {
    literal: {
      url,
      filename: JSON.stringify(path),
      dirname: JSON.stringify(dirname(path)),
      resolve,
    },
    helpers: false,
  };
}
