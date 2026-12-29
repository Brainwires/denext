// The `denext_explain_error` MCP tool: explains TypeScript / Deno / denext-lint diagnostics
// AND Denext client reconciler runtime errors (both numeric `denext: error 2` and symbolic
// `DENEXT_UPDATE_DEPTH` codes) in plain language with a concrete fix, codeframe, docs URL,
// and agent skill pointer. The original diagnostic always comes back too.

import {
  type ExplainContext,
  explainDiagnostic,
  formatExplanation,
  fromStructured,
  fsExplainContext,
  parseDiagnostics,
  type SourceDiagnostic,
  type StructuredDiagnostic,
} from "../build/explain/mod.ts";
import {
  findReconcilerErrors,
  formatReconcilerGuidance,
  lookupReconcilerError,
  type ReconcilerErrorMatch,
} from "../client/fiber/error-texts.ts";
import { realPathOfNearestSync, within } from "../utils/path-containment.ts";

/**
 * The filesystem context, confined to the project: a diagnostic that names a file outside
 * `dir` gets no codeframe rather than a peek at that file.
 */
export function projectExplainContext(dir: string): ExplainContext {
  const fs = fsExplainContext(dir);
  const root = realPathOfNearestSync(dir);
  const inside = (path: string) => within(realPathOfNearestSync(path), root);
  return {
    rootDir: dir,
    readSource: (path) => inside(path) ? fs.readSource?.(path) : undefined,
    listDir: (path) => inside(path) ? fs.listDir?.(path) ?? [] : [],
  };
}

/** The compile/lint diagnostics a tool call names: parsed `output`, or one structured `diagnostic`. */
function diagnosticsOf(args: Record<string, unknown>, dir: string): SourceDiagnostic[] {
  if (typeof args.output === "string" && args.output.trim()) {
    return parseDiagnostics(args.output, dir);
  }
  const d = args.diagnostic;
  if (d && typeof d === "object" && "code" in d && "message" in d) {
    const code = (d as { code?: unknown }).code;
    // Skip runtime-only DENEXT_* codes from TS/lint structured parsing; handled by reconciler lookup.
    if (typeof code === "string" && /^DENEXT_[A-Z0-9_]+$/i.test(code)) return [];
    return [fromStructured(d as StructuredDiagnostic)];
  }
  return [];
}

function matchFromDiagnosticCode(
  code: unknown,
  component: string | undefined,
): ReconcilerErrorMatch | undefined {
  if (typeof code !== "string" && typeof code !== "number") return undefined;
  const entry = lookupReconcilerError(code);
  if (!entry) return undefined;
  const isSymbolic = typeof code === "string" && code.toUpperCase().startsWith("DENEXT_");
  return {
    entry,
    component,
    matchedBy: isSymbolic ? "symbolic" : "numeric",
    token: String(code),
  };
}

function collectDiagnosticReconcilerMatches(
  diagnostic: unknown,
  add: (m: ReconcilerErrorMatch) => void,
): void {
  if (!diagnostic || typeof diagnostic !== "object") return;
  const rec = diagnostic as { code?: unknown; message?: unknown; component?: unknown };
  const component = typeof rec.component === "string" ? rec.component : undefined;
  const direct = matchFromDiagnosticCode(rec.code, component);
  if (direct) add(direct);
  if (typeof rec.message === "string") {
    for (const m of findReconcilerErrors(rec.message)) add(m);
  }
}

/** Reconciler runtime errors (numeric `denext: error N` or symbolic `DENEXT_*`) in `args`. */
function reconcilerMatchesOf(args: Record<string, unknown>): ReconcilerErrorMatch[] {
  const found: ReconcilerErrorMatch[] = [];
  const seen = new Set<string>();
  const add = (m: ReconcilerErrorMatch): void => {
    const key = `${m.entry.code}:${m.component ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(m);
  };

  if (typeof args.output === "string" && args.output.trim()) {
    for (const m of findReconcilerErrors(args.output)) add(m);
  }
  collectDiagnosticReconcilerMatches(args.diagnostic, add);
  return found;
}

/**
 * Run `denext_explain_error`.
 *
 * @param args The tool arguments: `output` or `diagnostic`, and the project directory `dir`.
 * @param dir The resolved project directory (source files are read from it).
 * @param ctx The explainer context (default: the real filesystem under `dir`).
 * @returns The tool's text, and whether the input held no diagnostic at all.
 */
export function explainErrorTool(
  args: Record<string, unknown>,
  dir: string,
  ctx: ExplainContext = projectExplainContext(dir),
): { text: string; isError?: boolean } {
  const runtimeMatches = reconcilerMatchesOf(args);
  const diagnostics = diagnosticsOf(args, dir);

  if (diagnostics.length === 0 && runtimeMatches.length === 0) {
    return {
      text: "No diagnostic found. Pass `output` (what `deno check`, `deno lint`, `denext build`, " +
        "the dev overlay, or a runtime `DENEXT_*` / `denext: error N` error printed) or " +
        "`diagnostic` ({ code, message, file, line, column }).",
      isError: true,
    };
  }

  const blocks: string[] = [];
  let explained = 0;

  for (const m of runtimeMatches) {
    explained++;
    blocks.push(formatReconcilerGuidance(m.entry, m.component));
  }

  const explanations = diagnostics.map((d) => explainDiagnostic(d, ctx));
  diagnostics.forEach((d, i) => {
    const e = explanations[i];
    if (e) {
      explained++;
      blocks.push(formatExplanation(e));
    } else {
      blocks.push(`${d.code}: no specific explanation — the original diagnostic:\n${d.raw}`);
    }
  });

  const total = runtimeMatches.length + diagnostics.length;
  const head = `${total} diagnostic(s), ${explained} explained.`;
  return { text: [head, ...blocks].join("\n\n") };
}
