// Client-reconciler seam for the React class-component runtime. The reconciler calls
// class support THROUGH this null-default slot so its prod-shipped modules never
// statically import src/compat/class-component.ts (the reconciler half, ~2.5 KB). That
// module ships as the on-demand `denext/class-runtime` chunk: the generated route/Flight
// entry installs it statically when the build scan saw a class in the app's own sources,
// and otherwise loads it (`loadClassRuntime`, class-loader.ts) before hydrating when the
// server-rendered document carries the `#__denext_classes` marker — so a function-only
// page never fetches it, the same lever the DevTools-bridge and Live seams use.
//
// A top-level self-install in class-component.ts is impossible: the `Component` base the
// `react` alias imports lives in class-base.ts precisely so nothing in the main graph
// references the runtime module. Hence the install is entry-emitted (or lazily loaded).

// Types only — and from the EAGER base module: a type edge to class-component.ts would make the
// bundler treat the on-demand runtime as shared by the main graph and hoist it out of its chunk.
import type {
  ClassInstanceFields,
  ClassRenderResult,
  ReconcilerInstance,
} from "../../compat/class-base.ts";
import { type Fiber, fiberExt } from "./fiber.ts";

/** The class-runtime functions the client reconciler calls. Supplied by class-runtime.ts. */
export interface ClassSupport {
  handleClassError(
    inst: ReconcilerInstance,
    error: unknown,
    info: { componentStack?: string },
  ): boolean;
  renderClassInstance(inst: ReconcilerInstance): ClassRenderResult;
  hasErrorLifecycle(type: unknown): boolean;
  captureSnapshot(inst: ReconcilerInstance): void;
  unmountClassInstance(inst: ReconcilerInstance): void;
  /** A hidden boundary hides (`componentWillUnmount`) or shows again (`componentDidMount`) it. */
  setClassVisible(inst: ReconcilerInstance, visible: boolean): void;
}

/**
 * Reconciler helpers handed to the on-demand `denext/class-runtime` chunk so it has zero
 * static runtime imports (matching fragment-ref-support.ts's injection pattern and avoiding
 * a split chunk for shared fiber/class-support modules).
 */
export interface ClassRuntimeHost {
  setClassSupport(s: ClassSupport | null): void;
  // deno-lint-ignore no-explicit-any -- matches the reconciler's Fiber/Instance type.
  getClassScheduleUpdate(): (inst: any) => void;
  fiberExt(f: Fiber): ClassInstanceFields;
}

let support: ClassSupport | null = null;

/** Install (or clear, with `null`) the class runtime. Called by installClassSupport(). */
export function setClassSupport(s: ClassSupport | null): void {
  support = s;
}

/** The installed class runtime, or null in a function-only bundle. */
export function getClassSupport(): ClassSupport | null {
  return support;
}

// Reverse dependency: class `setState`/`forceUpdate` re-render via the reconciler's
// scheduler. The reconciler injects it here at init; class-runtime.ts reads it. Kept in
// the seam so neither side statically imports the other. No-op default (safe on the SSR
// render path, which never schedules a client update).
// deno-lint-ignore no-explicit-any -- matches the reconciler's Fiber/Instance type.
let classScheduleUpdate: (inst: any) => void = () => {};

/** Reconciler host object passed to `denext/class-runtime`'s `installClassSupport(host)`. */
const CLASS_RUNTIME_HOST: ClassRuntimeHost = {
  setClassSupport,
  getClassScheduleUpdate,
  fiberExt,
};

/** Return the reconciler host helpers for the on-demand `denext/class-runtime` chunk. */
export function getClassRuntimeHost(): ClassRuntimeHost {
  return CLASS_RUNTIME_HOST;
}

/** Register the reconciler's `scheduleUpdate` for class setState/forceUpdate (at init). */
// deno-lint-ignore no-explicit-any -- matches the reconciler's Fiber/Instance type.
export function setClassScheduleUpdate(fn: (inst: any) => void): void {
  classScheduleUpdate = fn;
  const g = globalThis as {
    __dnxClassHost?: ClassRuntimeHost;
    __dnxClassInstall?: (host: ClassRuntimeHost) => void;
  };
  g.__dnxClassHost = CLASS_RUNTIME_HOST;
  if (g.__dnxClassInstall) {
    const install = g.__dnxClassInstall;
    g.__dnxClassInstall = undefined;
    install(CLASS_RUNTIME_HOST);
  }
}

/** The reconciler's `scheduleUpdate`, for class-runtime.ts's setState/forceUpdate. */
// deno-lint-ignore no-explicit-any -- matches the reconciler's Fiber/Instance type.
export function getClassScheduleUpdate(): (inst: any) => void {
  return classScheduleUpdate;
}
