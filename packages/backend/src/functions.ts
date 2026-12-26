// Edge Functions: `backend({ functions })` serves `functions/<name>.ts` (or
// `functions/<name>/index.ts`) at `/functions/v1/<name>` — the path and request shape
// supabase-js's `functions.invoke(name, { body, headers, method })` uses, so a Supabase function
// runs unchanged: a module that calls `Deno.serve(handler)`, or one that default-exports a
// handler.
//
// Isolation: each function runs in a Deno Worker of its own (`functions-worker.ts`), started on
// its first request and kept warm — its own globals, its own module graph (a function cannot
// reach the app's in-memory state, nor another function's), and with `permissions` (behind
// Deno's `--unstable-worker-options`) its own sandbox. A worker that throws outside a request
// is replaced on the next one; under `denext dev` an edit in the functions directory restarts
// the workers.
//
// Like Supabase, a function requires a valid caller by default (`verifyJwt`): a request with no
// identity gets 401 before the function runs. `verifyJwt: false` (for the whole directory or one
// function) lets anyone call it — a webhook receiver, say. A CORS preflight (`OPTIONS`) is always
// passed through unchecked, as Supabase does: the function answers it (see the docs' corsHeaders
// recipe). A cookie-authenticated write follows denext's Server Actions rule (`csrf()`), so a
// cross-site page cannot invoke a function with a visitor's cookies.

import {
  type DeployedFunction,
  installFunctionsAdmin,
  InvocationRing,
  recorded,
} from "./functions-admin.ts";
import { join, resolve, toFileUrl } from "@std/path";
import {
  clientIp,
  csrf,
  localServerOrigin,
  type PluginContext,
  readCappedBody,
  STALLED,
  TOO_LARGE,
} from "@denext/denext/server";
import { nativeBearerToken } from "@denext/auth";
import type { HostMessage, WorkerMessage } from "./functions-protocol.ts";
import { positiveOption } from "./options.ts";
import { isIdentityError, resolveIdentity } from "./identity.ts";

/** One function's settings, `backend({ functions: { functions: { <name>: … } } })`. */
export interface FunctionConfig {
  /**
   * Require a valid caller (a signed-in session, or — once the Supabase-compatible keys are
   * configured — a valid access token or API key) before the function runs. Default: the
   * directory's `verifyJwt` (itself `true`).
   */
  verifyJwt?: boolean;
  /** The longest one request may run, in milliseconds (default: the directory's). */
  timeoutMs?: number;
  /** Environment variables this function reads from `Deno.env`, over the process's own. */
  env?: Record<string, string>;
  /**
   * The worker's permissions (`Deno.PermissionOptions`, e.g. `{ net: true, env: true, read:
   * false }`); by default the worker has the server's. Needs Deno's worker options: list
   * `"worker-options"` in `deno.json`'s `unstable` (the plugin refuses to start otherwise —
   * without it Deno would exit the process on the first request).
   */
  permissions?: "inherit" | "none" | Record<string, unknown>;
  /** This function's worker heap cap in megabytes (default: the directory's `memoryMb`). */
  memoryMb?: number;
}

/** `backend({ functions })`: Edge Functions. */
export interface FunctionsOptions {
  /**
   * The directory holding the functions, relative to the project (default `"functions"`, or
   * `"supabase/functions"` when only that exists). A function is `<dir>/<name>.ts` or
   * `<dir>/<name>/index.ts`; entries starting with `_` or `.` (`_shared/`) are not functions.
   */
  dir?: string;
  /** Where the functions are served, app-relative (default `"/functions/v1"`). */
  basePath?: string;
  /** Require a valid caller for every function unless it says otherwise (default `true`). */
  verifyJwt?: boolean;
  /** The longest one request may run, in milliseconds (default 150 000, Supabase's free tier). */
  timeoutMs?: number;
  /** The largest request body passed to a function, in bytes (default 20 MiB). */
  maxBodyBytes?: number;
  /**
   * Each function worker's JavaScript heap cap, in megabytes (`new Worker(…, { deno: { memoryMb }
   * })`, denext's Deno; stock Deno has no such option). A worker over it is terminated: its in-flight
   * requests answer `546 WORKER_LIMIT`, as Supabase's edge runtime does, and the next request
   * starts a fresh one. Memory outside the heap is not counted. Needs Deno's worker options:
   * list `"worker-options"` in `deno.json`'s `unstable` (the plugin refuses to start otherwise).
   * Default: no cap.
   */
  memoryMb?: number;
  /** Environment variables every function reads from `Deno.env`, over the process's own. */
  env?: Record<string, string>;
  /**
   * The URL functions read as `SUPABASE_URL` (the `SUPABASE_URL` env var wins). Default: the app's
   * `canonicalOrigin` (or `DENEXT_CANONICAL_ORIGIN`) plus its `basePath`, else the address the
   * server listens on as this machine reaches it (`http://127.0.0.1:<port>`) — never a request's
   * `Host`, which a client chooses: a worker keeps its environment for life, beside the service
   * key.
   */
  url?: string;
  /** Per-function settings, by name. */
  functions?: Record<string, FunctionConfig>;
}

/** Validated `functions` options. */
export interface ResolvedFunctions {
  /** The directory as configured (relative), or `undefined` for the default. */
  dir: string | undefined;
  /** The route prefix (leading `/`, no trailing one). */
  basePath: string;
  /** The default for `verifyJwt`. */
  verifyJwt: boolean;
  /** The default timeout (ms). */
  timeoutMs: number;
  /** The body cap. */
  maxBodyBytes: number;
  /** The default worker heap cap (MB), or `undefined` for none. */
  memoryMb: number | undefined;
  /** The shared env overlay. */
  env: Record<string, string>;
  /** The public URL, when configured. */
  url: string | undefined;
  /** Per-function settings. */
  functions: Record<string, FunctionConfig>;
}

/** A function name: what Supabase allows in a slug. */
const FUNCTION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkEnv(env: unknown, where: string): Record<string, string> {
  if (env === undefined) return {};
  if (
    typeof env !== "object" || env === null ||
    Object.values(env).some((v) => typeof v !== "string")
  ) {
    throw new TypeError(`backend(): ${where} must map names to strings`);
  }
  return { ...env as Record<string, string> };
}

/** An optional positive whole number, validated, or `undefined` when unset. */
function optionalPositive(value: number | undefined, name: string): number | undefined {
  return value === undefined ? undefined : positiveOption(value, 1, `backend(): ${name}`);
}

/** One function's settings, validated (`undefined` limits left out). */
function resolveFunctionConfig(name: string, config: FunctionConfig): FunctionConfig {
  if (!FUNCTION_NAME.test(name)) {
    throw new TypeError(`backend(): functions.functions: ${JSON.stringify(name)} is not a name`);
  }
  const where = `functions.functions.${name}`;
  const timeoutMs = optionalPositive(config.timeoutMs, `${where}.timeoutMs`);
  const memoryMb = optionalPositive(config.memoryMb, `${where}.memoryMb`);
  return {
    ...config,
    env: checkEnv(config.env, `${where}.env`),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(memoryMb === undefined ? {} : { memoryMb }),
  };
}

/**
 * Validate `backend({ functions })` and apply the defaults.
 *
 * @param o The options.
 * @returns The resolved options.
 * @throws {TypeError} For a bad path, limit, name or env map.
 */
export function resolveFunctions(o: FunctionsOptions): ResolvedFunctions {
  const basePath = (o.basePath ?? "/functions/v1").replace(/\/+$/, "");
  if (!/^\/[A-Za-z0-9._~\-/]*$/.test(basePath) || basePath === "") {
    throw new TypeError(
      `backend(): functions.basePath must be an absolute path such as "/functions/v1"`,
    );
  }
  if (o.dir !== undefined && (typeof o.dir !== "string" || o.dir === "")) {
    throw new TypeError("backend(): functions.dir must be a directory path");
  }
  const functions: Record<string, FunctionConfig> = {};
  for (const [name, config] of Object.entries(o.functions ?? {})) {
    functions[name] = resolveFunctionConfig(name, config);
  }
  return {
    dir: o.dir,
    basePath,
    verifyJwt: o.verifyJwt ?? true,
    timeoutMs: positiveOption(o.timeoutMs, 150_000, "backend(): functions.timeoutMs"),
    maxBodyBytes: positiveOption(
      o.maxBodyBytes,
      20 * 1024 * 1024,
      "backend(): functions.maxBodyBytes",
    ),
    memoryMb: optionalPositive(o.memoryMb, "functions.memoryMb"),
    env: checkEnv(o.env, "functions.env"),
    url: o.url?.replace(/\/+$/, ""),
    functions,
  };
}

// ── Discovery ────────────────────────────────────────────────────────────────

const ENTRY_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/**
 * The functions directory: the configured one, else `functions/`, else `supabase/functions/`
 * when only that exists (a project moved from the Supabase CLI layout).
 *
 * @param projectRoot The project.
 * @param dir The configured directory.
 * @returns The absolute directory (it may not exist).
 */
export async function functionsDir(projectRoot: string, dir: string | undefined): Promise<string> {
  if (dir !== undefined) return resolve(projectRoot, dir);
  const plain = join(projectRoot, "functions");
  if (await isDirectory(plain)) return plain;
  const supabase = join(projectRoot, "supabase", "functions");
  return (await isDirectory(supabase)) ? supabase : plain;
}

/**
 * The functions in `dir`: `<name>.ts` (or `.tsx`, `.js`, `.jsx`, `.mjs`) and `<name>/index.ts`
 * (same extensions), by name. Names starting with `_` or `.` and names that are not slugs are
 * skipped. A missing directory has none.
 *
 * @param dir The directory.
 * @returns Each function's entry module path, sorted by name.
 */
export async function discoverFunctions(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const entries: Deno.DirEntry[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) entries.push(entry);
  } catch {
    return found;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const named = entry.isDirectory
      ? await directoryFunction(dir, entry.name)
      : fileFunction(dir, entry.name);
    if (named && !found.has(named[0])) found.set(named[0], named[1]);
  }
  return found;
}

/** `<dir>/<name>/index.<ext>` as `[name, path]`, or `null`. */
async function directoryFunction(dir: string, name: string): Promise<[string, string] | null> {
  if (!FUNCTION_NAME.test(name)) return null;
  for (const ext of ENTRY_EXTENSIONS) {
    const path = join(dir, name, `index${ext}`);
    if (await isFile(path)) return [name, path];
  }
  return null;
}

/** `<dir>/<name>.<ext>` as `[name, path]`, or `null` (not a module, a test or a `.d.ts`). */
function fileFunction(dir: string, file: string): [string, string] | null {
  const ext = ENTRY_EXTENSIONS.find((e) => file.endsWith(e));
  if (!ext || file.endsWith(".d.ts") || /\.(test|spec)\./.test(file)) return null;
  const name = file.slice(0, -ext.length);
  return FUNCTION_NAME.test(name) ? [name, join(dir, file)] : null;
}

// ── The worker host ──────────────────────────────────────────────────────────

/** How a function host starts a worker (injectable for tests). */
export type WorkerFactory = (url: URL, options: WorkerOptions) => Worker;

/** The worker's bootstrap module. */
const WORKER_URL = new URL("./functions-worker.ts", import.meta.url);

/** What a caller is told when the function threw or its worker died. */
const WORKER_ERROR_MESSAGE = "Function exited due to an error (please check logs)";

/** The runtime's error for a worker past its `deno.memoryMb` (denext's Deno). */
const MEMORY_LIMIT = /reaching memory limit/;

/** Supabase's answer for a function stopped by a resource limit. */
const WORKER_LIMIT: [status: number, code: string, message: string] = [
  546,
  "WORKER_LIMIT",
  "Function failed due to not having enough compute resources (please check logs)",
];

/** What a caller is told when the function ran past its wall-clock limit. */
const WORKER_TIMEOUT_MESSAGE = "Function exceeded its wall-clock limit";

/**
 * How long a worker has to acknowledge an abort before it is terminated and replaced (ms). A
 * worker stuck in synchronous code (`while (true) {}`) cannot answer, so it would otherwise keep
 * its thread at 100 % CPU and time out every later call.
 */
const ABORT_GRACE_MS = 1000;

/** A JSON error response, in the shape Supabase's relay answers with. */
function relayError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ code, message }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

type Pending = {
  resolve(response: Response): void;
  timer: ReturnType<typeof setTimeout>;
  /** Detach the request's abort listener once the call completes or fails. */
  cleanup?: () => void;
  /** Fail this request (no response yet) or end its stream with an error. */
  fail(status: number, code: string, message: string): void;
  phase: "awaiting_head" | "streaming" | "null_body" | "done";
  stream?: ReadableStreamDefaultController<Uint8Array>;
};

type ActiveWorkerState =
  | { kind: "booting"; worker: Worker; ready: Promise<Worker> }
  | { kind: "ready"; worker: Worker };

type HostState =
  | { kind: "cold" }
  | ActiveWorkerState
  | { kind: "retiring"; inner: ActiveWorkerState }
  | { kind: "retired" };

/** What one request carries into the worker. */
export interface FunctionCall {
  url: string;
  method: string;
  headers: [string, string][];
  body: ArrayBuffer | null;
  remote?: string;
  signal?: AbortSignal;
}

/**
 * One function's worker: started on the first call, kept warm, replaced after it dies. Calls
 * are multiplexed over the one worker by id.
 */
export class FunctionHost {
  readonly name: string;
  readonly #module: string;
  readonly #permissions: FunctionConfig["permissions"];
  readonly #spawn: WorkerFactory;
  readonly #memoryMb: number | undefined;
  #state: HostState = { kind: "cold" };
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  /** Aborts posted to the worker and not yet acknowledged, by request id. */
  readonly #unacked = new Map<number, ReturnType<typeof setTimeout>>();
  /** Calls waiting for the worker to start (not yet registered in `#pending`). */
  #booting = 0;

  /**
   * A host for one function.
   *
   * @param name The function's name.
   * @param modulePath Its entry module (absolute path).
   * @param permissions The worker's permissions (`undefined`: inherit).
   * @param spawn Starts a worker.
   * @param memoryMb The worker's heap cap in megabytes (`undefined`: none).
   */
  constructor(
    name: string,
    modulePath: string,
    permissions: FunctionConfig["permissions"],
    spawn: WorkerFactory = (url, options) => new Worker(url, options),
    memoryMb?: number,
  ) {
    this.name = name;
    this.#module = toFileUrl(modulePath).href;
    this.#permissions = permissions;
    this.#spawn = spawn;
    this.#memoryMb = memoryMb;
  }

  #activeState(): ActiveWorkerState | undefined {
    if (this.#state.kind === "booting" || this.#state.kind === "ready") return this.#state;
    if (this.#state.kind === "retiring") return this.#state.inner;
    return undefined;
  }

  /** Whether a worker is running (or starting). */
  get running(): boolean {
    return this.#activeState() !== undefined;
  }

  #start(env: Record<string, string>): { kind: "booting"; worker: Worker; ready: Promise<Worker> } {
    const options: WorkerOptions & { deno?: { permissions?: unknown; memoryMb?: number } } = {
      type: "module",
      name: `function:${this.name}`,
    };
    const deno = {
      ...(this.#permissions !== undefined ? { permissions: this.#permissions } : {}),
      ...(this.#memoryMb !== undefined ? { memoryMb: this.#memoryMb } : {}),
    };
    if (Object.keys(deno).length > 0) options.deno = deno;
    const worker = this.#spawn(WORKER_URL, options);
    const ready = new Promise<Worker>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
        const message = event.data;
        if (message.t === "ready") {
          if (this.#state.kind === "booting" && this.#state.worker === worker) {
            this.#state = { kind: "ready", worker };
          } else if (
            this.#state.kind === "retiring" && this.#state.inner.kind === "booting" &&
            this.#state.inner.worker === worker
          ) {
            this.#state = { kind: "retiring", inner: { kind: "ready", worker } };
          }
          resolve(worker);
        } else if (message.t === "fail") {
          reject(new Error(message.message));
          this.#die(worker);
        } else {
          this.#onMessage(worker, message);
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        console.error(`[@denext/backend] function ${this.name}: ${event.message}`);
        reject(new Error(event.message));
        this.#die(worker, MEMORY_LIMIT.test(event.message ?? "") ? WORKER_LIMIT : undefined);
      };
      worker.onmessageerror = () => {
        reject(new Error("unreadable message from the worker"));
        this.#die(worker);
      };
    });
    ready.catch(() => {});
    const booting: { kind: "booting"; worker: Worker; ready: Promise<Worker> } = {
      kind: "booting",
      worker,
      ready,
    };
    this.#state = booting;
    try {
      worker.postMessage({ t: "init", module: this.#module, env } satisfies HostMessage);
    } catch (error) {
      this.#die(worker);
      throw error;
    }
    return booting;
  }

  /**
   * The worker is gone: fail what it was serving (with `failure`); the next call starts a new
   * one.
   */
  #die(
    worker: Worker,
    failure: [status: number, code: string, message: string] = [
      500,
      "WORKER_ERROR",
      WORKER_ERROR_MESSAGE,
    ],
  ): void {
    const active = this.#activeState();
    if (!active || active.worker !== worker) return;
    this.#state = this.#state.kind === "retiring" ? { kind: "retired" } : { kind: "cold" };
    worker.terminate();
    for (const timer of this.#unacked.values()) clearTimeout(timer);
    this.#unacked.clear();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.fail(...failure);
    }
    this.#pending.clear();
  }

  #onMessage(worker: Worker, message: WorkerMessage): void {
    if (this.#activeState()?.worker !== worker) return;
    if (!("id" in message)) return;
    if (message.t === "aborted") {
      clearTimeout(this.#unacked.get(message.id));
      this.#unacked.delete(message.id);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (pending) this.#handlers[message.t]?.(pending, message as never);
  }

  /** What each per-request message does to its request. */
  readonly #handlers: {
    [T in Exclude<WorkerMessage["t"], "ready" | "fail" | "aborted">]: (
      pending: Pending,
      message: Extract<WorkerMessage, { t: T }>,
    ) => void;
  } = {
    head: (pending, message) => {
      if (pending.phase !== "awaiting_head") return;
      if (nullBodyStatus(message.status)) {
        pending.phase = "null_body";
        pending.resolve(
          new Response(null, {
            status: message.status,
            statusText: message.statusText,
            headers: message.headers,
          }),
        );
        return;
      }
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
        },
        cancel: () => this.#abort(message.id),
      });
      pending.phase = "streaming";
      pending.stream = controller;
      pending.resolve(
        new Response(body, {
          status: message.status,
          statusText: message.statusText,
          headers: message.headers,
        }),
      );
    },
    chunk: (pending, message) => {
      if (pending.phase !== "streaming") return;
      quietly(() => pending.stream?.enqueue(message.data));
    },
    end: (pending, message) => {
      if (pending.phase === "awaiting_head") {
        pending.fail(500, "WORKER_ERROR", WORKER_ERROR_MESSAGE);
        this.#finish(message.id);
        return;
      }
      const stream = pending.phase === "streaming" ? pending.stream : undefined;
      pending.phase = "done";
      this.#finish(message.id);
      quietly(() => stream?.close());
    },
    error: (pending, message) => {
      console.error(`[@denext/backend] function ${this.name}: ${message.message}`);
      pending.fail(500, "WORKER_ERROR", WORKER_ERROR_MESSAGE);
      this.#finish(message.id);
    },
  };

  #finish(id: number): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.cleanup?.();
    this.#pending.delete(id);
    this.#stopIfRetired();
  }

  #stopIfRetired(): void {
    if (this.#state.kind === "retiring" && this.#pending.size === 0 && this.#booting === 0) {
      this.#die(this.#state.inner.worker);
    }
  }

  /**
   * Stop the worker once the requests it is serving finish (an edit under `denext dev`: the next
   * request goes to a new host, and nothing in flight is cut off).
   */
  retire(): void {
    if (this.#state.kind === "cold") {
      this.#state = { kind: "retired" };
      return;
    }
    if (this.#state.kind === "retired") return;
    if (this.#state.kind === "booting" || this.#state.kind === "ready") {
      this.#state = { kind: "retiring", inner: this.#state };
    }
    this.#stopIfRetired();
  }

  /**
   * Abort request `id` in the worker. A worker that does not acknowledge within the grace period
   * is busy in synchronous code: it is terminated and replaced, and the other requests it was
   * serving fail with a timeout.
   */
  #abort(id: number): void {
    if (!this.#pending.has(id)) return;
    this.#finish(id);
    const worker = this.#activeState()?.worker;
    if (!worker) return;
    try {
      worker.postMessage({ t: "abort", id } satisfies HostMessage);
    } catch {
      this.#die(worker);
      return;
    }
    this.#unacked.set(
      id,
      setTimeout(() => {
        this.#unacked.delete(id);
        console.error(
          `[@denext/backend] function ${this.name}: the worker did not stop after an abort; replacing it`,
        );
        this.#die(worker, [504, "WORKER_TIMEOUT", WORKER_TIMEOUT_MESSAGE]);
      }, ABORT_GRACE_MS),
    );
  }

  /**
   * Run one request on the function.
   *
   * @param call The request, its body buffered.
   * @param env The env overlay a new worker starts with.
   * @param timeoutMs The wall-clock limit.
   * @returns The function's response (its body streams), or a relay error.
   */
  async call(
    call: FunctionCall,
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<Response> {
    if (this.#state.kind === "retired" || this.#state.kind === "retiring") {
      return relayError(503, "WORKER_CRASHED", WORKER_ERROR_MESSAGE);
    }
    let worker: Worker;
    if (this.#state.kind === "ready") {
      worker = this.#state.worker;
    } else {
      let booting: { kind: "booting"; worker: Worker; ready: Promise<Worker> };
      if (this.#state.kind === "cold") {
        try {
          booting = this.#start(env);
        } catch (error) {
          console.error(`[@denext/backend] function ${this.name} failed to start:`, error);
          this.#stopIfRetired();
          return relayError(503, "BOOT_ERROR", "Function failed to start (please check logs)");
        }
      } else {
        booting = this.#state;
      }
      this.#booting++;
      try {
        worker = await booting.ready;
      } catch (error) {
        this.#booting--;
        console.error(`[@denext/backend] function ${this.name} failed to start:`, error);
        this.#stopIfRetired();
        return relayError(503, "BOOT_ERROR", "Function failed to start (please check logs)");
      }
      // Verify the worker we awaited is still the active worker (never post to a freshly-spawned
      // uninitialized replacement after a crash/restart).
      if (call.signal?.aborted) {
        this.#booting--;
        this.#stopIfRetired();
        return relayError(499, "CLIENT_CLOSED", "the client closed the request");
      }
      if (this.#activeState()?.worker !== worker) {
        this.#booting--;
        this.#stopIfRetired();
        return relayError(503, "WORKER_CRASHED", WORKER_ERROR_MESSAGE);
      }
      const response = this.#dispatch(worker, call, timeoutMs, () => {
        this.#booting--;
      });
      return await response;
    }
    if (call.signal?.aborted) {
      this.#stopIfRetired();
      return relayError(499, "CLIENT_CLOSED", "the client closed the request");
    }
    return await this.#dispatch(worker, call, timeoutMs);
  }

  #dispatch(
    worker: Worker,
    call: FunctionCall,
    timeoutMs: number,
    afterRegistered?: () => void,
  ): Promise<Response> {
    const id = this.#nextId++;
    return new Promise<Response>((resolve) => {
      const pending: Pending = {
        resolve,
        phase: "awaiting_head",
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        fail: (status, code, message) => {
          if (pending.phase === "awaiting_head") {
            pending.phase = "done";
            resolve(relayError(status, code, message));
          } else if (pending.phase === "streaming") {
            pending.phase = "done";
            try {
              pending.stream?.error(new Error(message));
            } catch {
              // Already closed.
            }
          }
        },
      };
      pending.timer = setTimeout(() => {
        pending.fail(504, "WORKER_TIMEOUT", WORKER_TIMEOUT_MESSAGE);
        this.#abort(id);
      }, timeoutMs);
      this.#pending.set(id, pending);
      afterRegistered?.();
      const onAbort = () => {
        pending.fail(499, "CLIENT_CLOSED", "the client closed the request");
        this.#abort(id);
      };
      pending.cleanup = () => call.signal?.removeEventListener("abort", onAbort);
      call.signal?.addEventListener("abort", onAbort, { once: true });
      const message: HostMessage = {
        t: "req",
        id,
        url: call.url,
        method: call.method,
        headers: call.headers,
        body: call.body,
        remote: call.remote,
      };
      try {
        worker.postMessage(message, call.body ? [call.body] : []);
      } catch (error) {
        this.#finish(id);
        console.error(`[@denext/backend] function ${this.name} postMessage failed:`, error);
        pending.fail(503, "WORKER_CRASHED", WORKER_ERROR_MESSAGE);
      }
    });
  }

  /** Stop the worker (it starts again on the next call). */
  stop(): void {
    const worker = this.#activeState()?.worker;
    if (worker) this.#die(worker);
  }
}

/** Run `fn`, ignoring a throw (a stream the client already cancelled or closed). */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // Already closed or cancelled.
  }
}

/** Statuses whose response cannot carry a body. */
function nullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

// ── Callers ──────────────────────────────────────────────────────────────────

/** Who is calling a function. */
interface FunctionCaller {
  /** The caller's role. */
  role: "anon" | "authenticated" | "service_role";
  /** The user's id, for a signed-in caller. */
  userId?: string;
  /** Whether the identity came from the page's cookie (so a cross-site write is refused). */
  cookie: boolean;
}

/**
 * The caller of a function request through the shared identity function (`resolveIdentity`):
 * a user's access token, an API key (the anon key counts, as with Supabase's `verify_jwt`), or
 * a denext session. `null` when the request carries no credential at all.
 *
 * @param request The request.
 * @returns The caller, or `null`.
 * @throws {IdentityError} For a credential that was presented and refused.
 */
async function functionCaller(request: Request): Promise<FunctionCaller | null> {
  const identity = await resolveIdentity(request);
  if (identity.source === "none") return null;
  return {
    role: identity.role,
    userId: identity.userId,
    cookie: identity.source === "session" && nativeBearerToken(request) === undefined,
  };
}

const checkCsrf = csrf();

// ── The request handler ──────────────────────────────────────────────────────

/** The functions the handler serves, and how it finds them. */
interface FunctionRegistry {
  /** The function named `name`, or `undefined`. */
  lookup(name: string): Promise<FunctionHost | undefined>;
  /** Every host started so far. */
  hosts(): Iterable<FunctionHost>;
}

/**
 * A registry over a functions directory. In dev a miss re-reads the directory (a function
 * created while the server runs gets its route); `reset()` stops every worker (teardown), and
 * `reset(false)` retires them once their requests finish (an edit).
 *
 * @param dir The directory.
 * @param config The resolved options (per-function permissions).
 * @param dev Re-read the directory on a miss.
 * @param spawn Starts a worker.
 * @returns The registry.
 */
function directoryRegistry(
  dir: string,
  config: ResolvedFunctions,
  dev: boolean,
  spawn?: WorkerFactory,
): FunctionRegistry & { reset(hard?: boolean): void } {
  let found: Promise<Map<string, string>> | undefined;
  const hosts = new Map<string, FunctionHost>();
  const read = () => found ??= discoverFunctions(dir);
  return {
    async lookup(name) {
      let paths = await read();
      if (!paths.has(name) && dev) {
        found = undefined;
        paths = await read();
      }
      const path = paths.get(name);
      if (!path) return undefined;
      let host = hosts.get(name);
      if (!host) {
        const settings = config.functions[name];
        host = new FunctionHost(
          name,
          path,
          settings?.permissions,
          spawn,
          settings?.memoryMb ?? config.memoryMb,
        );
        hosts.set(name, host);
      }
      return host;
    },
    hosts: () => hosts.values(),
    reset(hard = true) {
      for (const host of hosts.values()) hard ? host.stop() : host.retire();
      hosts.clear();
      found = undefined;
    },
  };
}

/**
 * The env a new worker starts with: `SUPABASE_URL`, `SUPABASE_DB_URL`, then the configured.
 * `SUPABASE_URL` is never taken from the request: the worker keeps this env for its whole life,
 * next to the service key, so a forged `Host` on the request that starts it would otherwise send
 * every later call's `createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)` to another host.
 */
function workerEnv(
  config: ResolvedFunctions,
  name: string,
  serverUrl: () => string | undefined,
  readEnv: (name: string) => string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  const url = readEnv("SUPABASE_URL") ?? config.url ?? serverUrl();
  if (url !== undefined) env.SUPABASE_URL = url;
  else warnNoUrl();
  const database = readEnv("SUPABASE_DB_URL") ?? readEnv("DATABASE_URL");
  if (database) env.SUPABASE_DB_URL = database;
  return { ...env, ...keyEnv(readEnv), ...config.env, ...config.functions[name]?.env };
}

let warnedNoUrl = false;

/** Say once that functions run without `SUPABASE_URL` (no configured or listening origin). */
function warnNoUrl(): void {
  if (warnedNoUrl) return;
  warnedNoUrl = true;
  console.warn(
    "[denext] backend(): Edge Functions get no SUPABASE_URL — set `functions.url`, the app's " +
      "`canonicalOrigin` (DENEXT_CANONICAL_ORIGIN) or SUPABASE_URL; a request's Host is never used",
  );
}

/**
 * The URL functions reach the app on, by default: `canonicalOrigin` (config, then
 * `DENEXT_CANONICAL_ORIGIN`) plus the app's `basePath`, else the server's own listen address.
 *
 * @param canonical The configured public origin, if any.
 * @param appBasePath The app's `basePath` (no trailing `/`).
 * @param local The origin this machine reaches the server on, if known.
 * @returns A resolver (`undefined` when neither is known).
 */
export function defaultFunctionsUrl(
  canonical: string | undefined,
  appBasePath: string,
  local: () => string | undefined,
): () => string | undefined {
  return () => {
    const origin = canonical ?? local();
    return origin === undefined ? undefined : origin.replace(/\/+$/, "") + appBasePath;
  };
}

/** A configured origin (`https://example.com`) as a bare origin, or `undefined`. */
function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** The keys under Supabase's names, from the backend's own (the first of a rotation list). */
function keyEnv(readEnv: (name: string) => string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [names, from] of KEY_ENV) {
    const value = readEnv(from)?.split(",")[0]?.trim();
    if (!value) continue;
    for (const target of names.filter((n) => !readEnv(n))) env[target] = value;
  }
  return env;
}

/** Supabase's key variables, filled from `DENEXT_PUBLISHABLE_KEY` / `DENEXT_SECRET_KEY`. */
const KEY_ENV: Array<[string[], string]> = [
  [["SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY"], "DENEXT_PUBLISHABLE_KEY"],
  [["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY"], "DENEXT_SECRET_KEY"],
];

function readProcessEnv(name: string): string | undefined {
  try {
    return Deno.env.get(name) || undefined;
  } catch {
    return undefined;
  }
}

/** Split `<name>[/rest]` off the path after the prefix; `null` for a malformed name. */
function routeOf(sub: string): { name: string; rest: string } | null {
  const slash = sub.indexOf("/");
  const raw = slash < 0 ? sub : sub.slice(0, slash);
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!FUNCTION_NAME.test(name)) return null;
  return { name, rest: slash < 0 ? "" : sub.slice(slash) };
}

/**
 * The Edge Functions request handler. Answers only paths under `config.basePath`; everything
 * else passes (`null`).
 *
 * @param config The resolved options.
 * @param registry The functions.
 * @param serverUrl The default `SUPABASE_URL` ({@linkcode defaultFunctionsUrl}).
 * @param readEnv Reads the process environment.
 * @returns The handler.
 */
function functionsHandler(
  config: ResolvedFunctions,
  registry: FunctionRegistry,
  serverUrl: () => string | undefined,
  readEnv: (name: string) => string | undefined = readProcessEnv,
  ring: InvocationRing = new InvocationRing(),
): (request: Request) => Promise<Response | null> {
  const prefix = `${config.basePath}/`;
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(prefix)) return null;
    const target = await targetOf(registry, config, url.pathname.slice(prefix.length));
    if (!target) return relayError(404, "NOT_FOUND", "Requested function was not found");
    const { route, host, verifyJwt, timeoutMs } = target;
    const refused = await refusal(request, verifyJwt);
    if (refused) return refused;
    const body = await bufferedBody(request, config.maxBodyBytes);
    if (body instanceof Response) return body;
    return await recorded(ring, route.name, () =>
      host.call(
        {
          url: `${url.origin}/${route.name}${route.rest}${url.search}`,
          method: request.method,
          headers: [...request.headers],
          body,
          remote: remoteAddress(),
          signal: request.signal,
        },
        workerEnv(config, route.name, serverUrl, readEnv),
        timeoutMs,
      ));
  };
}

/** The function a path names, with its effective settings; `undefined` when there is none. */
async function targetOf(
  registry: FunctionRegistry,
  config: ResolvedFunctions,
  sub: string,
): Promise<
  | {
    route: { name: string; rest: string };
    host: FunctionHost;
    verifyJwt: boolean;
    timeoutMs: number;
  }
  | undefined
> {
  const route = routeOf(sub);
  const host = route && await registry.lookup(route.name);
  if (!route || !host) return undefined;
  const settings = config.functions[route.name] ?? {};
  return {
    route,
    host,
    verifyJwt: settings.verifyJwt ?? config.verifyJwt,
    timeoutMs: settings.timeoutMs ?? config.timeoutMs,
  };
}

/** Whether a method carries no body (and no CSRF risk). */
function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/**
 * Why a request may not reach the function (`401`, or `403` for a cross-site cookie write), or
 * `null`. A preflight and a function with `verifyJwt: false` are never refused.
 */
async function refusal(request: Request, verify: boolean): Promise<Response | null> {
  if (request.method === "OPTIONS" || !verify) return null;
  let caller: FunctionCaller | null;
  try {
    caller = await functionCaller(request);
  } catch (error) {
    if (!isIdentityError(error)) throw error;
    return relayError(401, "UNAUTHORIZED", error.message);
  }
  if (!caller) return relayError(401, "UNAUTHORIZED", "Missing authorization header");
  if (!caller.cookie || isSafeMethod(request.method)) return null;
  try {
    await checkCsrf({ request, params: {}, ctx: {}, method: request.method as "POST" });
    return null;
  } catch {
    return relayError(403, "CSRF_FAILED", "cross-site request refused");
  }
}

/** The request body, buffered up to `max` bytes; `null` for none; an error response past it. */
async function bufferedBody(request: Request, max: number): Promise<ArrayBuffer | null | Response> {
  if (!request.body || isSafeMethod(request.method)) return null;
  const bytes = await readCappedBody(request, max);
  if (bytes === TOO_LARGE) {
    return relayError(413, "PAYLOAD_TOO_LARGE", "the request body is too large");
  }
  if (bytes === STALLED) return relayError(408, "REQUEST_TIMEOUT", "the request body stalled");
  return bytes.slice().buffer as ArrayBuffer;
}

/** The client's address, when the request context knows it. */
function remoteAddress(): string | undefined {
  try {
    return clientIp();
  } catch {
    return undefined;
  }
}

/**
 * Whether the project enables Deno's worker options (`"unstable": ["worker-options"]` in
 * `deno.json` / `deno.jsonc`), which per-function `permissions` need.
 */
async function workerOptionsEnabled(projectRoot: string): Promise<boolean> {
  for (const file of ["deno.json", "deno.jsonc"]) {
    let text: string;
    try {
      text = await Deno.readTextFile(join(projectRoot, file));
    } catch {
      continue;
    }
    return /"unstable"\s*:\s*\[[^\]]*"worker-options"/.test(text);
  }
  return false;
}

/** The settings that need Deno's worker options: `functions.memoryMb`, and each function's own. */
function workerOptionUsers(config: ResolvedFunctions): string[] {
  const named = Object.entries(config.functions)
    .filter(([, f]) =>
      (f.permissions !== undefined && f.permissions !== "inherit") || f.memoryMb !== undefined
    )
    .map(([name]) => `functions ${name}`);
  return config.memoryMb === undefined ? named : ["functions.memoryMb", ...named];
}

/** A heap-size V8 flag in a `DENO_V8_FLAGS` value, either spelling (`-` or `_`). */
const HEAP_SIZE_FLAG = /^--max[-_](old[-_]space|heap)[-_]size(=|$)/;

/**
 * The warning that a heap size in `DENO_V8_FLAGS` overrides the configured worker heap caps — V8
 * takes it over an isolate's own resource constraints, so each worker's cap is raised to the
 * flag's size — or `null` when no cap is set or no such flag is present.
 *
 * @param config The resolved options.
 * @param v8Flags The process's `DENO_V8_FLAGS` (comma- or space-separated).
 * @returns The warning, or `null`.
 */
export function heapFlagWarning(
  config: ResolvedFunctions,
  v8Flags: string | undefined,
): string | null {
  const caps = Object.entries(config.functions)
    .filter(([, f]) => f.memoryMb !== undefined)
    .map(([name]) => `functions.functions.${name}.memoryMb`);
  if (config.memoryMb !== undefined) caps.unshift("functions.memoryMb");
  const flags = (v8Flags ?? "").split(/[,\s]+/).filter((f) => HEAP_SIZE_FLAG.test(f));
  if (caps.length === 0 || flags.length === 0) return null;
  return `[denext] backend(): ${flags.join(", ")} in DENO_V8_FLAGS overrides ${caps.join(", ")}: ` +
    "V8 takes a heap-size flag over a worker's own heap cap, so each function's cap is raised to " +
    "the flag's size. Drop the flag and rely on memoryMb, or drop memoryMb.";
}

/** The heap-flag warnings said already (once each per process). */
const warnedHeapFlags = new Set<string>();

/**
 * Wire Edge Functions into the plugin: the request handler, and under `denext dev` a watcher
 * that restarts the workers when a file in the functions directory changes.
 *
 * @param ctx The plugin context.
 * @param config The resolved options.
 */
export async function setupFunctions(ctx: PluginContext, config: ResolvedFunctions): Promise<void> {
  const needing = workerOptionUsers(config);
  if (needing.length && !(await workerOptionsEnabled(ctx.projectRoot))) {
    throw new TypeError(
      `backend(): ${needing.join(", ")} set permissions or memoryMb, which need Deno's ` +
        `worker options: add "unstable": ["worker-options"] to deno.json`,
    );
  }
  const heapWarning = heapFlagWarning(config, readProcessEnv("DENO_V8_FLAGS"));
  if (heapWarning && !warnedHeapFlags.has(heapWarning)) {
    warnedHeapFlags.add(heapWarning);
    console.warn(heapWarning);
  }
  const dir = await functionsDir(ctx.projectRoot, config.dir);
  const dev = ctx.mode === "dev";
  const registry = directoryRegistry(dir, config, dev);
  const appBasePath = (ctx.config.basePath ?? "").replace(/\/$/, "");
  const canonical = originOf(ctx.config.canonicalOrigin) ??
    originOf(readProcessEnv("DENEXT_CANONICAL_ORIGIN"));
  const serverUrl = defaultFunctionsUrl(canonical, appBasePath, localServerOrigin);
  const ring = new InvocationRing();
  ctx.addRequestHandler(functionsHandler(config, registry, serverUrl, readProcessEnv, ring));
  installFunctionsAdmin({
    functions: () => deployedFunctions(dir, config),
    invocations: () => ring.list(),
  });
  ctx.addTeardown(() => {
    registry.reset();
    installFunctionsAdmin(undefined);
  });
  if (dev) watchFunctions(ctx, dir, () => registry.reset(false));
}

/**
 * The functions the directory holds now, with their effective `verifyJwt` and their entry
 * file's last change.
 *
 * @param dir The functions directory.
 * @param config The resolved options.
 * @returns The functions, sorted by name.
 */
async function deployedFunctions(
  dir: string,
  config: ResolvedFunctions,
): Promise<DeployedFunction[]> {
  const out: DeployedFunction[] = [];
  for (const [name, path] of await discoverFunctions(dir)) {
    let modified: number | null = null;
    try {
      modified = (await Deno.stat(path)).mtime?.getTime() ?? null;
    } catch { /* removed since: listed without a time */ }
    out.push({ name, verifyJwt: config.functions[name]?.verifyJwt ?? config.verifyJwt, modified });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Options for {@linkcode serveFunctions}. */
export interface ServeFunctionsOptions {
  /** The port (default 54321, the Supabase CLI's). */
  port?: number;
  /** The interface (default `127.0.0.1`). */
  hostname?: string;
  /** Stops the server. */
  signal?: AbortSignal;
  /** Called once it listens. */
  onListen?: (addr: Deno.NetAddr) => void;
}

/**
 * `denext functions serve`: only the functions host, on its own port — `/functions/v1/<name>`
 * answered from the functions directory (re-read on a miss, workers restarted on an edit),
 * everything else a 404.
 *
 * @param projectRoot The project.
 * @param config The resolved options.
 * @param options Where to listen.
 * @returns The server.
 */
export async function serveFunctions(
  projectRoot: string,
  config: ResolvedFunctions,
  options: ServeFunctionsOptions = {},
): Promise<Deno.HttpServer<Deno.NetAddr>> {
  const dir = await functionsDir(projectRoot, config.dir);
  const registry = directoryRegistry(dir, config, true);
  // Its own listener: `SUPABASE_URL` defaults to it, never to a request's Host.
  const bound: { origin?: string } = {};
  const handle = functionsHandler(config, registry, () => bound.origin);
  let watcher: Deno.FsWatcher | undefined;
  try {
    watcher = Deno.watchFs(dir, { recursive: true });
    (async () => {
      for await (const _event of watcher!) registry.reset(false);
    })().catch(() => {});
  } catch { /* no directory yet */ }
  const server = Deno.serve(
    {
      port: options.port ?? 54321,
      hostname: options.hostname ?? "127.0.0.1",
      ...(options.signal ? { signal: options.signal } : {}),
      onListen: (addr) => options.onListen?.(addr),
    },
    async (request) =>
      (await handle(request)) ?? relayError(404, "NOT_FOUND", "Requested function was not found"),
  );
  bound.origin = loopbackOrigin(server.addr);
  server.finished.then(() => {
    registry.reset();
    try {
      watcher?.close();
    } catch { /* closed */ }
  });
  return server;
}

/** `http://<host>:<port>` for a bound address (a wildcard bind as loopback). */
function loopbackOrigin(addr: Deno.NetAddr): string {
  const host = addr.hostname === "0.0.0.0"
    ? "127.0.0.1"
    : addr.hostname === "::"
    ? "::1"
    : addr.hostname;
  return `http://${host.includes(":") ? `[${host}]` : host}:${addr.port}`;
}

/** Restart the workers after an edit under `dir` (debounced). */
function watchFunctions(ctx: PluginContext, dir: string, reset: () => void): void {
  let watcher: Deno.FsWatcher;
  try {
    watcher = Deno.watchFs(dir, { recursive: true });
  } catch {
    return; // No directory yet: a function added later is found on its first request.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  (async () => {
    try {
      for await (const _event of watcher) {
        clearTimeout(timer);
        timer = setTimeout(reset, 100);
      }
    } catch {
      // Closed.
    }
  })();
  ctx.addTeardown(() => {
    clearTimeout(timer);
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  });
}
