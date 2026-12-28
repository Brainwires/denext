/**
 * Content blocking for the `window` capability and for `desktop.ts` (`win.compileContentRules`
 * …): the checks the runtime makes, made first, then `Deno.desktop.contentRules`.
 *
 * Wire protocol (cap `window`):
 * - `contentRulesCompile` `{ identifier, json }` → `{ unenforced }`.
 * - `contentRulesRemove` `{ identifier }` → `null`.
 * - `contentRulesSet` `{ id, identifiers }` (`identifiers` a list or `null`) → `null`.
 * - `contentRulesSetPartition` `{ partition, identifiers }` → `null`.
 * - `contentRulesAllowSites` `{ id, hosts }` → `null`.
 * - `contentBlockedCount` `{ id }` → a count or `null`.
 * - `contentRuleActions` `{}` → the enforced actions.
 *
 * A page names a view by its id and reaches the views it made only (any other is `closed`, and
 * its count `null`); `desktop.ts` reaches any view of the app by its handle or id. Where the
 * runtime has no content blocking (`webViewCapabilities().contentBlocking` is `false`) every
 * mutating call is `unsupported`, a count is `null` and the actions are `[]`. A list's JSON is
 * never logged or put in an error.
 *
 * Runtime-only (imported by the `window` capability, never a client bundle).
 *
 * @module
 */

import { type DesktopCapability, DesktopCapError } from "../extension.ts";
import type {
  ContentRuleAction,
  ContentRulesCompileResult,
  DesktopContentRulesApi,
} from "../webview-content-rules.ts";
import { contentRuleActionsOf, webViewTargetId } from "../webview-handle.ts";

/** `Deno.desktop.contentRules` (the runtime's shape, each member feature-detected). */
export interface RuntimeContentRules {
  compile?(identifier: string, json: string): Promise<unknown>;
  remove?(identifier: string): Promise<unknown>;
  set?(webviewId: number, identifiers: string[] | null): unknown;
  setForPartition?(partition: string, identifiers: string[]): unknown;
  allowSites?(webviewId: number, hosts: string[]): unknown;
  blockedCount?(webviewId: number): unknown;
  actions?(): unknown;
}

/** What the web view host supplies. */
export interface ContentRulesDeps {
  /** `Deno.desktop.contentRules`, or `undefined`. */
  rules(): RuntimeContentRules | undefined;
  /** `webViewCapabilities().contentBlocking`. */
  enabled(): boolean;
  /** `webViewCapabilities().contentBlockedCount`. */
  counts(): boolean;
  /** The runtime id of a view the page made in this window, or `undefined`. */
  pageViewId(id: unknown): number | undefined;
  /** The bridge's error for `code`. */
  fail(code: string, message: string): DesktopCapError;
  /** The runtime's error as the bridge's. */
  fromRuntime(err: unknown, what: string): DesktopCapError;
}

/** What {@linkcode createContentRules} returns. */
export interface ContentRulesHost {
  /** The `window` capability's content rules methods. */
  readonly methods: DesktopCapability["methods"];
  /** `desktop.ts`'s calls (`win.compileContentRules` …). */
  readonly api: DesktopContentRulesApi;
}

/** A list identifier or a partition name (the runtime's rule). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** The most lists one view or partition applies. */
const MAX_APPLIED = 16;
/** The longest rule list, in UTF-16 units (the runtime checks its UTF-8 bytes exactly). */
const MAX_JSON_CHARS = 32 * 1024 * 1024;
/** The most allowed sites per view, and the longest host. */
const MAX_HOSTS = 1024;
const MAX_HOST_CHARS = 255;
/** The largest runtime web view id. */
const MAX_VIEW_ID = 0xffffffff;

/** The args object (or `{}`). */
function argsOf(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
}

/**
 * Make the content rules calls of one window's web view host.
 *
 * @param deps The runtime's content rules, whether they work, the page's views and the errors.
 * @returns The `window` capability's methods and `desktop.ts`'s calls.
 */
export function createContentRules(deps: ContentRulesDeps): ContentRulesHost {
  const invalid = (message: string) => deps.fail("validation", message);

  const nameOf = (value: unknown, name: string): string => {
    if (typeof value !== "string" || !NAME.test(value)) {
      throw invalid(
        `${name} must be 1 to 64 letters, digits, '.', '_', ':' or '-', starting with a letter ` +
          "or digit",
      );
    }
    return value;
  };

  const identifiersOf = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length > MAX_APPLIED) {
      throw invalid(`identifiers must be an array of at most ${MAX_APPLIED} rule list identifiers`);
    }
    const list = value.map((id) => nameOf(id, "an identifier"));
    if (new Set(list).size !== list.length) throw invalid("identifiers lists an identifier twice");
    return list;
  };

  const hostsOf = (value: unknown): string[] => {
    const list = typeof value === "string" ? [value] : value;
    if (
      !Array.isArray(list) || list.length > MAX_HOSTS ||
      !list.every((h) => typeof h === "string" && h !== "" && h.length <= MAX_HOST_CHARS)
    ) {
      throw invalid(`hosts must be a host name or an array of at most ${MAX_HOSTS} host names`);
    }
    return [...list] as string[];
  };

  /** `desktop.ts`'s view: a handle, its id or the runtime's number, as the runtime's id. */
  const backendViewId = (target: unknown): number => {
    const id = webViewTargetId(target as Parameters<typeof webViewTargetId>[0]);
    const n = typeof id === "string" && /^[1-9][0-9]{0,9}$/.test(id) ? Number(id) : NaN;
    if (!Number.isInteger(n) || n > MAX_VIEW_ID) {
      throw invalid("webView must be a web view or its id");
    }
    return n;
  };

  /** The page's view: one it made in this window, else `closed`. */
  const pageViewId = (id: unknown): number => {
    if (typeof id !== "string" || id === "") throw invalid("id must be a web view id");
    const n = deps.pageViewId(id);
    if (n === undefined) throw deps.fail("closed", "no open web view with that id in this window");
    return n;
  };

  /** The runtime's content rules, or `unsupported`. */
  const rulesOrFail = (): Required<RuntimeContentRules> => {
    const rules = deps.rules();
    if (!deps.enabled() || rules === undefined) {
      throw deps.fail(
        "unsupported",
        "this Deno Desktop runtime has no content blocking (webViewCapabilities().contentBlocking)",
      );
    }
    return rules as Required<RuntimeContentRules>;
  };

  /** Run a runtime call, its error mapped (a list's `ruleIndex` kept as `data.ruleIndex`). */
  const run = async <T>(what: string, fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const mapped = deps.fromRuntime(err, what);
      const ruleIndex = (err as { ruleIndex?: unknown } | null)?.ruleIndex;
      if (typeof ruleIndex !== "number" || !Number.isInteger(ruleIndex) || ruleIndex < 0) {
        throw mapped;
      }
      throw new DesktopCapError(mapped.code, mapped.message, {
        status: mapped.status,
        data: { ruleIndex },
      });
    }
  };

  const compile = async (
    identifier: unknown,
    json: unknown,
  ): Promise<ContentRulesCompileResult> => {
    const id = nameOf(identifier, "identifier");
    if (typeof json !== "string" || json.length > MAX_JSON_CHARS) {
      throw invalid("json must be a rule list of at most 32 MiB");
    }
    const rules = rulesOrFail();
    const out = await run("compile the rule list", () => rules.compile(id, json));
    return {
      unenforced: contentRuleActionsOf((out as { unenforced?: unknown } | null)?.unenforced),
    };
  };

  const remove = async (identifier: unknown): Promise<void> => {
    const id = nameOf(identifier, "identifier");
    const rules = rulesOrFail();
    await run("remove the rule list", () => rules.remove(id));
  };

  const set = async (viewId: () => number, identifiers: unknown): Promise<void> => {
    const list = identifiers === null ? null : identifiersOf(identifiers);
    const rules = rulesOrFail();
    const id = viewId();
    await run("apply the rule lists", () => void rules.set(id, list));
  };

  const setPartition = async (partition: unknown, identifiers: unknown): Promise<void> => {
    const name = nameOf(partition, "partition");
    const list = identifiersOf(identifiers);
    const rules = rulesOrFail();
    await run("apply the partition's rule lists", () => void rules.setForPartition(name, list));
  };

  const allowSites = async (viewId: () => number, hosts: unknown): Promise<void> => {
    const list = hostsOf(hosts);
    const rules = rulesOrFail();
    const id = viewId();
    await run("allow the sites", () => void rules.allowSites(id, list));
  };

  const blockedCount = (viewId: number | undefined): number | null => {
    const rules = deps.rules();
    if (viewId === undefined || !deps.counts() || typeof rules?.blockedCount !== "function") {
      return null;
    }
    try {
      const n = rules.blockedCount(viewId);
      return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
    } catch {
      return null;
    }
  };

  const actions = (): ContentRuleAction[] => {
    const rules = deps.rules();
    if (!deps.enabled() || typeof rules?.actions !== "function") return [];
    try {
      return contentRuleActionsOf(rules.actions());
    } catch {
      return [];
    }
  };

  /** The page's view for a count: one it made, else none (`null`). */
  const pageCountId = (id: unknown): number | undefined =>
    typeof id === "string" && id !== "" ? deps.pageViewId(id) : undefined;

  return {
    methods: {
      contentRulesCompile: {
        handler: (args) => compile(argsOf(args).identifier, argsOf(args).json),
      },
      contentRulesRemove: {
        handler: async (args) => (await remove(argsOf(args).identifier), null),
      },
      contentRulesSet: {
        handler: async (args) => {
          const a = argsOf(args);
          await set(() => pageViewId(a.id), a.identifiers);
          return null;
        },
      },
      contentRulesSetPartition: {
        handler: async (args) => {
          const a = argsOf(args);
          await setPartition(a.partition, a.identifiers);
          return null;
        },
      },
      contentRulesAllowSites: {
        handler: async (args) => {
          const a = argsOf(args);
          await allowSites(() => pageViewId(a.id), a.hosts);
          return null;
        },
      },
      contentBlockedCount: {
        handler: (args) => blockedCount(pageCountId(argsOf(args).id)),
      },
      contentRuleActions: { handler: () => actions() },
    },
    api: {
      compileContentRules: (identifier, json) => compile(identifier, json),
      removeContentRules: (identifier) => remove(identifier),
      setContentRules: (webView, identifiers) => set(() => backendViewId(webView), identifiers),
      setPartitionContentRules: (partition, identifiers) => setPartition(partition, identifiers),
      allowContentRulesSite: (webView, hosts) => allowSites(() => backendViewId(webView), hosts),
      contentBlockedCount: (webView) => {
        let id: number | undefined;
        try {
          id = backendViewId(webView);
        } catch {
          id = undefined;
        }
        return blockedCount(id);
      },
      contentRuleActions: () => actions(),
    },
  };
}
