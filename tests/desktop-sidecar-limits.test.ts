// Per-sidecar resource limits (`src/desktop/sidecar-limits.ts`, wired through
// `sidecar.ts`, `sidecar-supervisor.ts`, `sidecar-host.ts`, `sidecar-launch.ts`):
// validation, deterministic sustained-breach evaluation, V8 heap flag injection,
// cross-platform OS process usage parsing & sampling, supervisor enforcement
// ("warn" / "restart" / "stop"), host bridge events, and real process sampling
// with zero timer or resource leaks under Deno's sanitizers.

import { assert, assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { waitFor } from "./helpers/wait-for.ts";
import {
  type SidecarDefinition,
  sidecarDefinitionError,
  type SidecarExit,
  type SidecarLimitAction,
  type SidecarLimitBreach,
  type SidecarLimitEvaluation,
  type SidecarLimitResource,
  type SidecarLimitViolation,
  type SidecarLimitWatchState,
  type SidecarResourceLimits,
  type SidecarResourceUsage,
  type SidecarStatus,
} from "@denext/desktop/sidecar";
import {
  type CpuDeltaSample,
  denoFlagsWithMemoryLimit,
  evaluateResourceLimit,
  formatLimitBreach,
  hasActiveResourceLimits,
  mergeDenoV8FlagsEnv,
  parseLinuxProcStatTicks,
  parseLinuxProcStatusRssMb,
  parsePsUsageOutput,
  parseWindowsProcessOutput,
  sampleProcessUsage,
  SIDECAR_LIMIT_DEFAULTS,
  sidecarLimitsError,
  v8HeapFlagForMemoryLimit,
} from "../packages/desktop/sidecar-limits.ts";
import {
  createSidecarSupervisor,
  type SidecarClock,
  type SidecarInstance,
  type SidecarLaunchContext,
  type SidecarLauncher,
  type SidecarTimer,
} from "@denext/desktop/sidecar-supervisor";
import { createSidecarHost } from "@denext/desktop/sidecar-host";
import {
  childBaseWithMemoryLimit,
  execSidecarLauncher,
  workerSidecarLauncher,
} from "../packages/desktop/sidecar-launch.ts";
import type { SidecarChildBase } from "@denext/desktop/sidecar-child";

// ── Test helpers ─────────────────────────────────────────────────────────────────────────────

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
}

function fakeClock() {
  let now = 1_000_000;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: SidecarClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(++next, { at: now + ms, fn });
      return next as unknown as SidecarTimer;
    },
    clearTimeout: (id) => void timers.delete(id as unknown as number),
  };
  return {
    clock,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

interface FakeRun {
  readonly ctx: SidecarLaunchContext;
  readonly pid?: number;
  readonly stops: number[];
  exit(exit: SidecarExit): void;
}

function fakeLauncher(
  opts: {
    noPid?: boolean;
    detached?: boolean;
    failStop?: boolean;
  } = {},
) {
  const runs: FakeRun[] = [];
  const launch: SidecarLauncher = (ctx) => {
    let resolve!: (e: SidecarExit) => void;
    const exited = new Promise<SidecarExit>((r) => resolve = r);
    let done = false;
    const exit = (e: SidecarExit) => {
      if (!done) {
        done = true;
        resolve(e);
      }
    };
    const stops: number[] = [];
    const pid = opts.noPid ? undefined : 5000 + runs.length;
    const instance: SidecarInstance = {
      ...(pid !== undefined ? { pid } : {}),
      ...(opts.detached ? { detached: true, detach: () => {} } : {}),
      exited,
      stop: (grace) => {
        stops.push(grace);
        if (opts.failStop) return Promise.reject(new Error("refused to stop"));
        exit({ code: 0 });
        return exited.then(() => {});
      },
    };
    runs.push({ ctx, pid, stops, exit });
    return Promise.resolve(instance);
  };
  return { launch, runs };
}

function def(extra: Partial<SidecarDefinition> = {}): SidecarDefinition {
  return { name: "api", run: { module: "./server.ts" }, ...extra } as SidecarDefinition;
}

// ── Validation ───────────────────────────────────────────────────────────────────────────────

Deno.test("sidecarLimitsError & sidecarDefinitionError: accept valid limit shapes", () => {
  assertEquals(sidecarLimitsError(undefined), null);
  assertEquals(sidecarLimitsError({}), null);
  assertEquals(hasActiveResourceLimits(undefined), false);
  assertEquals(hasActiveResourceLimits({}), false);
  assertEquals(hasActiveResourceLimits({ memoryMb: 256 }), true);
  assertEquals(hasActiveResourceLimits({ cpuPercent: 80 }), true);

  const valid: SidecarResourceLimits[] = [
    { memoryMb: 0.5 },
    { memoryMb: 1_048_576 },
    { cpuPercent: 1 },
    { cpuPercent: 10_000 },
    {
      memoryMb: 512,
      cpuPercent: 250,
      sustainedMs: 0,
      checkIntervalMs: 100,
      onExceed: "warn",
    },
    { memoryMb: 256, onExceed: "restart", sustainedMs: 10_000, checkIntervalMs: 2_000 },
    { cpuPercent: 90, onExceed: "stop" },
  ];
  for (const limits of valid) {
    assertEquals(sidecarLimitsError(limits), null);
    assertEquals(sidecarDefinitionError(def({ limits })), null);
  }
});

Deno.test("sidecarLimitsError & sidecarDefinitionError: reject invalid limit shapes", () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /^limits must be an object/],
    [[], /^limits must be an object/],
    ["256", /^limits must be an object/],
    [{ ramMb: 128 }, /^limits\.ramMb is not an option/],
    [{ memoryMb: 0 }, /limits\.memoryMb must be a positive finite number/],
    [{ memoryMb: -10 }, /limits\.memoryMb must be a positive finite number/],
    [{ memoryMb: Number.NaN }, /limits\.memoryMb must be a positive finite number/],
    [{ memoryMb: Number.POSITIVE_INFINITY }, /limits\.memoryMb must be a positive finite number/],
    [{ memoryMb: 1_048_577 }, /limits\.memoryMb must be a positive finite number/],
    [{ memoryMb: "256" }, /limits\.memoryMb must be a positive finite number/],
    [{ cpuPercent: 0 }, /limits\.cpuPercent must be a finite number between 1 and 10000/],
    [{ cpuPercent: 0.5 }, /limits\.cpuPercent must be a finite number between 1 and 10000/],
    [{ cpuPercent: -5 }, /limits\.cpuPercent must be a finite number between 1 and 10000/],
    [{ cpuPercent: 10_001 }, /limits\.cpuPercent must be a finite number between 1 and 10000/],
    [{ cpuPercent: Number.NaN }, /limits\.cpuPercent must be a finite number between 1 and 10000/],
    [{ sustainedMs: -1 }, /limits\.sustainedMs must be non-negative integer milliseconds/],
    [{ sustainedMs: 1.5 }, /limits\.sustainedMs must be non-negative integer milliseconds/],
    [{ sustainedMs: "5000" }, /limits\.sustainedMs must be non-negative integer milliseconds/],
    [
      { checkIntervalMs: 0 },
      /limits\.checkIntervalMs must be integer milliseconds of at least 100/,
    ],
    [
      { checkIntervalMs: 99 },
      /limits\.checkIntervalMs must be integer milliseconds of at least 100/,
    ],
    [
      { checkIntervalMs: 150.5 },
      /limits\.checkIntervalMs must be integer milliseconds of at least 100/,
    ],
    [{ onExceed: "kill" }, /limits\.onExceed must be "warn", "restart" or "stop"/],
    [{ onExceed: 1 }, /limits\.onExceed must be "warn", "restart" or "stop"/],
  ];
  for (const [value, re] of cases) {
    assertMatch(String(sidecarLimitsError(value)), re);
    assertMatch(
      String(sidecarDefinitionError(def({ limits: value as SidecarResourceLimits }))),
      re,
    );
  }
  assertMatch(String(sidecarLimitsError("bad", "sidecar.limits")), /^sidecar\.limits must be/);
});

// ── Pure state-machine evaluator ─────────────────────────────────────────────────────────────

Deno.test("evaluateResourceLimit: enforces sustained window and resets on recovery", () => {
  const limits: SidecarResourceLimits = { memoryMb: 200, cpuPercent: 80, sustainedMs: 5_000 };
  let state: SidecarLimitWatchState = {};

  // Null sample is a no-op.
  let res = evaluateResourceLimit(limits, null, state, 1_000);
  assertEquals(res.breach, null);
  assertEquals(res.breaches, []);
  assertEquals(res.state, {});

  // Under limits: no breach.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 150, cpuPercent: 40, sampledAt: 2_000 },
    state,
    2_000,
  );
  state = res.state;
  assertEquals(res.breach, null);
  assertEquals(state, {});

  // Memory spike starts at t=3000.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 250, cpuPercent: 50, sampledAt: 3_000 },
    state,
    3_000,
  );
  state = res.state;
  assertEquals(res.breach, null);
  assertEquals(state.memoryBreachSince, 3_000);

  // Still below sustainedMs at t=7999.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 260, cpuPercent: 50, sampledAt: 7_999 },
    state,
    7_999,
  );
  state = res.state;
  assertEquals(res.breach, null);
  assertEquals(state.memoryBreachSince, 3_000);

  // Brief recovery clears the breach window.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 200, cpuPercent: 50, sampledAt: 8_000 },
    state,
    8_000,
  );
  state = res.state;
  assertEquals(res.breach, null);
  assertEquals(state.memoryBreachSince, undefined);

  // New spike at t=10_000 must sustain full 5000 ms.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 220, cpuPercent: 50, sampledAt: 10_000 },
    state,
    10_000,
  );
  state = res.state;
  assertEquals(res.breach, null);

  // Missing memoryMb preserves existing breach timestamp without falsely firing.
  res = evaluateResourceLimit(limits, { cpuPercent: 50, sampledAt: 12_000 }, state, 12_000);
  state = res.state;
  assertEquals(res.breach, null);
  assertEquals(state.memoryBreachSince, 10_000);

  // At t=15_000, sustained breach fires.
  res = evaluateResourceLimit(
    limits,
    { memoryMb: 230, cpuPercent: 50, sampledAt: 15_000 },
    state,
    15_000,
  );
  state = res.state;
  assertEquals(res.breach, {
    resource: "memory",
    actual: 230,
    limit: 200,
    sustainedMs: 5_000,
  });
});

Deno.test("evaluateResourceLimit: sustainedMs=0 triggers immediately and prioritizes memory over cpu", () => {
  const limits: SidecarResourceLimits = { memoryMb: 100, cpuPercent: 50, sustainedMs: 0 };
  const sample: SidecarResourceUsage = { memoryMb: 150, cpuPercent: 95, sampledAt: 1_000 };
  const res = evaluateResourceLimit(limits, sample, {}, 1_000);
  assertEquals(res.breach?.resource, "memory");
  assertEquals(res.breaches.map((b) => b.resource), ["memory", "cpu"]);
  assertEquals(res.breach?.sustainedMs, 0);

  // Default sustainedMs (5_000) when omitted, and CPU-only breach.
  const cpuOnly = evaluateResourceLimit(
    { cpuPercent: 50 },
    { cpuPercent: 90, sampledAt: 1_000 },
    {},
    1_000,
  );
  assertEquals(cpuOnly.breach, null);
  const cpuBreached = evaluateResourceLimit(
    { cpuPercent: 50 },
    { cpuPercent: 92, sampledAt: 1_000 + SIDECAR_LIMIT_DEFAULTS.sustainedMs },
    cpuOnly.state,
    1_000 + SIDECAR_LIMIT_DEFAULTS.sustainedMs,
  );
  assertEquals(cpuBreached.breach, {
    resource: "cpu",
    actual: 92,
    limit: 50,
    sustainedMs: SIDECAR_LIMIT_DEFAULTS.sustainedMs,
  });

  // Backwards clock skew clamps elapsed to 0 rather than negative.
  const skewed = evaluateResourceLimit(
    { memoryMb: 100, sustainedMs: 1_000 },
    { memoryMb: 120, sampledAt: 500 },
    { memoryBreachSince: 1_000 },
    500,
  );
  assertEquals(skewed.breach, null);
});

Deno.test("formatLimitBreach: formats memory and cpu messages cleanly", () => {
  const actions: SidecarLimitAction[] = ["warn", "restart", "stop"];
  const resources: SidecarLimitResource[] = ["memory", "cpu"];
  assertEquals(actions.length, 3);
  assertEquals(resources.length, 2);
  const sampleEval: SidecarLimitEvaluation = evaluateResourceLimit(
    { memoryMb: 256, sustainedMs: 0 },
    { memoryMb: 312.46, sampledAt: 1 },
    {},
    1,
  );
  const breach: SidecarLimitBreach | null = sampleEval.breach;
  assert(breach !== null);
  assertEquals(
    formatLimitBreach(breach.resource, breach.actual, breach.limit),
    "312.5 MiB > 256 MiB",
  );
  assertEquals(formatLimitBreach("cpu", 142.34, 80), "142.3% > 80%");
});

// ── V8 heap flags & child base integration ───────────────────────────────────────────────────

Deno.test("v8HeapFlagForMemoryLimit / denoFlagsWithMemoryLimit / mergeDenoV8FlagsEnv", () => {
  assertEquals(v8HeapFlagForMemoryLimit(256), "--v8-flags=--max-old-space-size=256");
  assertEquals(v8HeapFlagForMemoryLimit(256.9), "--v8-flags=--max-old-space-size=256");
  assertEquals(v8HeapFlagForMemoryLimit(0.25), "--v8-flags=--max-old-space-size=1");
  assertThrows(() => v8HeapFlagForMemoryLimit(0), RangeError);
  assertThrows(() => v8HeapFlagForMemoryLimit(-10), RangeError);
  assertThrows(() => v8HeapFlagForMemoryLimit(Number.NaN), RangeError);

  assertEquals(denoFlagsWithMemoryLimit(["--unstable-kv"], undefined), ["--unstable-kv"]);
  assertEquals(denoFlagsWithMemoryLimit(undefined, 512), ["--v8-flags=--max-old-space-size=512"]);
  assertEquals(denoFlagsWithMemoryLimit(["--unstable-kv"], 512), [
    "--unstable-kv",
    "--v8-flags=--max-old-space-size=512",
  ]);
  assertEquals(denoFlagsWithMemoryLimit(["--v8-flags=--expose-gc"], 512), [
    "--v8-flags=--expose-gc,--max-old-space-size=512",
  ]);
  assertEquals(denoFlagsWithMemoryLimit(["--v8-flags="], 512), [
    "--v8-flags=--max-old-space-size=512",
  ]);
  // Tightens looser existing --max-old-space-size down to memoryMb, preserves already-tighter value.
  assertEquals(denoFlagsWithMemoryLimit(["--v8-flags=--max-old-space-size=1024"], 512), [
    "--v8-flags=--max-old-space-size=512",
  ]);
  assertEquals(denoFlagsWithMemoryLimit(["--v8-flags=--max-old-space-size=128"], 512), [
    "--v8-flags=--max-old-space-size=128",
  ]);

  assertEquals(mergeDenoV8FlagsEnv(undefined, undefined), undefined);
  assertEquals(mergeDenoV8FlagsEnv(undefined, 256), "--max-old-space-size=256");
  assertEquals(mergeDenoV8FlagsEnv("  ", 256), "--max-old-space-size=256");
  assertEquals(mergeDenoV8FlagsEnv("--expose-gc", 256), "--expose-gc,--max-old-space-size=256");
  assertEquals(
    mergeDenoV8FlagsEnv("--expose-gc,--max-old-space-size=1024", 256),
    "--expose-gc,--max-old-space-size=256",
  );
  assertEquals(
    mergeDenoV8FlagsEnv("--expose-gc,--max-old-space-size=128", 256),
    "--expose-gc,--max-old-space-size=128",
  );
});

Deno.test("childBaseWithMemoryLimit & workerSidecarLauncher: inject --v8-flags for Deno CLI sidecars", async () => {
  const cliBase: SidecarChildBase = {
    name: "api",
    command: "/usr/local/bin/deno",
    args: ["run", "--allow-net", "/app/desktop.ts"],
    env: { DENEXT_SIDECAR_CHILD: "api" },
    argcEnv: "DENEXT_SIDECAR_CHILD_ARGC",
    selfForkAuthorized: false,
  };
  const withLimit = childBaseWithMemoryLimit(cliBase, 384, false);
  assert(!("error" in withLimit));
  assertEquals(withLimit.args, [
    "run",
    "--allow-net",
    "--v8-flags=--max-old-space-size=384",
    "/app/desktop.ts",
  ]);
  // Standalone binaries keep exact `["run", entry]` shape.
  assertEquals(childBaseWithMemoryLimit(cliBase, 384, true), cliBase);
  assertEquals(childBaseWithMemoryLimit(cliBase, undefined, false), cliBase);
  const errBase: SidecarChildBase = { error: "no entry" };
  assertEquals(childBaseWithMemoryLimit(errBase, 384, false), errBase);
  const nonRun: SidecarChildBase = { ...cliBase, args: ["eval", "1"] };
  assertEquals(childBaseWithMemoryLimit(nonRun, 384, false), nonRun);

  // Verify workerSidecarLauncher sends the memory-limited child base in its init message.
  const posted: unknown[] = [];
  class FakeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    onmessageerror: ((e: MessageEvent) => void) | null = null;
    postMessage(msg: unknown) {
      posted.push(msg);
      if ((msg as { t?: string })?.t === "shutdown") {
        this.onmessage?.({ data: { t: "done" } } as MessageEvent);
      }
    }
    terminate() {}
  }
  const inst = await workerSidecarLauncher({
    entry: "file:///app/server.ts",
    child: cliBase,
    Worker: FakeWorker as unknown as typeof Worker,
  })({
    definition: def({ limits: { memoryMb: 256 } }),
    bootstrap: null,
    secrets: {},
    onLine: () => {},
    onReadySignal: () => {},
  });
  const initMsg = posted[0] as { child: SidecarChildBase };
  assert(!("error" in initMsg.child));
  assert(initMsg.child.args.includes("--v8-flags=--max-old-space-size=256"));
  await inst.stop(100);
});

// ── Cross-platform process usage parsers & sampler ───────────────────────────────────────────

Deno.test("OS usage parsers: Linux /proc, macOS ps, and Windows PowerShell", () => {
  // Linux /proc/<pid>/status
  assertEquals(
    parseLinuxProcStatusRssMb("Name:\tdeno\nVmSize:\t100000 kB\nVmRSS:\t   24576 kB\n"),
    24,
  );
  assertEquals(parseLinuxProcStatusRssMb("Name:\tdeno\n"), undefined);

  // Linux /proc/<pid>/stat (including spaces and nested parens in comm)
  const statLine =
    "1234 (my (sidecar) proc) S 1 1234 1234 0 -1 4194304 100 0 0 0 150 50 0 0 20 0 4 0 999";
  assertEquals(parseLinuxProcStatTicks(statLine), 200);
  assertEquals(parseLinuxProcStatTicks("1234 no-paren"), undefined);
  assertEquals(parseLinuxProcStatTicks("1234 (a)   "), undefined);
  assertEquals(parseLinuxProcStatTicks("1234 (a) S 1 2"), undefined);
  assertEquals(
    parseLinuxProcStatTicks("1234 (a) S 1 1 1 0 -1 0 0 0 0 0 -1 5"),
    undefined,
  );

  // macOS / POSIX ps
  assertEquals(parsePsUsageOutput("  24576  12.5\n"), { memoryMb: 24, cpuPercent: 12.5 });
  assertEquals(parsePsUsageOutput("10240 3,75\n"), { memoryMb: 10, cpuPercent: 3.75 });
  assertEquals(parsePsUsageOutput("10240 bad\n"), { memoryMb: 10 });
  assertEquals(parsePsUsageOutput("bad 12.5\n"), { cpuPercent: 12.5 });
  assertEquals(parsePsUsageOutput("   \n"), null);
  assertEquals(parsePsUsageOutput("24576\n"), null);
  assertEquals(parsePsUsageOutput("bad bad\n"), null);

  // Windows PowerShell Get-Process
  assertEquals(parseWindowsProcessOutput("64.5 1.25\r\n"), { memoryMb: 64.5, cpuSeconds: 1.25 });
  assertEquals(parseWindowsProcessOutput("32,25 0,5\n"), { memoryMb: 32.25, cpuSeconds: 0.5 });
  assertEquals(parseWindowsProcessOutput("48.0\n"), { memoryMb: 48 });
  assertEquals(parseWindowsProcessOutput("bad 2.5\n"), { cpuSeconds: 2.5 });
  assertEquals(parseWindowsProcessOutput("\n"), null);
  assertEquals(parseWindowsProcessOutput("NaN NaN\n"), null);
});

Deno.test("sampleProcessUsage: Linux /proc, macOS ps, Windows PowerShell, and edge cases", async () => {
  // Invalid PIDs
  assertEquals(await sampleProcessUsage(undefined), null);
  assertEquals(await sampleProcessUsage(0), null);
  assertEquals(await sampleProcessUsage(-5), null);
  assertEquals(await sampleProcessUsage(1.5), null);

  // Linux path with delta CPU% calculation
  const linuxCache = new Map<number, CpuDeltaSample>();
  let now = 10_000;
  let utime = 100;
  let stime = 50;
  const linuxRuntime = {
    os: "linux",
    now: () => now,
    cpuState: linuxCache,
    readTextFile: (path: string) => {
      if (path === "/proc/42/status") return Promise.resolve("VmRSS:\t 51200 kB\n");
      if (path === "/proc/42/stat") {
        return Promise.resolve(`42 (worker) S 1 42 42 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0`);
      }
      return Promise.reject(new Error("ENOENT"));
    },
  };
  const s1 = await sampleProcessUsage(42, linuxRuntime);
  assertEquals(s1, { memoryMb: 50, cpuPercent: 0, sampledAt: 10_000 });

  // Advance 2 seconds, add 300 ticks (= 3.0 CPU seconds) => 150% CPU.
  now = 12_000;
  utime = 350;
  stime = 100;
  const s2 = await sampleProcessUsage(42, linuxRuntime);
  assertEquals(s2, { memoryMb: 50, cpuPercent: 150, sampledAt: 12_000 });

  // Same timestamp or decreased ticks returns 0% safely.
  const sSame = await sampleProcessUsage(42, linuxRuntime);
  assertEquals(sSame?.cpuPercent, 0);

  // Dead Linux process returns null and cleans cache.
  assertEquals(await sampleProcessUsage(999, linuxRuntime), null);
  assertEquals(linuxCache.has(999), false);

  // Linux partial files (status-only and stat-only)
  assertEquals(
    await sampleProcessUsage(51, {
      os: "linux",
      now: () => 2_000,
      cpuState: new Map(),
      readTextFile: (p) =>
        p.endsWith("/status")
          ? Promise.resolve("VmRSS: 2048 kB\n")
          : Promise.reject(new Error("no")),
    }),
    { memoryMb: 2, sampledAt: 2_000 },
  );
  assertEquals(
    await sampleProcessUsage(52, {
      os: "linux",
      now: () => 2_000,
      cpuState: new Map(),
      readTextFile: (p) =>
        p.endsWith("/stat")
          ? Promise.resolve("52 (x) S 1 1 1 0 -1 0 0 0 0 0 5 5 0 0")
          : Promise.reject(new Error("no")),
    }),
    { cpuPercent: 0, sampledAt: 2_000 },
  );

  // Unparseable Linux files return null.
  assertEquals(
    await sampleProcessUsage(42, {
      os: "linux",
      now: () => 1_000,
      cpuState: new Map(),
      readTextFile: () => Promise.resolve("garbage"),
    }),
    null,
  );

  // Cache eviction stays bounded past 512 entries.
  const bigCache = new Map<number, CpuDeltaSample>();
  for (let i = 1; i <= 512; i++) bigCache.set(i, { cpuSeconds: 0, atMs: 1 });
  await sampleProcessUsage(9999, {
    os: "linux",
    now: () => 5_000,
    cpuState: bigCache,
    readTextFile: (p) =>
      p.endsWith("/status")
        ? Promise.resolve("VmRSS: 1024 kB\n")
        : Promise.resolve("9999 (x) S 1 1 1 0 -1 0 0 0 0 0 10 10 0 0"),
  });
  assertEquals(bigCache.size, 512);
  assertEquals(bigCache.has(1), false);
  assertEquals(bigCache.has(9999), true);

  // macOS path
  const macCalls: Array<{ cmd: string; args: readonly string[] }> = [];
  const macSample = await sampleProcessUsage(77, {
    os: "darwin",
    now: () => 20_000,
    runCommand: (cmd, args) => {
      macCalls.push({ cmd, args });
      return Promise.resolve({ success: true, stdout: "  102400   45.2\n" });
    },
  });
  assertEquals(macCalls, [{ cmd: "ps", args: ["-o", "rss=,pcpu=", "-p", "77"] }]);
  assertEquals(macSample, { memoryMb: 100, cpuPercent: 45.2, sampledAt: 20_000 });
  assertEquals(
    await sampleProcessUsage(77, {
      os: "darwin",
      now: () => 20_000,
      runCommand: () => Promise.resolve({ success: true, stdout: "10240 bad\n" }),
    }),
    { memoryMb: 10, sampledAt: 20_000 },
  );
  assertEquals(
    await sampleProcessUsage(77, {
      os: "darwin",
      now: () => 20_000,
      runCommand: () => Promise.resolve({ success: true, stdout: "bad 15.0\n" }),
    }),
    { cpuPercent: 15, sampledAt: 20_000 },
  );
  assertEquals(
    await sampleProcessUsage(77, {
      os: "darwin",
      runCommand: () => Promise.resolve({ success: false, stdout: "" }),
    }),
    null,
  );
  assertEquals(
    await sampleProcessUsage(77, {
      os: "darwin",
      runCommand: () => Promise.resolve({ success: true, stdout: "" }),
    }),
    null,
  );
  assertEquals(
    await sampleProcessUsage(77, {
      os: "darwin",
      runCommand: () => Promise.reject(new Error("spawn failed")),
    }),
    null,
  );

  // Windows path with delta CPU% calculation
  const winCache = new Map<number, CpuDeltaSample>();
  let winNow = 30_000;
  let winStdout = "128.5 2.0\r\n";
  const winRuntime = {
    os: "windows",
    now: () => winNow,
    cpuState: winCache,
    runCommand: (_cmd: string, _args: readonly string[]) =>
      Promise.resolve({ success: true, stdout: winStdout }),
  };
  const w1 = await sampleProcessUsage(88, winRuntime);
  assertEquals(w1, { memoryMb: 128.5, cpuPercent: 0, sampledAt: 30_000 });
  winNow = 32_000;
  winStdout = "130.0 3.5\r\n";
  const w2 = await sampleProcessUsage(88, winRuntime);
  assertEquals(w2, { memoryMb: 130, cpuPercent: 75, sampledAt: 32_000 });

  // Windows partial fields (memory-only and cpu-only)
  assertEquals(
    await sampleProcessUsage(89, {
      os: "windows",
      now: () => 35_000,
      cpuState: new Map(),
      runCommand: () => Promise.resolve({ success: true, stdout: "64.0\n" }),
    }),
    { memoryMb: 64, sampledAt: 35_000 },
  );
  assertEquals(
    await sampleProcessUsage(90, {
      os: "windows",
      now: () => 35_000,
      cpuState: new Map(),
      runCommand: () => Promise.resolve({ success: true, stdout: "bad 1.0\n" }),
    }),
    { cpuPercent: 0, sampledAt: 35_000 },
  );

  // Windows failure & empty stdout clean cache and return null.
  winStdout = "";
  assertEquals(await sampleProcessUsage(88, winRuntime), null);
  assertEquals(winCache.has(88), false);
  assertEquals(
    await sampleProcessUsage(88, {
      os: "windows",
      cpuState: winCache,
      runCommand: () => Promise.resolve({ success: false, stdout: "" }),
    }),
    null,
  );
  assertEquals(
    await sampleProcessUsage(88, {
      os: "windows",
      cpuState: winCache,
      runCommand: () => Promise.reject(new Error("powershell missing")),
    }),
    null,
  );
});

Deno.test("sampleProcessUsage: real OS probe reads current process and returns null for dead PID", async () => {
  const selfUsage = await sampleProcessUsage(Deno.pid);
  assert(selfUsage !== null, "current Deno process should be readable");
  assert(typeof selfUsage.memoryMb === "number" && selfUsage.memoryMb > 0);
  assert(typeof selfUsage.sampledAt === "number" && selfUsage.sampledAt > 0);
  const deadUsage = await sampleProcessUsage(999_999_999);
  assertEquals(deadUsage, null);
});

// ── Supervisor watchdog integration ──────────────────────────────────────────────────────────

Deno.test("supervisor watchdog: backwards compatibility without limits or pid", async () => {
  const { clock, advance, pending } = fakeClock();
  const { launch } = fakeLauncher({ noPid: true });
  const s = createSidecarSupervisor({
    definition: def({ limits: { memoryMb: 128, checkIntervalMs: 500 } }),
    launch,
    clock,
  });
  s.start();
  await advance(0);
  assertEquals(s.status.state, "ready");
  // Without a pid and without a custom sampler, no watchdog timer is scheduled (only resetTimer).
  assertEquals(pending(), 1);
  await advance(5_000);
  assertEquals(s.status.usage, undefined);
  assertEquals(s.status.limitViolations, undefined);
  await s.stop();
  assertEquals(pending(), 0);
});

Deno.test("supervisor watchdog: onExceed='warn' tracks usage, emits violations, keeps running", async () => {
  const { clock, advance, pending } = fakeClock();
  const { launch, runs } = fakeLauncher();
  const violations: SidecarLimitViolation[] = [];
  const statusEvents: SidecarStatus[] = [];
  let mem = 100;
  let cpu = 20;
  let throwOnce = false;

  const s = createSidecarSupervisor({
    definition: def({
      limits: {
        memoryMb: 200,
        cpuPercent: 80,
        sustainedMs: 1_000,
        checkIntervalMs: 500,
        onExceed: "warn",
      },
    }),
    launch,
    clock,
    sampleUsage: () => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("transient sampler error");
      }
      return { memoryMb: mem, cpuPercent: cpu, sampledAt: clock.now() };
    },
    onLimitExceeded: (v) => {
      violations.push(v);
      if (violations.length === 1) throw new Error("user callback threw");
    },
  });
  s.onStatus((st) => statusEvents.push(st));
  s.start();
  await advance(0);
  const readySince = s.status.since;
  const eventsAtReady = statusEvents.length;

  // Healthy sample updates usage without altering `since` or spamming listeners.
  await advance(500);
  assertEquals(s.status.usage?.memoryMb, 100);
  assertEquals(s.status.since, readySince);
  assertEquals(statusEvents.length, eventsAtReady);

  // Sampler exception is absorbed gracefully.
  throwOnce = true;
  await advance(500);
  assertEquals(s.status.state, "ready");

  // Brief memory spike (< sustainedMs) does not trigger violation.
  mem = 250;
  await advance(500); // breach starts
  assertEquals(violations.length, 0);
  await advance(500); // elapsed 500 ms < 1000 ms
  assertEquals(violations.length, 0);

  // Sustained for 1000 ms triggers violation #1 (even though callback throws, watchdog continues).
  await advance(500); // elapsed 1000 ms >= 1000 ms
  assertEquals(violations.length, 1);
  assertEquals(violations[0].sidecar, "api");
  assertEquals(violations[0].resource, "memory");
  assertEquals(violations[0].action, "warn");
  assertEquals(violations[0].actual, 250);
  assertEquals(violations[0].limit, 200);
  assertEquals(violations[0].sustainedMs, 1_000);
  assertEquals(violations[0].pid, runs[0].pid);
  assertEquals(s.status.state, "ready");
  assertEquals(s.status.limitViolations, 1);
  assertEquals(s.status.since, readySince);

  // Still over limit on next tick -> violation #2; sidecar keeps running.
  await advance(500);
  assertEquals(violations.length, 2);
  assertEquals(s.status.limitViolations, 2);
  assertEquals(runs.length, 1);

  // Drop back under limit -> no more violations.
  mem = 150;
  cpu = 10;
  await advance(1_500);
  assertEquals(violations.length, 2);

  await s.stop();
  assertEquals(s.status.state, "stopped");
  assertEquals(s.status.usage, undefined);
  assertEquals(s.status.limitViolations, 2);
  assertEquals(pending(), 0);
});

Deno.test("supervisor watchdog: onExceed='restart' stops, backs off, restarts, and respects maxAttempts", async () => {
  const { clock, advance, pending } = fakeClock();
  const { launch, runs } = fakeLauncher();
  const violations: SidecarLimitViolation[] = [];
  let mem = 512;

  const s = createSidecarSupervisor({
    definition: def({
      limits: {
        memoryMb: 256,
        sustainedMs: 0,
        checkIntervalMs: 200,
        onExceed: "restart",
      },
      restart: { backoffMs: 100, maxBackoffMs: 400, maxAttempts: 2 },
      shutdown: { graceMs: 123 },
    }),
    launch,
    clock,
    sampleUsage: () => ({ memoryMb: mem, sampledAt: clock.now() }),
    onLimitExceeded: (v) => violations.push(v),
  });

  s.start();
  await advance(0);
  assertEquals(s.status.state, "ready");

  // Breach #1 -> stops with graceMs, enters backoff (100 ms), then restarts.
  await advance(200);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].action, "restart");
  assertEquals(runs[0].stops, [123]);
  assertEquals(s.status.state, "backoff");
  assertEquals(s.status.attempts, 1);
  assertEquals(s.status.limitViolations, 1);
  assertMatch(String(s.status.lastExit?.error), /memory limit exceeded/);

  await advance(100);
  assertEquals(s.status.state, "ready");
  assertEquals(runs.length, 2);
  assertEquals(s.status.restarts, 1);

  // Breach #2 -> enters backoff (200 ms), then restarts.
  await advance(200);
  assertEquals(s.status.state, "backoff");
  assertEquals(s.status.attempts, 2);
  assertEquals(s.status.limitViolations, 2);

  await advance(200);
  assertEquals(s.status.state, "ready");
  assertEquals(runs.length, 3);

  // Breach #3 exceeds maxAttempts (2) -> gives up as failed with zero pending timers.
  await advance(200);
  assertEquals(s.status.state, "failed");
  assertEquals(s.status.attempts, 3);
  assertEquals(s.status.limitViolations, 3);
  assertEquals(pending(), 0);

  // Manual restart with healthy memory recovers cleanly.
  mem = 100;
  await s.restart();
  await advance(200);
  assertEquals(s.status.state, "ready");
  assertEquals(s.status.usage?.memoryMb, 100);
  await s.stop();
  assertEquals(pending(), 0);
});

Deno.test("supervisor watchdog: onExceed='stop' stops cleanly and never restarts", async () => {
  const { clock, advance, pending } = fakeClock();
  const { launch, runs } = fakeLauncher({ noPid: true });
  const violations: SidecarLimitViolation[] = [];
  const states: string[] = [];

  const s = createSidecarSupervisor({
    definition: def({
      limits: {
        cpuPercent: 100,
        sustainedMs: 400,
        checkIntervalMs: 200,
        onExceed: "stop",
      },
      restart: { on: "always", backoffMs: 50 },
      shutdown: { graceMs: 77 },
    }),
    launch,
    clock,
    // Custom sampler works even when instance has no pid.
    sampleUsage: () => ({ cpuPercent: 185, sampledAt: clock.now() }),
    onLimitExceeded: (v) => violations.push(v),
  });
  s.onStatus((st) => states.push(st.state));

  s.start();
  await advance(0);
  assertEquals(s.status.state, "ready");

  // 200 ms: starts breach; 400 ms: 200 ms elapsed; 600 ms: 400 ms elapsed -> enforces stop.
  await advance(600);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].resource, "cpu");
  assertEquals(violations[0].action, "stop");
  assertEquals(violations[0].pid, undefined);
  assertEquals(runs[0].stops, [77]);
  assertEquals(s.status.state, "failed");
  assertEquals(s.status.limitViolations, 1);
  assertMatch(String(s.status.lastExit?.error), /cpu limit exceeded/);
  assert(states.includes("stopping"));

  // Never restarts, even with restart.on="always".
  await advance(60_000);
  assertEquals(runs.length, 1);
  assertEquals(pending(), 0);
});

Deno.test("supervisor watchdog: handles stop rejection, release(), and in-flight crash without timer leaks", async () => {
  // 1. Instance stop() rejects on "stop" and "restart" enforcement.
  for (const onExceed of ["stop", "restart"] as const) {
    const { clock, advance, pending } = fakeClock();
    const { launch } = fakeLauncher({ failStop: true });
    const s = createSidecarSupervisor({
      definition: def({
        limits: { memoryMb: 50, sustainedMs: 0, checkIntervalMs: 100, onExceed },
        restart: { on: "never" },
      }),
      launch,
      clock,
      sampleUsage: () => ({ memoryMb: 100, sampledAt: clock.now() }),
    });
    s.start();
    await advance(0);
    await advance(100);
    assertEquals(s.status.state, "failed");
    assertMatch(String(s.status.lastExit?.error), /refused to stop/);
    assertEquals(pending(), 0);
  }

  // 2. release() on a detached sidecar cancels watchdog timer immediately.
  {
    const { clock, advance, pending } = fakeClock();
    const { launch } = fakeLauncher({ detached: true });
    const s = createSidecarSupervisor({
      definition: def({
        detached: true,
        limits: { memoryMb: 100, checkIntervalMs: 200, onExceed: "warn" },
      }),
      launch,
      clock,
      sampleUsage: () => ({ memoryMb: 50, sampledAt: clock.now() }),
    });
    s.start();
    await advance(0);
    assert(pending() >= 2, "resetTimer + watchdogTimer active");
    s.release();
    assertEquals(pending(), 0);
  }

  // 3. Sidecar crashes while async sampler is pending -> late sample does not leak a timer.
  {
    const { clock, advance, pending } = fakeClock();
    const { launch, runs } = fakeLauncher();
    let resolveSample!: (u: SidecarResourceUsage | null) => void;
    const s = createSidecarSupervisor({
      definition: def({
        limits: { memoryMb: 100, sustainedMs: 0, checkIntervalMs: 100, onExceed: "warn" },
        restart: { on: "never" },
      }),
      launch,
      clock,
      sampleUsage: () =>
        new Promise<SidecarResourceUsage | null>((r) => {
          resolveSample = r;
        }),
    });
    s.start();
    await advance(0);
    await advance(100); // tick started, awaiting sampler
    runs[0].exit({ code: 1 });
    await advance(0);
    assertEquals(s.status.state, "failed");
    resolveSample({ memoryMb: 500, sampledAt: clock.now() });
    await settle();
    assertEquals(s.status.state, "failed");
    assertEquals(s.status.limitViolations, undefined);
    assertEquals(pending(), 0);
  }
});

// ── Host integration ─────────────────────────────────────────────────────────────────────────

Deno.test("createSidecarHost: wires limits, sampleUsage, bridge events, and rejects invalid limits", async () => {
  await assertRejects(
    () =>
      createSidecarHost({
        sidecars: [def({ limits: { memoryMb: -1 } })],
      }),
    Error,
    "memoryMb",
  );

  const { clock, advance, pending } = fakeClock();
  const fake = fakeLauncher();
  const bridgeEvents: Array<{ cap: string; event: string; data: unknown }> = [];
  const violations: SidecarLimitViolation[] = [];
  const sampledNames: Array<string | undefined> = [];

  const host = await createSidecarHost({
    sidecars: [
      def({
        name: "heavy",
        limits: { memoryMb: 128, sustainedMs: 0, checkIntervalMs: 250, onExceed: "warn" },
      }),
    ],
    launcher: () => fake.launch,
    clock,
    sampleUsage: (_pid, name) => {
      sampledNames.push(name);
      return { memoryMb: 200, cpuPercent: 15, sampledAt: clock.now() };
    },
    emit: (cap, event, data) => bridgeEvents.push({ cap, event, data }),
    onLimitExceeded: (v) => violations.push(v),
  });

  assert(host.capability.events?.includes("limitExceeded"));
  host.startAll();
  await advance(0);
  await advance(250);

  assertEquals(sampledNames, ["heavy"]);
  assertEquals(violations.length, 1);
  assertEquals(violations[0].sidecar, "heavy");
  const capEvent = bridgeEvents.find((e) => e.event === "limitExceeded");
  assert(capEvent !== undefined);
  assertEquals(capEvent.cap, "sidecars");
  assertEquals((capEvent.data as SidecarLimitViolation).actual, 200);

  const status = await host.capability.methods.status.handler(
    { name: "heavy" },
    {} as never,
  ) as SidecarStatus;
  assertEquals(status.usage?.memoryMb, 200);
  assertEquals(status.limitViolations, 1);

  await host.stopAll();
  assertEquals(pending(), 0);
});

// ── Real process end-to-end sampling & enforcement ───────────────────────────────────────────

Deno.test("real exec sidecar: watchdog samples live OS pid and enforces memory limit cleanly", async () => {
  const violations: SidecarLimitViolation[] = [];
  const launcher = execSidecarLauncher({ program: Deno.execPath() });
  const supervisor = createSidecarSupervisor({
    definition: {
      name: "real-exec",
      run: { exec: Deno.execPath() },
      args: ["eval", 'console.log("ready"); setInterval(() => {}, 60000);'],
      ready: { stdout: "^ready$" },
      // Tiny threshold guaranteed below Deno's baseline RSS so the real OS sampler breaches it.
      limits: {
        memoryMb: 0.001,
        sustainedMs: 0,
        checkIntervalMs: 100,
        onExceed: "stop",
      },
      shutdown: { graceMs: 1_000 },
    },
    launch: launcher,
    onLimitExceeded: (v) => violations.push(v),
  });

  try {
    supervisor.start();
    await waitFor(() => supervisor.status.state === "failed", {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "real exec sidecar memory-limit stop",
      describe: () => JSON.stringify(supervisor.status),
    });
    assertEquals(violations.length, 1);
    assertEquals(violations[0].sidecar, "real-exec");
    assertEquals(violations[0].resource, "memory");
    assertEquals(violations[0].action, "stop");
    assert(violations[0].actual > 0.001);
    assert(typeof violations[0].pid === "number" && violations[0].pid > 0);
    assertEquals(supervisor.status.limitViolations, 1);
    assertMatch(String(supervisor.status.lastExit?.error), /memory limit exceeded/);
  } finally {
    await supervisor.stop();
  }
});
