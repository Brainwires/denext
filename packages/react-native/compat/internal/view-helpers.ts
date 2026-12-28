/**
 * Shared React Native view/style helpers for community-package stand-ins and Expo shims:
 * host element selection (`View` in React Native mode, else `<div>`), style flattening,
 * DOM style shorthand expansion, and blur tint CSS.
 *
 * Internal: not a public entrypoint. Nothing here runs at import time.
 *
 * @module
 */

import type { VNodeType } from "@denext/runtime/jsx-types";
import * as RN from "./react-native.ts";

/** What `add…Listener` functions return. */
export interface Subscription {
  /** Stop listening. Calling it again does nothing. */
  remove(): void;
}

/** A {@linkcode Subscription} whose `remove` calls `stop` once. */
export function subscription(stop: () => void): Subscription {
  let removed = false;
  return {
    remove() {
      if (removed) return;
      removed = true;
      stop();
    },
  };
}

/** A set of listeners, called in subscription order. */
export interface Emitter<T> {
  /** Call every listener with `value`; a throwing listener does not stop the others. */
  emit(value: T): void;
  /** Add `listener`; `start` runs when the emitter becomes active. */
  subscribe(listener: (value: T) => void): Subscription;
  /** Keep the emitter's backing feed active without adding a listener. */
  retain(): Subscription;
  /** How many listeners there are. */
  readonly size: number;
}

/**
 * A listener set. `start` runs when the first listener or `retain()` arrives and returns the stop
 * that runs when the last one leaves (a native listener shared by every subscriber).
 */
export function createEmitter<T>(start?: (emit: (value: T) => void) => () => void): Emitter<T> {
  const listeners = new Set<(value: T) => void>();
  let holds = 0;
  let stop: (() => void) | undefined;
  const emit = (value: T) => {
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch (err) {
        queueMicrotask(() => {
          throw err;
        });
      }
    }
  };
  const ensureStarted = () => {
    if (!stop && start) stop = start(emit);
  };
  const maybeStop = () => {
    if (listeners.size === 0 && holds === 0 && stop) {
      const cleanup = stop;
      stop = undefined;
      cleanup();
    }
  };
  return {
    emit,
    subscribe(listener) {
      listeners.add(listener);
      ensureStarted();
      return subscription(() => {
        listeners.delete(listener);
        maybeStop();
      });
    },
    retain() {
      holds++;
      ensureStarted();
      return subscription(() => {
        holds--;
        maybeStop();
      });
    },
    get size() {
      return listeners.size;
    },
  };
}

/** The host a view-like shim renders: react-native-web's `View`, else a `<div>`. */
export function hostView(): VNodeType {
  return RN.View ?? "div";
}

/** Whether the shims render through react-native-web (React Native mode). */
export function hasReactNative(): boolean {
  return RN.View !== undefined;
}

/** A React Native style (object, array, falsy) merged into one object. */
export function flattenStyle(style: unknown): Record<string, unknown> {
  if (RN.StyleSheet) return { ...RN.StyleSheet.flatten(style) };
  const out: Record<string, unknown> = {};
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.assign(out, value);
  };
  visit(style);
  return out;
}

/** React Native's shorthand style keys, as the CSS properties they set. */
const SHORTHANDS: Readonly<Record<string, readonly string[]>> = {
  paddingHorizontal: ["paddingLeft", "paddingRight"],
  paddingVertical: ["paddingTop", "paddingBottom"],
  marginHorizontal: ["marginLeft", "marginRight"],
  marginVertical: ["marginTop", "marginBottom"],
};

/** A flattened React Native style as a DOM style: the shorthands expanded. */
function domStyle(style: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) {
    const targets = SHORTHANDS[key];
    if (targets) { for (const target of targets) out[target] = value; }
    else out[key] = value;
  }
  return out;
}

/** The DOM defaults a React Native `View` has. */
const VIEW_DEFAULTS: Readonly<Record<string, unknown>> = {
  display: "flex",
  flexDirection: "column",
  position: "relative",
  boxSizing: "border-box",
  minWidth: 0,
  minHeight: 0,
};

/**
 * The `style` prop for {@linkcode hostView}: `[base, style]` for react-native-web, else one
 * DOM style object with a `View`'s flex defaults, `base`, then `style`.
 */
export function viewStyle(style: unknown, base?: Record<string, unknown>): unknown {
  if (hasReactNative()) return base ? [base, style] : style;
  return domStyle({ ...VIEW_DEFAULTS, ...base, ...flattenStyle(style) });
}

/** The overlay colour of a tint, scaled by intensity. */
function tintColor(tint: string, alpha: number): string {
  if (/dark/i.test(tint)) return `rgba(25,25,25,${(alpha * 0.5).toFixed(3)})`;
  if (/light|extraLight/i.test(tint)) return `rgba(255,255,255,${(alpha * 0.6).toFixed(3)})`;
  return `rgba(255,255,255,${(alpha * 0.3).toFixed(3)})`;
}

/** The CSS a blur of `intensity` (0–100) with `tint` needs: a backdrop blur and a tint. */
export function blurStyle(intensity: number, tint: string): Record<string, string> {
  const clamped = Math.max(0, Math.min(100, intensity));
  const filter = `blur(${Math.round(clamped / 5)}px)`;
  return {
    backdropFilter: filter,
    WebkitBackdropFilter: filter,
    backgroundColor: tintColor(tint, clamped / 100),
  };
}
