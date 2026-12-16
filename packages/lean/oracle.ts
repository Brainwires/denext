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
  /** The counterexample input that triggered divergence. */
  readonly input: TIn;
  /** Value returned by the Lean oracle. */
  readonly expected: TOut;
  /** Value returned by the TypeScript implementation. */
  readonly actual: TOut;
  /** PRNG seed for reproducing the failure. */
  readonly seed: number;
  /** 0-based test case index. */
  readonly caseIndex: number;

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
    },
  ) {
    super(message);
    this.name = "LeanOracleMismatchError";
    this.input = details.input;
    this.expected = details.expected;
    this.actual = details.actual;
    this.seed = details.seed;
    this.caseIndex = details.caseIndex;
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

/**
 * Run differential testing comparing `impl` against `oracle` across all explicit `cases`
 * plus `count` seeded random inputs from `generator`.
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
      throw new LeanOracleMismatchError(
        `[lean-oracle:${options.name}] mismatch at case #${i} (seed=${seed}):\n` +
          `  input:    ${JSON.stringify(input)}\n` +
          `  expected: ${JSON.stringify(expected)}\n` +
          `  actual:   ${JSON.stringify(actual)}`,
        { input, expected, actual, seed, caseIndex: i },
      );
    }
  }

  return { checked: inputs.length, seed };
}
