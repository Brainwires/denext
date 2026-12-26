// The `services/` directory convention: discover `services/**`, put every service (and nested
// supervisor) a file default-exports under one root supervisor named `services`, start it at
// server boot, and stop it on the drain. Mirrors `./job-loader.ts` — runtime discovery, no build
// manifest — and keeps `./supervise.ts` (which service files import) free of the filesystem walk.
//
// Visibility: the root registers a `services` readiness check on `/_denext/health` (down once the
// tree has given up), reports a failure to `instrumentation.ts`'s `onServiceError`, and keeps a
// status snapshot in `<outDir>/services.json` for `denext ui`'s Services page — a file, because
// the UI never runs project code in its own process.

import { join } from "@std/path";
import { registerHealthCheck } from "./health.ts";
import type { OnServiceError } from "./instrumentation.ts";
import { inRootContext } from "./root-context.ts";
import { importModules } from "./module-walk.ts";
import {
  isService,
  isSupervisor,
  nameSupervisor,
  type Service,
  setSupervisionReporter,
  stopAllSupervisors,
  supervise,
  supervisionStatus,
  type Supervisor,
  type SupervisorStatus,
} from "./supervise.ts";

/** The status snapshot's file name, under the build directory (`.denext/services.json`). */
export const SERVICES_SNAPSHOT = "services.json";

/** The snapshot file's shape (what `denext ui` reads). */
export interface ServicesSnapshot {
  /** The serving process. */
  readonly pid: number;
  /** When this snapshot was written (epoch ms). */
  readonly updatedAt: number;
  /** Every top-level supervisor's status. */
  readonly supervisors: readonly SupervisorStatus[];
}

/** How long status changes are coalesced before the snapshot is rewritten (ms). */
const SNAPSHOT_DEBOUNCE_MS = 100;

/** One discovered `services/` module. */
interface Discovered {
  readonly name: string;
  readonly child: Service | Supervisor;
}

/** A module's service: its default export, or a named `service` / `supervisor` export. */
function exported(mod: Record<string, unknown>): unknown {
  return mod.default ?? mod.service ?? mod.supervisor;
}

/**
 * Discover `services/**` under `dir`, importing each module. A missing directory is fine
 * (`[]`); a module that fails to load or exports neither `defineService(...)` nor
 * `supervise(...)` is logged and skipped — a bad service file never takes the server down.
 *
 * @param dir The `services/` directory.
 * @returns The services, sorted by path.
 */
export async function discoverServices(dir: string): Promise<Discovered[]> {
  const found: Discovered[] = [];
  for await (const { rel, name, mod } of importModules(dir, "service")) {
    const child = exported(mod);
    if (isService(child)) {
      found.push({ name, child: { ...child, name: child.name ?? name } });
    } else if (isSupervisor(child)) {
      nameSupervisor(child, name);
      found.push({ name, child });
    } else {
      console.error(
        `denext: services/${rel} does not default-export defineService(...) or supervise(...) — skipped`,
      );
    }
  }
  return found.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/**
 * Keep `<outDir>/services.json` in step with the supervision tree: rewritten (atomically, through
 * a temporary file) at most every {@link SNAPSHOT_DEBOUNCE_MS} after a change. A write that fails
 * (a read-only filesystem, no `--allow-write`) turns the snapshot off — it is never worth a
 * failed service.
 *
 * @param root The supervisor whose changes trigger a write.
 * @param outDir The build directory.
 * @returns Writes the final snapshot and stops watching.
 */
function startSnapshot(root: Supervisor, outDir: string): () => Promise<void> {
  const path = join(outDir, SERVICES_SNAPSHOT);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let broken = false;
  const write = async (): Promise<void> => {
    if (broken) return;
    const snapshot: ServicesSnapshot = {
      pid: Deno.pid,
      updatedAt: Date.now(),
      supervisors: supervisionStatus(),
    };
    try {
      await Deno.mkdir(outDir, { recursive: true });
      const tmp = `${path}.${Deno.pid}.tmp`;
      await Deno.writeTextFile(tmp, JSON.stringify(snapshot, null, 2) + "\n");
      await Deno.rename(tmp, path);
    } catch {
      broken = true;
    }
  };
  // One write at a time, in order: the final write queues behind one still in flight, so the
  // stop resolves only once nothing more will land (an older snapshot never overwrites it).
  let writes = Promise.resolve();
  const queue = (): Promise<void> => writes = writes.then(write);
  const off = root.onStatus(() => {
    if (timer !== undefined) return;
    timer = inRootContext(() =>
      setTimeout(() => {
        timer = undefined;
        void queue();
      }, SNAPSHOT_DEBOUNCE_MS)
    );
  });
  return async () => {
    off();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    await queue();
  };
}

/** What {@linkcode bootServices} needs from the server's boot. */
export interface ServicesBootOptions {
  /** The build directory (`.denext`), where the status snapshot is kept. */
  readonly outDir: string;
  /** The project's `instrumentation.ts` `onServiceError`, when it has one. */
  readonly onServiceError?: OnServiceError;
}

/** What the running `services/` tree needs at shutdown. */
interface RunningServices {
  root: Supervisor;
  stopSnapshot: () => Promise<void>;
  unhealth: () => void;
}

/** Explicit lifecycle coordinating concurrent `bootServices()` and `stopServices()`. */
type ServicesLifecycle =
  | { state: "idle" }
  | { state: "booting"; promise: Promise<Supervisor | null>; stopRequested: boolean }
  | { state: "running"; services: RunningServices }
  | { state: "stopping"; promise: Promise<void> };

let lifecycle: ServicesLifecycle = { state: "idle" };

/**
 * Boot the `services/` tree at server startup: discover `<projectDir>/services/**`, put them under
 * one `one_for_one` root supervisor named `services`, and start it. A no-op — and no log — when
 * the project has no `services/` directory. Idempotent: a second call while one is booting or
 * running shares it.
 *
 * @param projectDir The project root.
 * @param options The build directory and the failure hook.
 * @returns The root supervisor, or `null` when there is nothing to supervise.
 */
export async function bootServices(
  projectDir: string,
  options: ServicesBootOptions,
): Promise<Supervisor | null> {
  while (lifecycle.state === "stopping") {
    await lifecycle.promise;
  }
  if (lifecycle.state === "running") return lifecycle.services.root;
  if (lifecycle.state === "booting") return lifecycle.promise;

  const booting: Extract<ServicesLifecycle, { state: "booting" }> = {
    state: "booting",
    promise: Promise.resolve(null),
    stopRequested: false,
  };
  lifecycle = booting;
  const resetIfStillBooting = () => {
    if (lifecycle === booting) lifecycle = { state: "idle" };
  };
  booting.promise = (async (): Promise<Supervisor | null> => {
    try {
      // Before the early return: a supervisor the app starts itself (from `register()`, say)
      // reports its failure to the same hook as the `services/` tree.
      const hook = options.onServiceError;
      setSupervisionReporter(hook ? (error) => hook(error, { path: error.path }) : null);
      const found = await discoverServices(join(projectDir, "services"));
      if (booting.stopRequested) {
        setSupervisionReporter(null);
        resetIfStillBooting();
        return null;
      }
      if (found.length === 0) {
        resetIfStillBooting();
        return null;
      }
      let root: Supervisor;
      try {
        root = supervise({ name: "services", children: found.map((f) => f.child) });
      } catch (err) {
        // Two files naming their service alike, or a supervisor nested twice: refuse the tree,
        // never the server.
        console.error("denext: the services/ tree is invalid — no service started:", err);
        resetIfStillBooting();
        return null;
      }
      const unhealth = registerHealthCheck("services", () => root.status().state !== "failed");
      const stopSnapshot = startSnapshot(root, options.outDir);
      const services: RunningServices = { root, stopSnapshot, unhealth };
      if (booting.stopRequested) {
        unhealth();
        await stopSnapshot();
        setSupervisionReporter(null);
        resetIfStillBooting();
        return null;
      }
      await inRootContext(() => root.start());
      if (booting.stopRequested) {
        await root.stop();
        unhealth();
        await stopSnapshot();
        setSupervisionReporter(null);
        resetIfStillBooting();
        return null;
      }
      lifecycle = { state: "running", services };
      console.log(`  ${found.length} service(s) supervised`);
      return root;
    } catch (err) {
      resetIfStillBooting();
      throw err;
    }
  })();
  return booting.promise;
}

/**
 * Stop every supervisor — the `services/` tree and any an app started itself — in reverse start
 * order, then write the final status snapshot. The server drain calls it once in-flight requests
 * have finished, before plugin teardowns (a service may still use what a plugin holds open). A
 * call made while a boot or stop is in progress waits for it to settle cleanly.
 *
 * @returns Resolves once every supervisor has stopped and the snapshot is written.
 */
export function stopServices(): Promise<void> {
  if (lifecycle.state === "stopping") return lifecycle.promise;
  let waitBoot: Promise<unknown> | null = null;
  let current: RunningServices | null = null;
  if (lifecycle.state === "booting") {
    lifecycle.stopRequested = true;
    waitBoot = lifecycle.promise;
  } else if (lifecycle.state === "running") {
    current = lifecycle.services;
  }
  const stopPromise = (async () => {
    if (waitBoot) await waitBoot.catch(() => {});
    await stopEverything(current);
  })().finally(() => {
    if (lifecycle.state === "stopping" && lifecycle.promise === stopPromise) {
      lifecycle = { state: "idle" };
    }
  });
  lifecycle = { state: "stopping", promise: stopPromise };
  return stopPromise;
}

async function stopEverything(current: RunningServices | null): Promise<void> {
  await stopAllSupervisors();
  setSupervisionReporter(null);
  if (!current) return;
  current.unhealth();
  await current.stopSnapshot();
}
