/**
 * Content blocking in the app's embedded web views (re-exported from `denext/desktop/window`):
 * rule lists in Safari's content-blocker JSON format (`[{ "trigger": { "url-filter", … },
 * "action": { "type", … } }]`), compiled and installed under an identifier, then applied to one
 * view ({@linkcode setContentRules}) or to every view of a partition
 * ({@linkcode setPartitionContentRules}), with sites the user trusts exempted per view
 * ({@linkcode allowContentRulesSite}).
 *
 * Each call goes to the `window` capability (`contentRulesCompile`, `contentRulesRemove`,
 * `contentRulesSet`, `contentRulesSetPartition`, `contentRulesAllowSites`, `contentBlockedCount`,
 * `contentRuleActions`), which checks the arguments as the runtime does and calls
 * `Deno.desktop.contentRules`. A page applies lists to the views it made only; `desktop.ts` (and an
 * extension, through a window ref) reaches the same calls as `win.compileContentRules(…)` …
 * ({@linkcode DesktopContentRulesApi}).
 *
 * Client-safe: web APIs only, nothing runs at import. Off desktop every call rejects `unavailable`
 * without making a request.
 *
 * @module
 */

import { desktopRpc } from "./bridge-client.ts";
import { contentRuleActionsOf, webViewTargetId } from "./webview-handle.ts";
import type { WebViewHandle } from "./webview.ts";

/** The capability every call goes to. */
const CAP = "window";

/**
 * A content rule action (`"action": { "type": … }` in a rule list): `"block"` (the request is not
 * made), `"block-cookies"` (it is made without cookies, and sets none), `"css-display-none"` (the
 * rule's `selector` is hidden), `"ignore-previous-rules"` (the list's earlier matching rules don't
 * act) and `"make-https"` (an `http:` URL is loaded over `https:`).
 */
export type ContentRuleAction =
  | "block"
  | "block-cookies"
  | "css-display-none"
  | "ignore-previous-rules"
  | "make-https";

/** What {@linkcode compileContentRules} resolves. */
export interface ContentRulesCompileResult {
  /**
   * The actions the list uses that this engine does not enforce (WebView2: `"block-cookies"`):
   * those rules are kept but have no effect here. Empty when every rule acts.
   */
  unenforced: ContentRuleAction[];
}

/**
 * A web view a content rules call applies to: its handle (from `createWebView`, or a popup's on
 * `new-window`) or its id (`WebViewHandle.id`, or the runtime's number).
 */
export type WebViewTarget = WebViewHandle | string | number;

/**
 * The content rules calls on `desktop.ts`'s window refs (`win.compileContentRules(…)`, also an
 * extension's `host.openWindow(…)` ref): the page's functions of the same names, with the same
 * checks, except that `desktop.ts` may apply lists to any web view of the app (the page only to
 * its own), and {@linkcode DesktopContentRulesApi.contentBlockedCount} /
 * {@linkcode DesktopContentRulesApi.contentRuleActions} answer synchronously. Lists are the app's,
 * not the window's: any window's ref reaches the same ones.
 *
 * Every mutating call rejects with a `DesktopCapError`: `unsupported` where
 * `webViewCapabilities().contentBlocking` is `false`, `validation` (a bad identifier, list, view id
 * or host; a refused list carries `data.ruleIndex` when one rule is at fault), `limit`, `closed`,
 * `failed`.
 */
export interface DesktopContentRulesApi {
  /**
   * Compile `json` (a rule list in Safari's content-blocker format, at most 150,000 rules in at
   * most 32 MiB) and install it as `identifier` (1 to 64 letters, digits, `.`, `_`, `:` or `-`,
   * starting with a letter or digit), replacing the list of that name: the views and partitions
   * using it switch to the new one. Resolves once it is applied wherever it is assigned.
   *
   * @param identifier The list's name.
   * @param json The rule list.
   * @returns The actions this engine does not enforce.
   */
  compileContentRules(identifier: string, json: string): Promise<ContentRulesCompileResult>;
  /**
   * Remove the list installed as `identifier` from every view and partition (`validation` when no
   * list has that name).
   *
   * @param identifier The list's name.
   */
  removeContentRules(identifier: string): Promise<void>;
  /**
   * The lists `webView` applies, in order, instead of its partition's (`[]`: none, at most 16);
   * `null`: its partition's again, as a new view does. A popup starts with its opener's.
   *
   * @param webView The view (its handle or id).
   * @param identifiers The installed lists, or `null`.
   */
  setContentRules(webView: WebViewTarget, identifiers: string[] | null): Promise<void>;
  /**
   * The lists the views of `partition` (`"webview:default"` for the default) apply when they have
   * none of their own, now and when created later (`[]`: none, at most 16).
   *
   * @param partition The partition.
   * @param identifiers The installed lists.
   */
  setPartitionContentRules(partition: string, identifiers: string[]): Promise<void>;
  /**
   * The sites the user trusts in `webView`: on a page whose top-level host is one of `hosts` or a
   * subdomain of one, none of the view's lists act (`[]`: none, at most 1024). Hosts are ASCII
   * domains (punycode for an IDN; a leading `*.` or `.` is the same site). From the view's next
   * top-level navigation.
   *
   * @param webView The view (its handle or id).
   * @param hosts One host or a list.
   */
  allowContentRulesSite(webView: WebViewTarget, hosts: string | string[]): Promise<void>;
  /**
   * The requests `webView`'s lists blocked since its last top-level navigation started; `null` for
   * an unknown view and where the engine can't count them
   * (`webViewCapabilities().contentBlockedCount` is `false`: WKWebView, WebKitGTK).
   *
   * @param webView The view (its handle or id).
   * @returns The count, or `null`.
   */
  contentBlockedCount(webView: WebViewTarget): number | null;
  /**
   * The rule actions this engine enforces (empty: none, or no content blocking).
   *
   * @returns The actions.
   */
  contentRuleActions(): ContentRuleAction[];
}

/**
 * Compile a rule list (Safari's content-blocker JSON) and install it as `identifier`, replacing
 * the list of that name: the views and partitions using it switch to the new one. Every engine
 * checks a list the same way first: `load-context`, `if-frame-url`, `request-method`, `notify`,
 * `redirect` and unknown fields are refused, never ignored. A page sends the list over the bridge
 * (at most 4 MiB, else `too_large`): compile a larger list from `desktop.ts`
 * (`win.compileContentRules`).
 *
 * @example
 * ```ts
 * import {
 *   allowContentRulesSite,
 *   compileContentRules,
 *   createWebView,
 *   setContentRules,
 *   webViewCapabilities,
 * } from "denext/desktop/window";
 *
 * if ((await webViewCapabilities()).contentBlocking) {
 *   const rules = [
 *     { trigger: { "url-filter": "ads\\.example\\.com" }, action: { type: "block" } },
 *   ];
 *   const { unenforced } = await compileContentRules("ads", JSON.stringify(rules));
 *   if (unenforced.length > 0) console.warn("not enforced here:", unenforced);
 *   const bounds = { x: 0, y: 0, width: 800, height: 600 };
 *   const view = await createWebView({ url: "https://news.example", bounds });
 *   await setContentRules(view, ["ads"]);
 *   await allowContentRulesSite(view, "example.org");
 * }
 * ```
 *
 * @param identifier The list's name: 1 to 64 letters, digits, `.`, `_`, `:` or `-`, starting with
 *   a letter or digit.
 * @param json The rule list (at most 150,000 rules).
 * @returns The actions this engine does not enforce. Rejects `unsupported` where
 *   `webViewCapabilities().contentBlocking` is `false`, `validation` for a refused list (with
 *   `data.ruleIndex` when one rule is at fault) or a bad identifier, `limit` past 64 installed
 *   lists, `failed` (the previous list of that name stays); off desktop `unavailable`.
 */
export async function compileContentRules(
  identifier: string,
  json: string,
): Promise<ContentRulesCompileResult> {
  const raw = await desktopRpc<{ unenforced?: unknown } | null>(CAP, "contentRulesCompile", {
    identifier,
    json,
  });
  return { unenforced: contentRuleActionsOf(raw?.unenforced) };
}

/**
 * Remove the list installed as `identifier` from every view and partition.
 *
 * @param identifier The list's name.
 * @returns Resolves once removed. Rejects `validation` when no list has that name, `unsupported`
 *   where `webViewCapabilities().contentBlocking` is `false`, `failed`; off desktop `unavailable`.
 */
export async function removeContentRules(identifier: string): Promise<void> {
  await desktopRpc(CAP, "contentRulesRemove", { identifier });
}

/**
 * The lists a web view this page made applies, in order, instead of its partition's (`[]`: none);
 * `null`: its partition's again, as a new view does. A popup starts with its opener's. The view's
 * next requests and documents see the change; a page already loaded keeps what it has until it
 * reloads.
 *
 * @param webView The view (its handle or id).
 * @param identifiers Installed lists (at most 16, none twice), or `null`.
 * @returns Resolves once applied. Rejects `validation` (a list not installed, one listed twice,
 *   more than 16), `closed` (not a view this page made, or closed), `unsupported`; off desktop
 *   `unavailable`.
 */
export async function setContentRules(
  webView: WebViewTarget,
  identifiers: string[] | null,
): Promise<void> {
  await desktopRpc(CAP, "contentRulesSet", {
    id: webViewTargetId(webView),
    identifiers: identifiers === null ? null : [...identifiers],
  });
}

/**
 * The lists the views of `partition` apply when they have none of their own, now and when created
 * later (`[]`: none).
 *
 * @param partition The partition (`CreateWebViewOptions.partition`; `"webview:default"` for the
 *   default).
 * @param identifiers Installed lists (at most 16, none twice).
 * @returns Resolves once applied. Rejects `validation`, `unsupported`; off desktop `unavailable`.
 */
export async function setPartitionContentRules(
  partition: string,
  identifiers: string[],
): Promise<void> {
  await desktopRpc(CAP, "contentRulesSetPartition", { partition, identifiers: [...identifiers] });
}

/**
 * The sites the user trusts in a web view this page made: on a page whose top-level host is one of
 * `hosts` or a subdomain of one, none of the view's lists act. Replaces the view's earlier list
 * (`[]`: none). From the view's next top-level navigation.
 *
 * @param webView The view (its handle or id).
 * @param hosts One host or a list (at most 1024): ASCII domains, punycode for an IDN; a leading
 *   `*.` or `.` is the same site.
 * @returns Resolves once applied. Rejects `validation` (a host that is not a domain), `closed`,
 *   `unsupported`; off desktop `unavailable`.
 */
export async function allowContentRulesSite(
  webView: WebViewTarget,
  hosts: string | string[],
): Promise<void> {
  await desktopRpc(CAP, "contentRulesAllowSites", {
    id: webViewTargetId(webView),
    hosts: typeof hosts === "string" ? [hosts] : [...hosts],
  });
}

/**
 * The requests a web view's lists blocked since its last top-level navigation started (a shield
 * badge's number).
 *
 * @param webView The view (its handle or id).
 * @returns The count; `null` for a view this page did not make or that closed, and where the
 *   engine can't count (`webViewCapabilities().contentBlockedCount` is `false`). Off desktop it
 *   rejects `unavailable`.
 */
export async function contentBlockedCount(webView: WebViewTarget): Promise<number | null> {
  const raw = await desktopRpc<unknown>(CAP, "contentBlockedCount", {
    id: webViewTargetId(webView),
  });
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

/**
 * The rule actions this engine enforces (empty where content blocking is unsupported).
 *
 * @returns The actions. Off desktop it rejects `unavailable`.
 */
export async function contentRuleActions(): Promise<ContentRuleAction[]> {
  return contentRuleActionsOf(await desktopRpc<unknown>(CAP, "contentRuleActions", {}));
}
