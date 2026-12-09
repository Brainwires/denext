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
