/**
 * Static and compiler-backed Lean 4 verification for `@denext/lean`.
 *
 * Scans Lean 4 sources for exported kernel contracts (`-- @denext.export ...` /
 * `@[export ...]`) and theorems, runs `lake build`, audits every audited declaration's
 * axiom footprint (`#print axioms`) to reject `sorryAx` and untrusted axioms, and
 * computes a deterministic SHA-256 source digest for provenance attestation.
 *
 * @module
 */

import { join, relative } from "@std/path";

/** Lean 4's standard sound foundation axioms allowed by default. */
export const STANDARD_LEAN_AXIOMS: readonly string[] = [
  "propext",
  "Classical.choice",
  "Quot.sound",
];

/** Axioms that indicate an incomplete proof or compiler-trust escape hatch. */
export const FORBIDDEN_LEAN_AXIOMS: readonly string[] = [
  "sorryAx",
  "Lean.ofReduceBool",
  "Lean.trustCompiler",
];

/** Primitive or JSON-ABI parameter/return type of an exported Lean kernel. */
export type LeanValueType = "json" | "string" | "i64" | "u64" | "f64" | "bool";

/** One exported Lean kernel function discovered from source annotations or `@[export]`. */
export interface LeanKernelSpec {
  /** Exported TypeScript function name (camelCase or identifier). */
  readonly name: string;
  /** C ABI symbol (`@[export <symbol>]`) or worker dispatch method name. */
  readonly symbol: string;
  /** Lean module name (e.g. `DenextKernel.Rbac`). */
  readonly module: string;
  /** Lean declaration name inside `module`. */
  readonly leanDecl: string;
  /** Relative path to the `.lean` source file. */
  readonly file: string;
  /** 1-based line number of the declaration. */
  readonly line: number;
  /** Input ABI kind (`"json"` is recommended for structured records/sums). */
  readonly input: LeanValueType;
  /** Output ABI kind (`"json"` is recommended for structured records/sums). */
  readonly output: LeanValueType;
  /** Optional TypeScript input type expression from `-- @denext.export`. */
  readonly inputType?: string;
  /** Optional TypeScript output type expression from `-- @denext.export`. */
  readonly outputType?: string;
  /** Optional doc description. */
  readonly description?: string;
}

/** One `theorem` or `lemma` discovered in the Lean project. */
export interface LeanTheoremSpec {
  /** Qualified Lean declaration name (`Module.theorem_name`). */
  readonly qualifiedName: string;
  /** Short declaration name. */
  readonly name: string;
  /** Relative path to the `.lean` source file. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
  /** Axioms reported by Lean's `#print axioms` audit (populated after compiler audit). */
  axioms?: readonly string[];
}

/** Diagnostic severity produced by verification. */
export type LeanDiagnosticSeverity = "error" | "warning";

/** Machine-readable diagnostic codes. */
export type LeanDiagnosticCode =
  | "sorry_found"
  | "admit_found"
  | "axiom_declared"
  | "implemented_by_found"
  | "extern_found"
  | "untrusted_axiom"
  | "invalid_annotation"
  | "duplicate_export"
  | "build_failed"
  | "toolchain_missing";

/** A single verification finding. */
export interface LeanDiagnostic {
  /** Machine-readable diagnostic code. */
  readonly code: LeanDiagnosticCode;
  /** Whether this finding fails verification. */
  readonly severity: LeanDiagnosticSeverity;
  /** Human-readable explanation. */
  readonly message: string;
  /** Relative file path, if tied to a source file. */
  readonly file?: string;
  /** 1-based line number, if tied to a source line. */
  readonly line?: number;
  /** Declaration name, if tied to a declaration. */
  readonly declaration?: string;
}

/** Result of running a command (injectable seam for tests). */
export interface LeanCommandResult {
  /** Whether the process exited with status 0. */
  readonly success: boolean;
  /** Combined or stdout output. */
  readonly stdout: string;
  /** Standard error output. */
  readonly stderr: string;
}

/** Command execution seam so verification can be tested without installing `elan`/`lake`. */
export interface LeanHost {
  /** Execute a command in `cwd` (optionally piping `stdin`). */
  readonly run: (
    cmd: string,
    args: readonly string[],
    cwd: string,
    stdin?: string,
  ) => Promise<LeanCommandResult>;
  /** Resolve the `lake` binary path (or `null` when unavailable). */
  readonly locateLake: (configured?: string, cwd?: string) => Promise<string | null>;
}

/** Options controlling Lean verification. */
export interface VerifyLeanOptions {
  /** Project root holding `denext.config.ts`. */
  readonly projectRoot: string;
  /** Lean Lake project directory relative to `projectRoot` (default: root if `lakefile.*` exists, else `"lean"`). */
  readonly dir?: string;
  /** Explicit path to the `lake` binary (default: `DENEXT_LAKE`, `PATH`, or `~/.elan/bin/lake`). */
  readonly lake?: string;
  /** Treat warnings and missing toolchain as hard errors (default: `true`). */
  readonly strict?: boolean;
  /** Additional trusted axiom names beyond {@linkcode STANDARD_LEAN_AXIOMS}. */
  readonly allowAxioms?: readonly string[];
  /** Skip running `lake build` and only run static source checks (default: `false`). */
  readonly staticOnly?: boolean;
  /** Injectable host seam for unit tests. */
  readonly host?: LeanHost;
}

/** Full outcome of {@linkcode verifyLeanProject}. */
export interface LeanVerificationReport {
  /** `true` when the project built cleanly with zero error diagnostics. */
  readonly ok: boolean;
  /** Whether a Lean Lake project (`lakefile.toml` or `lakefile.lean`) was found. */
  readonly configured: boolean;
  /** Absolute path to the Lean project directory. */
  readonly dir: string;
  /** `lake --version` string when the toolchain ran. */
  readonly leanVersion?: string;
  /** Exported kernel contracts found in the project. */
  readonly kernels: readonly LeanKernelSpec[];
  /** Theorems discovered (and axiom-audited when the compiler ran). */
  readonly theorems: readonly LeanTheoremSpec[];
  /** All diagnostics (errors and warnings). */
  readonly diagnostics: readonly LeanDiagnostic[];
  /** SHA-256 hex digest over all scanned `.lean` and `lakefile.*` files. */
  readonly sourceHash: string;
  /** ISO-8601 timestamp when verification completed. */
  readonly checkedAt: string;
  /** Elapsed wall-clock time in milliseconds. */
  readonly durationMs: number;
}

/** Structured error thrown when strict verification fails. */
export class LeanVerificationError extends Error {
  /** Machine-readable error code. */
  readonly code: LeanDiagnosticCode;
  /** Full verification report, when available. */
  readonly report?: LeanVerificationReport;

  /**
   * Construct a {@linkcode LeanVerificationError}.
   *
   * @param code Machine-readable failure code.
   * @param message Human-readable summary.
   * @param report Optional full verification report.
   */
  constructor(code: LeanDiagnosticCode, message: string, report?: LeanVerificationReport) {
    super(message);
    this.name = "LeanVerificationError";
    this.code = code;
    this.report = report;
  }
}

const exists = (p: string): Promise<boolean> => Deno.stat(p).then(() => true, () => false);

/** Resolve the Lean Lake project directory for `projectRoot`. */
export async function resolveLeanProjectDir(
  projectRoot: string,
  dir?: string,
): Promise<{ dir: string; configured: boolean }> {
  if (dir !== undefined) {
    const abs = join(projectRoot, dir);
    const configured = await hasLakefile(abs);
    return { dir: abs, configured };
  }
  if (await hasLakefile(projectRoot)) {
    return { dir: projectRoot, configured: true };
  }
  const nested = join(projectRoot, "lean");
  return { dir: nested, configured: await hasLakefile(nested) };
}

async function hasLakefile(dir: string): Promise<boolean> {
  return (await exists(join(dir, "lakefile.toml"))) ||
    (await exists(join(dir, "lakefile.lean")));
}

function elanBinDir(): string | null {
  const elanHome = Deno.env.get("ELAN_HOME");
  if (elanHome) return join(elanHome, "bin");
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  return home ? join(home, ".elan", "bin") : null;
}

async function resolveElanBin(cmd: string): Promise<{ cmd: string; binDir: string } | null> {
  if (cmd.includes("/") || cmd.includes("\\")) return null;
  const binDir = elanBinDir();
  if (!binDir) return null;
  const exe = Deno.build.os === "windows" ? `${cmd}.exe` : cmd;
  const candidate = join(binDir, exe);
  return (await exists(candidate)) ? { cmd: candidate, binDir } : null;
}

async function buildElanCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  stdin?: string,
): Promise<Deno.Command> {
  const elan = await resolveElanBin(cmd);
  const sep = Deno.build.os === "windows" ? ";" : ":";
  const env = elan
    ? { PATH: [elan.binDir, Deno.env.get("PATH")].filter(Boolean).join(sep) }
    : undefined;
  return new Deno.Command(elan?.cmd ?? cmd, {
    args: [...args],
    cwd,
    ...(env ? { env } : {}),
    stdin: stdin !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  });
}

/** Default {@linkcode LeanHost} using `Deno.Command` (with `~/.elan/bin` fallback). */
export const DEFAULT_LEAN_HOST: LeanHost = {
  async run(cmd, args, cwd, stdin) {
    try {
      const command = await buildElanCommand(cmd, args, cwd, stdin);
      const child = command.spawn();
      if (stdin !== undefined && child.stdin) {
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(stdin));
        await writer.close();
      }
      const out = await child.output();
      const dec = new TextDecoder();
      return {
        success: out.success,
        stdout: dec.decode(out.stdout),
        stderr: dec.decode(out.stderr),
      };
    } catch (err) {
      return {
        success: false,
        stdout: "",
        stderr: err instanceof Deno.errors.NotFound ? "" : String(err),
      };
    }
  },
  async locateLake(configured, cwd = ".") {
    const candidates: string[] = [];
    if (configured) candidates.push(configured);
    const envLake = Deno.env.get("DENEXT_LAKE");
    if (envLake) candidates.push(envLake);
    candidates.push("lake");
    const binDir = elanBinDir();
    if (binDir) {
      const exe = Deno.build.os === "windows" ? "lake.exe" : "lake";
      candidates.push(join(binDir, exe));
    }
    for (const c of candidates) {
      const res = await DEFAULT_LEAN_HOST.run(c, ["--version"], cwd);
      if (res.success) return c;
    }
    return null;
  },
};

/** Consume one character or token while inside a nested Lean `/- ... -/` block comment. */
function stepBlockComment(
  source: string,
  i: number,
  blockDepth: number,
  out: string[],
): { i: number; blockDepth: number } {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === "/" && next === "-") {
    out.push("  ");
    return { i: i + 2, blockDepth: blockDepth + 1 };
  }
  if (ch === "-" && next === "/") {
    out.push("  ");
    return { i: i + 2, blockDepth: blockDepth - 1 };
  }
  out.push(ch === "\n" ? "\n" : " ");
  return { i: i + 1, blockDepth };
}

/** Consume one character or escape while inside a Lean double-quoted string literal. */
function stepStringLiteral(
  source: string,
  i: number,
  out: string[],
): { i: number; inString: boolean } {
  const ch = source[i];
  if (ch === "\\" && i + 1 < source.length) {
    out.push("  ");
    return { i: i + 2, inString: true };
  }
  if (ch === '"') {
    out.push('"');
    return { i: i + 1, inString: false };
  }
  out.push(ch === "\n" ? "\n" : " ");
  return { i: i + 1, inString: true };
}

/**
 * Match a Lean 4 character literal starting at index `i` (`source[i] === "'"`), avoiding identifier
 * primes (`x'`, `foo'`). Returns the index after the closing `'`, or `-1` if not a char literal.
 */
function matchCharLiteralEnd(source: string, i: number): number {
  // Identifier prime: preceded by an identifier character or another prime.
  if (i > 0 && /[A-Za-z0-9_?!']/.test(source[i - 1])) return -1;
  if (i + 1 >= source.length) return -1;
  const first = source[i + 1];
  if (first === "'" || first === "\n") return -1;
  if (first === "\\") {
    // Escaped char literal: `'\\''`, `'\\n'`, `'\\x22'`, `'\\u0022'`, etc.
    let j = i + 2;
    while (j < source.length && source[j] !== "'" && source[j] !== "\n") {
      j++;
      if (j - i > 10) return -1;
    }
    return j < source.length && source[j] === "'" ? j + 1 : -1;
  }
  return i + 2 < source.length && source[i + 2] === "'" ? i + 3 : -1;
}

/**
 * Strip Lean block comments (`/- ... -/`) and line comments (`-- ...`) for safe token scanning,
 * preserving line counts so diagnostics keep exact 1-based line numbers.
 */
function stripLeanCommentsPreserveLines(source: string): string {
  const out: string[] = [];
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    if (blockDepth > 0) {
      ({ i, blockDepth } = stepBlockComment(source, i, blockDepth, out));
      continue;
    }
    if (inString) {
      ({ i, inString } = stepStringLiteral(source, i, out));
      continue;
    }
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "-") {
      blockDepth = 1;
      out.push("  ");
      i += 2;
    } else if (ch === "-" && next === "-") {
      const nl = source.indexOf("\n", i);
      const end = nl === -1 ? source.length : nl;
      out.push(" ".repeat(end - i));
      i = end;
    } else if (ch === '"') {
      inString = true;
      out.push('"');
      i++;
    } else if (ch === "'") {
      const end = matchCharLiteralEnd(source, i);
      if (end !== -1) {
        // Blank interior of char literal so `'"'` cannot toggle `inString` and hide `sorry`/`axiom`.
        out.push("'", " ".repeat(end - i - 2), "'");
        i = end;
      } else {
        out.push(ch);
        i++;
      }
    } else {
      out.push(ch);
      i++;
    }
  }
  return out.join("");
}

/** Parse `-- @denext.export key=value ...` annotation attributes. */
function parseExportAnnotation(
  raw: string,
): Record<string, string> | { error: string } {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
  let match: RegExpExecArray | null;
  let consumed = false;
  while ((match = re.exec(raw)) !== null) {
    consumed = true;
    const key = match[1];
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = val;
  }
  if (!consumed) return { error: "empty @denext.export annotation" };
  return attrs;
}

const VALID_ABI_TYPES = new Set<LeanValueType>(["json", "string", "i64", "u64", "f64", "bool"]);

function parseAbiType(raw: string | undefined, fallback: LeanValueType): LeanValueType | null {
  if (!raw) return fallback;
  const lower = raw.toLowerCase() as LeanValueType;
  return VALID_ABI_TYPES.has(lower) ? lower : null;
}

/** Derive a Lean dotted module name from a `.lean` relative path (e.g. `Foo/Bar.lean` → `Foo.Bar`). */
export function leanModuleNameFromPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/\.lean$/i, "").split("/").filter(Boolean).join(".");
}

/** Result of statically scanning one `.lean` source file. */
export interface LeanSourceScan {
  /** Exported kernel contracts found in the file. */
  readonly kernels: readonly LeanKernelSpec[];
  /** Theorems / lemmas found in the file. */
  readonly theorems: readonly LeanTheoremSpec[];
  /** Static proof-hygiene diagnostics (`sorry`, `admit`, `axiom`, `@[implemented_by]`, `@[extern]`). */
  readonly diagnostics: readonly LeanDiagnostic[];
}

const ESCAPE_HATCH_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  code: LeanDiagnosticCode;
  message: string;
}> = [
  {
    pattern: /\bsorry\b/,
    code: "sorry_found",
    message: "`sorry` is forbidden in verified Lean modules",
  },
  {
    pattern: /\badmit\b/,
    code: "admit_found",
    message: "`admit` is forbidden in verified Lean modules",
  },
];

const ATTRIBUTE_ESCAPE_HATCHES: ReadonlyArray<{
  pattern: RegExp;
  code: LeanDiagnosticCode;
  message: string;
}> = [
  {
    pattern: /\bimplemented_by\b/g,
    code: "implemented_by_found",
    message:
      "`@[implemented_by]` / `attribute [implemented_by]` bypasses the verified Lean definition and is forbidden",
  },
  {
    pattern: /\bextern\b/g,
    code: "extern_found",
    message:
      "`@[extern]` / `attribute [extern]` introduces unverified native code inside a verified Lean module",
  },
];

interface ScopeFrame {
  readonly kind: "namespace" | "section";
  readonly name: string | null;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function scanAttributeEscapeHatches(
  stripped: string,
  relPath: string,
  diagnostics: LeanDiagnostic[],
): void {
  const attrStartRe = /(?:@|\battribute\s+)\[/g;
  let match: RegExpExecArray | null;
  while ((match = attrStartRe.exec(stripped)) !== null) {
    const contentStart = match.index + match[0].length;
    let depth = 1;
    let i = contentStart;
    while (i < stripped.length && depth > 0) {
      const ch = stripped.charCodeAt(i);
      if (ch === 91) depth++;
      else if (ch === 93) depth--;
      i++;
    }
    const body = stripped.slice(contentStart, depth === 0 ? i - 1 : i);
    for (const rule of ATTRIBUTE_ESCAPE_HATCHES) {
      rule.pattern.lastIndex = 0;
      let km: RegExpExecArray | null;
      while ((km = rule.pattern.exec(body)) !== null) {
        diagnostics.push({
          code: rule.code,
          severity: "error",
          message: rule.message,
          file: relPath,
          line: lineNumberAt(stripped, contentStart + km.index),
        });
      }
    }
    attrStartRe.lastIndex = i;
  }
}

function qualifyName(scopeStack: readonly ScopeFrame[], name: string): string {
  const ns: string[] = [];
  for (const frame of scopeStack) {
    if (frame.kind === "namespace" && frame.name) ns.push(frame.name);
  }
  return ns.length > 0 ? `${ns.join(".")}.${name}` : name;
}

function updateScopeStack(codeLine: string, scopeStack: ScopeFrame[]): void {
  const nsOpen = codeLine.match(/^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)\b/);
  if (nsOpen) {
    for (const part of nsOpen[1].split(".")) {
      scopeStack.push({ kind: "namespace", name: part });
    }
  }
  const secOpen = codeLine.match(/^\s*section(?:\s+([A-Za-z_][A-Za-z0-9_.]*))?(?:\s|$)/);
  if (secOpen) {
    if (secOpen[1]) {
      for (const part of secOpen[1].split(".")) {
        scopeStack.push({ kind: "section", name: part });
      }
    } else {
      scopeStack.push({ kind: "section", name: null });
    }
  }
  const scopeClose = codeLine.match(/^\s*end(?:\s+([A-Za-z_][A-Za-z0-9_.]*))?\s*$/);
  if (scopeClose && scopeStack.length > 0) {
    const count = scopeClose[1] ? scopeClose[1].split(".").length : 1;
    scopeStack.splice(Math.max(0, scopeStack.length - count), count);
  }
}

function checkProofEscapeHatches(
  codeLine: string,
  relPath: string,
  lineNo: number,
  scopeStack: readonly ScopeFrame[],
  allowedSet: ReadonlySet<string>,
  diagnostics: LeanDiagnostic[],
): void {
  for (const rule of ESCAPE_HATCH_PATTERNS) {
    if (rule.pattern.test(codeLine)) {
      diagnostics.push({
        code: rule.code,
        severity: "error",
        message: rule.message,
        file: relPath,
        line: lineNo,
      });
    }
  }
  const axiomMatch = codeLine.match(
    /^\s*(?:private\s+|protected\s+)?axiom\s+([A-Za-z_][A-Za-z0-9_'.]*)/,
  );
  if (!axiomMatch) return;
  const axName = axiomMatch[1];
  const qual = qualifyName(scopeStack, axName);
  if (!allowedSet.has(axName) && !allowedSet.has(qual)) {
    diagnostics.push({
      code: "axiom_declared",
      severity: "error",
      message: `custom axiom \`${qual}\` is not in allowAxioms`,
      file: relPath,
      line: lineNo,
      declaration: qual,
    });
  }
}

function resolveKernelFromDef(
  defName: string,
  relPath: string,
  modName: string,
  lineNo: number,
  scopeStack: readonly ScopeFrame[],
  pendingExportAttr: { line: number; attrs: Record<string, string> } | null,
  pendingCSymbol: { line: number; symbol: string } | null,
): { kernel?: LeanKernelSpec; diagnostic?: LeanDiagnostic } {
  const leanDecl = qualifyName(scopeStack, defName);
  const attrs = pendingExportAttr?.attrs ?? {};
  const inputAbi = parseAbiType(attrs.input, "json");
  const outputAbi = parseAbiType(attrs.output, "json");
  if (!inputAbi || !outputAbi) {
    return {
      diagnostic: {
        code: "invalid_annotation",
        severity: "error",
        message:
          `unsupported ABI type in @denext.export for \`${defName}\` (expected json|string|i64|u64|f64|bool)`,
        file: relPath,
        line: pendingExportAttr?.line ?? lineNo,
        declaration: leanDecl,
      },
    };
  }
  const tsName = attrs.name || defName;
  const symbol = attrs.symbol || pendingCSymbol?.symbol || `denext_${tsName}`;
  return {
    kernel: {
      name: tsName,
      symbol,
      module: modName,
      leanDecl,
      file: relPath,
      line: lineNo,
      input: inputAbi,
      output: outputAbi,
      ...(attrs.inputType ? { inputType: attrs.inputType } : {}),
      ...(attrs.outputType ? { outputType: attrs.outputType } : {}),
      ...(attrs.description ? { description: attrs.description } : {}),
    },
  };
}

interface LeanLineScanState {
  readonly relPath: string;
  readonly modName: string;
  readonly allowedSet: ReadonlySet<string>;
  readonly kernels: LeanKernelSpec[];
  readonly theorems: LeanTheoremSpec[];
  readonly diagnostics: LeanDiagnostic[];
  readonly scopeStack: ScopeFrame[];
  pendingExportAttr: { line: number; attrs: Record<string, string> } | null;
  pendingCSymbol: { line: number; symbol: string } | null;
}

function tryConsumeExportAnnotation(
  state: LeanLineScanState,
  rawLine: string,
  lineNo: number,
): boolean {
  const annotMatch = rawLine.match(/^\s*--\s*@denext\.export\b(.*)$/);
  if (!annotMatch) return false;
  const parsed = parseExportAnnotation(annotMatch[1]);
  if ("error" in parsed) {
    state.diagnostics.push({
      code: "invalid_annotation",
      severity: "error",
      message: parsed.error,
      file: state.relPath,
      line: lineNo,
    });
  } else {
    state.pendingExportAttr = { line: lineNo, attrs: parsed };
  }
  return true;
}

function scanLeanLine(
  state: LeanLineScanState,
  lineNo: number,
  rawLine: string,
  codeLine: string,
): void {
  updateScopeStack(codeLine, state.scopeStack);
  if (tryConsumeExportAnnotation(state, rawLine, lineNo)) return;

  const exportAttr = codeLine.match(/@\[\s*export\s+([A-Za-z_][A-Za-z0-9_]*)\s*\]/);
  if (exportAttr) state.pendingCSymbol = { line: lineNo, symbol: exportAttr[1] };

  checkProofEscapeHatches(
    codeLine,
    state.relPath,
    lineNo,
    state.scopeStack,
    state.allowedSet,
    state.diagnostics,
  );

  const thmMatch = codeLine.match(
    /^\s*(?:(?:private|protected|noncomputable)\s+)*(?:theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_']*)/,
  );
  if (thmMatch) {
    const name = thmMatch[1];
    state.theorems.push({
      qualifiedName: qualifyName(state.scopeStack, name),
      name,
      file: state.relPath,
      line: lineNo,
    });
  }

  const defMatch = codeLine.match(
    /^\s*(?:(?:private|protected|partial|noncomputable)\s+)*def\s+([A-Za-z_][A-Za-z0-9_']*)/,
  );
  if (defMatch && (state.pendingExportAttr || state.pendingCSymbol)) {
    const resolved = resolveKernelFromDef(
      defMatch[1],
      state.relPath,
      state.modName,
      lineNo,
      state.scopeStack,
      state.pendingExportAttr,
      state.pendingCSymbol,
    );
    if (resolved.diagnostic) state.diagnostics.push(resolved.diagnostic);
    if (resolved.kernel) state.kernels.push(resolved.kernel);
    state.pendingExportAttr = null;
    state.pendingCSymbol = null;
  } else if (codeLine.trim().length > 0 && !exportAttr && !/^\s*@\[/.test(codeLine)) {
    state.pendingExportAttr = null;
    state.pendingCSymbol = null;
  }
}

/**
 * Statically scan one `.lean` source file for kernel exports, theorems, and forbidden proof
 * escape hatches (`sorry`, `admit`, custom `axiom`, `@[implemented_by]`, `@[extern]`).
 *
 * @param relPath Relative path to the `.lean` file inside the Lake project.
 * @param source Raw UTF-8 source text.
 * @param allowAxioms Optional list of allowlisted axiom names.
 */
export function scanLeanSource(
  relPath: string,
  source: string,
  allowAxioms: readonly string[] = [],
): LeanSourceScan {
  const state: LeanLineScanState = {
    relPath,
    modName: leanModuleNameFromPath(relPath),
    allowedSet: new Set([...STANDARD_LEAN_AXIOMS, ...allowAxioms]),
    kernels: [],
    theorems: [],
    diagnostics: [],
    scopeStack: [],
    pendingExportAttr: null,
    pendingCSymbol: null,
  };
  const stripped = stripLeanCommentsPreserveLines(source);
  const rawLines = source.split(/\r?\n/);
  const strippedLines = stripped.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx++) {
    scanLeanLine(state, idx + 1, rawLines[idx], strippedLines[idx] ?? "");
  }
  scanAttributeEscapeHatches(stripped, relPath, state.diagnostics);
  return { kernels: state.kernels, theorems: state.theorems, diagnostics: state.diagnostics };
}

/**
 * Parse the stdout of Lean's `#print axioms <decl>` commands into a map from declaration name
 * to its list of axiom names (supports single-line and wrapped multi-line outputs).
 */
export function parsePrintAxiomsOutput(stdout: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const re = /'([^']+)'\s+(?:(does not depend on any axioms)|depends on axioms:\s*\[([^\]]*)\])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stdout)) !== null) {
    if (match[2]) {
      map.set(match[1], []);
    } else {
      const axioms = (match[3] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      map.set(match[1], axioms);
    }
  }
  return map;
}

/** Collect all `.lean` files under `dir`, skipping `.lake/` build caches. */
async function collectLeanFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(cur: string): Promise<void> {
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const e of Deno.readDir(cur)) entries.push(e);
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === ".lake" || e.name === "build" || e.name === ".git") continue;
      const full = join(cur, e.name);
      if (e.isDirectory) {
        await walk(full);
      } else if (e.isFile && e.name.endsWith(".lean")) {
        files.push(full);
      }
    }
  }
  await walk(dir);
  return files;
}

async function computeSourceHash(dir: string, files: readonly string[]): Promise<string> {
  const chunks: string[] = [];
  for (const lf of ["lakefile.toml", "lakefile.lean", "lean-toolchain"]) {
    const p = join(dir, lf);
    if (await exists(p)) {
      chunks.push(`FILE:${lf}\n${await Deno.readTextFile(p)}\n`);
    }
  }
  for (const f of files) {
    const rel = relative(dir, f).replace(/\\/g, "/");
    chunks.push(`FILE:${rel}\n${await Deno.readTextFile(f)}\n`);
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(chunks.join("\0")),
  );
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function mergeScannedKernels(
  scanned: readonly LeanKernelSpec[],
  seenExports: Set<string>,
  kernels: LeanKernelSpec[],
  diagnostics: LeanDiagnostic[],
): void {
  for (const k of scanned) {
    if (seenExports.has(k.name)) {
      diagnostics.push({
        code: "duplicate_export",
        severity: "error",
        message: `duplicate exported Lean kernel name \`${k.name}\``,
        file: k.file,
        line: k.line,
        declaration: k.leanDecl,
      });
    } else {
      seenExports.add(k.name);
      kernels.push(k);
    }
  }
}

async function scanProjectFiles(
  dir: string,
  files: readonly string[],
  allowAxioms: readonly string[] | undefined,
): Promise<{
  kernels: LeanKernelSpec[];
  theorems: LeanTheoremSpec[];
  diagnostics: LeanDiagnostic[];
}> {
  const kernels: LeanKernelSpec[] = [];
  const theorems: LeanTheoremSpec[] = [];
  const diagnostics: LeanDiagnostic[] = [];
  const seenExports = new Set<string>();

  for (const full of files) {
    const rel = relative(dir, full).replace(/\\/g, "/");
    if (rel === "lakefile.lean") continue;
    const scan = scanLeanSource(rel, await Deno.readTextFile(full), allowAxioms);
    mergeScannedKernels(scan.kernels, seenExports, kernels, diagnostics);
    theorems.push(...scan.theorems);
    diagnostics.push(...scan.diagnostics);
  }
  return { kernels, theorems, diagnostics };
}

function buildAxiomAuditScript(
  kernels: readonly LeanKernelSpec[],
  theorems: readonly LeanTheoremSpec[],
): string {
  const imports = new Set<string>();
  const decls: string[] = [];
  for (const k of kernels) {
    imports.add(k.module);
    decls.push(k.leanDecl);
  }
  for (const t of theorems) {
    imports.add(leanModuleNameFromPath(t.file));
    decls.push(t.qualifiedName);
  }
  return [
    ...[...imports].sort().map((m) => `import ${m}`),
    ...decls.map((d) => `#print axioms ${d}`),
    "",
  ].join("\n");
}

function reportMissingAuditDecls(
  expected: ReadonlySet<string>,
  axiomMap: ReadonlyMap<string, string[]>,
  diagnostics: LeanDiagnostic[],
): void {
  for (const decl of expected) {
    if (!axiomMap.has(decl)) {
      diagnostics.push({
        code: "build_failed",
        severity: "error",
        message: `declaration \`${decl}\` missing from Lean \`#print axioms\` audit output`,
        declaration: decl,
      });
    }
  }
}

function reportUntrustedAxioms(
  axiomMap: ReadonlyMap<string, string[]>,
  allowedAxioms: ReadonlySet<string>,
  diagnostics: LeanDiagnostic[],
): void {
  for (const [decl, used] of axiomMap) {
    for (const ax of used) {
      if (!FORBIDDEN_LEAN_AXIOMS.includes(ax) && allowedAxioms.has(ax)) continue;
      diagnostics.push({
        code: ax === "sorryAx" ? "sorry_found" : "untrusted_axiom",
        severity: "error",
        message: `declaration \`${decl}\` depends on forbidden/untrusted axiom \`${ax}\``,
        declaration: decl,
      });
    }
  }
}

function collectAxiomDiagnostics(
  stdout: string,
  kernels: readonly LeanKernelSpec[],
  theorems: readonly LeanTheoremSpec[],
  allowedAxioms: ReadonlySet<string>,
  diagnostics: LeanDiagnostic[],
): void {
  const axiomMap = parsePrintAxiomsOutput(stdout);
  const expected = new Set<string>();
  for (const k of kernels) expected.add(k.leanDecl);
  for (const t of theorems) {
    expected.add(t.qualifiedName);
    const used = axiomMap.get(t.qualifiedName);
    if (used) t.axioms = used;
  }
  reportMissingAuditDecls(expected, axiomMap, diagnostics);
  reportUntrustedAxioms(axiomMap, allowedAxioms, diagnostics);
}

async function runLakeBuildAndAudit(params: {
  dir: string;
  host: LeanHost;
  lake: string | undefined;
  strict: boolean;
  kernels: readonly LeanKernelSpec[];
  theorems: readonly LeanTheoremSpec[];
  allowedAxioms: ReadonlySet<string>;
  diagnostics: LeanDiagnostic[];
}): Promise<string | undefined> {
  const lakeBin = await params.host.locateLake(params.lake, params.dir);
  if (!lakeBin) {
    params.diagnostics.push({
      code: "toolchain_missing",
      severity: params.strict ? "error" : "warning",
      message:
        "Lean 4 toolchain (`lake`) not found on PATH, DENEXT_LAKE, or ~/.elan/bin — install via https://elan.lean-lang.org/ or pass `lake` in lean() options",
    });
    return undefined;
  }

  const ver = await params.host.run(lakeBin, ["--version"], params.dir);
  const leanVersion = ver.success ? (ver.stdout || ver.stderr).trim() : undefined;
  const built = await params.host.run(lakeBin, ["build"], params.dir);
  if (!built.success) {
    params.diagnostics.push({
      code: "build_failed",
      severity: "error",
      message: `\`lake build\` failed:\n${(built.stderr || built.stdout).trim()}`,
    });
    return leanVersion;
  }

  if (params.theorems.length === 0 && params.kernels.length === 0) return leanVersion;

  const script = buildAxiomAuditScript(params.kernels, params.theorems);
  const audit = await params.host.run(lakeBin, ["env", "lean", "--stdin"], params.dir, script);
  if (!audit.success) {
    params.diagnostics.push({
      code: "build_failed",
      severity: "error",
      message: `axiom audit failed:\n${(audit.stderr || audit.stdout).trim()}`,
    });
    return leanVersion;
  }

  collectAxiomDiagnostics(
    audit.stdout,
    params.kernels,
    params.theorems,
    params.allowedAxioms,
    params.diagnostics,
  );
  return leanVersion;
}

/**
 * Verify a Lean 4 Lake project:
 * 1. Scans all `.lean` files for exported kernels, theorems, and forbidden proof escapes.
 * 2. Unless `staticOnly` is set, runs `lake build` and audits every theorem & kernel via
 *    `lake env lean --stdin` with `#print axioms`.
 * 3. Rejects any `sorryAx` or axiom outside {@linkcode STANDARD_LEAN_AXIOMS} + `allowAxioms`.
 *
 * @param options Verification options.
 * @returns A structured {@linkcode LeanVerificationReport}.
 */
export async function verifyLeanProject(
  options: VerifyLeanOptions,
): Promise<LeanVerificationReport> {
  const started = performance.now();
  const host = options.host ?? DEFAULT_LEAN_HOST;
  const strict = options.strict ?? true;
  const allowedAxioms = new Set([...STANDARD_LEAN_AXIOMS, ...(options.allowAxioms ?? [])]);
  const { dir, configured } = await resolveLeanProjectDir(options.projectRoot, options.dir);
  if (!configured) {
    return {
      ok: true,
      configured: false,
      dir,
      kernels: [],
      theorems: [],
      diagnostics: [],
      sourceHash: "",
      checkedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started),
    };
  }

  const files = await collectLeanFiles(dir);
  const { kernels, theorems, diagnostics } = await scanProjectFiles(
    dir,
    files,
    options.allowAxioms,
  );
  const sourceHash = await computeSourceHash(dir, files);
  const leanVersion = options.staticOnly ? undefined : await runLakeBuildAndAudit({
    dir,
    host,
    lake: options.lake,
    strict,
    kernels,
    theorems,
    allowedAxioms,
    diagnostics,
  });

  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    configured: true,
    dir,
    ...(leanVersion ? { leanVersion } : {}),
    kernels,
    theorems,
    diagnostics,
    sourceHash,
    checkedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
  };
}
