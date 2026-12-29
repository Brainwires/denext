/**
 * The Deno Desktop capability bridge, runtime side: one gated RPC endpoint and one gated event
 * stream that let the page call capabilities running in the desktop app's Deno process. This is
 * the SINGLE seam where an untrusted page reaches OS power, so every check fails closed.
 *
 * Wire contract (matches `denext/desktop/client`'s {@link ./bridge-client.ts}):
 * - `POST /_denext/desktop/rpc` with `{ cap, method, args }` answers `{ ok: true, data }` or
 *   `{ ok: false, error: { code, message, data? } }` (the client reads the envelope at any status).
 * - `GET /_denext/desktop/events` is an SSE stream ({@link ./bridge-events.ts}).
 *
 * The gate, in order, for RPC: POST only; the per-launch token (constant-time); where the request
 * came from; and `content-type: application/json`. A CORS preflight is refused with no
 * `Access-Control-Allow-Origin`. "Where from" depends on the desktop world ({@link
 * ./transport.ts}):
 * - **memory** (the denext-pinned runtime, a stable custom origin): the request came over the
 *   in-process memory transport, and its `Origin`, when present, equals the app origin exactly. A
 *   request without `Origin` is accepted only because it came over the memory transport.
 * - **loopback** (the stock runtime): a loopback `Host` header ({@link isLoopbackHost}, the
 *   DNS-rebinding defence — a browser puts the URL's DNS NAME in `Host`, so a rebinding domain
 *   resolving to 127.0.0.1 carries a non-loopback `Host`) and an `Origin` exactly equal to
 *   `http://<Host>` (so the origin is derived from the validated Host, NOT from the
 *   attacker-controlled request URL).
 * For events (a same-origin GET, which browsers send with no `Origin`): the token, and the same
 * where-from check with an `Origin` that is absent OR matches.
 *
 * THREAT MODEL: the token defends against BROWSER cross-origin/subframe/rebinding access. It does
 * NOT defend against another process of the SAME USER, which can read the served HTML (and so the
 * token) over loopback — that is the same trust boundary as an Electron preload, and is expected.
 *
 * `unavailable` is answered ONLY when the capability or method is not enabled — that is the page's
 * signal to fall back to its web path — never for a real failure. Error messages carry a code and a
 * safe string only; handler internals (paths, env, stack) never cross to the page in production.
 *
 * This module is RUNTIME-ONLY (imported by the desktop entry via `runDesktop`, never a client
 * bundle). A non-desktop server (`denext start`) never mounts it, so `/_denext/desktop/*` 404s
 * there; in `desktop dev --lan` the page is served without a token, so every RPC is refused.
 *
 * @module
 */

import { timingSafeEqual } from "./auth-session-runtime.ts";
import { isLoopbackHost } from "@denext/runtime/loopback";
import { type DesktopEventAppendOptions, DesktopEventLog } from "./bridge-events.ts";
import {
  DESKTOP_FRAME_HEADER,
  type DesktopServeInfo,
  type DesktopTrust,
  LOOPBACK_TRUST,
  memoryGate,
  runtimeMarksFrames,
} from "./transport.ts";
import {
  type DesktopCaller,
  type DesktopCallerFrame,
  type DesktopCapability,
  type DesktopCapCtx,
  DesktopCapError,
  type DesktopEmitOptions,
  type DesktopExtensionHost,
  type DesktopMainThreadFn,
  type DesktopPickedPathOptions,
  type DesktopSecureStore,
  validateStandard,
} from "./extension.ts";
import type { PickedPaths } from "./picked-paths.ts";
import type { WindowLifecycleHost } from "./window-lifecycle.ts";
import type { DesktopWindowMenuItemHandler } from "./window-menu.ts";
import type { DesktopAppMenusApi } from "./app-menus.ts";
import type {
  DesktopOpenWindowOptions,
  DesktopSecondInstanceEvent,
  DesktopWindowRef,
} from "./app-windows.ts";
import { desktopConfirm } from "./message-box.ts";
import type { DesktopWillNavigateHandler } from "./will-navigate.ts";
import type { DesktopNotificationClickListener } from "./notification-clicks.ts";
import type { DesktopSetWebAuthnProvider } from "./webauthn-provider.ts";
import type { DesktopAutofillRefusedEvent, DesktopSetAutofillHandler } from "./autofill.ts";
import type {
  DesktopFedcmCancelEvent,
  DesktopFedcmRefusedEvent,
  DesktopSetFedcmHandler,
} from "./fedcm.ts";
import { authenticator, type DesktopAuthenticator } from "./authenticator.ts";
import type { DesktopOpenUrlHandler } from "./launch-events.ts";
import { desktopBackendNotifier, type DesktopNotify } from "./notify.ts";
import { readCapped, TIMED_OUT as BODY_TIMED_OUT } from "@denext/runtime/read-capped";

/** The RPC endpoint path (kept in sync with {@link ./bridge-client.ts}). */
const RPC_PATH = "/_denext/desktop/rpc";
/** The event-stream path. */
const EVENTS_PATH = "/_denext/desktop/events";
/** The header carrying the per-launch token. */
const TOKEN_HEADER = "x-denext-desktop-token";
/** The header naming the calling window (its per-window token; absent: the main window). */
const WINDOW_HEADER = "x-denext-desktop-window";
/** The header naming the calling document (a random id per page load). */
const PAGE_HEADER = "x-denext-desktop-page";
/** The header the calling page reports its frame in (`main` / `sub`; unverified). */
const FRAME_HEADER = "x-denext-desktop-frame";
/** How many retired page ids are remembered per window (late requests from a page gone). */
const RETIRED_PAGES = 16;
/** The largest RPC body accepted, in bytes (matches the client's cap). */
const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
/** The default per-method handler timeout, in ms. */
const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;

/** Options for {@linkcode createDesktopBridge}. */
export interface DesktopBridgeOptions {
  /** The OS app-support directory handed to handlers as {@link DesktopCapCtx.appSupportDir}. */
  readonly appSupportDir?: string;
  /**
   * A getter for an app window (Deno's `BrowserWindow`) by window id, for window/menu/tray
   * capabilities ({@linkcode DesktopCapCtx.window} is the calling window's).
   */
  readonly getWindow?: (windowId: string) => unknown;
  /**
   * The runtime window of an OPEN app window by id, or `undefined` (no fallback to the main
   * window): the window a host's `confirm({ window })` box is owned by and modal to. Without it
   * every box is app-modal.
   */
  readonly getOpenWindow?: (windowId: string) => unknown;
  /**
   * The window a per-window token names, or `undefined` for none (the request is refused: a
   * closed window's page). Without it every request is the main window's.
   */
  readonly resolveWindow?: (windowToken: string) => string | undefined;
  /**
   * When returning `true`, every bridge request MUST carry a valid per-window token header;
   * missing or empty headers fail closed with 403 instead of falling back to `"main"`.
   */
  readonly requireWindowToken?: () => boolean;
  /**
   * Whether `window` may call capability `cap` (a window opened with a capability subset). A
   * refused call answers `unavailable`, the page's web fallback. Default: every window, every cap.
   */
  readonly allowed?: (window: string, cap: string) => boolean;
  /** How many windows are open (default 1): with more than one, page loads are told per window. */
  readonly windowCount?: () => number;
  /** When true (dev), an unexpected handler error includes its message; production stays generic. */
  readonly dev?: boolean;
  /** The retained-event buffer size for replay (see {@link DesktopEventLog}). */
  readonly eventBuffer?: number;
  /**
   * The desktop world the gates enforce ({@link resolveDesktopTrust}); default `loopback` (the
   * stock runtime's rules).
   */
  readonly trust?: DesktopTrust;
  /**
   * The launch's picked-path set (dialogs, drops, opened files): what
   * {@link DesktopCapCtx.pickedPath} resolves a handle against. Without it every handle is refused.
   */
  readonly pickedPaths?: PickedPaths;
  /**
   * The window lifecycle the hosts subscribe to ({@link DesktopExtensionHost.onWindowOpened},
   * `onWindowClosed`, `onAppQuit`, `onBeforeQuit`, `windows`). Without it (no window: a sidecar's
   * child, a test) a subscription is kept by nobody and `windows()` is empty.
   */
  readonly lifecycle?: WindowLifecycleHost;
  /**
   * Each capability's own secure store, by capability name (what {@link DesktopCapCtx.secureStore}
   * and {@link DesktopExtensionHost.secureStore} are). Without it (the `secureStore` capability is
   * off) every call rejects `not_enabled`.
   */
  readonly secureStore?: (name: string) => DesktopSecureStore;
  /**
   * Open a window as `desktop.ts`'s `windows.open` does: what {@link DesktopExtensionHost.openWindow}
   * delegates to. Without it (no desktop runtime, a test) `openWindow` throws `unsupported`.
   */
  readonly openWindow?: (options: DesktopOpenWindowOptions) => DesktopWindowRef;
  /**
   * Subscribe to the app's own Window-menu items (`desktop.menu.window.items`): what
   * {@link DesktopExtensionHost.onWindowMenuItem} delegates to. Without it (no window menu, a test)
   * a subscription is kept by nobody.
   */
  readonly onWindowMenuItem?: (fn: DesktopWindowMenuItemHandler) => () => void;
  /**
   * The app's own top-level menus and the windows' Window-menu items: what the host's `setMenu`,
   * `setMenuItemState`, `setWindowMenuAppItems` and `onAppMenuItem` delegate to. Without it (no
   * desktop runtime, a test) the calls throw `unsupported` and a subscription is kept by nobody.
   */
  readonly appMenus?: DesktopAppMenusApi;
  /**
   * Subscribe to every window's top-level navigations: what
   * {@link DesktopExtensionHost.onWillNavigate} delegates to. Without it (no desktop runtime, a
   * test) a subscription is kept by nobody.
   */
  readonly onWillNavigate?: (fn: DesktopWillNavigateHandler) => () => void;
  /**
   * Whether the runtime marks each request with its frame ({@linkcode runtimeMarksFrames}, the
   * default): only then is {@link DesktopCaller.frame} `verified`.
   */
  readonly marksFrames?: boolean;
  /**
   * Subscribe to the app's second launches (`desktop.app.singleInstance`): what
   * {@link DesktopExtensionHost.onSecondInstance} delegates to. Without it (no desktop runtime, a
   * test) a subscription is kept by nobody.
   */
  readonly onSecondInstance?: (
    fn: (event: DesktopSecondInstanceEvent) => void | Promise<void>,
  ) => () => void;
  /**
   * Subscribe to the clicks on the app's notifications: what
   * {@link DesktopExtensionHost.onNotificationClick} delegates to. Without it (no desktop runtime,
   * a test) a subscription is kept by nobody.
   */
  readonly onNotificationClick?: (fn: DesktopNotificationClickListener) => () => void;
  /**
   * The app's one WebAuthn provider slot: what {@link DesktopExtensionHost.setWebAuthnProvider}
   * delegates to. Without it (no desktop runtime, a test) the call installs nothing and returns
   * `false`.
   */
  readonly setWebAuthnProvider?: DesktopSetWebAuthnProvider;
  /**
   * The app's one autofill slot: what {@link DesktopExtensionHost.setAutofillHandler} delegates
   * to. Without it (no desktop runtime, a test) the call installs nothing and returns `false`.
   */
  readonly setAutofillHandler?: DesktopSetAutofillHandler;
  /**
   * Subscribe to the runtime's refused autofill answers: what
   * {@link DesktopExtensionHost.onAutofillRefused} delegates to. Without it a subscription is kept
   * by nobody.
   */
  readonly onAutofillRefused?: (fn: (event: DesktopAutofillRefusedEvent) => void) => () => void;
  /**
   * The app's one FedCM slot: what {@link DesktopExtensionHost.setFedcmHandler} delegates to.
   * Without it (no desktop runtime, a test) the call installs nothing and returns `false`.
   */
  readonly setFedcmHandler?: DesktopSetFedcmHandler;
  /** What {@link DesktopExtensionHost.onFedcmRefused} delegates to (without it: kept by nobody). */
  readonly onFedcmRefused?: (fn: (event: DesktopFedcmRefusedEvent) => void) => () => void;
  /** What {@link DesktopExtensionHost.onFedcmCancel} delegates to (without it: kept by nobody). */
  readonly onFedcmCancel?: (fn: (event: DesktopFedcmCancelEvent) => void) => () => void;
  /**
   * The platform authenticator {@link DesktopExtensionHost.authenticator} is (default: the one
   * `denext/desktop` exports).
   */
  readonly authenticator?: DesktopAuthenticator;
  /**
   * Subscribe to a web browser's `http` / `https` links (`desktop.app.webBrowser`): what
   * {@link DesktopExtensionHost.onOpenUrl} delegates to. Without it (no desktop runtime, a test) a
   * subscription is kept by nobody.
   */
  readonly onOpenUrl?: (fn: DesktopOpenUrlHandler) => () => void;
}

/**
 * The store a capability gets while the `secureStore` capability is off: every call rejects with a
 * {@linkcode DesktopCapError} that says how to enable it.
 */
const DISABLED_SECURE_STORE: DesktopSecureStore = (() => {
  const refuse = () =>
    Promise.reject(
      new DesktopCapError(
        "not_enabled",
        "the secure store is not enabled: add the secureStore capability " +
          "(`denext desktop add secure-store`, desktop.capabilities.secureStore)",
      ),
    );
  return { get: refuse, set: refuse, delete: refuse };
})();

/** A lifecycle with no windows: subscriptions go nowhere (their unsubscribe is a no-op). */
const NO_LIFECYCLE: WindowLifecycleHost = {
  onWindowOpened: () => () => {},
  onWindowClosed: () => () => {},
  onAppQuit: () => () => {},
  onBeforeQuit: () => () => {},
  windows: () => [],
  requestQuit: () => Promise.resolve(false),
  whileGuardAsks: (box) => box,
};

/** The runtime bridge: a request handler for its two paths, and an event emitter. */
export interface DesktopBridge {
  /**
   * Handle a request when it targets the bridge, else return `null` so the caller falls through.
   * Must run BEFORE any reverse proxy so the endpoints are always served locally.
   */
  handle(
    request: Request,
    url: URL,
    token: string,
    info?: DesktopServeInfo,
  ): Promise<Response | null>;
  /**
   * Push an event to the pages' streams (its `cap` need not be a registered capability's): every
   * window's, or only `target`'s. `options.retain: false` sends a one-shot action to the live
   * pages only (see {@linkcode DesktopEventLog.append}).
   */
  emit(
    cap: string,
    event: string,
    data: unknown,
    target?: string,
    options?: DesktopEventAppendOptions,
  ): void;
  /**
   * A window started a new top-level page load: run the capabilities'
   * {@link DesktopCapability.onPageLoad} so state the previous page owned is released (every
   * capability's for the main window, the {@link DesktopCapability.perWindow} ones' for another).
   * Never throws.
   */
  pageLoaded(windowId?: string): Promise<void>;
  /**
   * The server saw a top-level navigation it cannot attribute to a window: with one window open,
   * that window's page load ({@link pageLoaded}); with several, nothing — each page's first request
   * then says which window reloaded.
   */
  navigationStarted(): Promise<void>;
  /**
   * Post an OS notification from the backend through the `notifications` capability (what
   * `DesktopRuntime.notify` and an extension's `host.notify` are): `not_enabled` while it is off.
   */
  readonly notify: DesktopNotify;
  /** The event log (tests). */
  readonly events: DesktopEventLog;
}

/** Success envelope. */
function ok(data: unknown): Response {
  return Response.json({ ok: true, data: data ?? null });
}

/** Failure envelope (`code` + safe `message`, optional `data`) at `status`. */
function fail(status: number, code: string, message: string, data?: unknown): Response {
  const error: { code: string; message: string; data?: unknown } = { code, message };
  if (data !== undefined) error.data = data;
  return Response.json({ ok: false, error }, { status });
}

/** A refused CORS preflight: 403 with NO allow-origin, so the browser blocks the real request. */
function refusePreflight(): Response {
  return new Response(null, { status: 403 });
}

/** The sentinel a raced handler rejects with when its deadline elapses. */
const TIMED_OUT = Symbol("desktop-bridge-timeout");

/** A promise that rejects with {@linkcode TIMED_OUT} when `signal` aborts (the handler deadline). */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) reject(TIMED_OUT);
    else signal.addEventListener("abort", () => reject(TIMED_OUT), { once: true });
  });
}

/**
 * Where an RPC came from, per desktop world: `null` to proceed, else the 403. In the memory world
 * the memory transport plus an absent-or-exact `Origin`; in the loopback world a loopback `Host`
 * and an `Origin` exactly equal to `http://<Host>` — compared to the validated (loopback) Host, NOT
 * the attacker-controlled request URL (DNS-rebinding defence).
 */
function rpcPlace(request: Request, trust: DesktopTrust, info?: DesktopServeInfo): Response | null {
  if (trust.kind === "refuse") return fail(403, "forbidden", "desktop runtime not trusted");
  if (trust.kind === "memory") {
    const why = memoryGate(trust, request, info);
    if (why === null) return null;
    return fail(403, "forbidden", `bad ${why}`);
  }
  // `request.url`'s host IS the Host header under Deno.serve, so a rebinding domain carries a
  // non-loopback host here; refuse it, and compare Origin to this (loopback) origin, not raw Host.
  const self = new URL(request.url);
  if (!isLoopbackHost(self.hostname)) return fail(403, "forbidden", "bad host");
  const origin = request.headers.get("origin");
  if (origin === null || origin !== self.origin) return fail(403, "forbidden", "bad origin");
  return null;
}

/**
 * The RPC gate (method, token, where-from, JSON content type), failing closed in order. Returns an
 * error {@link Response}, or `null` to proceed.
 */
function gateRpc(
  request: Request,
  token: string,
  trust: DesktopTrust,
  info?: DesktopServeInfo,
): Response | null {
  if (request.method === "OPTIONS") return refusePreflight();
  if (request.method !== "POST") return fail(405, "forbidden", "method not allowed");
  const presented = request.headers.get(TOKEN_HEADER) ?? "";
  if (!timingSafeEqual(presented, token)) return fail(403, "forbidden", "bad token");
  const place = rpcPlace(request, trust, info);
  if (place) return place;
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return fail(415, "forbidden", "content-type must be application/json");
  }
  return null;
}

/** Whether an event-stream request came from an allowed place (an `Origin` is optional). */
function eventsPlaceOk(request: Request, trust: DesktopTrust, info?: DesktopServeInfo): boolean {
  if (trust.kind === "refuse") return false;
  if (trust.kind === "memory") return memoryGate(trust, request, info) === null;
  const self = new URL(request.url);
  if (!isLoopbackHost(self.hostname)) return false;
  const origin = request.headers.get("origin");
  return origin === null || origin === self.origin;
}

/** The events gate (a same-origin GET: no `Origin`): method, token, where-from. */
function gateEvents(
  request: Request,
  token: string,
  trust: DesktopTrust,
  info?: DesktopServeInfo,
): Response | null {
  if (request.method === "OPTIONS") return refusePreflight();
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const presented = request.headers.get(TOKEN_HEADER) ?? "";
  if (!timingSafeEqual(presented, token)) return new Response(null, { status: 403 });
  if (!eventsPlaceOk(request, trust, info)) return new Response(null, { status: 403 });
  return null;
}

/** A `main` / `sub` frame header's kind, else `undefined`. */
function frameKind(value: string | null): "main" | "sub" | undefined {
  const v = value?.trim().toLowerCase();
  return v === "main" || v === "sub" ? v : undefined;
}

/**
 * Who sent an RPC that passed the gate ({@link DesktopCaller}): the window's origin (the app
 * origin in the memory world, the validated loopback origin otherwise), the frame (the runtime's
 * mark when it marks frames and the call came over the memory connection, else the page's own
 * report, unverified) and the window.
 */
function callerOf(
  request: Request,
  trust: DesktopTrust,
  windowId: string,
  marksFrames: boolean,
): DesktopCaller {
  const origin = trust.kind === "memory" ? trust.origin : new URL(request.url).origin;
  // Only the in-memory connection carries the runtime's mark: over loopback the page sets its own
  // headers, so a frame header there is never trusted.
  const marked = marksFrames && trust.kind === "memory"
    ? frameKind(request.headers.get(DESKTOP_FRAME_HEADER))
    : undefined;
  const reported = frameKind(request.headers.get(FRAME_HEADER));
  const frame: DesktopCallerFrame = {
    kind: marked ?? reported ?? "unknown",
    origin: request.headers.get("origin") ?? origin,
    verified: marked !== undefined,
  };
  return Object.freeze({ origin, frame: Object.freeze(frame), window: windowId });
}

/** The refusal for a body {@link readCapped} did not return: over the cap (413) or too slow (408). */
function unreadBody(raw: null | typeof BODY_TIMED_OUT): Response {
  return raw === BODY_TIMED_OUT
    ? fail(408, "timeout", "the request body did not arrive in time")
    : fail(413, "too_large", `the request is over ${MAX_RPC_BODY_BYTES} bytes`);
}

/** Read the RPC body: enforce the size cap, parse JSON, check the `{ cap, method, args }` shape. */
async function readRpcCall(
  request: Request,
): Promise<{ cap: string; method: string; args: unknown } | Response> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_RPC_BODY_BYTES) {
    return fail(413, "too_large", `the request is over ${MAX_RPC_BODY_BYTES} bytes`);
  }
  const raw = await readCapped(request, MAX_RPC_BODY_BYTES);
  if (typeof raw !== "string") return unreadBody(raw);
  let body: { cap?: unknown; method?: unknown; args?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, "validation", "body must be JSON");
  }
  const { cap, method, args } = body ?? {};
  if (typeof cap !== "string" || typeof method !== "string") {
    return fail(400, "validation", "body must be { cap, method, args }");
  }
  return { cap, method, args };
}

/** One capability method (for the helper signatures below). */
type CapMethod = DesktopCapability["methods"][string];

/** Validate a call's args against the method's input schema (a mismatch → 400 validation). */
async function checkInput(
  method: CapMethod,
  args: unknown,
): Promise<{ input: unknown } | Response> {
  if (!method.input) return { input: args ?? undefined };
  const checked = await validateStandard(method.input, args ?? undefined);
  if (!checked.ok) return fail(400, "validation", checked.messages.join("; ") || "invalid input");
  return { input: checked.value };
}

/** Strip a handler result to the method's output schema (a mismatch is an internal error). */
async function checkOutput(
  method: CapMethod,
  result: unknown,
): Promise<{ value: unknown } | Response> {
  if (!method.output) return { value: result };
  const stripped = await validateStandard(method.output, result);
  if (!stripped.ok) return fail(500, "internal", "the capability returned an unexpected shape");
  return { value: stripped.value };
}

/**
 * Run the handler under its deadline, mapping a timeout / {@link DesktopCapError} / unexpected throw
 * to an error envelope. `makeCtx` builds the context from the deadline's abort signal. The handler
 * is raced against the deadline so a non-cooperative handler still can't wedge the request.
 */
async function runHandlerWithDeadline(
  method: CapMethod,
  makeCtx: (signal: AbortSignal) => DesktopCapCtx,
  input: unknown,
  dev: boolean,
  label: string,
): Promise<{ result: unknown } | Response> {
  const timeoutMs = method.timeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const abort = new AbortController();
  const timer = timeoutMs === false ? undefined : setTimeout(() => abort.abort(), timeoutMs);
  try {
    const run = Promise.resolve().then(() => method.handler(input, makeCtx(abort.signal)));
    if (timeoutMs === false) return { result: await run };
    run.catch(() => {}); // if the deadline wins, swallow a later handler rejection
    return { result: await Promise.race([run, rejectOnAbort(abort.signal)]) };
  } catch (err) {
    if (err === TIMED_OUT || abort.signal.aborted) {
      return fail(408, "timeout", "the capability timed out");
    }
    if (err instanceof DesktopCapError) return fail(err.status, err.code, err.message, err.data);
    // The page gets no detail outside dev (it could carry a path); the app's own log does, so a
    // packaged app's unexpected failure can still be diagnosed.
    console.error(`denext: desktop ${label} failed:`, err);
    return fail(
      500,
      "internal",
      dev && err instanceof Error ? err.message : "the capability failed",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The slice of the pinned runtime's `Deno.desktop` that {@link runOnDesktopMainThread} uses. */
interface MainThreadApi {
  runOnMainThread?(fn: DesktopMainThreadFn, context?: Deno.PointerValue): Promise<bigint>;
}

/**
 * {@linkcode DesktopCapCtx.runOnMainThread}: `Deno.desktop.runOnMainThread` (denext's pinned
 * runtime, 2.9.7-denext.6 and later), or an `unsupported` {@linkcode DesktopCapError} on a runtime
 * without it (the stock one, or a plain `deno run`). Exported for tests.
 *
 * @param fn The native function to call on the UI thread.
 * @param context The pointer passed to `fn` (the runtime's default `null` when omitted).
 * @returns `fn`'s return value as an unsigned `bigint`.
 */
export function runOnDesktopMainThread(
  fn: DesktopMainThreadFn,
  context?: Deno.PointerValue,
): Promise<bigint> {
  const api = (Deno as unknown as { desktop?: MainThreadApi }).desktop;
  if (typeof api?.runOnMainThread !== "function") {
    return Promise.reject(
      new DesktopCapError(
        "unsupported",
        "ctx.runOnMainThread needs a Deno Desktop runtime with Deno.desktop.runOnMainThread (denext's pinned runtime has it)",
        { status: 501 },
      ),
    );
  }
  return context === undefined ? api.runOnMainThread(fn) : api.runOnMainThread(fn, context);
}

/** The host's custom-menu calls over `api`, or `unsupported` ones without it. */
function hostAppMenus(api: DesktopAppMenusApi | undefined): DesktopAppMenusApi {
  if (api) return api;
  const none = (): never => {
    throw new DesktopCapError("unsupported", "the app's menus need the desktop runtime's windows", {
      status: 501,
    });
  };
  return {
    setMenu: none,
    setMenuItemState: none,
    setWindowMenuAppItems: none,
    onAppMenuItem: () => () => {},
    setDockMenu: none,
    onDockMenuItem: () => () => {},
    getApplicationMenu: () => null,
    getDockMenu: () => null,
  };
}

/**
 * Create a desktop bridge over the enabled capabilities. Rejects duplicate capability names (an
 * extension colliding with a built-in) at construction.
 *
 * @param capabilities The enabled capabilities (the compiled allowlist).
 * @param options Bridge options.
 * @returns The {@linkcode DesktopBridge}.
 */
export function createDesktopBridge(
  capabilities: readonly DesktopCapability[],
  options: DesktopBridgeOptions = {},
): DesktopBridge {
  const registry = new Map<string, DesktopCapability>();
  for (const cap of capabilities) {
    if (registry.has(cap.name)) {
      throw new Error(`desktop bridge: duplicate capability name "${cap.name}"`);
    }
    registry.set(cap.name, cap);
  }
  const events = new DesktopEventLog(options.eventBuffer);
  const dev = options.dev ?? false;
  const trust = options.trust ?? LOOPBACK_TRUST;
  const marksFrames = options.marksFrames ?? runtimeMarksFrames();

  const runPageLoadHooks = async (windowId: string) => {
    for (const cap of registry.values()) {
      if (!cap.onPageLoad || (windowId !== "main" && cap.perWindow !== true)) continue;
      try {
        await cap.onPageLoad(windowId);
      } catch (err) {
        console.error(`desktop: ${cap.name}.onPageLoad failed`, dev ? err : "");
      }
    }
  };

  const pages = createPageTracker(runPageLoadHooks);

  /** `cap`'s own emit: only its declared events, to every window or `options.window`'s. */
  const capEmit = (cap: DesktopCapability) =>
  (
    event: string,
    data: unknown,
    emitOptions?: DesktopEmitOptions,
  ) => {
    if (cap.events?.includes(event) !== true) {
      throw new Error(`desktop cap "${cap.name}" emitted undeclared event "${event}"`);
    }
    events.append(cap.name, event, data, emitOptions?.window, retainOf(emitOptions));
  };
  /** A handle the user picked in this launch, to its absolute path; anything else is refused. */
  const pickedPath = (handle: unknown, pathOptions?: DesktopPickedPathOptions): string => {
    if (!options.pickedPaths) {
      throw new DesktopCapError("forbidden", "unknown or expired picked handle", { status: 403 });
    }
    return options.pickedPaths.path(handle, pathOptions?.write === true);
  };
  const os = Deno.build.os as "darwin" | "windows" | "linux";
  /** `cap`'s own secure store (one per capability name, made on first use). */
  const secureStores = new Map<string, DesktopSecureStore>();
  const secureStoreOf = (cap: DesktopCapability): DesktopSecureStore => {
    if (!options.secureStore) return DISABLED_SECURE_STORE;
    let store = secureStores.get(cap.name);
    if (!store) {
      store = options.secureStore(cap.name);
      secureStores.set(cap.name, store);
    }
    return store;
  };

  /** The context a handler runs with; `signal` is the deadline's abort signal. */
  const makeCtx = (
    cap: DesktopCapability,
    signal: AbortSignal,
    windowId: string,
    caller: DesktopCaller,
  ): DesktopCapCtx => ({
    emit: capEmit(cap),
    pickedPath,
    appSupportDir: options.appSupportDir ?? "",
    os,
    window: options.getWindow?.(windowId),
    windowId,
    caller,
    signal,
    runOnMainThread: runOnDesktopMainThread,
    secureStore: secureStoreOf(cap),
  });

  // The backend's notifications go through the enabled `notifications` capability, if any.
  const notify = desktopBackendNotifier(registry.values());
  // Each capability's process-level host, handed once to its `setup` before any page can call.
  const lifecycle = options.lifecycle ?? NO_LIFECYCLE;
  setUpCapabilities(registry.values(), (cap) => ({
    emit: capEmit(cap),
    pickedPath,
    appSupportDir: options.appSupportDir ?? "",
    os,
    onWindowOpened: (fn) => lifecycle.onWindowOpened(fn),
    onWindowClosed: (fn) => lifecycle.onWindowClosed(fn),
    onAppQuit: (fn) => lifecycle.onAppQuit(fn),
    // The owner is the capability: its own `quit()` skips its own guards.
    onBeforeQuit: (fn) => lifecycle.onBeforeQuit(fn, cap.name),
    quit: () => lifecycle.requestQuit(cap.name),
    onWindowMenuItem: (fn) => options.onWindowMenuItem?.(fn) ?? (() => {}),
    ...hostAppMenus(options.appMenus),
    onSecondInstance: (fn) => options.onSecondInstance?.(fn) ?? (() => {}),
    onNotificationClick: (fn) => options.onNotificationClick?.(fn) ?? (() => {}),
    onOpenUrl: (fn) => options.onOpenUrl?.(fn) ?? (() => {}),
    notify,
    onWillNavigate: (fn) => options.onWillNavigate?.(fn) ?? (() => {}),
    setWebAuthnProvider: (handler, providerOptions) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the WebAuthn provider must be a function or null");
      }
      return options.setWebAuthnProvider?.(handler, providerOptions) ?? false;
    },
    setAutofillHandler: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the autofill handler must be a function or null");
      }
      return options.setAutofillHandler?.(handler) ?? false;
    },
    onAutofillRefused: (fn) => options.onAutofillRefused?.(fn) ?? (() => {}),
    setFedcmHandler: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the FedCM handler must be a function or null");
      }
      return options.setFedcmHandler?.(handler) ?? false;
    },
    onFedcmRefused: (fn) => options.onFedcmRefused?.(fn) ?? (() => {}),
    onFedcmCancel: (fn) => options.onFedcmCancel?.(fn) ?? (() => {}),
    authenticator: options.authenticator ?? authenticator,
    windows: () => lifecycle.windows(),
    secureStore: secureStoreOf(cap),
    // A box up while the quit guards are asked stops their deadline (not a session end's).
    confirm: (confirmOptions) =>
      lifecycle.whileGuardAsks(
        desktopConfirm(confirmOptions, { getWindow: options.getOpenWindow }),
      ),
    openWindow: (windowOptions) => {
      if (!options.openWindow) {
        throw new DesktopCapError("unsupported", "openWindow needs the desktop runtime's windows", {
          status: 501,
        });
      }
      return options.openWindow(windowOptions);
    },
  }), dev);

  /** The calling window's id, or the 403 for a missing/unknown window token. */
  const callerWindow = (request: Request): string | Response => {
    const presented = request.headers.get(WINDOW_HEADER);
    const required = options.requireWindowToken?.() === true;
    if (presented === null || presented === "") {
      return required ? fail(403, "forbidden", "missing window token") : "main";
    }
    if (!options.resolveWindow) {
      return required ? fail(403, "forbidden", "unknown window") : "main";
    }
    return options.resolveWindow(presented) ?? fail(403, "forbidden", "unknown window");
  };

  const pageLoaded = (windowId: string = "main"): Promise<void> => pages.release(windowId);

  const invokeMethod = async (
    cap: DesktopCapability,
    method: CapMethod,
    methodName: string,
    args: unknown,
    request: Request,
    windowId: string,
  ): Promise<Response> => {
    const inp = await checkInput(method, args);
    if (inp instanceof Response) return inp;
    // A method with no deadline waits on the page (a sign-in, a download): it also ends when the
    // page's request goes away (that page reloaded or navigated), never with another window.
    const lifeline = (deadline: AbortSignal) =>
      method.timeoutMs === false ? AbortSignal.any([deadline, request.signal]) : deadline;
    const ran = await runHandlerWithDeadline(
      method,
      (signal) =>
        makeCtx(cap, lifeline(signal), windowId, callerOf(request, trust, windowId, marksFrames)),
      inp.input,
      dev,
      `${cap.name}.${methodName}`,
    );
    if (ran instanceof Response) return ran;
    const out = await checkOutput(method, ran.result);
    return out instanceof Response ? out : ok(out.value);
  };

  const handleRpc = async (
    request: Request,
    token: string,
    info?: DesktopServeInfo,
  ): Promise<Response> => {
    const gate = gateRpc(request, token, trust, info);
    if (gate) return gate;
    const windowId = callerWindow(request);
    if (windowId instanceof Response) return windowId;
    const call = await readRpcCall(request);
    if (call instanceof Response) return call;
    await pages.seen(windowId, request.headers.get(PAGE_HEADER));
    const found = lookUp(windowId, call.cap, call.method);
    if (!found) {
      return fail(404, "unavailable", `capability ${call.cap}.${call.method} is not enabled`);
    }
    return await invokeMethod(found.cap, found.method, call.method, call.args, request, windowId);
  };

  /**
   * The capability method a call names, or `undefined`. Allowlist: an unknown capability or
   * method is `unavailable` (the page falls back to web), as is one the calling window was not
   * given.
   */
  const lookUp = (windowId: string, capName: string, methodName: string) => {
    if (options.allowed?.(windowId, capName) === false) return undefined;
    const cap = registry.get(capName);
    // OWN methods only: `methods` is a plain object, so `constructor` / `__proto__` / `toString`
    // would otherwise resolve through the prototype and crash as a 500 instead of `unavailable`.
    if (!cap || !Object.hasOwn(cap.methods, methodName)) return undefined;
    return { cap, method: cap.methods[methodName] };
  };

  const handleEvents = async (
    request: Request,
    token: string,
    info?: DesktopServeInfo,
  ): Promise<Response> => {
    const gate = gateEvents(request, token, trust, info);
    if (gate) return gate;
    const windowId = callerWindow(request);
    if (windowId instanceof Response) return new Response(null, { status: 403 });
    await pages.seen(windowId, request.headers.get(PAGE_HEADER));
    const stream = events.open(request.headers.get("last-event-id"), windowId);
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "connection": "keep-alive",
      },
    });
  };

  return {
    handle: async (request, url, token, info) => {
      if (url.pathname === RPC_PATH) return await handleRpc(request, token, info);
      if (url.pathname === EVENTS_PATH) return await handleEvents(request, token, info);
      return null;
    },
    emit: (cap, event, data, target, appendOptions) => {
      events.append(cap, event, data, target, appendOptions);
    },
    pageLoaded,
    navigationStarted: async () => {
      if ((options.windowCount?.() ?? 1) <= 1) await pageLoaded("main");
    },
    notify,
    events,
  };
}

/**
 * Hand each capability with a {@link DesktopCapability.setup} its process-level host, once. A setup
 * that throws is logged (its message in dev only) and the others still run.
 */
function setUpCapabilities(
  caps: Iterable<DesktopCapability>,
  hostFor: (cap: DesktopCapability) => DesktopExtensionHost,
  dev: boolean,
): void {
  for (const cap of caps) {
    if (!cap.setup) continue;
    try {
      cap.setup(hostFor(cap));
    } catch (err) {
      console.error(`desktop: ${cap.name}.setup failed`, dev ? err : "");
    }
  }
}

/** Which page each window shows, by the page id its requests carry. */
interface PageTracker {
  /**
   * A request from `pageId` in `windowId`: when the window showed another page before, that page
   * is gone, so its state is released first. Concurrent requests from the incoming page wait until
   * the previous page's `onPageLoad` teardown finishes. A page that already went (a late request)
   * changes nothing.
   */
  seen(windowId: string, pageId: string | null): Promise<void>;
  /** Release the window's current page (explicit `pageLoaded`), serializing with incoming pages. */
  release(windowId: string): Promise<void>;
}

/** Per-window page lifecycle slot in {@linkcode createPageTracker}. */
type PageSlot =
  | { readonly kind: "active"; readonly pageId: string }
  | { readonly kind: "releasing"; readonly pendingPageId?: string; readonly done: Promise<void> };

/** The log's append options for an emit's `retain` (omitted when it keeps the default). */
function retainOf(options: DesktopEmitOptions | undefined): DesktopEventAppendOptions | undefined {
  return options?.retain === false ? { retain: false } : undefined;
}

/**
 * Track the page each window shows, so a window's reload is noticed from its new page's first
 * request when the navigation itself could not be attributed (several windows).
 *
 * @param released Release what `windowId`'s previous page held.
 */
function createPageTracker(released: (windowId: string) => Promise<void>): PageTracker {
  const slots = new Map<string, PageSlot>();
  const retired = new Map<string, string[]>();

  const retire = (windowId: string, pageId: string): void => {
    const list = retired.get(windowId) ?? [];
    if (!list.includes(pageId)) {
      list.push(pageId);
      if (list.length > RETIRED_PAGES) list.shift();
      retired.set(windowId, list);
    }
  };

  const startRelease = (windowId: string, pendingPageId?: string): Promise<void> => {
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const slot: PageSlot = {
      kind: "releasing",
      ...(pendingPageId !== undefined ? { pendingPageId } : {}),
      done,
    };
    slots.set(windowId, slot);
    void (async () => {
      try {
        await released(windowId);
      } finally {
        if (slots.get(windowId) === slot) {
          if (pendingPageId !== undefined) {
            slots.set(windowId, { kind: "active", pageId: pendingPageId });
          } else {
            slots.delete(windowId);
          }
        }
        resolveDone();
      }
    })();
    return done;
  };

  return {
    seen: async (windowId, pageId) => {
      if (pageId === null || pageId === "" || pageId.length > 64) return;
      for (;;) {
        if (retired.get(windowId)?.includes(pageId)) return;
        const slot = slots.get(windowId);
        if (slot === undefined) {
          slots.set(windowId, { kind: "active", pageId });
          return;
        }
        if (slot.kind === "active") {
          if (slot.pageId === pageId) return;
          retire(windowId, slot.pageId);
          await startRelease(windowId, pageId);
          return;
        }
        // A release is in progress: wait for the previous page's teardown before proceeding.
        const matchesPending = slot.pendingPageId === pageId;
        await slot.done;
        if (matchesPending) return;
      }
    },
    release: async (windowId) => {
      for (;;) {
        const slot = slots.get(windowId);
        if (slot?.kind === "releasing") {
          await slot.done;
          continue;
        }
        if (slot?.kind === "active") retire(windowId, slot.pageId);
        await startRelease(windowId);
        return;
      }
    },
  };
}
