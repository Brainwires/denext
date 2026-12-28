/**
 * What the backend's one-handler-per-app runtime hooks share (the autofill hook, FedCM): the
 * running `Deno.desktop`, a handler slot over a `Deno.desktop.set…Handler(handler | null)` whose
 * documents get the denext window and web view ids, a subscription to an event the runtime
 * dispatches on `Deno.desktop`, and a capability object read as booleans.
 *
 * Runtime-only (imported by `runDesktop`'s hooks, never a client bundle). Internal to denext.
 *
 * @module
 */

import type { DesktopAutofillRefusedEvent, DesktopSetAutofillHandler } from "./autofill.ts";
import type {
  DesktopFedcmCancelEvent,
  DesktopFedcmRefusedEvent,
  DesktopSetFedcmHandler,
} from "./fedcm.ts";
import { withDenextIds } from "./runtime-ids.ts";

/** `Deno.desktop` of the running runtime, or `undefined`. */
export function runtimeDesktop(): unknown {
  try {
    return (Deno as unknown as { desktop?: unknown }).desktop;
  } catch {
    return undefined;
  }
}

/**
 * Whether `desktop[method]` is a function (never throws).
 *
 * @param desktop `Deno.desktop`.
 * @param method The member.
 * @returns Whether it is callable.
 */
export function runtimeHasMethod(desktop: unknown, method: string): boolean {
  try {
    return typeof (desktop as Record<string, unknown> | null | undefined)?.[method] === "function";
  } catch {
    return false;
  }
}

/**
 * `desktop[method]()`'s answer as `keys` booleans (each `true` only when the runtime says `true`;
 * all `false` without the method, or when it throws).
 *
 * @param desktop `Deno.desktop`.
 * @param method The capabilities call.
 * @param keys The flags.
 * @returns The flags.
 */
export function runtimeFlags<K extends string>(
  desktop: unknown,
  method: string,
  keys: readonly K[],
): Record<K, boolean> {
  let raw: unknown;
  try {
    raw = runtimeHasMethod(desktop, method)
      ? (desktop as Record<string, () => unknown>)[method]()
      : undefined;
  } catch {
    raw = undefined;
  }
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(keys.map((k) => [k, r[k] === true])) as Record<K, boolean>;
}

/** Options for {@linkcode createRuntimeHandlerSlot}. */
export interface RuntimeHandlerSlotOptions {
  /** `Deno.desktop` (read at each call). */
  readonly desktop: () => unknown;
  /** The runtime's installer (`"setAutofillHandler"`). */
  readonly method: string;
  /** The handler's name in a `TypeError` (`"the autofill handler"`). */
  readonly what: string;
  /** The denext id of the window the runtime numbers `windowId`. */
  readonly windowOf?: ((windowId: number) => string | undefined) | undefined;
}

/** A one-handler-per-app slot over a runtime installer. */
export interface RuntimeHandlerSlot<H> {
  /** Install (or with `null`, remove) the handler; whether the window backend calls it. */
  set(handler: H | null): boolean;
  /** Whether a handler is installed now. */
  installed(): boolean;
}

/**
 * A slot over `Deno.desktop[method](handler | null)`: the handler gets the runtime's document with
 * the denext ids ({@linkcode withDenextIds}); `set` throws a `TypeError` for a handler that is
 * neither a function nor `null`, and returns `false`, calling nothing, without the installer.
 *
 * @param options The runtime, the installer, the handler's name and the window lookup.
 * @returns The slot.
 */
export function createRuntimeHandlerSlot<E, H extends (event: E) => unknown>(
  options: RuntimeHandlerSlotOptions,
): RuntimeHandlerSlot<H> {
  let current: H | null = null;
  return {
    installed: () => current !== null,
    set: (handler) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError(`desktop: ${options.what} must be a function or null`);
      }
      const desktop = options.desktop();
      if (!runtimeHasMethod(desktop, options.method)) {
        current = handler;
        return false;
      }
      const runtimeHandler = handler === null
        ? null
        : (raw: Record<string, unknown>) => handler(withDenextIds<E>(raw, options.windowOf));
      const install = (desktop as Record<string, (h: unknown) => unknown>)[options.method];
      const installed = install.call(desktop, runtimeHandler) === true;
      current = handler;
      return installed;
    },
  };
}

/**
 * Subscribe `fn` to the runtime's `type` event on `desktop` (only when `desktop` has `hook`, the
 * feature's installer): each event's `detail` through `parse` (`null`: not delivered), a throw or a
 * rejection of `fn` to `report`. Returns the unsubscribe (a no-op without the hook).
 *
 * @param desktop `Deno.desktop`.
 * @param hook The feature's installer, which says the runtime has the event.
 * @param type The event.
 * @param parse The detail, checked and frozen, or `null`.
 * @param fn The listener.
 * @param report Where a listener's throw goes (never the event).
 * @returns The unsubscribe.
 */
export function subscribeRuntimeEvent<D>(
  desktop: unknown,
  hook: string,
  type: string,
  parse: (detail: unknown) => D | null,
  fn: (detail: D) => void,
  report: (err: unknown) => void,
): () => void {
  const target = desktop as Partial<EventTarget> | null | undefined;
  if (
    !runtimeHasMethod(desktop, hook) || typeof target?.addEventListener !== "function" ||
    typeof target.removeEventListener !== "function"
  ) {
    return () => {};
  }
  const listener = (event: Event) => {
    const detail = parse((event as CustomEvent<unknown>).detail);
    if (detail === null) return;
    try {
      const out = fn(detail) as unknown;
      if (out instanceof Promise) out.catch(report);
    } catch (err) {
      report(err);
    }
  };
  target.addEventListener(type, listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    try {
      target.removeEventListener!(type, listener);
    } catch { /* the runtime is gone */ }
  };
}

/**
 * `detail` as a record, or `null`.
 *
 * @param detail An event's detail.
 * @returns The record.
 */
export function detailRecord(detail: unknown): Record<string, unknown> | null {
  return typeof detail === "object" && detail !== null ? detail as Record<string, unknown> : null;
}

/**
 * The backend's browser-role hooks: `setAutofillHandler` / `onAutofillRefused` (the pages' password
 * manager) and `setFedcmHandler` / `onFedcmRefused` / `onFedcmCancel` (the web views' FedCM
 * account chooser), on `runDesktop`'s result and on an extension's host.
 */
export interface DesktopBrowserHooks {
  /**
   * Become the password manager of the app's windows' and embedded web views' pages (or, with
   * `null`, stop being it), as `runDesktop({ autofill })` does:
   * every event of a page's login forms reaches `handler` with the window's denext id
   * (`event.window`) and, for a web view's page, the view's id (`event.webView`). One handler per
   * app: a later call, from anywhere, replaces the earlier (the events it has not answered are
   * answered `none`). Returns whether the window backend runs the hook; `false`, installing nothing
   * that is ever called, on a runtime without it (no `Deno.desktop.setAutofillHandler`, or a
   * backend without it such as WebView2 or CEF). Throws a `TypeError` for a handler that is neither
   * a function nor `null`. Never log an event or an answer: they may carry the fields' values.
   */
  setAutofillHandler: DesktopSetAutofillHandler;
  /**
   * Call `fn` with every autofill answer the runtime refused as one the event can't take (values
   * in an `offer`, a `fill` to anything but a user's click): `{ id, kind, answer }`. Returns the
   * unsubscribe; never called on a runtime without the hook (or in a sidecar's child).
   */
  onAutofillRefused(fn: (event: DesktopAutofillRefusedEvent) => void): () => void;
  /**
   * Become the browser UI of the app's web views' FedCM (or, with `null`, stop being it), as
   * `runDesktop({ fedcm })` does: a page's
   * `navigator.credentials.get({ identity })` is carried out by the runtime, and `handler` only
   * shows the account chooser, with the window's denext id (`request.window`) and the view's id
   * (`request.webView`). One handler per app: a later call, from anywhere, replaces the earlier (the
   * requests it has not answered are cancelled). Returns whether the window backend runs the hook;
   * `false`, installing nothing that is ever called, on a runtime without it (no
   * `Deno.desktop.setFedcmHandler`, or a backend without it such as WebView2 or CEF). Throws a
   * `TypeError` for a handler that is neither a function nor `null`. Never log a request or an
   * answer.
   */
  setFedcmHandler: DesktopSetFedcmHandler;
  /**
   * Call `fn` with every FedCM answer the runtime refused (`{ id, kind }`; the request still
   * waits). Returns the unsubscribe; never called on a runtime without the hook (or in a sidecar's child).
   */
  onFedcmRefused(fn: (event: DesktopFedcmRefusedEvent) => void): () => void;
  /**
   * Call `fn` with every FedCM request the page ended first (`{ id }`). Returns the unsubscribe;
   * never called on a runtime without the hook (or in a sidecar's child).
   */
  onFedcmCancel(fn: (event: DesktopFedcmCancelEvent) => void): () => void;
}
