/**
 * The `WebViewHandle` shape both sides build: the page's (over the bridge, `./webview.ts`) and
 * `desktop.ts`'s (over the runtime view, `./caps/webview.ts`). Each supplies the operations; the
 * method names and argument objects are the wire's (`webViewCall`'s `method` / `args`).
 *
 * Client-safe: no Deno APIs, nothing runs at import. Internal to denext.
 *
 * @module
 */

import type {
  ClearBrowsingDataKind,
  ClearBrowsingDataResult,
  WebViewCaptureOptions,
  WebViewCdpSession,
  WebViewDownloadAcceptOptions,
  WebViewDownloadAction,
  WebViewHandle,
  WebViewMediaState,
  WebViewPdfOptions,
  WebViewProcessInfo,
  WebViewSecurityInfo,
  WebViewState,
} from "./webview.ts";
import type { ContentRuleAction, WebViewTarget } from "./webview-content-rules.ts";
import { createWebViewMedia, type WebViewMedia } from "./webview-downloads.ts";

/** What a side supplies to build a handle. */
export interface WebViewOps {
  /** Run `method` with `args` (the wire's names); resolves its result. */
  call(method: string, args: Record<string, unknown>): Promise<unknown>;
  /** `capture` as a Blob. */
  capture(opts: WebViewCaptureOptions): Promise<Blob>;
  /** `printToPdf` as raw PDF bytes. */
  printToPdf(opts?: WebViewPdfOptions): Promise<Uint8Array>;
  /** `evaluate`'s JSON value. */
  evaluate(script: string): Promise<unknown>;
  /** Close the view. */
  close(): Promise<void>;
  /** Decide or control download `id` (`controlDownload`; `target`: `save`'s destination). */
  control(
    id: number,
    action: WebViewDownloadAction,
    target?: unknown,
    options?: WebViewDownloadAcceptOptions,
  ): Promise<void>;
  /** Detach download `id` so it survives closing its originating view. */
  detach?(id: number): Promise<void>;
  /** Answer permission request `id` (`respondToPermissionRequest`). */
  respond(id: number, allow: boolean): Promise<void>;
  /** Show a saved download in the file manager. */
  reveal(path: string, savedTo: unknown): Promise<void>;
  /** The side's error for a call refused before it reaches the runtime. */
  fail(code: string, message: string): Error;
  /** A listener threw (it never stops the others). */
  onListenerError(err: unknown): void;
  /** The permission handler's limit (tests shorten it). */
  readonly answerMs?: number;
}

/** A view's listeners by event name, whether it closed, and its downloads and requests. */
export interface WebViewListeners {
  readonly listeners: Map<string, Set<(e: unknown) => void>>;
  closed: boolean;
  /** Its downloads and permission requests (set by {@linkcode webViewHandle}). */
  media?: WebViewMedia;
}

/** Add `fn` for `event` (a no-op on a closed view); returns the unsubscribe. */
function addWebViewListener(
  v: WebViewListeners,
  event: string,
  fn: (e: unknown) => void,
): () => void {
  if (v.closed) return () => {};
  let set = v.listeners.get(event);
  if (!set) v.listeners.set(event, set = new Set());
  set.add(fn);
  return () => void v.listeners.get(event)?.delete(fn);
}

/** Hand `detail` to every listener of `event`; a throwing one goes to `onError`, not the others. */
export function fireWebViewListeners(
  v: WebViewListeners,
  event: string,
  detail: unknown,
  onError: (err: unknown) => void,
): void {
  for (const fn of [...(v.listeners.get(event) ?? [])]) {
    try {
      fn(detail);
    } catch (err) {
      onError(err);
    }
  }
}

/** `o` without its `undefined` values (a wire argument object). */
export function definedOnly(o: object | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined));
}

/** Every `ClearBrowsingDataKind`, in the runtime's order. */
export const CLEAR_BROWSING_DATA_KINDS: readonly ClearBrowsingDataKind[] = [
  "cookies",
  "cache",
  "storage",
  "serviceWorkers",
  "history",
  "passwords",
];

/**
 * A `clearBrowsingData` answer as `ClearBrowsingDataResult`: known kinds only, `reason`
 * kept when it is a string.
 *
 * @param raw The answer.
 * @returns The result.
 */
export function clearBrowsingDataResultOf(raw: unknown): ClearBrowsingDataResult {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const unsupported = Array.isArray(r.unsupported)
    ? [
      ...new Set(
        (r.unsupported as unknown[]).filter((k): k is ClearBrowsingDataKind =>
          (CLEAR_BROWSING_DATA_KINDS as readonly unknown[]).includes(k)
        ),
      ),
    ]
    : [];
  return {
    unsupported,
    ...(typeof r.reason === "string" && r.reason !== "" ? { reason: r.reason } : {}),
  };
}

/** Every `ContentRuleAction`, in the runtime's order. */
const CONTENT_RULE_ACTIONS: readonly ContentRuleAction[] = [
  "block",
  "block-cookies",
  "css-display-none",
  "ignore-previous-rules",
  "make-https",
];

/**
 * A list of content rule actions as `ContentRuleAction[]`: known actions only, once each.
 *
 * @param raw The answer.
 * @returns The actions.
 */
export function contentRuleActionsOf(raw: unknown): ContentRuleAction[] {
  if (!Array.isArray(raw)) return [];
  const known = CONTENT_RULE_ACTIONS as readonly unknown[];
  return [...new Set((raw as unknown[]).filter((a): a is ContentRuleAction => known.includes(a)))];
}

/**
 * The web view id a content rules call names: a handle's `id`, a string as it is, a number as
 * its string (anything else as it is, for the side's checks to refuse).
 *
 * @param target The view's handle or id.
 * @returns Its id.
 */
export function webViewTargetId(target: WebViewTarget): unknown {
  if (typeof target === "object" && target !== null) return (target as { id?: unknown }).id;
  return typeof target === "number" ? String(target) : target;
}

/** A state answer as {@linkcode WebViewState} (the five fields; unknown values defaulted). */
export function webViewStateOf(raw: unknown): WebViewState {
  const s = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const load = s.load;
  return {
    url: typeof s.url === "string" ? s.url : "",
    title: typeof s.title === "string" ? s.title : "",
    load: load === "loading" || load === "interactive" || load === "failed" ? load : "complete",
    canGoBack: s.canGoBack === true,
    canGoForward: s.canGoForward === true,
    zOrder: typeof s.zOrder === "number" && Number.isFinite(s.zOrder) ? s.zOrder : 0,
  };
}

/**
 * The handle of view `id` over `ops`, its listeners in `v`.
 *
 * @param id The view's id.
 * @param v Its listeners.
 * @param openerId A popup's opener id (`undefined` for a view made with `createWebView`).
 * @param ops The side's operations.
 * @returns The handle.
 */
export function webViewHandle(
  id: string,
  v: WebViewListeners,
  openerId: string | undefined,
  ops: WebViewOps,
): WebViewHandle {
  const act = async (method: string, args: Record<string, unknown> = {}): Promise<void> => {
    await ops.call(method, args);
  };
  const media = createWebViewMedia({
    control: ops.control,
    ...(ops.detach ? { detach: ops.detach } : {}),
    respond: ops.respond,
    reveal: ops.reveal,
    fail: ops.fail,
    onListenerError: ops.onListenerError,
    hasListeners: (event) => (v.listeners.get(event)?.size ?? 0) > 0,
    fire: (event, detail) => fireWebViewListeners(v, event, detail, ops.onListenerError),
    ...(ops.answerMs !== undefined ? { answerMs: ops.answerMs } : {}),
  });
  v.media = media;
  return {
    id,
    ...(openerId !== undefined ? { openerId } : {}),
    setBounds: (b) => act("setBounds", { x: b.x, y: b.y, width: b.width, height: b.height }),
    setVisible: (visible) => act("setVisible", { visible }),
    navigate: (url) => act("navigate", { url }),
    loadFile: (fileUrl, readAccessUrl) => act("loadFile", { fileUrl, readAccessUrl }),
    securityInfo: async () => await ops.call("securityInfo", {}) as WebViewSecurityInfo,
    respondToCertificateError: (id, allow) => act("respondToCertificateError", { id, allow }),
    terminate: () => act("terminate"),
    processInfo: async () => await ops.call("processInfo", {}) as WebViewProcessInfo,
    setInspectable: (inspectable) => act("setInspectable", { inspectable }),
    isInspectable: async () => {
      const out = await ops.call("isInspectable", {}) as { inspectable?: unknown } | null;
      return out?.inspectable === true;
    },
    printToPdf: (opts) => ops.printToPdf(opts),
    back: () => act("back"),
    forward: () => act("forward"),
    reload: (opts) =>
      act("reload", opts?.ignoreCache !== undefined ? { ignoreCache: opts.ignoreCache } : {}),
    stop: () => act("stop"),
    focus: () => act("focus"),
    blur: () => act("blur"),
    state: async () => webViewStateOf(await ops.call("state", {})),
    capture: (opts) => ops.capture({ ...opts }),
    evaluate: async <T>(script: string) => await ops.evaluate(script) as T,
    raise: () => act("raise"),
    lower: () => act("lower"),
    setZOrder: (n) => act("setZOrder", { zOrder: n }),
    setZoom: (factor) => act("setZoom", { factor }),
    getZoom: async () => {
      const out = await ops.call("getZoom", {}) as { factor?: unknown } | null;
      return typeof out?.factor === "number" ? out.factor : 1;
    },
    find: (text, opts) => act("find", { text, ...definedOnly(opts) }),
    stopFind: () => act("stopFind"),
    openDevTools: (opts) => act("openDevTools", definedOnly(opts)),
    setMuted: (muted) => act("setMuted", { muted }),
    isMuted: async () => {
      const out = await ops.call("isMuted", {}) as { muted?: unknown } | null;
      return out?.muted === true;
    },
    pauseAllMediaPlayback: () => act("pauseAllMediaPlayback"),
    setMediaPlaybackSuspended: (suspended) => act("setMediaPlaybackSuspended", { suspended }),
    togglePictureInPicture: async () => {
      const out = await ops.call("togglePictureInPicture", {}) as { pip?: unknown } | null;
      return out?.pip === true;
    },
    mediaState: async () => await ops.call("mediaState", {}) as WebViewMediaState,
    enableCdp: async () => await ops.call("enableCdp", {}) as WebViewCdpSession,
    disableCdp: () => act("disableCdp"),
    setSuspended: (suspended) => act("setSuspended", { suspended }),
    isSuspended: async () => {
      const out = await ops.call("isSuspended", {}) as { suspended?: unknown } | null;
      return out?.suspended === true;
    },
    setNowPlaying: (metadata) => act("setNowPlaying", { metadata }),
    print: () => act("print"),
    downloadURL: (url) => act("downloadURL", { url }),
    detachDownload: (downloadId) => media.detach(downloadId),
    setForwardKeys: (keys) =>
      act("setForwardKeys", {
        keys: keys.map((k) => typeof k === "string" ? k : { ...k }),
      }),
    on: (event, fn) => addWebViewListener(v, event, fn as (e: unknown) => void),
    setPermissionRequestHandler: (handler) => media.setPermissionRequestHandler(handler),
    close: () => ops.close(),
  };
}
