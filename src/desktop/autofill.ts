/**
 * The app as the password manager of its own pages: `runDesktop({ autofill: { handler } })`,
 * `setAutofillHandler(handler)` on its result and an extension's `host.setAutofillHandler(…)`
 * install the handler every login form of the app's windows and embedded web views reports to
 * (forms found, a field focused, the key icon or a chooser entry clicked, a form submitted). The
 * runtime draws the key icon and the account chooser and fills the fields; the handler only
 * decides.
 *
 * The runtime contract: a Deno Desktop runtime with the hook has
 * `Deno.desktop.setAutofillHandler(handler | null)` ({@linkcode runtimeHasAutofill}), which returns
 * whether the window backend runs it (WKWebView on macOS, WebKitGTK; never WebView2 or CEF), and
 * `Deno.desktop.autofillCapabilities()` ({@linkcode autofillCapabilities}). The handler gets the
 * backend's event document (`id`, `kind`, the numeric `windowId` / `webviewId`, `partition`,
 * `frame`, and the kind's own fields) and answers `{ kind: "offer", fields, accounts, generate? }`,
 * `{ kind: "fill", values }`, `{ kind: "none" }` or `undefined` (no answer). denext passes every
 * one of those fields on unchanged and adds the window's denext id (`window`) and, for a web view's
 * page, the view's id as `createWebView` reports it (`webView`). An answer the event can't take (a
 * `fill` to anything but a user's click, values in an `offer`) is refused by the runtime and
 * reported to {@linkcode DesktopAutofillHost.onRefused} (`onAutofillRefused` on `runDesktop`'s
 * result and on an extension's host).
 *
 * One handler per app: the runtime keeps one, so a later call replaces the earlier one (the events
 * it has not answered are answered `none`, its late answers dropped), whoever made it. On a runtime
 * without the hook `setAutofillHandler` returns `false` and nothing throws.
 *
 * **Security.** `frame` (the origins, `sameOriginWithAncestors`) is the engine's fact, never the
 * page's say. Only a `"submit"` carries values (what the user typed); a `fill` is accepted only for
 * a `"key-icon"` / `"pick"` event whose `userActivation` is true (a trusted click). Nothing here
 * logs an event, an answer or a value, and a handler should not either.
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

import { withDenextIds } from "./runtime-ids.ts";

/**
 * An autofill event's `kind`: `"form-found"` (login forms appeared or changed; answer `offer` or
 * `none`), `"focus"` (a reported field got focus; `offer` or `none`), `"key-icon"` (the user
 * clicked a field's key icon; `fill` when `userActivation`, or `none`), `"pick"` (the user picked
 * a chooser entry; `fill` when `userActivation`, or `none`) and `"submit"` (a form was submitted
 * with its `values`; takes no answer).
 */
export type DesktopAutofillEventKind = "form-found" | "focus" | "key-icon" | "pick" | "submit";

/** The frame an autofill event comes from, as the engine reports it (never the page's say). */
export interface DesktopAutofillFrame {
  /** The frame's origin. */
  readonly origin: string;
  /** The origin of the top-level document. */
  readonly topOrigin: string;
  /** The frame is same-origin with every ancestor. */
  readonly sameOriginWithAncestors: boolean;
}

/** A fillable input of a login form. Ids are the hook's: opaque, stable for the element's life. */
export interface DesktopAutofillField {
  /** The field's id (what an `offer`'s `fields` and a `fill`'s `values` name). */
  readonly id: string;
  /** The input's `type`. */
  readonly type: string;
  /** The raw `autocomplete` attribute. */
  readonly autocomplete?: string;
  /** The input's `minlength`. */
  readonly minLength?: number;
  /** The input's `maxlength`. */
  readonly maxLength?: number;
  /** The input's `pattern`. */
  readonly pattern?: string;
}

/** A login form (or the document's inputs outside a form). */
export interface DesktopAutofillForm {
  /** The form's id (the hook's). */
  readonly formId: string;
  /** Its fillable fields. */
  readonly fields: readonly DesktopAutofillField[];
}

/** What every autofill event carries: the runtime's fields plus the denext ids. */
export interface DesktopAutofillEventBase {
  /** The event's id (answered at most once). */
  readonly id: number;
  /** The runtime's id of the web view; `0` for a window's own page. */
  readonly webviewId: number;
  /** The runtime's id of the window. */
  readonly windowId: number;
  /** The view's partition; `null` for a window's own page. */
  readonly partition: string | null;
  /** The frame the forms are in (the engine's facts). */
  readonly frame: DesktopAutofillFrame;
  /**
   * That window's denext id: `"main"`, `"panel"`, or the id `windows.open` returned (what
   * `onWillNavigate`'s `event.window` names); `""` for a window the app does not track.
   */
  readonly window: string;
  /** The web view's id as `createWebView` reports it, when a web view's page sent the event. */
  readonly webView?: string;
}

/**
 * An event of a page's login forms, as the autofill handler receives it: the runtime's event
 * document (every field unchanged) with the window's denext id and the view's id added. No event
 * but `"submit"` carries a field's value, and none carries the page's URL (only origins).
 */
export type DesktopAutofillEvent =
  | DesktopAutofillEventBase & {
    readonly kind: "form-found";
    /** The page's login forms. */
    readonly forms: readonly DesktopAutofillForm[];
  }
  | DesktopAutofillEventBase & {
    readonly kind: "focus";
    /** The focused field's form. */
    readonly formId: string;
    /** The focused field. */
    readonly fieldId: string;
  }
  | DesktopAutofillEventBase & {
    readonly kind: "key-icon";
    /** The clicked field's form. */
    readonly formId: string;
    /** The clicked field. */
    readonly fieldId: string;
    /** A trusted click while the document had transient activation: only then may it `fill`. */
    readonly userActivation: boolean;
  }
  | DesktopAutofillEventBase & {
    readonly kind: "pick";
    /** The form the chooser was opened for. */
    readonly formId: string;
    /** An offered account's `id`, or `"generate"`. */
    readonly accountId: string;
    /** A trusted click while the document had transient activation: only then may it `fill`. */
    readonly userActivation: boolean;
  }
  | DesktopAutofillEventBase & {
    readonly kind: "submit";
    /** The submitted form. */
    readonly formId: string;
    /** The form's non-empty fields' values, by field id: secrets, never to be logged. */
    readonly values: Readonly<Record<string, string>>;
    /** Whether the submit came from a trusted user action. */
    readonly userActivation: boolean;
  };

/** An account an `offer` lists in the chooser (only `label` is shown). */
export interface DesktopAutofillAccount {
  /** Non-empty, and not `"generate"`; a `"pick"` event's `accountId`. */
  id: string;
  /** What the chooser shows. Non-empty. */
  label: string;
  /** The site the account is for (the handler's own bookkeeping). */
  site?: string;
}

/**
 * The handler's answer: `offer` (to `"form-found"` / `"focus"`: a key icon on each of `fields`
 * opening a chooser of `accounts`, at most 64, plus "Suggest a strong password" with `generate`;
 * no values), `fill` (to a `"key-icon"` / `"pick"` whose `userActivation` is true: the fields'
 * values by field id, at most 64, each at most 4096 bytes) or `none` (to any but `"submit"`: clears
 * the event's forms' offers).
 */
export type DesktopAutofillAnswer =
  | {
    kind: "offer";
    /** The field ids that get the key icon. */
    fields: string[];
    /** The accounts the chooser lists. */
    accounts: DesktopAutofillAccount[];
    /** Add "Suggest a strong password" (a `"pick"` with `accountId: "generate"`). */
    generate?: boolean;
  }
  | {
    kind: "fill";
    /** The values, by field id. */
    values: Record<string, string>;
  }
  | { kind: "none" };

/**
 * The autofill handler: it returns, or resolves with, an answer, or `undefined` for none. A throw,
 * a rejection or a value of another shape is no answer (and is not logged: it may carry values).
 */
export type DesktopAutofillHandler = (
  event: DesktopAutofillEvent,
) =>
  | DesktopAutofillAnswer
  | undefined
  | void
  | PromiseLike<DesktopAutofillAnswer | undefined | void>;

/** `runDesktop({ autofill })`: the handler installed at start. */
export interface DesktopAutofillConfig {
  /** The handler ({@linkcode DesktopAutofillHandler}). */
  handler: DesktopAutofillHandler;
}

/**
 * Install (or with `null`, remove) the app's autofill handler. One per app: a later call replaces
 * the earlier, whoever made it (the events the old one has not answered are answered `none`).
 * Returns whether the window backend runs the hook; `false` on a runtime without it (or a backend
 * without it, such as WebView2 or CEF), where nothing throws and the handler is never called.
 * Throws a `TypeError` for a handler that is neither a function nor `null`.
 */
export type DesktopSetAutofillHandler = (handler: DesktopAutofillHandler | null) => boolean;

/**
 * An answer the runtime refused as one the event can't take (values in an `offer`, a `fill` to
 * anything but a user's click): the runtime's `"autofillrefused"` event detail, unchanged.
 */
export interface DesktopAutofillRefusedEvent {
  /** The event's id. */
  readonly id: number;
  /** The event's kind. */
  readonly kind: DesktopAutofillEventKind;
  /** The kind of answer refused. */
  readonly answer: DesktopAutofillAnswer["kind"];
}

/** Where the autofill hook works (all `false`: it never fires here). */
export interface DesktopAutofillCapabilities {
  /**
   * The hook's script runs in a script world of its own: page script can neither post events nor
   * read offers or fills (WKWebView, WebKitGTK).
   */
  isolatedWorld: boolean;
  /** The hook's script shares the page's world (reserved; no engine reports it yet). */
  mainWorld: boolean;
  /** Forms in iframes same-origin with every ancestor are reported. */
  sameOriginFrames: boolean;
  /**
   * Forms in cross-origin iframes are reported too (WKWebView), with the frame's own origin and
   * `sameOriginWithAncestors: false`.
   */
  crossOriginFrames: boolean;
}

/** The runtime's event document, as far as it is read. */
type RuntimeAutofillEvent = Record<string, unknown> & {
  readonly windowId?: unknown;
  readonly webviewId?: unknown;
};

/** The slice of `Deno.desktop` the hook uses. */
interface RuntimeAutofillApi {
  setAutofillHandler?: (handler: ((event: RuntimeAutofillEvent) => unknown) | null) => unknown;
  autofillCapabilities?: () => unknown;
  addEventListener?: (type: string, listener: (event: Event) => void) => void;
  removeEventListener?: (type: string, listener: (event: Event) => void) => void;
}

/** The runtime's event for a refused answer. */
const REFUSED_EVENT = "autofillrefused";

/** The answer kinds the runtime knows. */
const ANSWER_KINDS: readonly string[] = ["offer", "fill", "none"];
/** The event kinds the runtime knows. */
const EVENT_KINDS: readonly string[] = ["form-found", "focus", "key-icon", "pick", "submit"];

/** `Deno.desktop` of the running runtime, or `undefined`. */
function runtimeDesktop(): unknown {
  try {
    return (Deno as unknown as { desktop?: unknown }).desktop;
  } catch {
    return undefined;
  }
}

/**
 * Whether the running runtime has the autofill hook (`Deno.desktop.setAutofillHandler` is a
 * function). Feature-detected; the stock runtime, a denext runtime without the hook and the Deno
 * CLI answer `false`. A runtime with the hook may still run on a window backend that never calls
 * it (WebView2, CEF): `setAutofillHandler` returns `false` there, and
 * {@linkcode autofillCapabilities} is all `false`.
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns Whether the hook exists.
 */
export function runtimeHasAutofill(desktop: unknown = runtimeDesktop()): boolean {
  try {
    return typeof (desktop as RuntimeAutofillApi | null | undefined)?.setAutofillHandler ===
      "function";
  } catch {
    return false;
  }
}

/**
 * Where the autofill hook works here: whether its script runs in an isolated world and which
 * frames' forms it reports. All `false` on a runtime without the hook, on a backend without it
 * (WebView2, CEF) and outside a desktop app; it never throws.
 *
 * @example
 * ```ts
 * import { autofillCapabilities } from "denext/desktop";
 *
 * if (autofillCapabilities().isolatedWorld) {
 *   // The pages' scripts can't see the offers and fills: safe to offer saved accounts.
 * }
 * ```
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns The capabilities.
 */
export function autofillCapabilities(
  desktop: unknown = runtimeDesktop(),
): DesktopAutofillCapabilities {
  let raw: unknown;
  try {
    const api = desktop as RuntimeAutofillApi | null | undefined;
    raw = typeof api?.autofillCapabilities === "function" ? api.autofillCapabilities() : undefined;
  } catch {
    raw = undefined;
  }
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    isolatedWorld: r.isolatedWorld === true,
    mainWorld: r.mainWorld === true,
    sameOriginFrames: r.sameOriginFrames === true,
    crossOriginFrames: r.crossOriginFrames === true,
  };
}

/** Options for {@linkcode createAutofillHost}. */
export interface AutofillHostOptions {
  /** `Deno.desktop` (default: the running runtime's, read at each call). */
  readonly desktop?: () => unknown;
  /**
   * The denext id of the window the runtime numbers `windowId` (`""` or `undefined` when it is not
   * one of the app's windows). Without it every event's `window` is `""`.
   */
  readonly windowOf?: (windowId: number) => string | undefined;
  /** Report a refused-answer listener's throw (default `console.error`; never the event). */
  readonly onListenerError?: (err: unknown) => void;
}

/** The app's autofill slot (exported for tests). */
export interface DesktopAutofillHost {
  /** {@linkcode DesktopSetAutofillHandler}. */
  readonly set: DesktopSetAutofillHandler;
  /**
   * Call `fn` with every answer the runtime refused ({@linkcode DesktopAutofillRefusedEvent}).
   * Returns the unsubscribe; never called on a runtime without the hook.
   */
  onRefused(fn: (event: DesktopAutofillRefusedEvent) => void): () => void;
  /** Whether a handler is installed now (tests). */
  installed(): boolean;
}

/** The refused event's detail, or `null` when it is not the runtime's shape. */
function refusedOf(event: Event): DesktopAutofillRefusedEvent | null {
  const d = (event as CustomEvent<unknown>).detail as Record<string, unknown> | null | undefined;
  if (typeof d !== "object" || d === null) return null;
  if (typeof d.id !== "number" || !EVENT_KINDS.includes(d.kind as string)) return null;
  if (!ANSWER_KINDS.includes(d.answer as string)) return null;
  return Object.freeze({
    id: d.id,
    kind: d.kind as DesktopAutofillEventKind,
    answer: d.answer as DesktopAutofillAnswer["kind"],
  });
}

/**
 * Create the app's autofill slot over `Deno.desktop.setAutofillHandler`. `set` replaces the
 * handler (the runtime answers the old one's pending events `none`), and returns `false`, calling
 * nothing, on a runtime without the hook. `onRefused` subscribes to the runtime's
 * `"autofillrefused"` event.
 *
 * @param options The runtime and how a runtime window id maps to denext's.
 * @returns The slot.
 */
export function createAutofillHost(options: AutofillHostOptions = {}): DesktopAutofillHost {
  const desktopOf = options.desktop ?? runtimeDesktop;
  const report = options.onListenerError ??
    ((err: unknown) => console.error("desktop: an onAutofillRefused listener threw:", err));
  let current: DesktopAutofillHandler | null = null;
  return {
    installed: () => current !== null,
    set: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the autofill handler must be a function or null");
      }
      const desktop = desktopOf() as RuntimeAutofillApi | null | undefined;
      if (!runtimeHasAutofill(desktop)) {
        current = handler;
        return false;
      }
      const runtimeHandler = handler === null
        ? null
        : (raw: RuntimeAutofillEvent) =>
          handler(withDenextIds<DesktopAutofillEvent>(raw, options.windowOf));
      const installed =
        (desktop as Required<RuntimeAutofillApi>).setAutofillHandler(runtimeHandler) === true;
      current = handler;
      return installed;
    },
    onRefused: (fn) => {
      const desktop = desktopOf() as RuntimeAutofillApi | null | undefined;
      if (
        !runtimeHasAutofill(desktop) || typeof desktop?.addEventListener !== "function" ||
        typeof desktop.removeEventListener !== "function"
      ) {
        return () => {};
      }
      const listener = (event: Event) => {
        const detail = refusedOf(event);
        if (detail === null) return;
        try {
          const out = fn(detail) as unknown;
          if (out instanceof Promise) out.catch(report);
        } catch (err) {
          report(err);
        }
      };
      desktop.addEventListener(REFUSED_EVENT, listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        try {
          desktop.removeEventListener!(REFUSED_EVENT, listener);
        } catch { /* the runtime is gone */ }
      };
    },
  };
}
