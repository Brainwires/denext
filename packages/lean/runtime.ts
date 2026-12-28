/**
 * Runtime execution bridges for compiled Lean 4 kernels:
 *
 * - {@linkcode createLeanWorkerKernel}: spawns a compiled Lean executable once and speaks
 *   newline-delimited JSON-RPC over stdin/stdout (works without `--allow-ffi`, process-isolated).
 * - {@linkcode createLeanFfiKernel}: loads a compiled shared library (`.dylib`/`.so`/`.dll`) via
 *   `Deno.dlopen` for sub-millisecond in-process calls on Deno servers and desktop apps.
 * - {@linkcode createVerifiedGuard}: adapts a verified authorization kernel into a reusable
 *   Denext API/action middleware guard.
 * - {@linkcode createVerifiedReducer}: adapts a verified state-transition kernel into a
 *   deterministic `update(msg, model)` reducer.
 *
 * @module
 */

import type { LeanKernelSpec } from "./verify.ts";

/** Common interface implemented by worker, FFI, and in-memory test Lean clients. */
export interface LeanKernelClient {
  /** Call a verified Lean kernel function by name with a JSON-serializable input. */
  call<TIn, TOut>(kernelName: string, input: TIn): Promise<TOut>;
  /** Release the underlying worker process or FFI library handle. */
  close(): Promise<void>;
}

/** Options for {@linkcode createLeanWorkerKernel}. */
export interface LeanWorkerKernelOptions {
  /** Path to the compiled Lean worker executable (e.g. `./lean/.lake/build/bin/denext-kernel`). */
  readonly executable: string;
  /** Optional extra CLI arguments passed when spawning the worker. */
  readonly args?: readonly string[];
  /** Working directory for the worker process. */
  readonly cwd?: string;
  /** Per-call timeout in milliseconds (default: `5000`). */
  readonly timeoutMs?: number;
}

/** Error raised when a Lean runtime call fails or times out. */
export class LeanRuntimeError extends Error {
  /** Machine-readable failure reason. */
  readonly code: "worker_exited" | "timeout" | "protocol_error" | "kernel_error" | "ffi_error";

  /**
   * Construct a {@linkcode LeanRuntimeError}.
   *
   * @param code Machine-readable failure code.
   * @param message Human-readable error message.
   */
  constructor(
    code: LeanRuntimeError["code"],
    message: string,
  ) {
    super(message);
    this.name = "LeanRuntimeError";
    this.code = code;
  }
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface WorkerInstance {
  readonly child: Deno.ChildProcess;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly pending: Map<number, PendingCall>;
  readerDone: Promise<void>;
  dead: boolean;
}

/**
 * Create a persistent subprocess client for a compiled Lean 4 JSON-lines worker binary.
 *
 * Wire protocol (one JSON object per line):
 * - Request (stdin): `{"id": 1, "kernel": "authorize", "input": ...}\n`
 * - Response (stdout): `{"id": 1, "ok": true, "output": ...}\n` or
 *   `{"id": 1, "ok": false, "error": "..."}\n`
 *
 * @param options Worker executable path and timeout configuration.
 */
export function createLeanWorkerKernel(options: LeanWorkerKernelOptions): LeanKernelClient {
  const timeoutMs = options.timeoutMs ?? 5000;
  let current: WorkerInstance | null = null;
  const activeWorkers = new Set<Promise<void>>();
  let nextId = 1;
  let closed = false;
  const encoder = new TextEncoder();

  function failAll(pending: Map<number, PendingCall>, err: Error): void {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
  }

  function ensureStarted(): WorkerInstance {
    if (closed) {
      throw new LeanRuntimeError("worker_exited", "Lean worker client has been closed");
    }
    if (current && !current.dead) return current;
    const cmd = new Deno.Command(options.executable, {
      args: [...(options.args ?? [])],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    });
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    const pending = new Map<number, PendingCall>();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    function handleResponseLine(line: string): void {
      if (!line) return;
      let msg: { id?: number; ok?: boolean; output?: unknown; error?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.output);
      } else {
        entry.reject(
          new LeanRuntimeError("kernel_error", msg.error ?? "Lean kernel returned error"),
        );
      }
    }

    const inst: WorkerInstance = {
      child,
      writer,
      pending,
      readerDone: Promise.resolve(),
      dead: false,
    };
    current = inst;
    const readerDone = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            handleResponseLine(buffer.slice(0, nl).trim());
            buffer = buffer.slice(nl + 1);
          }
        }
      } catch (err) {
        failAll(
          pending,
          new LeanRuntimeError("protocol_error", `Lean worker stream error: ${String(err)}`),
        );
      } finally {
        // Atomically detach this worker (both child & writer) before awaiting teardown so
        // concurrent `call()`s spawn a fresh worker and never touch this dying worker or its
        // `pending` map.
        inst.dead = true;
        if (current === inst) current = null;
        failAll(
          pending,
          new LeanRuntimeError("worker_exited", "Lean worker process exited unexpectedly"),
        );
        await writer.close().catch(() => {});
        await child.status.catch(() => {});
      }
    })();
    inst.readerDone = readerDone;
    activeWorkers.add(readerDone);
    void readerDone.finally(() => activeWorkers.delete(readerDone));

    // Drain stderr silently so the child never blocks on a full pipe.
    child.stderr.cancel().catch(() => {});
    return inst;
  }

  return {
    async call<TIn, TOut>(kernelName: string, input: TIn): Promise<TOut> {
      const inst = ensureStarted();
      const id = nextId++;
      const payload = JSON.stringify({ id, kernel: kernelName, input }) + "\n";
      return await new Promise<TOut>((resolve, reject) => {
        const timer = setTimeout(() => {
          inst.pending.delete(id);
          reject(
            new LeanRuntimeError(
              "timeout",
              `Lean kernel \`${kernelName}\` timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        inst.pending.set(id, {
          resolve: (v) => resolve(v as TOut),
          reject,
          timer,
        });
        inst.writer.write(encoder.encode(payload)).catch((err) => {
          clearTimeout(timer);
          inst.pending.delete(id);
          reject(new LeanRuntimeError("protocol_error", String(err)));
        });
      });
    },
    async close(): Promise<void> {
      closed = true;
      const inst = current;
      current = null;
      if (inst) {
        inst.dead = true;
        failAll(inst.pending, new LeanRuntimeError("worker_exited", "Lean worker client closed"));
        await inst.writer.close().catch(() => {});
        try {
          inst.child.kill("SIGTERM");
        } catch {
          // already exited
        }
        await inst.child.status.catch(() => {});
      }
      if (activeWorkers.size > 0) {
        await Promise.allSettled([...activeWorkers]);
      }
    },
  };
}

/** Options for {@linkcode createLeanFfiKernel}. */
export interface LeanFfiKernelOptions {
  /** Path to the compiled shared library (`.dylib`, `.so`, or `.dll`). */
  readonly library: string;
  /** Exported kernel metadata from `.denext/lean-manifest.json`. */
  readonly kernels: readonly LeanKernelSpec[];
}

/**
 * Create an in-process Deno FFI client for a compiled Lean 4 shared library built with
 * `@denext/lean`'s generated C bridge (`bridge.c`).
 *
 * Requires `--allow-ffi` on Deno servers / desktop apps.
 *
 * @param options Shared library path and kernel manifest list.
 */
export function createLeanFfiKernel(options: LeanFfiKernelOptions): LeanKernelClient {
  const byName = new Map<string, LeanKernelSpec>();
  const symbols: Record<string, Deno.ForeignFunction> = {
    denext_lean_init: { parameters: [], result: "void" },
    denext_lean_free: { parameters: ["pointer"], result: "void" },
  };
  for (const k of options.kernels) {
    byName.set(k.name, k);
    if (k.input === "json" || k.input === "string") {
      symbols[`denext_ffi_${k.symbol}`] = {
        parameters: ["buffer"],
        result: "pointer",
      };
    }
  }

  let lib: Deno.DynamicLibrary<Record<string, Deno.ForeignFunction>> | null = null;
  let closed = false;
  const encoder = new TextEncoder();

  function ensureOpen(): Deno.DynamicLibrary<Record<string, Deno.ForeignFunction>> {
    if (closed) {
      throw new LeanRuntimeError("ffi_error", "Lean FFI client has been closed");
    }
    if (lib) return lib;
    let opened: Deno.DynamicLibrary<Record<string, Deno.ForeignFunction>> | null = null;
    try {
      opened = Deno.dlopen(options.library, symbols);
      (opened.symbols.denext_lean_init as () => void)();
      lib = opened;
      return lib;
    } catch (err) {
      if (opened) {
        try {
          opened.close();
        } catch {
          // ignore close error during failed init cleanup
        }
      }
      throw new LeanRuntimeError(
        "ffi_error",
        `Failed to load Lean shared library ${options.library}: ${String(err)}`,
      );
    }
  }

  return {
    call<TIn, TOut>(kernelName: string, input: TIn): Promise<TOut> {
      try {
        const spec = byName.get(kernelName);
        if (!spec) {
          throw new LeanRuntimeError("kernel_error", `Unknown Lean kernel \`${kernelName}\``);
        }
        if (
          (spec.input !== "json" && spec.input !== "string") ||
          (spec.output !== "json" && spec.output !== "string")
        ) {
          throw new LeanRuntimeError(
            "ffi_error",
            `Lean FFI bridge only supports json/string ABIs; kernel \`${kernelName}\` uses input=${spec.input}, output=${spec.output}`,
          );
        }
        const handle = ensureOpen();
        const fn = handle.symbols[`denext_ffi_${spec.symbol}`] as
          | ((buf: BufferSource) => Deno.PointerValue)
          | undefined;
        if (typeof fn !== "function") {
          throw new LeanRuntimeError(
            "ffi_error",
            `Lean FFI symbol \`denext_ffi_${spec.symbol}\` is not available`,
          );
        }
        const freeFn = handle.symbols.denext_lean_free as (ptr: Deno.PointerValue) => void;
        const serialized = spec.input === "json" ? JSON.stringify(input) : String(input);
        const bytes = encoder.encode(serialized + "\0");
        const outPtr = fn(bytes);
        if (!outPtr) {
          throw new LeanRuntimeError("ffi_error", `Lean kernel \`${kernelName}\` returned NULL`);
        }
        try {
          const view = new Deno.UnsafePointerView(outPtr);
          const text = view.getCString();
          const result = spec.output === "json" ? JSON.parse(text) : text;
          return Promise.resolve(result as TOut);
        } finally {
          freeFn(outPtr);
        }
      } catch (err) {
        return Promise.reject(err);
      }
    },
    close(): Promise<void> {
      closed = true;
      if (lib) {
        lib.close();
        lib = null;
      }
      return Promise.resolve();
    },
  };
}

/** Standard authorization decision returned by a verified policy kernel. */
export interface VerifiedDecision {
  /** Whether the request is permitted. */
  readonly allow: boolean;
  /** Optional human- or machine-readable refusal reason. */
  readonly reason?: string;
}

/**
 * Wrap a verified Lean authorization kernel as a reusable guard function suitable for
 * `createApi().use(...)`, `defineAction`, or `createChannel.authorize`.
 *
 * @param kernel Verified Lean authorization function returning `{ allow, reason? }`.
 * @param onDeny Optional custom refusal handler (defaults to throwing an `Error`).
 */
export function createVerifiedGuard<TInput>(
  kernel: (input: TInput) => Promise<VerifiedDecision>,
  onDeny?: (reason: string, input: TInput) => never,
): (input: TInput) => Promise<void> {
  return async (input: TInput): Promise<void> => {
    const decision = await kernel(input);
    if (!decision.allow) {
      const reason = decision.reason ?? "denied by verified Lean policy";
      if (onDeny) onDeny(reason, input);
      throw new LeanRuntimeError("kernel_error", reason);
    }
  };
}

/**
 * Adapt a verified Lean state-machine kernel `(input: { state, message }) => { state, effects }`
 * into a deterministic async transition runner for server workflows or `denext/mvu` /
 * `defineLiveView` state updates.
 *
 * @param kernel Verified Lean transition kernel.
 */
export function createVerifiedReducer<TState, TMessage, TEffect = never>(
  kernel: (
    input: { readonly state: TState; readonly message: TMessage },
  ) => Promise<{ readonly state: TState; readonly effects?: readonly TEffect[] }>,
): (
  state: TState,
  message: TMessage,
) => Promise<readonly [TState, readonly TEffect[]]> {
  return async (state, message) => {
    const next = await kernel({ state, message });
    return [next.state, next.effects ?? []] as const;
  };
}
