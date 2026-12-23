// The full agent-native texts of the client reconciler's errors (errors.ts), installed in dev
// by `installDevtools` and by `denext/testing`. A production bundle never imports this module.

import { componentDisplayName } from "../../runtime/react-brands.ts";
import { classComponentsDisabledError } from "../../compat/class-detect.ts";
import type { Fiber } from "./fiber.ts";
import { devHydrationActive } from "./fiber-utils.ts";
import {
  ERR_ASYNC_COMPONENT,
  ERR_CLASS_DISABLED,
  ERR_FORM_ACTIONS_OFF,
  ERR_HOOK_BOUNDARIES_OFF,
  ERR_HREF_PARAMS_OFF,
  ERR_IMAGE_BLUR_OFF,
  ERR_INVALID_CHILD,
  ERR_MORE_HOOKS,
  ERR_UPDATE_DEPTH,
  type ErrorText,
  setErrorTexts,
} from "./errors.ts";

/** Base URL for the runtime error reference docs page. */
export const ERROR_DOCS_BASE = "https://denext.dev/docs/errors";

/** Pointer to the agent skill error guide section. */
export const ERROR_SKILL_ANCHOR = "skills/denext/SKILL.md#errors";

/** Structured catalog entry for a single reconciler runtime error code. */
export interface ReconcilerErrorEntry {
  /** Compact numeric error code used in production bundles (`denext: error <code>`). */
  readonly code: number;
  /** Stable symbolic error code emitted in development (`[DENEXT_*]`). */
  readonly name: string;
  /** Short human-readable title. */
  readonly title: string;
  /** Why this error occurs at runtime. */
  readonly cause: string;
  /** Concrete, actionable fix for developers and coding agents. */
  readonly fix: string;
  /** Canonical documentation URL with `#DENEXT_*` anchor. */
  readonly docsUrl: string;
  /** Agent skill anchor for automated guidance. */
  readonly skillAnchor: string;
}

/** A matched reconciler runtime error extracted from a log line or diagnostic string. */
export interface ReconcilerErrorMatch {
  readonly entry: ReconcilerErrorEntry;
  /** Component name extracted from the message, if present. */
  readonly component?: string;
  /** How the code was referenced in the input (`"numeric"` or `"symbolic"`). */
  readonly matchedBy: "numeric" | "symbolic";
  /** The exact matched token. */
  readonly token: string;
}

/** Source metadata attached to a dev VNode or Fiber (`_source` or `__source`). */
interface SourceMetadata {
  fileName?: string;
  file?: string;
  lineNumber?: number;
  line?: number;
  columnNumber?: number;
  column?: number;
}

function makeEntry(
  code: number,
  name: string,
  title: string,
  cause: string,
  fix: string,
): ReconcilerErrorEntry {
  return {
    code,
    name,
    title,
    cause,
    fix,
    docsUrl: `${ERROR_DOCS_BASE}#${name}`,
    skillAnchor: ERROR_SKILL_ANCHOR,
  };
}

/**
 * Structured catalog of all active client reconciler error codes (1-3, 5-10).
 * Used by dev error formatting, `denext_explain_error`, `denext_dev_logs`, and the docs site.
 */
export const RECONCILER_ERROR_CATALOG: Readonly<Record<number, ReconcilerErrorEntry>> = {
  [ERR_MORE_HOOKS]: makeEntry(
    ERR_MORE_HOOKS,
    "DENEXT_MORE_HOOKS",
    "Rendered more hooks than during the previous render",
    "A component called more hooks on a re-render than on its previous render, violating the Rules of Hooks (for example, calling a hook inside an `if`, loop, or after an early `return`).",
    "Move every hook call (`useState`, `useEffect`, `useMemo`, etc.) unconditionally to the top level of the component before any early returns or branches.",
  ),
  [ERR_UPDATE_DEPTH]: makeEntry(
    ERR_UPDATE_DEPTH,
    "DENEXT_UPDATE_DEPTH",
    "Maximum update depth exceeded",
    "A component repeatedly schedules state updates during render or in an unguarded `useLayoutEffect`/`useEffect` without a converging condition, causing an infinite render loop.",
    "Do not call `setState` unconditionally during render. Move state updates into event handlers or a `useEffect` with an explicit dependency array and termination guard.",
  ),
  [ERR_ASYNC_COMPONENT]: makeEntry(
    ERR_ASYNC_COMPONENT,
    "DENEXT_ASYNC_COMPONENT",
    "Async components are server-only",
    "A component returned a `Promise` while rendering on the client. Only Server Components may be `async function` components.",
    "Remove `async` from this client component and fetch data in a parent Server Component (passing props down), or load data on the client via `useApi` / `useEffect` / `use()`.",
  ),
  [ERR_CLASS_DISABLED]: makeEntry(
    ERR_CLASS_DISABLED,
    "DENEXT_CLASS_DISABLED",
    "Class components are disabled",
    "A React class component was rendered while class component support is turned off (or failed to load).",
    "Convert the component to a function component with hooks, or enable class components in `denext.config.ts` (`compatibilityMode: true` or `classComponents: true`).",
  ),
  [ERR_FORM_ACTIONS_OFF]: makeEntry(
    ERR_FORM_ACTIONS_OFF,
    "DENEXT_FORM_ACTIONS_OFF",
    "Form action runtime was tree-shaken out",
    "A function-valued `action` or `formAction` prop was rendered at runtime, but the production build scan found no reference to `action` / `formAction` in the app's own source files.",
    "Reference `action` or `formAction` directly in your app's own source (a third-party library's form alone is not scanned) and rebuild.",
  ),
  [ERR_HOOK_BOUNDARIES_OFF]: makeEntry(
    ERR_HOOK_BOUNDARIES_OFF,
    "DENEXT_HOOK_BOUNDARIES_OFF",
    "Hook error-boundary runtime was tree-shaken out",
    "A component called Preact's `useErrorBoundary`, but the production build scan found no mention of `useErrorBoundary` or `preact-iso` in the app's own sources.",
    "Reference `useErrorBoundary` in your app's own source code (not only inside an external library) or use a denext `error.tsx` / `<ErrorBoundary>` component, then rebuild.",
  ),
  [ERR_HREF_PARAMS_OFF]: makeEntry(
    ERR_HREF_PARAMS_OFF,
    "DENEXT_HREF_PARAMS_OFF",
    "Route-pattern href filling was tree-shaken out",
    "A route-pattern href (`{ pathname: '/blog/[slug]', params }`) was rendered, but the production build scan saw no `[segment]` pathname with `params` in the app's own sources.",
    "Pass a filled string pathname (e.g. `` `/blog/${slug}` ``) or write a route-pattern href with `params` in your app's own source and rebuild.",
  ),
  [ERR_IMAGE_BLUR_OFF]: makeEntry(
    ERR_IMAGE_BLUR_OFF,
    "DENEXT_IMAGE_BLUR_OFF",
    "Image blur-placeholder clearing was tree-shaken out",
    'A server-rendered `<Image placeholder="blur">` was present on the page, but the production build scan found no `placeholder="blur"` in the app\'s own sources.',
    'Use `placeholder="blur"` in your app\'s own source (not only inside a library) and rebuild, or remove the blur placeholder attribute.',
  ),
  [ERR_INVALID_CHILD]: makeEntry(
    ERR_INVALID_CHILD,
    "DENEXT_INVALID_CHILD",
    "Objects are not valid as a child",
    "A plain JavaScript object (such as fetched JSON, a record, or an unbranded element-like object) was passed as a JSX child instead of a string, number, array, or JSX element.",
    "Render the object's primitive fields (e.g. `{item.title}`), map an array to JSX elements, or format it with `JSON.stringify(value)`.",
  ),
};

const CATALOG_BY_NAME: ReadonlyMap<string, ReconcilerErrorEntry> = new Map(
  Object.values(RECONCILER_ERROR_CATALOG).map((entry) => [entry.name, entry]),
);

/**
 * Look up a reconciler runtime error by numeric code (e.g. `2` or `"2"`) or symbolic name
 * (e.g. `"DENEXT_UPDATE_DEPTH"`).
 */
export function lookupReconcilerError(
  codeOrName: number | string,
): ReconcilerErrorEntry | undefined {
  if (typeof codeOrName === "number") return RECONCILER_ERROR_CATALOG[codeOrName];
  const trimmed = codeOrName.trim();
  const byName = CATALOG_BY_NAME.get(trimmed.toUpperCase());
  if (byName) return byName;
  const numMatch = /^(?:denext[:\s]+(?:error\s+)?)?(\d+)$/i.exec(trimmed);
  if (numMatch) return RECONCILER_ERROR_CATALOG[Number(numMatch[1])];
  return undefined;
}

/**
 * Extract all reconciler runtime error references from a log string, stack trace, or error
 * message — recognizing both symbolic codes (`DENEXT_UPDATE_DEPTH`) and compact production
 * messages (`denext: error 2 in <Looper>`).
 */
export function findReconcilerErrors(text: string): ReconcilerErrorMatch[] {
  const matches: ReconcilerErrorMatch[] = [];
  const seen = new Set<string>();

  const symRe = /\b(DENEXT_[A-Z0-9_]+)\b/g;
  for (const m of text.matchAll(symRe)) {
    const entry = CATALOG_BY_NAME.get(m[1]);
    if (!entry) continue;
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 120);
    const compMatch = /<([A-Za-z_$][\w$.()]*)>/.exec(after);
    const component = compMatch?.[1];
    const key = `${entry.code}:${component ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({ entry, component, matchedBy: "symbolic", token: m[1] });
  }

  const numRe = /denext:\s*error\s+(\d+)(?:\s+in\s+<([^>]+)>)?/gi;
  for (const m of text.matchAll(numRe)) {
    const entry = RECONCILER_ERROR_CATALOG[Number(m[1])];
    if (!entry) continue;
    const component = m[2];
    const key = `${entry.code}:${component ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({ entry, component, matchedBy: "numeric", token: m[0] });
  }

  return matches;
}

/** Format a structured agent-friendly explanation for a reconciler runtime error. */
export function formatReconcilerGuidance(
  entry: ReconcilerErrorEntry,
  component?: string,
): string {
  const inComp = component ? ` in <${component}>` : "";
  return [
    `[${entry.name}] (code ${entry.code})${inComp}: ${entry.title}`,
    `  Cause: ${entry.cause}`,
    `  Fix: ${entry.fix}`,
    `  Docs: ${entry.docsUrl}`,
    `  Agent guide: skill: ${entry.skillAnchor}`,
  ].join("\n");
}

function readSourceMetadata(fiber: Fiber): SourceMetadata | null {
  const vnode = fiber.vnode as unknown as {
    _source?: SourceMetadata | null;
    __source?: SourceMetadata | null;
    props?: { __source?: SourceMetadata | null } | null;
  } | null;
  const f = fiber as unknown as {
    _source?: SourceMetadata | null;
    __source?: SourceMetadata | null;
  };
  const src = vnode?._source ?? vnode?.__source ?? vnode?.props?.__source ?? f._source ??
    f.__source;
  return src && typeof src === "object" ? src : null;
}

function firstString(a: unknown, b: unknown): string {
  if (typeof a === "string") return a;
  return typeof b === "string" ? b : "";
}

function firstNumber(a: unknown, b: unknown): number | undefined {
  if (typeof a === "number") return a;
  return typeof b === "number" ? b : undefined;
}

/** Read `_source` or `__source` metadata from a fiber or its vnode, formatted as `file:line`. */
function sourceLocationOf(fiber: Fiber): string | null {
  const src = readSourceMetadata(fiber);
  if (!src) return null;
  const rawFile = firstString(src.fileName, src.file);
  if (!rawFile) return null;
  const file = rawFile.startsWith("file://") ? decodeURIComponent(rawFile.slice(7)) : rawFile;
  const line = firstNumber(src.lineNumber, src.line);
  if (line === undefined) return file;
  const col = firstNumber(src.columnNumber, src.column);
  return col !== undefined ? `${file}:${line}:${col}` : `${file}:${line}`;
}

/**
 * Walk `fiber.return` to build a component stack (for all error codes when dev mode is active).
 * Each frame includes `(file:line)` when `_source` / `__source` metadata is present.
 */
function componentStackOf(fiber?: Fiber | null): string {
  if (!fiber) return "";
  if (devHydrationActive()) {
    let stack = "";
    const seen = new Set<Fiber>();
    for (let n: Fiber | null = fiber; n !== null && !seen.has(n); n = n.return) {
      seen.add(n);
      if (n.tag === "component") {
        const loc = sourceLocationOf(n);
        stack += `\n    in ${componentDisplayName(n.vnode.type)}${loc ? ` (${loc})` : ""}`;
      }
    }
    return stack;
  }
  const loc = sourceLocationOf(fiber);
  return loc ? `\nSource: ${loc}` : "";
}

/** Format a dev error message with `[DENEXT_*]` header, stack, fix, docs URL, and skill anchor. */
function formatDevError(
  code: number,
  detail: string,
  fiber?: Fiber | null,
): string {
  const entry = RECONCILER_ERROR_CATALOG[code];
  const stack = componentStackOf(fiber);
  return `[${entry.name}] ${detail}${stack}\n` +
    `Fix: ${entry.fix}\n` +
    `Docs: ${entry.docsUrl}\n` +
    `Agent guide: skill: ${entry.skillAnchor}`;
}

const TEXTS: Record<number, ErrorText> = {
  [ERR_MORE_HOOKS]: (name, fiber) =>
    formatDevError(
      ERR_MORE_HOOKS,
      `Rendered more hooks than during the previous render${name ? ` in <${name}>` : ""}. ` +
        "Hooks must be called in the same order on every render (not inside conditions, loops or after an early return).",
      fiber,
    ),
  [ERR_UPDATE_DEPTH]: (name, fiber) =>
    formatDevError(
      ERR_UPDATE_DEPTH,
      `denext: Maximum update depth exceeded. <${name}> repeatedly schedules an update ` +
        "during render (e.g. calling setState unconditionally while rendering).",
      fiber,
    ),
  [ERR_ASYNC_COMPONENT]: (name, fiber) =>
    formatDevError(
      ERR_ASYNC_COMPONENT,
      `denext: async components are server-only; cannot render${
        name ? ` <${name}>` : ""
      } on the client.`,
      fiber,
    ),
  [ERR_CLASS_DISABLED]: (_name, fiber) =>
    formatDevError(ERR_CLASS_DISABLED, classComponentsDisabledError().message, fiber),
  [ERR_FORM_ACTIONS_OFF]: (name, fiber) =>
    formatDevError(
      ERR_FORM_ACTIONS_OFF,
      `denext: a function-valued \`${name}\` was rendered, but this build left the form-action ` +
        "runtime out: no source file of the app names `action` or `formAction`. Name it once in the " +
        "app's own code (a library's form is not scanned).",
      fiber,
    ),
  [ERR_HOOK_BOUNDARIES_OFF]: (name, fiber) =>
    formatDevError(
      ERR_HOOK_BOUNDARIES_OFF,
      `denext: <${name}> calls useErrorBoundary, but this build left the reconciler's hook-boundary ` +
        "support out: no source file of the app names `useErrorBoundary` or imports preact-iso. " +
        "Name it once in the app's own code (a library is not scanned).",
      fiber,
    ),
  [ERR_HREF_PARAMS_OFF]: (name, fiber) =>
    formatDevError(
      ERR_HREF_PARAMS_OFF,
      `denext: a route-pattern href (${name}) was rendered, but this build left the pattern ` +
        "filling out: no source file of the app passes `params` with a `[segment]` pathname, so it " +
        "would navigate to the literal pattern. Write one once in the app's own code (a library " +
        "is not scanned), or pass a filled pathname.",
      fiber,
    ),
  [ERR_IMAGE_BLUR_OFF]: (_name, fiber) =>
    formatDevError(
      ERR_IMAGE_BLUR_OFF,
      'denext: the page has a blur placeholder (placeholder="blur"), but this build left its ' +
        'clearing out: no source file of the app names `placeholder="blur"`, so the placeholder ' +
        "would stay painted. Name it once in the app's own code (a library is not scanned).",
      fiber,
    ),
  [ERR_INVALID_CHILD]: (name, fiber) =>
    formatDevError(
      ERR_INVALID_CHILD,
      `denext: objects are not valid as a child${name ? ` in <${name}>` : ""}. ` +
        "An element is created with JSX or createElement; to render data (a fetched document, a stored record), read its fields.",
      fiber,
    ),
};

/** Install (or, with `false`, remove) the full texts of the client reconciler's errors. */
export function installErrorTexts(on = true): void {
  setErrorTexts(on ? TEXTS : null);
}
