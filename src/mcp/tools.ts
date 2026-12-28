// The denext MCP tool registry: the callable verbs the server exposes over `tools/call`.
//
// Each tool is `{ name, description, inputSchema, run }`. Every tool calls a denext function
// in-process (no subprocess, no re-exec of the CLI) — the same functions the CLI commands
// use, so behavior matches. `runTool` wraps a handler into the MCP `{ content, isError }`
// result shape.

import { isAbsolute, relative, resolve } from "@std/path";
import { realPathOfNearestSync, within } from "../utils/path-containment.ts";
import { GENERATE_KINDS, generateArtifact, type GenerateKind } from "../build/generate.ts";
import {
  dockerPortAndTag,
  type DockerRequest,
  STACK_FEATURE_HELP,
  STACK_FEATURES,
  type StackOverrides,
} from "../build/docker-detect.ts";
import { collectDoctorReport, doctorReportMarkdown } from "../cli/commands/doctor.ts";
import { runCodemod } from "../build/codemod.ts";
import { collectRoutes, formatRouteListText } from "../build/route-list.ts";
import type { DevEvent } from "../build/dev-events.ts";
import { fetchDevState } from "../build/dev-client.ts";
import { databaseTools } from "./database.ts";
import { UI_TOOL_NAMES, uiTools } from "./ui.ts";
import { devtoolsTools } from "./devtools.ts";
import { renderComponent, renderRoute, routeMap } from "./inspect.ts";
import { profileApp } from "../profile/core.ts";
import type { Budget } from "../profile/budget.ts";
import { checkSnippet, type Diagnostic } from "./check.ts";
import { explainErrorTool } from "./explain.ts";
import { findReconcilerErrors, formatReconcilerGuidance } from "../client/fiber/error-texts.ts";
import {
  ALL_CHECKS,
  type DomSnapshot,
  formatVerifyJson,
  formatVerifyText,
  type SafeAreaInsets,
  verifyApp,
  type VerifyOptions,
} from "../verify/mod.ts";
import {
  DRIVE_ACTIONS,
  DRIVE_TARGETS,
  type DriveAction,
  type DriveOptions,
  type DriveTarget,
  driveTarget,
  formatDriveResultText,
  isDriveAction,
  isDriveTarget,
  normalizeDrivePrefer,
} from "@denext/drive";
import { adbRunner } from "../profile/android.ts";
import { IMPORT_RULES, lookupImport } from "./next-denext-map.ts";
import { type DocsKind, formatHits, searchDocs } from "./rag/search.ts";
import { readDocs } from "./rag/read.ts";
import { ensureCodeIndex, indexStats } from "./rag/codebase.ts";
import {
  findDefinition,
  findReferences,
  formatCodeHits,
  formatDefs,
  formatRefs,
  queryCodebase,
} from "./rag/code-search.ts";

/** The MCP `tools/call` result: a list of content blocks plus an error flag. */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** A registered MCP tool. */
export interface Tool {
  /** Tool name as the client calls it (snake_case, `denext_`-prefixed). */
  readonly name: string;
  /** One-line description shown in `tools/list`. */
  readonly description: string;
  /** JSON Schema for the tool's arguments. */
  readonly inputSchema: Record<string, unknown>;
  /** Run the tool. Returns text (optionally flagged as an error). */
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

/** Render `checkSnippet` diagnostics as human-readable lines. */
function formatDiagnostics(diags: Diagnostic[]): string {
  if (diags.length === 0) return "✓ No denext issues found. This looks like valid denext.";
  const icon = { error: "✗", warning: "⚠", info: "ℹ" };
  const lines = diags.map((d) => {
    const at = d.line > 0 ? ` (line ${d.line})` : "";
    return `${icon[d.severity]} ${d.severity} [${d.rule}]${at}: ${d.message}`;
  });
  const errors = diags.filter((d) => d.severity === "error").length;
  const header = errors > 0
    ? `${errors} denext error(s) — this is Next.js, not denext:`
    : "denext hints:";
  return `${header}\n${lines.join("\n")}`;
}

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const optStr = (v: unknown): string | undefined => str(v) || undefined;
const optNum = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

function optEnum<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? v as T : undefined;
}

function collectVerifyUrls(args: Record<string, unknown>): string[] {
  const urls: string[] = [];
  if (typeof args.url === "string" && args.url.trim()) urls.push(args.url.trim());
  if (!Array.isArray(args.urls)) return urls;
  for (const u of args.urls) {
    if (typeof u === "string" && u.trim()) urls.push(u.trim());
  }
  return urls;
}

function filterFiniteNumbers(value: unknown): number[] | undefined {
  return Array.isArray(value)
    ? value.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    : undefined;
}

function filterAllowedStrings<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T[] | undefined {
  return Array.isArray(value)
    ? value.filter((v): v is T =>
      typeof v === "string" && (allowed as readonly string[]).includes(v)
    )
    : undefined;
}

function parseVerifyToolOptions(args: Record<string, unknown>): VerifyOptions {
  return {
    urls: collectVerifyUrls(args),
    cdpUrl: optStr(args.cdpUrl),
    snapshot: args.snapshot && typeof args.snapshot === "object"
      ? args.snapshot as DomSnapshot
      : undefined,
    widths: filterFiniteNumbers(args.widths),
    colorSchemes: filterAllowedStrings(args.colorSchemes, ["light", "dark"] as const),
    textScales: filterFiniteNumbers(args.textScales),
    minTapTargetPx: optNum(args.minTapTargetPx),
    safeAreaInsets: args.safeAreaInsets && typeof args.safeAreaInsets === "object"
      ? args.safeAreaInsets as SafeAreaInsets
      : undefined,
    checks: filterAllowedStrings(args.checks, ALL_CHECKS),
  };
}

function parseDriveToolOptions(
  target: DriveTarget,
  action: DriveAction,
  args: Record<string, unknown>,
  projectDir: (dir?: unknown) => string,
): DriveOptions {
  const dir = typeof args.dir === "string" && args.dir.trim() ? projectDir(args.dir) : undefined;
  const rawBuildDir = optStr(args.buildDir);
  const rawOutPath = optStr(args.outPath);
  const base = dir ?? toolRoot ?? undefined;
  const buildDir = rawBuildDir !== undefined && toolRoot !== null
    ? confineToToolRoot(rawBuildDir, "buildDir", base)
    : rawBuildDir;
  const outPath = rawOutPath !== undefined && toolRoot !== null
    ? confineToToolRoot(rawOutPath, "outPath", base)
    : rawOutPath;
  const limit = optNum(args.limit);
  return {
    target,
    action,
    projectDir: dir,
    buildDir,
    allowStale: args.allowStale === true,
    cdpUrl: optStr(args.cdpUrl),
    port: optNum(args.port),
    serial: optStr(args.serial),
    package: optStr(args.package),
    ...(target === "android" ? { targetDeps: { adb: adbRunner() } } : {}),
    interactiveOnly: args.interactiveOnly === true,
    maxNodes: limit,
    outPath,
    format: optEnum(args.format, ["png", "jpeg", "webp"] as const),
    fullPage: args.fullPage === true,
    locator: {
      ref: optStr(args.ref),
      selector: optStr(args.selector),
      role: optStr(args.role),
      name: optStr(args.name),
      x: optNum(args.x),
      y: optNum(args.y),
    },
    text: typeof args.text === "string" ? args.text : undefined,
    clear: args.clear === true,
    submit: args.submit === true,
    component: optStr(args.component),
    waitMs: optNum(args.waitMs),
    limit,
    prefer: normalizeDrivePrefer(args),
  };
}

/**
 * The `denext_generate` kinds, rendered for the tool description and its `kind` help. Derived
 * from {@link GENERATE_KINDS} so the enum can never drift from what the generator supports.
 */
const GENERATE_KIND_LIST = GENERATE_KINDS.join("|");

/** The `denext_generate` parameters for kind `docker` — `denext generate docker`'s flags. */
const DOCKER_SCHEMA: Record<string, Record<string, unknown>> = {
  ...Object.fromEntries(STACK_FEATURES.map((f) => [f, {
    type: "boolean",
    description: `docker only (--${f} / --no-${f}): ${STACK_FEATURE_HELP[f]}. true adds it, ` +
      "false leaves it out, omitted follows the detection.",
  }])),
  stack: {
    type: "boolean",
    description: "docker only (--stack): every service the project needs, and Postgres regardless.",
  },
  exposeDb: {
    type: "boolean",
    description: "docker only (--expose-db): publish Postgres on 127.0.0.1:5432 (off: only the " +
      "app reaches it).",
  },
  dev: {
    type: "boolean",
    description: "docker only (--dev): also write compose.dev.yml (denext dev on a bind mount).",
  },
  dashboardLogs: {
    type: "boolean",
    description: "docker only (--dashboard-logs): the dashboard's log relay, a service that " +
      "mounts the Docker socket so the dashboard's Logs page can read the stack's logs.",
  },
  port: {
    type: "integer",
    minimum: 1,
    maximum: 65535,
    description: "docker only (--port): the port the app listens on (default 3000).",
  },
  denoTag: {
    type: "string",
    description: "docker only (--deno-tag): the denoland/deno image tag (default: this Deno's " +
      "version).",
  },
};

/**
 * The {@linkcode DockerRequest} a `denext_generate` call asks for (the `name` stays the target).
 *
 * @param args The tool arguments.
 * @returns The request.
 * @throws When `port` or `denoTag` is invalid.
 */
export function dockerRequestOf(args: Record<string, unknown>): DockerRequest {
  const overrides: StackOverrides = {};
  for (const f of STACK_FEATURES) {
    if (typeof args[f] === "boolean") overrides[f] = args[f] as boolean;
  }
  const { port, tag } = dockerPortAndTag(args.port, args.denoTag);
  return {
    overrides,
    all: args.stack === true,
    ...(port !== undefined ? { port } : {}),
    ...(tag !== undefined ? { denoTag: tag } : {}),
    exposeDb: args.exposeDb === true,
    dev: args.dev === true,
    dashboardLogs: args.dashboardLogs === true,
  };
}

/**
 * The directory every tool's `dir` is confined to once the stdio server arms it (the project
 * `denext mcp` was launched in). `null` = unconfined (library callers, tests).
 */
let toolRoot: string | null = null;

/**
 * Confine tool `dir` arguments to `root` (pass `null` to lift). Returns the previous root so a
 * scoped server can restore it on shutdown. The MCP server is configured per project; without
 * this a prompt-injected client could pass `../../other-app` (or an absolute path) and read,
 * scaffold into or render any project the user can reach.
 */
export function setToolRoot(root: string | null): string | null {
  const prev = toolRoot;
  toolRoot = root === null ? null : resolve(root);
  return prev;
}

/** Resolve `raw` against `baseDir` (default `toolRoot ?? cwd`) and confine it to {@link toolRoot}. */
function confineToToolRoot(raw: string, fieldName: string, baseDir?: string): string {
  const base = baseDir ?? toolRoot ?? Deno.cwd();
  const abs = resolve(base, raw);
  if (toolRoot === null) return abs;
  const rel = relative(toolRoot, abs);
  const lexicallyOut = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") ||
    isAbsolute(rel);
  // A symlinked directory or file inside the project can point anywhere: the real paths decide.
  if (lexicallyOut || !within(realPathOfNearestSync(abs), realPathOfNearestSync(toolRoot))) {
    throw new Error(
      `${fieldName} must be inside the project denext mcp was started in (${toolRoot})`,
    );
  }
  return abs;
}

/** A tool's `dir` argument resolved against — and, when armed, confined to — {@link toolRoot}. */
function projectDir(raw: unknown): string {
  return confineToToolRoot(str(raw, "."), "dir");
}

/**
 * Build, serve, and profile a route in headless Chromium (CPU self-time + heap growth +
 * leak check), returning the structured result as JSON. A failed budget flags `isError`.
 * astral/Chromium is pulled in lazily by `profileApp`, so importing this module doesn't.
 */
async function profileReport(
  dir: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError?: boolean }> {
  const budget = (args.budget && typeof args.budget === "object")
    ? args.budget as Budget
    : undefined;
  const result = await profileApp(dir, {
    route: str(args.route) || "/",
    interact: str(args.interact) || undefined,
    iterations: typeof args.iterations === "number" ? args.iterations : undefined,
    samplingMicros: typeof args.sampling === "number" ? args.sampling : undefined,
    minify: args.minify === true,
    budget,
  });
  const isError = result.budget ? !result.budget.passed : false;
  return { text: JSON.stringify(result, null, 2), isError };
}

/**
 * Format the doctor checks for a directory into a text report + error flag; with
 * `report`, the full markdown health report (`denext doctor --report`) instead.
 */
async function doctorReport(
  dir: string,
  report: boolean,
): Promise<{ text: string; isError?: boolean }> {
  const r = await collectDoctorReport(dir);
  const failed = r.checks.some((c) => c.critical && !c.ok);
  if (report) return { text: doctorReportMarkdown(r).join("\n"), isError: failed };
  const lines = r.checks.map((c) => `${c.ok ? "✔" : "✖"} ${c.name}: ${c.detail}`);
  const summary = failed ? "Problems found." : "All checks passed.";
  return { text: `denext doctor ▸ ${dir}\n${lines.join("\n")}\n\n${summary}`, isError: failed };
}

/** Format a dry-run codemod report (the Next→denext rewrites that would be applied). */
async function codemodReport(dir: string): Promise<{ text: string }> {
  const report = await runCodemod(dir, { write: false });
  if (report.files.length === 0) {
    return { text: `Scanned ${report.scanned} file(s). No Next.js→denext rewrites needed.` };
  }
  const blocks = report.files.map((f) => {
    const rewrites = f.rewrites.map((r) =>
      `    ${r.from} → ${r.to}${r.note ? ` (${r.note})` : ""}`
    );
    const warnings = f.warnings.map((w) => `    ⚠ ${w.specifier}: ${w.message}`);
    return `  ${f.path}\n${[...rewrites, ...warnings].join("\n")}`;
  });
  return {
    text: `Dry run — scanned ${report.scanned} file(s); ${report.files.length} would change ` +
      `(run \`denext codemod ${dir} --write\` to apply):\n${blocks.join("\n")}`,
  };
}

/** Format one dev event as a single line, enriching reconciler runtime errors automatically. */
function formatEvent(e: DevEvent): string {
  const dur = e.durationMs != null ? ` ${e.durationMs}ms` : "";
  const where = e.frame
    ? ` ${e.frame.display}:${e.frame.line}`
    : (e.url && e.kind !== "request")
    ? ` (${e.url})`
    : "";
  const title = e.title ? `${e.title}: ` : "";
  let extraExplained = e.explained;
  if (!extraExplained) {
    const matches = findReconcilerErrors(`${e.title ?? ""} ${e.message}`);
    if (matches.length > 0) {
      extraExplained = matches.map((m) => formatReconcilerGuidance(m.entry, m.component)).join(
        "\n",
      );
    }
  }
  const explained = extraExplained
    ? `\n  explained:\n${extraExplained.replace(/^/gm, "    ")}`
    : "";
  return `[${e.kind}/${e.source}] ${e.level}: ${title}${e.message}${dur}${where}${explained}`;
}

/** Read the running dev server's recent events (server errors + browser console). */
async function devLogs(dir: string, kind?: string, limit?: number): Promise<string> {
  const state = await fetchDevState(dir, { kind, limit });
  if (!state) {
    return `No running dev server found for ${dir} (looked for .denext/dev.json). ` +
      "Start it with `denext task dev`, then reload the app in a browser to capture events.";
  }
  if (state.events.length === 0) {
    return `The dev server is running but has recorded no ${kind ?? ""} events yet.`.replace(
      "  ",
      " ",
    );
  }
  return `${state.events.length} recent dev event(s) (of ${state.total} retained):\n` +
    state.events.map(formatEvent).join("\n");
}

/** Every first-party denext MCP tool. */
export const TOOLS: readonly Tool[] = [
  {
    name: "denext_check_snippet",
    description:
      "Check a denext code snippet for Next.js→denext mistakes (wrong import source, misplaced " +
      '"use client", missing client boundary). Run this on code you are about to write.',
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "The .ts/.tsx source to check." } },
      required: ["code"],
    },
    run: (args) => {
      const diags = checkSnippet(str(args.code));
      const hasError = diags.some((d) => d.severity === "error");
      return Promise.resolve({ text: formatDiagnostics(diags), isError: hasError });
    },
  },
  {
    name: "denext_explain_error",
    description:
      "Explain a TypeScript / Deno / denext-lint diagnostic OR a Denext client reconciler runtime " +
      "error (numeric `denext: error 2` or symbolic `DENEXT_UPDATE_DEPTH`) in plain language with " +
      "a concrete fix, codeframe, docs URL, and agent skill pointer. Pass `output` or one " +
      "`diagnostic`. The original diagnostic is always included.",
    inputSchema: {
      type: "object",
      properties: {
        output: {
          type: "string",
          description: "Tool output holding one or more diagnostics (deno check / deno lint / " +
            "a build error).",
        },
        diagnostic: {
          type: "object",
          description: 'One structured diagnostic: { code (2322 or "denext/rules-of-hooks"), ' +
            "message (a string, or TypeScript's { messageText, next } chain), file, line, " +
            "column, length }.",
        },
        dir: {
          type: "string",
          description: "Project directory the paths are relative to (default: .)",
        },
      },
    },
    run: (args) => Promise.resolve(explainErrorTool(args, projectDir(args.dir))),
  },
  {
    name: "denext_import_map",
    description:
      "Map a Next.js/React import specifier to its denext equivalent. Omit `specifier` to get " +
      "the whole table.",
    inputSchema: {
      type: "object",
      properties: {
        specifier: {
          type: "string",
          description: 'A Next.js/React specifier, e.g. "next/navigation" or "react".',
        },
      },
    },
    run: (args) => {
      const spec = str(args.specifier);
      if (spec) return Promise.resolve({ text: lookupImport(spec).message });
      const table = IMPORT_RULES.map((r) => `${r.from} → ${r.to}${r.note ? ` (${r.note})` : ""}`);
      return Promise.resolve({ text: `Next.js/React → denext:\n${table.join("\n")}` });
    },
  },
  {
    name: "denext_generate",
    description: "Scaffold a denext artifact into a project (writes files). kind = " +
      GENERATE_KIND_LIST +
      ". Existing files are never overwritten unless force is set; pass dryRun to see the " +
      "planned files and their contents without writing anything.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...GENERATE_KINDS], description: GENERATE_KIND_LIST },
        name: {
          type: "string",
          description: "Route/component/action/migration name (optional for docker, seed and " +
            "ci, where it overrides the detected flavor).",
        },
        dir: { type: "string", description: "Project directory (default: current directory)." },
        force: { type: "boolean", description: "Overwrite files that already exist." },
        dryRun: { type: "boolean", description: "Plan only: print what would be written." },
        ...DOCKER_SCHEMA,
      },
      required: ["kind"],
    },
    run: async (args) => {
      const dryRun = args.dryRun === true;
      const kind = str(args.kind) as GenerateKind;
      const { written, skipped, preview } = await generateArtifact(
        projectDir(args.dir),
        kind,
        str(args.name),
        {
          force: args.force === true,
          dryRun,
          ...(kind === "docker" ? { docker: dockerRequestOf(args) } : {}),
        },
      );
      const lines = [
        ...written.map((p) => `${dryRun ? "~ would write:" : "+"} ${p}`),
        ...skipped.map((p) => `• exists, skipped: ${p}`),
        ...(preview ?? []).map((f) => `\n--- ${f.path}\n${f.contents}`),
      ];
      return { text: lines.length ? lines.join("\n") : "(nothing generated)" };
    },
  },
  {
    name: "denext_doctor",
    description:
      "Run denext's project health check (config, app dir, route conformance) on a directory. " +
      "Pass report: true for the full markdown health report — every route's conformance " +
      "result and the last build's client bundle by chunk and role (no build is run).",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Project directory (default: .)" },
        report: {
          type: "boolean",
          description: "Return the full markdown health report instead of the check list",
        },
      },
    },
    run: (args) => doctorReport(projectDir(args.dir), args.report === true),
  },
  {
    name: "denext_codemod",
    description:
      "Report (dry-run, no writes) the Next.js→denext import rewrites a codemod would make in a " +
      "project directory.",
    inputSchema: {
      type: "object",
      properties: { dir: { type: "string", description: "Project directory (default: .)" } },
    },
    run: (args) => codemodReport(projectDir(args.dir)),
  },
  {
    name: "denext_list_routes",
    description:
      "List an app's routes (pages + API route handlers) with their dynamic params, by " +
      "scanning app/. Works without a running dev server.",
    inputSchema: {
      type: "object",
      properties: { dir: { type: "string", description: "Project directory (default: .)" } },
    },
    run: async (args) => ({
      text: formatRouteListText(await collectRoutes(projectDir(args.dir))),
    }),
  },
  {
    name: "denext_dev_logs",
    description:
      "Read the RUNNING dev server's recent events — server errors (with codeframes), server + " +
      "browser console, completed requests (method/path/status/ms), and HMR events. Use it to " +
      "see what actually happened at runtime. Requires `denext task dev` to be running.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Project directory (default: .)" },
        kind: {
          type: "string",
          description: 'Filter: "error", "console", "request", or "hmr" (default: all).',
        },
        limit: { type: "number", description: "Max events to return (default 50)." },
      },
    },
    run: async (args) => ({
      text: await devLogs(
        projectDir(args.dir),
        str(args.kind) || undefined,
        typeof args.limit === "number" ? args.limit : undefined,
      ),
    }),
  },
  {
    name: "denext_render",
    description:
      "Render a route (by `path`) or a component (by `component` + `props`) server-side — NO " +
      "browser — and return the HTML + status. Use it to SEE what your change actually produces " +
      "(or the error it throws). Runs against the project you launched the server in.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: 'A route path to render, e.g. "/blog/hello".' },
        component: {
          type: "string",
          description: "A component module path (relative to dir) to render instead of a route.",
        },
        props: { type: "object", description: "Props for the component (with `component`)." },
        dir: { type: "string", description: "Project directory (default: .)" },
      },
    },
    run: async (args) => {
      const dir = projectDir(args.dir);
      if (str(args.component)) {
        const props = (args.props && typeof args.props === "object")
          ? args.props as Record<string, unknown>
          : {};
        return { text: await renderComponent(dir, str(args.component), props) };
      }
      if (str(args.path)) return { text: await renderRoute(dir, str(args.path)) };
      return {
        text: "Pass either `path` (a route) or `component` (a module path).",
        isError: true,
      };
    },
  },
  {
    name: "denext_route_map",
    description:
      "Map everything that renders at a route path: the matched page + params, its layout and " +
      "template chains (each tagged server/client), its loading/error/not-found boundaries and " +
      "parallel slots, and any API route at the same path. Saves opening many files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: 'The route path to map, e.g. "/blog/hello".' },
        dir: { type: "string", description: "Project directory (default: .)" },
      },
      required: ["path"],
    },
    run: async (args) => ({ text: await routeMap(projectDir(args.dir), str(args.path)) }),
  },
  {
    name: "denext_profile",
    description:
      "Build the app unminified, serve it, and profile a route in headless Chromium — CPU " +
      "self-time by function + heap growth + a leak check. Use it to find WHERE runtime time " +
      "goes and whether an interaction leaks. Pass `interact` (JS run in the page each " +
      "iteration) to profile a re-render/interaction, and `budget` to gate a regression. " +
      "Launches Chromium; slower than the browser-free tools.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Project directory (default: .)" },
        route: { type: "string", description: 'Route to profile (default "/").' },
        interact: {
          type: "string",
          description:
            "JavaScript evaluated in the page each iteration (e.g. globalThis.__burst(200)).",
        },
        iterations: { type: "number", description: "Repeat the interaction N times (default 1)." },
        sampling: { type: "number", description: "CPU sampling interval in µs (default 100)." },
        minify: { type: "boolean", description: "Profile a minified build (default: unminified)." },
        budget: {
          type: "object",
          description:
            "Optional budget: { maxHeapGrowthBytes?, maxLeakedBytes?, hotFns?: [{name, maxSelfPct}] }. " +
            "A breach sets isError.",
        },
      },
    },
    run: (args) => profileReport(projectDir(args.dir), args),
  },
  {
    name: "denext_search_docs",
    description:
      "Search ALL of denext's docs, offline — every docs-site guide page (by section) plus the " +
      "full API reference — by keyword or question. Returns the top sections/symbols with a " +
      "`read:` ref, a denext.dev link and a snippet; pass the ref to denext_read_docs for the " +
      "full text. Use it before writing code (and instead of fetching denext.dev) to find the " +
      "right denext API, config key or recipe rather than guessing Next.js.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Keywords or a natural-language question, e.g. "read a session cookie".',
        },
        kind: {
          type: "string",
          enum: ["all", "guide", "api"],
          description:
            "Restrict to guide pages (`guide`), API symbols (`api`), or both (`all`, default).",
        },
        limit: { type: "number", description: "Max results (default 8)." },
      },
      required: ["query"],
    },
    run: async (args) => {
      const query = str(args.query);
      if (!query) return { text: "Pass a `query` string to search.", isError: true };
      const kind = str(args.kind) || "all";
      if (!["all", "guide", "api"].includes(kind)) {
        return { text: `\`kind\` must be "all", "guide" or "api" (got "${kind}").`, isError: true };
      }
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const hits = await searchDocs(query, { limit, kind: kind as DocsKind });
      return { text: formatHits(hits, query) };
    },
  },
  {
    name: "denext_read_docs",
    description: "Read denext docs offline, as Markdown: a whole docs page by slug or URL " +
      '("desktop-runtime", "/docs/deployment-targets"), one section ("desktop#desktop-notifications"), ' +
      'or an API symbol\'s full docs ("api:denext/useApi", "api:denext/server/getSession"). ' +
      "An unknown page lists the closest matches and every page. Pair it with " +
      "denext_search_docs, whose results carry the ref to pass here.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description:
            'Page slug or URL, "slug#anchor" for one section, or "api:<module>/<name>" for a symbol.',
        },
        maxChars: {
          type: "number",
          description:
            "Cap for a whole-page read (default 60000); past it the page is cut at a section " +
            "boundary and the remaining sections are listed by ref.",
        },
      },
      required: ["ref"],
    },
    run: (args) => {
      const ref = str(args.ref);
      if (!ref) {
        return Promise.resolve({
          text: 'Pass a `ref`: a page slug ("desktop"), "slug#anchor", or "api:denext/useApi".',
          isError: true,
        });
      }
      const max = typeof args.maxChars === "number" && args.maxChars > 0
        ? args.maxChars
        : undefined;
      return readDocs(ref, max);
    },
  },
  {
    name: "denext_index_codebase",
    description:
      "Build or refresh a searchable index of THIS project's own source code (honors the " +
      "project's .gitignore). Optional — the query/definition/reference tools index on demand — " +
      "but call it to warm the cache and see how many files were indexed.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Project directory (default: current directory)." },
      },
    },
    run: async (args) => ({ text: indexStats(await ensureCodeIndex(projectDir(args.dir))) }),
  },
  {
    name: "denext_query_codebase",
    description:
      "Search THIS project's source code for the parts relevant to a task or concept, by " +
      "keyword or natural-language question. Returns the top matching file locations with " +
      "snippets — use it to find where something lives before editing.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'What to look for, e.g. "where is auth handled".',
        },
        limit: { type: "number", description: "Max results (default 8)." },
        dir: { type: "string", description: "Project directory (default: current directory)." },
      },
      required: ["query"],
    },
    run: async (args) => {
      const query = str(args.query);
      if (!query) return { text: "Pass a `query` string to search.", isError: true };
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const hits = await queryCodebase(projectDir(args.dir), query, limit);
      return { text: formatCodeHits(hits, query) };
    },
  },
  {
    name: "denext_find_definition",
    description:
      "Find where a symbol (function, class, const, type, interface, enum) is declared in THIS " +
      "project. Returns the declaration site(s), exported ones first.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "The identifier to locate, e.g. `getSession`." },
        dir: { type: "string", description: "Project directory (default: current directory)." },
      },
      required: ["symbol"],
    },
    run: async (args) => {
      const symbol = str(args.symbol);
      if (!symbol) return { text: "Pass a `symbol` name to locate.", isError: true };
      return { text: formatDefs(await findDefinition(projectDir(args.dir), symbol), symbol) };
    },
  },
  {
    name: "denext_find_references",
    description:
      "Find usages (call sites and other references) of a symbol across THIS project's source. " +
      "Returns file locations with the matching line; results are capped.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "The identifier to find references to." },
        limit: { type: "number", description: "Max sites to list (default 50)." },
        dir: { type: "string", description: "Project directory (default: current directory)." },
      },
      required: ["symbol"],
    },
    run: async (args) => {
      const symbol = str(args.symbol);
      if (!symbol) return { text: "Pass a `symbol` name to search for.", isError: true };
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      return {
        text: formatRefs(await findReferences(projectDir(args.dir), symbol, limit), symbol),
      };
    },
  },
  {
    name: "denext_verify",
    description:
      "Audit rendered pages (or a serialized DOM snapshot) across light/dark modes, responsive " +
      "widths, and text scales for 9 layout/a11y checks: clipped text, overlapping interactive " +
      "controls, controls occluded under fixed/sticky bars, safe-area violations, undersized tap " +
      "targets, horizontal overflow, WCAG AA contrast ratio, unnamed controls, and focusable " +
      "elements inside aria-hidden subtrees.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Single URL to audit (e.g. http://localhost:3000/)." },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "Multiple URLs to audit across the matrix.",
        },
        cdpUrl: {
          type: "string",
          description: "Optional existing CDP endpoint (ws://... or http://127.0.0.1:9222).",
        },
        snapshot: {
          type: "object",
          description: "Optional pre-captured DomSnapshot JSON to audit offline without a browser.",
        },
        widths: {
          type: "array",
          items: { type: "number" },
          description: "Viewport widths in px (default: [390, 768, 1280]).",
        },
        colorSchemes: {
          type: "array",
          items: { type: "string", enum: ["light", "dark"] },
          description: 'Color schemes to emulate (default: ["light", "dark"]).',
        },
        textScales: {
          type: "array",
          items: { type: "number" },
          description: "Text scale multipliers (default: [1, 1.5]).",
        },
        minTapTargetPx: {
          type: "number",
          description: "Override minimum tap target size in px (default: 44 mobile / 24 desktop).",
        },
        safeAreaInsets: {
          type: "object",
          description: "Optional safe-area insets { top, right, bottom, left } in px.",
        },
        checks: {
          type: "array",
          items: { type: "string", enum: [...ALL_CHECKS] },
          description: "Optional subset of checks to run (default: all 9 checks).",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: 'Output format: "text" (default) or "json".',
        },
      },
    },
    run: async (args) => {
      const report = await verifyApp(parseVerifyToolOptions(args));
      const text = args.format === "json" ? formatVerifyJson(report) : formatVerifyText(report);
      return { text, isError: !report.passed };
    },
  },
  {
    name: "denext_drive",
    description:
      "Drive a running Denext app on web, desktop (--inspect-renderer), android (adb WebView CDP), " +
      "or ios (WebKit inspector) with one unified CDP interface: tree, screenshot, tap, type, " +
      "state, logs, or prefer. Refuses stale builds unless allowStale is true.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: [...DRIVE_TARGETS],
          description: "Target platform: web, desktop, android, or ios.",
        },
        action: {
          type: "string",
          enum: [...DRIVE_ACTIONS],
          description: "Action: tree, screenshot, tap, type, state, logs, or prefer.",
        },
        dir: {
          type: "string",
          description:
            "Project directory for the stale-build guard (omit to skip freshness check).",
        },
        buildDir: { type: "string", description: "Build directory override (default: .denext)." },
        allowStale: {
          type: "boolean",
          description: "Bypass the stale-build freshness guard when driving.",
        },
        cdpUrl: { type: "string", description: "Explicit ws:// or http:// DevTools endpoint." },
        port: { type: "number", description: "Debugging port override." },
        serial: { type: "string", description: "Android adb device serial." },
        package: { type: "string", description: "Android application package id." },
        ref: { type: "string", description: "Tree snapshot element ref (e.g. @e1) for tap/type." },
        selector: { type: "string", description: "CSS selector for tap/type." },
        role: { type: "string", description: "ARIA role for tap/type." },
        name: { type: "string", description: "Accessible name for tap/type." },
        x: { type: "number", description: "Viewport X coordinate for tap." },
        y: { type: "number", description: "Viewport Y coordinate for tap." },
        text: { type: "string", description: "Text to insert for the type action." },
        clear: { type: "boolean", description: "Clear the field before typing." },
        submit: { type: "boolean", description: "Press Enter after typing." },
        component: { type: "string", description: "Component name filter for state." },
        interactiveOnly: { type: "boolean", description: "Only interactive nodes for tree." },
        outPath: { type: "string", description: "File path to save screenshot binary." },
        format: {
          type: "string",
          enum: ["png", "jpeg", "webp"],
          description: "Screenshot image format.",
        },
        fullPage: { type: "boolean", description: "Capture full scrollable page screenshot." },
        waitMs: { type: "number", description: "Milliseconds to listen for logs." },
        limit: { type: "number", description: "Max tree nodes or log entries." },
        colorScheme: {
          type: "string",
          enum: ["light", "dark"],
          description: "Color scheme for prefer.",
        },
        reducedMotion: {
          type: "string",
          enum: ["reduce", "no-preference"],
          description: "Reduced motion preference for prefer.",
        },
        width: { type: "number", description: "Viewport width for prefer." },
        height: { type: "number", description: "Viewport height for prefer." },
        mobile: { type: "boolean", description: "Mobile viewport flag for prefer." },
        json: { type: "boolean", description: "Return raw JSON result instead of formatted text." },
      },
      required: ["target", "action"],
    },
    run: async (args) => {
      const target = str(args.target);
      const action = str(args.action);
      if (!isDriveTarget(target)) {
        return {
          text: `Invalid target "${target}". Expected one of: ${DRIVE_TARGETS.join(", ")}.`,
          isError: true,
        };
      }
      if (!isDriveAction(action)) {
        return {
          text: `Invalid action "${action}". Expected one of: ${DRIVE_ACTIONS.join(", ")}.`,
          isError: true,
        };
      }
      const result = await driveTarget(parseDriveToolOptions(target, action, args, projectDir));
      return {
        text: args.json === true ? JSON.stringify(result, null, 2) : formatDriveResultText(result),
      };
    },
  },
  // The DevTools bridge: the component tree / render reasons / hook cells a RUNNING dev
  // page pushed to the dev server (see ./devtools.ts).
  ...devtoolsTools(projectDir),
  // The project's database: migrations and generated types (child processes).
  ...databaseTools(projectDir),
  // `denext ui`'s panels, through a UI child's own security chain (./ui.ts).
  ...uiTools(projectDir),
];

/**
 * Named tool groups, so an operator can disable a whole family at once (e.g.
 * `denext mcp --disable rag,docs`) to trim the client's context budget. Every tool belongs
 * to exactly one group; a `--disable` token may also name a single tool directly.
 */
export const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  /** Write-denext-correctly helpers: snippet lint, error explanations, import map, scaffolding. */
  authoring: [
    "denext_check_snippet",
    "denext_explain_error",
    "denext_import_map",
    "denext_generate",
  ],
  /** Project operations: health check, codemod dry-run, route listing. */
  project: ["denext_doctor", "denext_codemod", "denext_list_routes"],
  /** Browser-free render/inspection of what a route or component produces. */
  inspect: ["denext_render", "denext_route_map"],
  /** Headless-Chromium performance profiling (CPU self-time + heap/leak). */
  profile: ["denext_profile"],
  /** Layout, geometry, contrast, and accessibility verification matrix. */
  verify: ["denext_verify"],
  /** Unified CDP-level target driver (web, desktop, android, ios). */
  drive: ["denext_drive"],
  /** The running dev server's live event log. */
  dev: ["denext_dev_logs"],
  /** The in-page DevTools bridge: a running page's live component tree, renders, hooks. */
  devtools: ["denext_component_tree", "denext_why_render", "denext_hook_state"],
  /** denext's own docs, offline: search + read every guide page and the API reference. */
  docs: ["denext_search_docs", "denext_read_docs"],
  /** The project's database: its migrations, and its generated TypeScript types. */
  database: ["denext_migrations", "denext_gen_types"],
  /** `denext ui`'s panels: the overview and one tool per panel, through the UI's own server. */
  ui: UI_TOOL_NAMES,
  /** Project-codebase search: index, query, find-definition, find-references. */
  rag: [
    "denext_index_codebase",
    "denext_query_codebase",
    "denext_find_definition",
    "denext_find_references",
  ],
};

/** Normalize a `--disable` token to a tool name (accepts a bare or `denext_`-prefixed name). */
function toolNameOf(token: string): string {
  return token.startsWith("denext_") ? token : `denext_${token}`;
}

/**
 * Resolve `--disable` tokens (group names and/or tool names, in any casing) into the set of
 * tool names to disable, reporting any token that matches neither a group nor a known tool.
 *
 * @param tokens Raw tokens (e.g. `["rag", "docs", "render"]`).
 * @returns The resolved `names` to disable and the `unknown` tokens (for a stderr warning).
 */
export function resolveToolNames(
  tokens: readonly string[],
): { names: Set<string>; unknown: string[] } {
  const names = new Set<string>();
  const unknown: string[] = [];
  for (const raw of tokens) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    const group = TOOL_GROUPS[token];
    if (group) {
      for (const n of group) names.add(n);
      continue;
    }
    const name = toolNameOf(token);
    if (TOOLS.some((t) => t.name === name)) names.add(name);
    else unknown.push(raw.trim());
  }
  return { names, unknown };
}

/** The tools that remain after removing every name in `disabled`. */
export function activeTools(disabled: ReadonlySet<string>): readonly Tool[] {
  return disabled.size === 0 ? TOOLS : TOOLS.filter((t) => !disabled.has(t.name));
}

/**
 * Run a tool by name and wrap its output in the MCP `tools/call` result shape.
 *
 * @param name The tool name.
 * @param args The tool arguments (from `params.arguments`).
 * @param tools The active tool set to resolve against (default: all tools). A name that
 *   exists but is absent from this set is reported as disabled rather than unknown.
 * @returns The `{ content, isError }` result; an unknown/disabled tool or a thrown error is an
 *   `isError` result rather than a protocol error, per the MCP tool-call convention.
 */
export async function runTool(
  name: string,
  args: Record<string, unknown>,
  tools: readonly Tool[] = TOOLS,
): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    const disabled = TOOLS.some((t) => t.name === name);
    const text = disabled ? `tool disabled: ${name}` : `unknown tool: ${name}`;
    return { content: [{ type: "text", text }], isError: true };
  }
  try {
    const { text, isError } = await tool.run(args ?? {});
    return { content: [{ type: "text", text }], isError };
  } catch (e) {
    return {
      content: [{ type: "text", text: `tool error: ${(e as Error).message}` }],
      isError: true,
    };
  }
}
