/**
 * The app as the browser UI of its web views' FedCM (sign in with an identity provider):
 * `runDesktop({ fedcm: { handler } })`, `setFedcmHandler(handler)` on its result and an extension's
 * `host.setFedcmHandler(…)` install the handler a page's `navigator.credentials.get({ identity })`
 * reaches. The runtime carries the request out itself (every fetch to the identity provider, with
 * the view's cookies, under FedCM's privacy rules); the handler only shows the account chooser and
 * answers.
 *
 * The runtime contract: a Deno Desktop runtime with the hook has
 * `Deno.desktop.setFedcmHandler(handler | null)` ({@linkcode runtimeHasFedcm}), which returns
 * whether the window backend runs it (WKWebView on macOS, WebKitGTK; never WebView2 or CEF), and
 * `Deno.desktop.fedcmCapabilities()` ({@linkcode fedcmCapabilities}). The handler gets the
 * backend's request (`id`, `kind`, the numeric `windowId` / `webviewId`, `partition`, `rp`, `idp`,
 * `mode`, `context`, `accounts` or `loginUrl` / `canRetry`, and `respond(answer)`) and returns
 * `{ accountId, disclosureTextShown? }`, `{ retry: true }`, `{ cancel: true }` or `undefined` (to
 * answer later with `request.respond()`); a throw or a rejection cancels the request. denext passes
 * every one of those members on unchanged (`respond` included) and adds the window's denext id
 * (`window`) and the web view's id as `createWebView` reports it (`webView`). An answer the request
 * doesn't take is refused and reported to {@linkcode DesktopFedcmHost.onRefused}; a request the page
 * ends first is reported to {@linkcode DesktopFedcmHost.onCancel}.
 *
 * One handler per app: the runtime keeps one, so a later call replaces the earlier one (the
 * requests it has not answered are cancelled), whoever made it. On a runtime without the hook
 * `setFedcmHandler` returns `false` and nothing throws.
 *
 * **Security.** `rp` (the requesting page's origin and top origin) is the engine's fact, never the
 * page's say. The runtime never fetches an account's `pictureUrl` or the provider's `iconUrl`: an
 * app that shows them fetches them itself, without credentials. Nothing here logs a request or an
 * answer, and a handler should not either.
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

import {
  createRuntimeHandlerSlot,
  detailRecord,
  runtimeDesktop,
  runtimeFlags,
  runtimeHasMethod,
  subscribeRuntimeEvent,
} from "./runtime-hooks.ts";

/**
 * A FedCM request's `kind`: `"choose"` (show the identity provider's `accounts`; answer the one the
 * user picked, `{ accountId }`, or `{ cancel: true }`) or `"signin-needed"` (the provider has no
 * account for this request; the app may open `loginUrl` in a popup or tab of the same partition and
 * answer `{ retry: true }` while `canRetry` is true, or `{ cancel: true }`).
 */
export type DesktopFedcmRequestKind = "choose" | "signin-needed";

/** The page's `mode`: `"active"` needs the user's click (transient activation), `"passive"` doesn't. */
export type DesktopFedcmMode = "passive" | "active";

/** The page's `context`, for the chooser's wording. */
export type DesktopFedcmContext = "signin" | "signup" | "use" | "continue";

/** The relying party: the requesting page's origin as the engine reports it (never the page's say). */
export interface DesktopFedcmRelyingParty {
  /** The requesting document's origin. */
  readonly origin: string;
  /** The top-level document's origin. */
  readonly topOrigin: string;
}

/**
 * The identity provider, from its config file and the relying party's client metadata. Members
 * besides `configURL` and `origin` appear only when the provider gave them. The runtime never
 * fetches `iconUrl`: an app that shows it fetches it itself, without credentials.
 */
export interface DesktopFedcmIdentityProvider {
  /** The provider's config file URL (what the page asked for). */
  readonly configURL: string;
  /** The provider's origin. */
  readonly origin: string;
  /** Its name. */
  readonly name?: string;
  /** Its icon (never fetched by the runtime). */
  readonly iconUrl?: string;
  /** Its brand color. */
  readonly brandColor?: string;
  /** The relying party's terms of service. */
  readonly termsUrl?: string;
  /** The relying party's privacy policy. */
  readonly privacyUrl?: string;
}

/**
 * An account the identity provider offers. Members besides `id` and `returning` appear only when the
 * provider gave them. The runtime never fetches `pictureUrl`.
 */
export interface DesktopFedcmAccount {
  /** What `{ accountId }` answers with. */
  readonly id: string;
  /** The account's name. */
  readonly name?: string;
  /** Its email address. */
  readonly email?: string;
  /** Its phone number. */
  readonly tel?: string;
  /** Its user name. */
  readonly username?: string;
  /** Its given name. */
  readonly givenName?: string;
  /** Its picture (never fetched by the runtime). */
  readonly pictureUrl?: string;
  /** The account has used this relying party before. */
  readonly returning: boolean;
  /** The provider's login hints for it. */
  readonly loginHints?: readonly string[];
  /** The provider's domain hints for it. */
  readonly domainHints?: readonly string[];
}

/**
 * The handler's answer: `{ accountId }` (one of a `"choose"` request's accounts;
 * `disclosureTextShown: true` when the app showed the relying party's terms and privacy links for a
 * new account), `{ retry: true }` (a `"signin-needed"` request whose `canRetry` is true: the
 * accounts are fetched once more and a new request follows) or `{ cancel: true }` (the page's
 * promise rejects `NotAllowedError`).
 */
export type DesktopFedcmAnswer =
  | { accountId: string; disclosureTextShown?: boolean }
  | { retry: true }
  | { cancel: true };

/** What every FedCM request carries: the runtime's members plus the denext ids. */
export interface DesktopFedcmRequestBase {
  /** The request's id. */
  readonly id: number;
  /** The runtime's id of the web view. */
  readonly webviewId: number;
  /** The runtime's id of the window. */
  readonly windowId: number;
  /** The view's partition (`""` when it has none). */
  readonly partition: string;
  /** The relying party (the engine's facts). */
  readonly rp: DesktopFedcmRelyingParty;
  /** The identity provider. */
  readonly idp: DesktopFedcmIdentityProvider;
  /** The page's mode. */
  readonly mode: DesktopFedcmMode;
  /** The page's context. */
  readonly context: DesktopFedcmContext;
  /**
   * That window's denext id: `"main"`, `"panel"`, or the id `windows.open` returned; `""` for a
   * window the app does not track.
   */
  readonly window: string;
  /** The web view's id as `createWebView` reports it. */
  readonly webView?: string;
  /**
   * Answer the request (also after the handler returned `undefined`, or after a refused answer).
   * `true` when it was taken; `false` when it was refused (reported to `onFedcmRefused`; the request
   * still waits) or the request is no longer waiting.
   */
  readonly respond: (answer: DesktopFedcmAnswer) => boolean;
}

/** A page's FedCM request, as the handler receives it: the runtime's, with the denext ids added. */
export type DesktopFedcmRequest =
  | DesktopFedcmRequestBase & {
    readonly kind: "choose";
    /** The accounts to choose from. */
    readonly accounts: readonly DesktopFedcmAccount[];
  }
  | DesktopFedcmRequestBase & {
    readonly kind: "signin-needed";
    /** The provider's login page, with the page's login and domain hints. */
    readonly loginUrl: string;
    /** `false` once the one retry was used: only `{ cancel: true }` is taken then. */
    readonly canRetry: boolean;
  };

/**
 * The FedCM handler: it returns, or resolves with, an answer, or `undefined` to answer later with
 * `request.respond()`. A throw or a rejection cancels the request (and is not logged).
 */
export type DesktopFedcmHandler = (
  request: DesktopFedcmRequest,
) =>
  | DesktopFedcmAnswer
  | undefined
  | void
  | PromiseLike<DesktopFedcmAnswer | undefined | void>;

/** `runDesktop({ fedcm })`: the handler installed at start. */
export interface DesktopFedcmConfig {
  /** The handler ({@linkcode DesktopFedcmHandler}). */
  handler: DesktopFedcmHandler;
}

/**
 * Install (or with `null`, remove) the app's FedCM handler. One per app: a later call replaces the
 * earlier, whoever made it (the requests the old one has not answered are cancelled). Without a
 * handler a page's request rejects `NotAllowedError` before anything is fetched. Returns whether
 * the window backend runs the hook; `false` on a runtime without it (or a backend without it, such
 * as WebView2 or CEF), where nothing throws and the handler is never called. Throws a `TypeError`
 * for a handler that is neither a function nor `null`.
 */
export type DesktopSetFedcmHandler = (handler: DesktopFedcmHandler | null) => boolean;

/** An answer the runtime refused (the request still waits): the `"fedcmrefused"` detail. */
export interface DesktopFedcmRefusedEvent {
  /** The request's id. */
  readonly id: number;
  /** The request's kind. */
  readonly kind: DesktopFedcmRequestKind;
}

/** A request the page ended first (an abort, a navigation, the view closing): `"fedcmcancel"`. */
export interface DesktopFedcmCancelEvent {
  /** The request's id (close its chooser; answers to it are dropped). */
  readonly id: number;
}

/** Where FedCM works (both `false`: requests never reach the handler here). */
export interface DesktopFedcmCapabilities {
  /**
   * The page's shim forwards to the runtime's own script world, which adds what the page must not
   * be able to say: its origin and user activation (WKWebView, WebKitGTK).
   */
  isolatedWorld: boolean;
  /** The same shim in the page's own world (reserved; no engine reports it yet). */
  mainWorld: boolean;
}

/** The runtime's installer, capabilities call and events. */
const HOOK = "setFedcmHandler";
const CAPABILITIES = "fedcmCapabilities";
const REFUSED_EVENT = "fedcmrefused";
const CANCEL_EVENT = "fedcmcancel";
/** The request kinds the runtime knows. */
const KINDS: readonly string[] = ["choose", "signin-needed"];

/**
 * Whether the running runtime has the FedCM hook (`Deno.desktop.setFedcmHandler` is a function).
 * Feature-detected; the stock runtime, a denext runtime without the hook and the Deno CLI answer
 * `false`. A runtime with the hook may still run on a window backend without it (WebView2, CEF):
 * `setFedcmHandler` returns `false` there, and {@linkcode fedcmCapabilities} is all `false`.
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns Whether the hook exists.
 */
export function runtimeHasFedcm(desktop: unknown = runtimeDesktop()): boolean {
  return runtimeHasMethod(desktop, HOOK);
}

/**
 * Where FedCM works here: whether the page's shim reaches the runtime through an isolated script
 * world. All `false` on a runtime without the hook, on a backend without it (WebView2, CEF) and
 * outside a desktop app; it never throws.
 *
 * @example
 * ```ts
 * import { fedcmCapabilities } from "denext/desktop";
 *
 * if (fedcmCapabilities().isolatedWorld) {
 *   // Pages in the app's web views can sign in with an identity provider.
 * }
 * ```
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns The capabilities.
 */
export function fedcmCapabilities(desktop: unknown = runtimeDesktop()): DesktopFedcmCapabilities {
  return runtimeFlags(desktop, CAPABILITIES, ["isolatedWorld", "mainWorld"]);
}

/** Options for {@linkcode createFedcmHost}. */
export interface FedcmHostOptions {
  /** `Deno.desktop` (default: the running runtime's, read at each call). */
  readonly desktop?: () => unknown;
  /**
   * The denext id of the window the runtime numbers `windowId` (`""` or `undefined` when it is not
   * one of the app's windows). Without it every request's `window` is `""`.
   */
  readonly windowOf?: (windowId: number) => string | undefined;
  /** Report a listener's throw (default `console.error`; never the event). */
  readonly onListenerError?: (err: unknown) => void;
}

/** The app's FedCM slot (exported for tests). */
export interface DesktopFedcmHost {
  /** {@linkcode DesktopSetFedcmHandler}. */
  readonly set: DesktopSetFedcmHandler;
  /**
   * Call `fn` with every answer the runtime refused ({@linkcode DesktopFedcmRefusedEvent}).
   * Returns the unsubscribe; never called on a runtime without the hook.
   */
  onRefused(fn: (event: DesktopFedcmRefusedEvent) => void): () => void;
  /**
   * Call `fn` with every request the page ended first ({@linkcode DesktopFedcmCancelEvent}).
   * Returns the unsubscribe; never called on a runtime without the hook.
   */
  onCancel(fn: (event: DesktopFedcmCancelEvent) => void): () => void;
  /** Whether a handler is installed now (tests). */
  installed(): boolean;
}

/** The refused event's detail, or `null` when it is not the runtime's shape. */
function refusedOf(detail: unknown): DesktopFedcmRefusedEvent | null {
  const d = detailRecord(detail);
  if (d === null || typeof d.id !== "number" || !KINDS.includes(d.kind as string)) return null;
  return Object.freeze({ id: d.id, kind: d.kind as DesktopFedcmRequestKind });
}

/** The cancel event's detail, or `null` when it is not the runtime's shape. */
function cancelOf(detail: unknown): DesktopFedcmCancelEvent | null {
  const d = detailRecord(detail);
  return d !== null && typeof d.id === "number" ? Object.freeze({ id: d.id }) : null;
}

/**
 * Create the app's FedCM slot over `Deno.desktop.setFedcmHandler`. `set` replaces the handler (the
 * runtime cancels the old one's pending requests), and returns `false`, calling nothing, on a
 * runtime without the hook. `onRefused` / `onCancel` subscribe to the runtime's `"fedcmrefused"` /
 * `"fedcmcancel"` events.
 *
 * @param options The runtime and how a runtime window id maps to denext's.
 * @returns The slot.
 */
export function createFedcmHost(options: FedcmHostOptions = {}): DesktopFedcmHost {
  const desktopOf = options.desktop ?? runtimeDesktop;
  const report = options.onListenerError ??
    ((err: unknown) => console.error("desktop: a FedCM event listener threw:", err));
  const slot = createRuntimeHandlerSlot<DesktopFedcmRequest, DesktopFedcmHandler>({
    desktop: desktopOf,
    method: HOOK,
    what: "the FedCM handler",
    windowOf: options.windowOf,
  });
  return {
    installed: slot.installed,
    set: slot.set,
    onRefused: (fn) =>
      subscribeRuntimeEvent(desktopOf(), HOOK, REFUSED_EVENT, refusedOf, fn, report),
    onCancel: (fn) => subscribeRuntimeEvent(desktopOf(), HOOK, CANCEL_EVENT, cancelOf, fn, report),
  };
}
