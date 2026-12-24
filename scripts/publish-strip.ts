// Keeps @denext/denext clear of JSR's 20 MiB cap, which counts the uncompressed bytes of every
// file in the package (jsr-io/jsr api/src/tarball.rs, MAX_TOTAL_FILE_SIZE). About 40% of the
// published source is comments, nearly all of it for whoever reads this repository. publish.yml
// blanks the comments no reader of the package needs, in its own checkout, right before `deno
// publish`: whole-line `//` comments, and JSDoc outside the public API. The public API's JSDoc
// (what JSR's docs and an editor's hover show) stays, every remaining line keeps its line number
// (stack traces and JSR's source links match the tag), and the code is unchanged.
//
//   deno run -A scripts/publish-strip.ts            # measure; exit 1 over the guard, or when a
//                                                   # stripped file's code differs from the tag's
//   deno run -A scripts/publish-strip.ts --write    # also rewrite the files (publish.yml only)

// deno-lint-ignore no-import-prefix -- denext's release tooling only; never published.
import ts from "npm:typescript@5";
import { dirname, join, normalize } from "@std/path";
import { publishedFiles } from "./lib/published-files.ts";

/** Over this many stripped bytes the release stops: JSR refuses 20 MiB, after the tag is pushed. */
export const PUBLISH_GUARD_BYTES: number = 18.75 * 1024 * 1024;

/** Comments a tool reads, whatever they sit on. */
const TOOL_LINE_COMMENT = /^\/\/(?:\/|\s*(?:@|deno-|#))/;
const TOOL_JSDOC = /@(?:module|jsx|ts-|__)/;
/** A notice has to stay with its code: a file carrying one, or vendored, is published untouched. */
const NOTICE = /copyright|licensed under|spdx-license|\(c\) \d{4}/i;

function declaredNames(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((d) =>
      ts.isIdentifier(d.name) ? [d.name.text] : []
    );
  }
  const name = (statement as ts.Statement & { name?: ts.Node }).name;
  return name && ts.isIdentifier(name) ? [name.text] : [];
}

function isExportedStatement(statement: ts.Statement): boolean {
  return ts.isExportAssignment(statement) || ts.isExportDeclaration(statement) ||
    ts.isModuleDeclaration(statement) || // `declare global` / `declare module`
    (ts.canHaveModifiers(statement) &&
      !!ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

/** `Foo.bar = …`: API docs read it as a member of `Foo`. */
function isExpandoAssignment(statement: ts.Statement): boolean {
  return ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
    statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(statement.expression.left);
}

/** The identifiers a statement names outside function bodies. */
function signatureNames(statement: ts.Statement): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isBlock(node)) return;
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return names;
}

/**
 * The top-level statements API docs can show: the exported ones, members assigned onto a function,
 * and every local declaration those name (`export { a }`, or a private type in a signature).
 */
function publicStatements(file: ts.SourceFile): Set<ts.Statement> {
  const open = file.statements.filter((s) => isExportedStatement(s) || isExpandoAssignment(s));
  const found = new Set<ts.Statement>(open);
  while (open.length) {
    const names = signatureNames(open.pop()!);
    for (const statement of file.statements) {
      if (found.has(statement) || !declaredNames(statement).some((n) => names.has(n))) continue;
      found.add(statement);
      open.push(statement);
    }
  }
  return found;
}

/** What to blank for one comment, or `null` to keep it. */
function blankRange(
  text: string,
  range: ts.CommentRange,
  inPublicApi: boolean,
): [number, number] | null {
  const lineStart = text.lastIndexOf("\n", range.pos - 1) + 1;
  const ownLine = text.slice(lineStart, range.pos).trim() === "";
  const comment = text.slice(range.pos, range.end);
  if (comment.startsWith("//")) {
    return ownLine && !TOOL_LINE_COMMENT.test(comment) ? [lineStart, range.end] : null;
  }
  if (!comment.startsWith("/**") || inPublicApi || TOOL_JSDOC.test(comment)) return null;
  const restOfLine = text.slice(range.end).split("\n", 1)[0];
  return [ownLine && restOfLine.trim() === "" ? lineStart : range.pos, range.end];
}

function importClauseReferenced(clause: ts.ImportClause, used: ReadonlySet<string>): boolean {
  if (clause.name && used.has(clause.name.text)) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return used.has(bindings.name.text);
  return bindings.elements.some((el) => used.has(el.name.text));
}

function publicSignatureImports(file: ts.SourceFile): string[] {
  const used = new Set<string>();
  for (const statement of publicStatements(file)) {
    for (const name of signatureNames(statement)) used.add(name);
  }
  const specs: string[] = [];
  for (const statement of file.statements) {
    if (
      ts.isExportDeclaration(statement) && statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      specs.push(statement.moduleSpecifier.text);
    } else if (
      ts.isImportDeclaration(statement) && statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause &&
      importClauseReferenced(statement.importClause, used)
    ) {
      specs.push(statement.moduleSpecifier.text);
    }
  }
  return specs;
}

function relativePublishedTargets(
  fromPath: string,
  file: ts.SourceFile,
  files: ReadonlyMap<string, number>,
): string[] {
  const dir = dirname(fromPath);
  const targets: string[] = [];
  for (const spec of publicSignatureImports(file)) {
    if (!spec.startsWith(".")) continue;
    const target = normalize(join(dir, spec));
    if (files.has(target)) targets.push(target);
  }
  return targets;
}

/**
 * The published modules whose exports can appear in JSR's generated API docs: every entrypoint in
 * `deno.json`'s `"exports"`, plus any published relative module it re-exports from or imports
 * symbols from in its exported signatures (transitively). Modules outside this set are internal
 * implementation files whose JSDoc JSR never renders.
 */
export async function publicApiFiles(
  root: URL,
  files: ReadonlyMap<string, number>,
): Promise<Set<string>> {
  const manifest = JSON.parse(await Deno.readTextFile(new URL("deno.json", root))) as {
    exports?: Record<string, string> | string;
  };
  const seeds = typeof manifest.exports === "string"
    ? [manifest.exports]
    : Object.values(manifest.exports ?? {});
  const visited = new Set<string>();
  const queue = seeds.map((v) => normalize(v.replace(/^\.\//, "")));
  while (queue.length) {
    const path = queue.pop()!;
    if (visited.has(path) || !files.has(path)) continue;
    visited.add(path);
    if (!/\.m?ts$/.test(path)) continue;
    const text = await Deno.readTextFile(new URL(path, root));
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    queue.push(...relativePublishedTargets(path, file, files));
  }
  return visited;
}

/**
 * The source `deno publish` should send for a published file: internal comments blanked, with
 * every newline kept. Anything but a plain `.ts` module, and any file with a licence notice or
 * under a `vendor/` directory, comes back unchanged.
 *
 * @param path The file's repo-relative path.
 * @param text The file's source.
 * @param keepPublicApiDocs Keep JSDoc attached to exported API signatures (`false` for internal
 *   modules that are unreachable from `deno.json`'s `"exports"`).
 * @returns The text to publish.
 */
export function stripForPublish(path: string, text: string, keepPublicApiDocs = true): string {
  if (!/\.m?ts$/.test(path) || path.endsWith(".d.ts") || /(^|\/)vendor\//.test(path)) return text;
  if (NOTICE.test(text)) return text;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const publicScope = keepPublicApiDocs ? publicStatements(file) : new Set<ts.Statement>();
  const blanks: [number, number][] = [];
  const seen = new Set<number>();
  const visit = (node: ts.Node, inPublicApi: boolean) => {
    for (const range of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      const blank = blankRange(text, range, inPublicApi);
      if (blank) blanks.push(blank);
    }
    ts.forEachChild(node, (child) => visit(child, inPublicApi && !ts.isBlock(child)));
  };
  for (const statement of file.statements) {
    visit(statement, publicScope.has(statement));
  }
  let out = text;
  for (const [start, end] of blanks.sort((a, b) => b[0] - a[0])) {
    const newlines = text.slice(start, end).replace(/[^\n]/g, "");
    // `a/** x */b` must not become `ab`: an inline comment between two tokens leaves a space.
    const joins = newlines === "" && /\S/.test(out[start - 1] ?? " ") &&
      /\S/.test(out[end] ?? " ");
    out = out.slice(0, start) + (joins ? " " : newlines) + out.slice(end);
  }
  return out;
}

function transpiledCode(path: string, text: string): string {
  const { outputText } = ts.transpileModule(text, {
    fileName: path,
    compilerOptions: {
      removeComments: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  });
  return outputText.replace(/\s+/g, " ").trim();
}

/**
 * Why a stripped file must not be published, or `null` when it compiles to the same code as its
 * original (comments and whitespace aside). Run on every rewritten file, so the published bytes
 * provably differ from the tag only in comments.
 *
 * @param path The file's repo-relative path.
 * @param original The file's source as tagged.
 * @param stripped What {@link stripForPublish} made of it.
 * @returns The message to stop the release with.
 */
export function strippedCodeProblem(
  path: string,
  original: string,
  stripped: string,
): string | null {
  if (original === stripped) return null;
  if (transpiledCode(path, original) === transpiledCode(path, stripped)) return null;
  return `${path}: the comment strip changed the code, not just comments`;
}

/**
 * Why a publish set of `bytes` must not go out, or `null` when it is under the guard.
 *
 * @param bytes The set's size after {@link stripForPublish}.
 * @returns The message to stop the release with.
 */
export function publishSizeProblem(bytes: number): string | null {
  if (bytes <= PUBLISH_GUARD_BYTES) return null;
  const mib = (n: number) => (n / 1024 / 1024).toFixed(2);
  return `@denext/denext is ${mib(bytes)} MiB as published, over the ` +
    `${mib(PUBLISH_GUARD_BYTES)} MiB guard (JSR refuses 20 MiB after the tag is pushed). Move ` +
    "data or a verb's modules out of the package, or raise the guard with the reason.";
}

/**
 * Measure the publish set as it goes out, optionally rewriting it in place.
 *
 * @param write Rewrite the files too (publish.yml's checkout only).
 * @returns The set's size before and after stripping, and every file whose code the strip changed
 * (see {@link strippedCodeProblem}); `null` outside a git checkout.
 */
export async function measurePublishSet(
  write = false,
): Promise<{ before: number; after: number; changedCode: string[] } | null> {
  const files = await publishedFiles();
  if (!files) return null;
  const root = new URL("../", import.meta.url);
  const publicFiles = await publicApiFiles(root, files);
  const encoder = new TextEncoder();
  let before = 0, after = 0;
  const changedCode: string[] = [];
  for (const [path, size] of files) {
    before += size;
    if (!/\.m?ts$/.test(path)) {
      after += size;
      continue;
    }
    const url = new URL(path, root);
    const text = await Deno.readTextFile(url);
    const stripped = stripForPublish(path, text, publicFiles.has(path));
    after += encoder.encode(stripped).length;
    const problem = strippedCodeProblem(path, text, stripped);
    if (problem) {
      changedCode.push(problem);
      continue; // never write a file whose code the strip changed
    }
    if (write && stripped !== text) await Deno.writeTextFile(url, stripped);
  }
  return { before, after, changedCode };
}

/**
 * Copy the working tree's files (tracked and untracked, ignored ones left out) into `dest` with
 * the publish set stripped exactly as publish.yml's `--write` does it, so a `deno publish
 * --dry-run` there checks what JSR will receive while the working tree stays untouched.
 *
 * @param dest An existing directory to fill.
 * @returns How many files were copied, `null` outside a git checkout.
 */
export async function copyStrippedTree(dest: string): Promise<number | null> {
  const root = new URL("../", import.meta.url);
  const listed = await new Deno.Command("git", {
    args: ["ls-files", "-z", "-co", "--exclude-standard"],
    cwd: root,
    stdout: "piped",
    stderr: "inherit",
    stdin: "null",
  }).output();
  if (!listed.success) return null;
  const published = await publishedFiles();
  const publicFiles = published ? await publicApiFiles(root, published) : new Set<string>();
  let copied = 0;
  for (const path of new TextDecoder().decode(listed.stdout).split("\0")) {
    const from = new URL(path, root);
    const info = await Deno.lstat(from).catch(() => null);
    if (!path || !info) continue; // listed but deleted in the working tree
    const to = `${dest}/${path}`;
    await Deno.mkdir(to.slice(0, to.lastIndexOf("/")), { recursive: true });
    if (info.isSymlink) {
      await Deno.symlink(await Deno.readLink(from), to);
    } else if (published?.has(path) && /\.m?ts$/.test(path)) {
      const text = await Deno.readTextFile(from);
      await Deno.writeTextFile(to, stripForPublish(path, text, publicFiles.has(path)));
    } else {
      await Deno.copyFile(from, to);
    }
    copied++;
  }
  return copied;
}

if (import.meta.main) {
  const measured = await measurePublishSet(Deno.args.includes("--write"));
  if (!measured) {
    console.error("publish-strip: not a git checkout");
    Deno.exit(1);
  }
  const mib = (n: number) => (n / 1024 / 1024).toFixed(2);
  console.log(`@denext/denext: ${mib(measured.before)} MiB → ${mib(measured.after)} MiB published`);
  for (const problem of measured.changedCode) console.error(problem);
  const problem = publishSizeProblem(measured.after);
  if (problem) console.error(problem);
  if (problem || measured.changedCode.length) Deno.exit(1);
}
