// Shared dev-server attach orchestration for the `denext desktop dev` and `denext mobile dev`
// verbs (the "Metro model"): start (or attach to) a `denext dev` server, spawn child processes,
// and wait for a shutdown signal. Both verbs drove identical copies of this; extracting it here
// keeps their behaviour byte-for-byte while the verb-specific parts (the desktop window / proxy
// env seam, the Capacitor config edit + restore-on-exit) stay in their own modules.
//
// These are CLI-layer concerns (spawning `denext dev` as a subprocess, trapping SIGINT/SIGTERM),
// so they live beside the other command helpers rather than in `src/build`. The injectable cores
// (`runDesktopDev` / `runMobileDev`) take the results below through their `deps`, so tests still
// never spawn a real server or process.

import { join } from "@std/path";
import { denoExecutable } from "../build/bundle.ts";
import { DEV_TOKEN_ENV, newDevToken, withDevTokenParam } from "../build/dev-server/dev-token.ts";
import { isLoopbackHost } from "../utils/loopback.ts";
import { cliInvocation } from "../ui/proc.ts";
import { SHUTDOWN_SIGNALS } from "./shutdown.ts";

/**
 * A `denext dev` server a verb started or attached to. Structurally identical to (and assignable
 * to) both `MobileDevServer` and `DesktopDevServer`, which the injectable cores consume.
 */
export interface DevServerHandle {
  /** The URL a client loads / proxies to (`http://localhost:3000`). */
  readonly url: string;
  /** True when a server was already answering there (it is left running on exit). */
  readonly attached: boolean;
  /** Resolves when the server ends by itself. */
  readonly finished: Promise<void>;
  /** Stop the server (a no-op for an attached one). */
  stop(): Promise<void>;
}

/** A spawned child process reduced to `{ finished, stop }`, plus a synchronous exit probe. */
interface SpawnedChild {
  /** Resolves when the child exits (closed, or killed). */
  readonly finished: Promise<void>;
  /** SIGTERM the child and await its exit. */
  stop(): Promise<void>;
  /** Whether the child has already exited (for a poll loop). */
  hasExited(): boolean;
}

/** Whether anything answers HTTP at `url` within a second. */
async function answersHttp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "manual" });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/**
 * The re-exec loop guards `run-verb.ts` sets once THIS process runs under its CSS / module config.
 * A `denext dev` child must not inherit them: it would skip its own re-exec and load the app
 * without the merged import map (`Import "…" not a dependency` for a project with a stylesheet).
 */
export const REEXEC_GUARD_ENV: readonly string[] = ["DENEXT_CSS_ACTIVE", "DENEXT_MODULE_ACTIVE"];

/**
 * The environment a `denext dev` child starts with: `parent` without the re-exec guards
 * ({@linkcode REEXEC_GUARD_ENV}), plus `extra`.
 *
 * @param parent This process's environment (`Deno.env.toObject()`).
 * @param extra Variables to add (the dev session token).
 * @returns The child's whole environment.
 */
export function devChildEnv(
  parent: Record<string, string>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env = { ...parent };
  for (const name of REEXEC_GUARD_ENV) delete env[name];
  return { ...env, ...extra };
}

/**
 * Spawn `deno <args>` in `cwd` (inheriting stdout/stderr), reduced to `{ finished, stop }`.
 * `stop` sends SIGTERM and awaits exit; a child already gone is ignored. `finished` resolves on
 * exit, and `hasExited()` reports it synchronously for a poll loop.
 *
 * @param args The `deno` arguments (e.g. `["dev", project, …]` or `["desktop", entry]`).
 * @param opts The child's cwd, stdin disposition, and any extra env.
 */
function spawnDenoChild(
  args: string[],
  opts: {
    cwd: string;
    stdin: "null" | "inherit";
    env?: Record<string, string>;
    /** `env` is the child's whole environment (nothing inherited). */
    clearEnv?: boolean;
  },
): SpawnedChild {
  const child = new Deno.Command(denoExecutable(), {
    args,
    cwd: opts.cwd,
    env: opts.env,
    clearEnv: opts.clearEnv === true,
    stdin: opts.stdin,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  let exited = false;
  const finished = child.status.then(() => void (exited = true));
  const stop = async () => {
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    await child.status;
  };
  return { finished, stop, hasExited: () => exited };
}

/**
 * Start `denext dev` for the project on the target host and port (strict, so the URL is known),
 * or attach to a server already answering there. Polls until it answers. An attached server's
 * `stop` is a no-op, so the caller's core leaves it running.
 *
 * @param project The project directory (the child's cwd, and the `denext dev` positional).
 * @param host The host to bind and proxy to.
 * @param url The full dev-server URL (its port is the `--port`). For a non-loopback host the
 *   returned handle's `url` also carries the session token (`?__denext_dev=…`).
 * @throws {Error} When the spawned server neither answers within 120s nor exits.
 */
export async function startOrAttachDevServer(
  project: string,
  host: string,
  url: string,
): Promise<DevServerHandle> {
  const port = new URL(url).port;
  // A network bind needs the session token on every request from the device: the URL handed
  // back carries it. Attached, it is the running server's (from its `.denext/dev.json`).
  const network = !isLoopbackHost(new URL(url).hostname);
  if (await answersHttp(url)) {
    const token = network ? runningDevToken(project) : undefined;
    return {
      url: withDevTokenParam(url, token),
      attached: true,
      finished: new Promise(() => {}),
      stop: () => Promise.resolve(),
    };
  }
  const token = network ? newDevToken() : undefined;
  const { finished, stop, hasExited } = spawnDenoChild(
    [...cliInvocation({ dir: project }), "dev", project, "--host", host, "--port", port],
    {
      cwd: project,
      stdin: "null",
      // Never the re-exec guards of this process: the dev server re-execs under its own config.
      env: devChildEnv(Deno.env.toObject(), token ? { [DEV_TOKEN_ENV]: token } : {}),
      clearEnv: true,
    },
  );
  for (const deadline = Date.now() + 120_000; !(await answersHttp(url));) {
    if (hasExited() || Date.now() > deadline) {
      await stop();
      throw new Error(`the dev server did not come up at ${url}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { url: withDevTokenParam(url, token), attached: false, finished, stop };
}

/** The session token a running `denext dev` in `project` published, if any. */
function runningDevToken(project: string): string | undefined {
  try {
    const info = JSON.parse(Deno.readTextFileSync(join(project, ".denext", "dev.json")));
    return typeof info?.token === "string" ? info.token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves on the first Ctrl-C / SIGTERM (and stops listening). A session that ends another way
 * (its window closed, its server gone) aborts `until`: the listeners go then, and the promise never
 * settles. A listener left behind keeps the process's event loop alive and swallows the next
 * Ctrl-C.
 *
 * @param until Stops listening when it aborts.
 * @returns Settles on the signal.
 */
export function waitForShutdownSignal(until?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (until?.aborted) return;
    let active = true;
    const added: Deno.Signal[] = [];
    const remove = () => {
      if (!active) return;
      active = false;
      for (const signal of added) {
        try {
          Deno.removeSignalListener(signal, handler);
        } catch { /* already removed */ }
      }
      until?.removeEventListener("abort", remove);
    };
    const handler = () => {
      remove();
      done();
    };
    for (const signal of SHUTDOWN_SIGNALS) {
      try {
        Deno.addSignalListener(signal, handler);
        added.push(signal);
      } catch { /* signal unsupported on this platform */ }
    }
    until?.addEventListener("abort", remove, { once: true });
  });
}
