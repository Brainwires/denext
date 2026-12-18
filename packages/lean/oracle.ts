/**
 * Differential testing & seeded property-based oracle harness for `@denext/lean`.
 *
 * Compares a live TypeScript implementation against a formally verified Lean specification
 * oracle across explicit edge cases plus deterministic seeded fuzz inputs — catching any
 * drift between your Lean proofs and your TypeScript runtime in CI.
 *
 * @module
 */

/** Deterministic PRNG (Mulberry32) used for reproducible property-based fuzzing. */
export interface SeededRng {
  /** Next floating-point value in `[0, 1)`. */
  next(): number;
  /** Next integer in `[min, max]` inclusive. */
  int(min: number, max: number): number;
  /** Next boolean with optional probability `p` (default `0.5`). */
  bool(p?: number): boolean;
  /** Pick one element uniformly from a non-empty array. */
  pick<T>(items: readonly T[]): T;
}

/** Create a deterministic {@linkcode SeededRng} from an integer `seed`. */
export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(p = 0.5): boolean {
      return next() < p;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)];
    },
  };
}

/** A generator producing random values of type `T` from a {@linkcode SeededRng}. */
export type Generator<T> = (rng: SeededRng) => T;

/** Composable zero-dependency generators for differential testing. */
export const gen = {
  /** Random boolean. */
  bool: (p = 0.5): Generator<boolean> => (rng) => rng.bool(p),
  /** Random integer in `[min, max]` inclusive. */
  int: (min: number, max: number): Generator<number> => (rng) => rng.int(min, max),
  /** Uniform choice among literal values. */
  oneOf: <T>(values: readonly T[]): Generator<T> => (rng) => rng.pick(values),
  /** Optional value (`undefined` with probability `nullRate`, default `0.25`). */
  optional: <T>(inner: Generator<T>, nullRate = 0.25): Generator<T | undefined> => (rng) =>
    rng.bool(nullRate) ? undefined : inner(rng),
  /** Random string from `alphabet` of length `[minLen, maxLen]`. */
  string: (
    minLen = 0,
    maxLen = 16,
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_.",
  ): Generator<string> =>
  (rng) => {
    const len = rng.int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)];
    return out;
  },
  /** Random array of length `[minLen, maxLen]`. */
  array: <T>(elem: Generator<T>, minLen = 0, maxLen = 8): Generator<T[]> => (rng) => {
    const len = rng.int(minLen, maxLen);
    const out: T[] = [];
    for (let i = 0; i < len; i++) out.push(elem(rng));
    return out;
  },
  /** Random record whose fields are produced by the matching generators. */
  record: <T extends Record<string, unknown>>(
    shape: { readonly [K in keyof T]: Generator<T[K]> },
  ): Generator<T> =>
  (rng) => {
    const out = {} as T;
    for (const key of Object.keys(shape) as Array<keyof T>) {
      out[key] = shape[key](rng);
    }
    return out;
  },
};

/** Function returning strictly smaller candidate inputs for counterexample shrinking. */
export type Shrinker<T> = (value: T) => T[];

function pushShrunkArrayElements<T>(
  items: T[],
  elemShrink: Shrinker<T>,
  out: T[][],
  limit: number,
): void {
  for (let i = 0; i < items.length && out.length < limit; i++) {
    for (const smaller of elemShrink(items[i])) {
      out.push([...items.slice(0, i), smaller, ...items.slice(i + 1)]);
      if (out.length >= limit) break;
    }
  }
}

/** Composable zero-dependency counterexample shrinkers for {@linkcode assertMatchesLeanOracle}. */
export const shrink = {
  /** Shrink an integer toward `0` by halving and stepping. */
  int: (value: number): number[] => {
    if (!Number.isFinite(value) || value === 0) return [];
    const out: number[] = [0];
    let step = Math.trunc(value / 2);
    while (step !== 0 && !out.includes(step)) {
      out.push(step);
      step = Math.trunc(step / 2);
    }
    const towardZero = value > 0 ? value - 1 : value + 1;
    if (!out.includes(towardZero)) out.push(towardZero);
    return out;
  },
  /** Shrink a string by trying empty, halves, and single-character removals. */
  string: (value: string): string[] => {
    if (value.length === 0) return [];
    const out: string[] = [""];
    if (value.length > 1) {
      const half = Math.floor(value.length / 2);
      out.push(value.slice(0, half), value.slice(half));
      for (let i = 0; i < value.length && out.length < 16; i++) {
        const candidate = value.slice(0, i) + value.slice(i + 1);
        if (!out.includes(candidate)) out.push(candidate);
      }
    }
    return out;
  },
  /** Shrink an array by removing chunks/elements and optionally shrinking elements in place. */
  array: <T>(elemShrink?: Shrinker<T>): Shrinker<T[]> => (items) => {
    if (items.length === 0) return [];
    const out: T[][] = [[]];
    if (items.length > 1) {
      const half = Math.floor(items.length / 2);
      out.push(items.slice(0, half), items.slice(half));
      for (let i = 0; i < items.length && out.length < 20; i++) {
        out.push([...items.slice(0, i), ...items.slice(i + 1)]);
      }
    }
    if (elemShrink) pushShrunkArrayElements(items, elemShrink, out, 32);
    return out;
  },
  /** Shrink an optional value by trying `undefined` first, then shrinking the inner value. */
  optional: <T>(inner: Shrinker<T>): Shrinker<T | undefined> => (value) =>
    value === undefined ? [] : [undefined, ...inner(value)],
  /** Shrink a record one field at a time using per-field shrinkers. */
  record: <T extends object>(
    shape: { readonly [K in keyof T]?: Shrinker<T[K]> },
  ): Shrinker<T> =>
  (value) => {
    const out: T[] = [];
    for (const key of Object.keys(shape) as Array<keyof T>) {
      const fn = shape[key];
      if (!fn) continue;
      for (const smaller of fn(value[key])) {
        out.push({ ...value, [key]: smaller });
      }
    }
    return out;
  },
};

/** Options for {@linkcode assertMatchesLeanOracle}. */
export interface DifferentialOracleOptions<TIn, TOut> {
  /** Human-readable name for error diagnostics. */
  readonly name: string;
  /** The formally verified Lean specification oracle (subprocess, FFI, or reference spec). */
  readonly oracle: (input: TIn) => TOut | Promise<TOut>;
  /** The live TypeScript implementation under test. */
  readonly impl: (input: TIn) => TOut | Promise<TOut>;
  /** Explicit deterministic edge cases always tested first. */
  readonly cases?: readonly TIn[];
  /** Optional random input generator for seeded fuzz cases. */
  readonly generator?: Generator<TIn>;
  /** Number of generated fuzz cases to run (default: `200`). */
  readonly count?: number;
  /** PRNG seed for reproducibility (default: `0x5eed1eaf`). */
  readonly seed?: number;
  /** Optional custom equality check (defaults to canonical JSON deep equality). */
  readonly equals?: (expected: TOut, actual: TOut) => boolean;
  /** Optional counterexample shrinker run when a divergence is detected. */
  readonly shrink?: Shrinker<TIn>;
  /** Maximum shrinking rounds per failing case (default: `64`). */
  readonly maxShrinkSteps?: number;
}

/** Summary returned when {@linkcode assertMatchesLeanOracle} passes. */
export interface DifferentialOracleResult {
  /** Number of explicit + generated cases verified. */
  readonly checked: number;
  /** Seed used for generated cases. */
  readonly seed: number;
}

/** Error thrown when live TypeScript code diverges from a verified Lean oracle. */
export class LeanOracleMismatchError<TIn = unknown, TOut = unknown> extends Error {
  /** The counterexample input that triggered divergence (minimal if shrunk). */
  readonly input: TIn;
  /** Value returned by the Lean oracle. */
  readonly expected: TOut;
  /** Value returned by the TypeScript implementation. */
  readonly actual: TOut;
  /** PRNG seed for reproducing the failure. */
  readonly seed: number;
  /** 0-based test case index. */
  readonly caseIndex: number;
  /** Original unshrunk counterexample when shrinking reduced the failing input. */
  readonly shrunkFrom?: TIn;
  /** Number of successful shrink reductions applied. */
  readonly shrinkSteps: number;

  /**
   * Construct a {@linkcode LeanOracleMismatchError}.
   *
   * @param message Diagnostic summary.
   * @param details Counterexample details.
   */
  constructor(
    message: string,
    details: {
      input: TIn;
      expected: TOut;
      actual: TOut;
      seed: number;
      caseIndex: number;
      shrunkFrom?: TIn;
      shrinkSteps?: number;
    },
  ) {
    super(message);
    this.name = "LeanOracleMismatchError";
    this.input = details.input;
    this.expected = details.expected;
    this.actual = details.actual;
    this.seed = details.seed;
    this.caseIndex = details.caseIndex;
    this.shrunkFrom = details.shrunkFrom;
    this.shrinkSteps = details.shrinkSteps ?? 0;
  }
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${
    keys.filter((k) => rec[k] !== undefined).map((k) =>
      `${JSON.stringify(k)}:${canonicalStringify(rec[k])}`
    ).join(",")
  }}`;
}

async function shrinkCounterexample<TIn, TOut>(
  initial: { input: TIn; expected: TOut; actual: TOut },
  shrinker: Shrinker<TIn>,
  oracle: (input: TIn) => TOut | Promise<TOut>,
  impl: (input: TIn) => TOut | Promise<TOut>,
  equals: (expected: TOut, actual: TOut) => boolean,
  maxSteps: number,
): Promise<{ input: TIn; expected: TOut; actual: TOut; steps: number }> {
  let current = initial;
  let steps = 0;
  while (steps < maxSteps) {
    let reduced = false;
    for (const candidate of shrinker(current.input)) {
      const expected = await oracle(candidate);
      const actual = await impl(candidate);
      if (!equals(expected, actual)) {
        current = { input: candidate, expected, actual };
        steps++;
        reduced = true;
        break;
      }
    }
    if (!reduced) break;
  }
  return { ...current, steps };
}

async function buildMismatchError<TIn, TOut>(
  options: DifferentialOracleOptions<TIn, TOut>,
  equals: (expected: TOut, actual: TOut) => boolean,
  seed: number,
  caseIndex: number,
  initial: { input: TIn; expected: TOut; actual: TOut },
): Promise<LeanOracleMismatchError> {
  const shrunk = options.shrink
    ? await shrinkCounterexample(
      initial,
      options.shrink,
      options.oracle,
      options.impl,
      equals,
      options.maxShrinkSteps ?? 64,
    )
    : { ...initial, steps: 0 };
  const shrinkNote = shrunk.steps > 0
    ? ` (shrunk in ${shrunk.steps} step(s) from ${JSON.stringify(initial.input)})`
    : "";
  return new LeanOracleMismatchError(
    `[lean-oracle:${options.name}] mismatch at case #${caseIndex} (seed=${seed})${shrinkNote}:\n` +
      `  input:    ${JSON.stringify(shrunk.input)}\n` +
      `  expected: ${JSON.stringify(shrunk.expected)}\n` +
      `  actual:   ${JSON.stringify(shrunk.actual)}`,
    {
      input: shrunk.input,
      expected: shrunk.expected,
      actual: shrunk.actual,
      seed,
      caseIndex,
      ...(shrunk.steps > 0 ? { shrunkFrom: initial.input, shrinkSteps: shrunk.steps } : {}),
    },
  );
}

/**
 * Run differential testing comparing `impl` against `oracle` across all explicit `cases`
 * plus `count` seeded random inputs from `generator`. When `shrink` is supplied, any
 * counterexample is automatically reduced to a minimal failing input before throwing.
 *
 * @throws {LeanOracleMismatchError} On the first counterexample where `impl(x)` disagrees with
 *   `oracle(x)`.
 */
export async function assertMatchesLeanOracle<TIn, TOut>(
  options: DifferentialOracleOptions<TIn, TOut>,
): Promise<DifferentialOracleResult> {
  const seed = options.seed ?? 0x5eed1eaf;
  const count = options.generator ? (options.count ?? 200) : 0;
  const rng = createSeededRng(seed);
  const equals = options.equals ??
    ((a: TOut, b: TOut) => canonicalStringify(a) === canonicalStringify(b));

  const inputs: TIn[] = [...(options.cases ?? [])];
  if (options.generator) {
    for (let i = 0; i < count; i++) inputs.push(options.generator(rng));
  }

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const expected = await options.oracle(input);
    const actual = await options.impl(input);
    if (!equals(expected, actual)) {
      throw await buildMismatchError(options, equals, seed, i, { input, expected, actual });
    }
  }

  return { checked: inputs.length, seed };
}

/** Options for {@linkcode assertMatchesLeanStateMachine}. */
export interface StateMachineOracleOptions<TAction, TStepOut> {
  /** Human-readable name for error diagnostics. */
  readonly name: string;
  /** Execute a sequence of actions on the verified Lean oracle, returning one output per step. */
  readonly oracleTrace: (actions: readonly TAction[]) => TStepOut[] | Promise<TStepOut[]>;
  /** Execute the same sequence of actions on the live TypeScript implementation. */
  readonly implTrace: (actions: readonly TAction[]) => TStepOut[] | Promise<TStepOut[]>;
  /** Explicit action traces always checked first. */
  readonly cases?: readonly (readonly TAction[])[];
  /** Generator producing one action given the PRNG and step index. */
  readonly actionGenerator?: (rng: SeededRng, stepIndex: number) => TAction;
  /** Minimum generated trace length (default: `1`). */
  readonly minLength?: number;
  /** Maximum generated trace length (default: `16`). */
  readonly maxLength?: number;
  /** Number of random traces to execute (default: `100`). */
  readonly count?: number;
  /** PRNG seed for reproducibility (default: `0x5eed1eaf`). */
  readonly seed?: number;
  /** Optional custom equality check on step traces. */
  readonly equals?: (expected: TStepOut[], actual: TStepOut[]) => boolean;
  /** Optional shrinker for individual actions (in addition to automatic sequence shrinking). */
  readonly shrinkAction?: Shrinker<TAction>;
}

/**
 * Stateful model-based differential testing: generates random action traces and compares
 * the live TypeScript state machine's step-by-step outputs against the compiled Lean spec,
 * automatically shrinking any failing trace to its minimal reproducing sequence.
 *
 * @throws {LeanOracleMismatchError} On the first diverging action trace.
 */
export function assertMatchesLeanStateMachine<TAction, TStepOut>(
  options: StateMachineOracleOptions<TAction, TStepOut>,
): Promise<DifferentialOracleResult> {
  const minLen = options.minLength ?? 1;
  const maxLen = options.maxLength ?? 16;
  const generator: Generator<TAction[]> | undefined = options.actionGenerator
    ? (rng) => {
      const len = rng.int(minLen, maxLen);
      const seq: TAction[] = [];
      for (let i = 0; i < len; i++) seq.push(options.actionGenerator!(rng, i));
      return seq;
    }
    : undefined;

  return assertMatchesLeanOracle<TAction[], TStepOut[]>({
    name: options.name,
    oracle: (seq) => options.oracleTrace(seq),
    impl: (seq) => options.implTrace(seq),
    cases: options.cases?.map((c) => [...c]),
    generator,
    count: options.count ?? 100,
    seed: options.seed,
    equals: options.equals,
    shrink: shrink.array(options.shrinkAction),
  });
}

/** Options for {@linkcode createLeanOracleClient}. */
export interface LeanOracleClientOptions {
  /** Path to the compiled Lean oracle binary (or `lake`/`lean` command). */
  readonly binaryPath: string;
  /** CLI arguments passed to the oracle process (default: `["--serve"]`). */
  readonly args?: readonly string[];
  /** Working directory for the subprocess. */
  readonly cwd?: string;
}

/** Persistent JSON-lines client for invoking a compiled Lean 4 oracle binary. */
export interface LeanOracleClient extends AsyncDisposable {
  /** Send one `{ op, input }` request over stdin and read the JSON response line from stdout. */
  call<TIn, TOut>(op: string, input: TIn): Promise<TOut>;
  /** Close stdin and wait for the oracle subprocess to exit cleanly. */
  close(): Promise<void>;
}

/**
 * Spawn a persistent Lean 4 JSON-lines oracle subprocess so hundreds or thousands of
 * differential test cases run over one process with minimal overhead.
 *
 * Protocol: each request writes `{"op":"<op>","input":<json>}\n` to stdin; the Lean binary
 * replies with `{"ok":true,"result":<json>}\n` or `{"ok":false,"error":"..."}\n` on stdout.
 */
export function createLeanOracleClient(options: LeanOracleClientOptions): LeanOracleClient {
  const child = new Deno.Command(options.binaryPath, {
    args: [...(options.args ?? ["--serve"])],
    cwd: options.cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.getReader();
  const stderrPromise = new Response(child.stderr).text();
  let buffer = "";
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  async function readLine(): Promise<string> {
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) {
        const errText = (await stderrPromise).trim();
        throw new Error(
          `Lean oracle process exited unexpectedly${errText ? `: ${errText}` : ""}`,
        );
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function sendRequest<TIn, TOut>(op: string, input: TIn): Promise<TOut> {
    if (closed) throw new Error("Lean oracle client is closed");
    const payload = `${JSON.stringify({ op, input })}\n`;
    await writer.write(encoder.encode(payload));
    const line = await readLine();
    const parsed = JSON.parse(line) as
      | { ok: true; result: TOut }
      | { ok: false; error: string };
    if (!parsed.ok) {
      throw new Error(`[lean-oracle:${op}] ${parsed.error}`);
    }
    return parsed.result;
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await writer.close().catch(() => {});
    await reader.cancel().catch(() => {});
    await stderrPromise.catch(() => "");
    await child.status.catch(() => {});
  };

  return {
    call<TIn, TOut>(op: string, input: TIn): Promise<TOut> {
      const next = queue.then(() => sendRequest<TIn, TOut>(op, input));
      queue = next.catch(() => {});
      return next;
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
