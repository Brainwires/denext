/**
 * `@denext/lean` — opt-in formal verification for Denext applications using Lean 4.
 *
 * Add `lean()` to `denext.config.ts` to compile and verify high-stakes application kernels
 * (authorization policies, financial/billing state machines, deterministic `denext/mvu` /
 * `defineLiveView` reducers, and agent tool-call guardrails) as part of `denext dev` and
 * `denext build`:
 *
 * ```ts
 * // denext.config.ts
 * import { lean } from "@denext/lean";
 * export default {
 *   plugins: [lean({ dir: "lean", mode: "worker", strict: true })],
 * };
 * ```
 *
 * What it guarantees (and what stays outside the proof boundary):
 * - Runs `lake build` and audits every theorem and exported kernel with Lean's `#print axioms`,
 *   rejecting `sorry`, `admit`, `@[implemented_by]`, `@[extern]`, and non-standard axioms.
 * - Generates zero-drift typed TypeScript bindings (`.denext/lean.ts`) and provenance metadata
 *   (`.denext/lean-manifest.json`), optionally publishing `lean-attestation.json` at build time.
 * - Ships a deterministic differential oracle harness (`@denext/lean/oracle`) for checking live
 *   TypeScript implementations against a verified Lean specification.
 * - **Trusted Computing Base (TCB):** proofs cover your Lean kernel invariants; JSON/FFI boundary
 *   serialization, Standard Schema input validation, database drivers, and OS/runtime behavior
 *   remain outside Lean's kernel and should still be validated at your API boundary.
 *
 * @module
 */

import type { DenextPlugin, PluginContext } from "@denext/denext/server";
import {
  emitLeanBindings,
  type EmitLeanBindingsOptions,
  type EmittedLeanFiles,
  type LeanExecutionMode,
  type LeanManifest,
  renderLeanBindingsTs,
  renderLeanFfiBridgeC,
} from "./codegen.ts";
import {
  createLeanCommand,
  formatLeanDiagnostic,
  type LeanCommandIo,
  type LeanCommandOptions,
  type LeanTemplate,
  scaffoldLeanProject,
} from "./command.ts";
import {
  assertMatchesLeanOracle,
  assertMatchesLeanStateMachine,
  createLeanOracleClient,
  createSeededRng,
  type DifferentialOracleOptions,
  type DifferentialOracleResult,
  gen,
  type Generator,
  type LeanOracleClient,
  type LeanOracleClientOptions,
  LeanOracleMismatchError,
  type SeededRng,
  shrink,
  type Shrinker,
  type StateMachineOracleOptions,
} from "./oracle.ts";
import {
  createLeanFfiKernel,
  createLeanWorkerKernel,
  createVerifiedGuard,
  createVerifiedReducer,
  type LeanFfiKernelOptions,
  type LeanKernelClient,
  LeanRuntimeError,
  type LeanWorkerKernelOptions,
  type VerifiedDecision,
} from "./runtime.ts";
import {
  DEFAULT_LEAN_HOST,
  FORBIDDEN_LEAN_AXIOMS,
  type LeanCommandResult,
  type LeanDiagnostic,
  type LeanDiagnosticCode,
  type LeanDiagnosticSeverity,
  type LeanHost,
  type LeanKernelSpec,
  leanModuleNameFromPath,
  type LeanSourceScan,
  type LeanTheoremSpec,
  type LeanValueType,
  LeanVerificationError,
  type LeanVerificationReport,
  parsePrintAxiomsOutput,
  resolveLeanProjectDir,
  scanLeanSource,
  STANDARD_LEAN_AXIOMS,
  type VerifyLeanOptions,
  verifyLeanProject,
} from "./verify.ts";

export {
  assertMatchesLeanOracle,
  assertMatchesLeanStateMachine,
  createLeanCommand,
  createLeanFfiKernel,
  createLeanOracleClient,
  createLeanWorkerKernel,
  createSeededRng,
  createVerifiedGuard,
  createVerifiedReducer,
  DEFAULT_LEAN_HOST,
  emitLeanBindings,
  FORBIDDEN_LEAN_AXIOMS,
  formatLeanDiagnostic,
  gen,
  leanModuleNameFromPath,
  LeanOracleMismatchError,
  LeanRuntimeError,
  LeanVerificationError,
  parsePrintAxiomsOutput,
  renderLeanBindingsTs,
  renderLeanFfiBridgeC,
  resolveLeanProjectDir,
  scaffoldLeanProject,
  scanLeanSource,
  shrink,
  STANDARD_LEAN_AXIOMS,
  verifyLeanProject,
};

export type {
  DifferentialOracleOptions,
  DifferentialOracleResult,
  EmitLeanBindingsOptions,
  EmittedLeanFiles,
  Generator,
  LeanCommandIo,
  LeanCommandOptions,
  LeanCommandResult,
  LeanDiagnostic,
  LeanDiagnosticCode,
  LeanDiagnosticSeverity,
  LeanExecutionMode,
  LeanFfiKernelOptions,
  LeanHost,
  LeanKernelClient,
  LeanKernelSpec,
  LeanManifest,
  LeanOracleClient,
  LeanOracleClientOptions,
  LeanSourceScan,
  LeanTemplate,
  LeanTheoremSpec,
  LeanValueType,
  LeanVerificationReport,
  LeanWorkerKernelOptions,
  SeededRng,
  Shrinker,
  StateMachineOracleOptions,
  VerifiedDecision,
  VerifyLeanOptions,
};

// Re-export referenced Denext plugin/CLI types for self-contained `deno doc --lint`.
export { Fragment as FRAGMENT } from "@denext/denext";
export type {
  ApiBatchConfig,
  ApiDefinition,
  ApiRoute,
  CacheConfig,
  CachedPage,
  CacheEntryTiming,
  CacheStore,
  Component,
  CspSetting,
  DataEntry,
  DenextConfig,
  DenextPlugin,
  Directive,
  ErrorSpec,
  ExperimentalConfig,
  FlightActionRef,
  FlightBigInt,
  FlightBoundary,
  FlightChannelRef,
  FlightClient,
  FlightDate,
  FlightEventHandler,
  FlightHost,
  FlightMap,
  FlightNode,
  FlightNonFinite,
  FlightPrimitive,
  FlightProps,
  FlightSet,
  FlightUrl,
  FlightValue,
  HeaderRule,
  HstsConfig,
  HydrationStrategy,
  I18nConfig,
  I18nDomain,
  ImagesConfig,
  Intercept,
  IslandPayload,
  Key,
  LiveConfig,
  LiveConnectionContext,
  LiveLimits,
  LiveSubscriptionRequest,
  LocalPattern,
  MdxConfig,
  Messages,
  ModuleLoader,
  PageRoute,
  PluginBuildContext,
  PluginBuildStep,
  PluginContext,
  PluginMode,
  PluginPrepareContext,
  PluginPrepareStep,
  PluginRequestHandler,
  PluginTeardown,
  PrepareStepOptions,
  RedirectRule,
  RemotePattern,
  RewriteRule,
  RouteManifest,
  RouteSynthesizer,
  SpaConfig,
  SpaShellConfig,
  VNode,
} from "@denext/denext/server";
export type {
  CommandContext,
  CommandSpec,
  FlagSpec,
  FlagType,
  GlobalFlags,
  PositionalSpec,
} from "@denext/denext/cli/command";

/** Options for the {@linkcode lean} Denext plugin. */
export interface LeanPluginOptions {
  /**
   * Lean 4 Lake project directory relative to the app root.
   * Default: the root when it holds `lakefile.toml` / `lakefile.lean`, else `"lean"`.
   */
  readonly dir?: string;
  /**
   * Path to the `lake` executable. Default: `DENEXT_LAKE`, then `lake` on `PATH`, then
   * `~/.elan/bin/lake`.
   */
  readonly lake?: string;
  /**
   * How generated `.denext/lean.ts` bindings invoke verified Lean kernels:
   * - `"worker"` (default): persistent JSON-lines subprocess worker (no `--allow-ffi` required).
   * - `"ffi"`: native `Deno.dlopen` shared library with generated `bridge.c`.
   * - `"oracle"`: verification + manifest/types only (for differential tests).
   */
  readonly mode?: LeanExecutionMode;
  /**
   * Fail builds when any `sorry`, untrusted axiom, or missing toolchain is encountered.
   * Defaults to `true` in `build`/`export`/`prod`, and `false` for missing toolchain warnings
   * in `dev` unless explicitly set.
   */
  readonly strict?: boolean;
  /** Extra axiom names allowed beyond Lean's standard `[propext, Classical.choice, Quot.sound]`. */
  readonly allowAxioms?: readonly string[];
  /** Path to the compiled Lean worker binary (used in `"worker"` mode). */
  readonly executable?: string;
  /** Path to the compiled Lean shared library (used in `"ffi"` mode). */
  readonly library?: string;
  /** Glob patterns watched under `denext dev` (default: `["lean/**\/*.lean", "lean/lakefile.*"]`). */
  readonly watch?: readonly string[];
  /**
   * When `true` or a filename string (e.g. `"lean-attestation.json"`), `denext build` / `export`
   * publishes the verification provenance manifest as a static build asset via `emitFile`.
   */
  readonly attestation?: boolean | string;
  /** Injectable host seam for tests. */
  readonly host?: LeanHost;
}

/**
 * Opt-in Lean 4 formal verification plugin for Denext.
 *
 * Registers:
 * - A prepare step (dev startup, `.lean` file edits in dev, and `denext build`) that runs
 *   proof + axiom verification and emits `.denext/lean.ts` + `.denext/lean-manifest.json`.
 * - An optional build step publishing `lean-attestation.json` when `attestation` is enabled.
 * - The `denext lean` CLI verb (`init`, `check`, `build`, `status`).
 *
 * @param options Plugin configuration.
 */
export function lean(options: LeanPluginOptions = {}): DenextPlugin {
  const dirPrefix = options.dir ? options.dir.replace(/\/+$/, "") : "lean";
  const watch = options.watch ?? [
    `${dirPrefix}/**/*.lean`,
    `${dirPrefix}/lakefile.toml`,
    `${dirPrefix}/lakefile.lean`,
    `${dirPrefix}/lean-toolchain`,
  ];

  let lastReport: LeanVerificationReport | null = null;
  let reportGen = 0;

  return {
    name: "@denext/lean",
    setup(ctx: PluginContext) {
      const strictForMode = options.strict ?? (ctx.mode !== "dev");

      ctx.addPrepareStep(
        async ({ projectRoot }) => {
          const gen = ++reportGen;
          const report = await verifyLeanProject({
            projectRoot,
            dir: options.dir,
            lake: options.lake,
            strict: strictForMode,
            allowAxioms: options.allowAxioms,
            host: options.host,
          });
          if (gen === reportGen) lastReport = report;
          if (!report.configured) return;

          if (!report.ok) {
            const summary = report.diagnostics.map(formatLeanDiagnostic).join("\n");
            const err = new LeanVerificationError(
              report.diagnostics.find((d) => d.severity === "error")?.code ?? "build_failed",
              `denext lean: verification failed:\n${summary}`,
              report,
            );
            console.error(err.message);
            ctx.reportDevError?.("Lean verification failed", err);
            if (strictForMode) throw err;
            return;
          }

          await emitLeanBindings({
            projectRoot,
            report,
            mode: options.mode,
            executable: options.executable,
            library: options.library,
          });
          console.log(
            `denext lean: verified ${report.theorems.length} theorem(s), ${report.kernels.length} kernel(s) (${
              report.sourceHash.slice(0, 12)
            })`,
          );
        },
        { watch },
      );

      ctx.addBuildStep(async ({ emitFile }) => {
        let report = lastReport;
        // If `prepareStep` was skipped or crashed before setting `lastReport`, run verification
        // now so the strict build gate can never be silently bypassed.
        if (report === null) {
          const gen = ++reportGen;
          report = await verifyLeanProject({
            projectRoot: ctx.projectRoot,
            dir: options.dir,
            lake: options.lake,
            strict: strictForMode,
            allowAxioms: options.allowAxioms,
            host: options.host,
          });
          if (gen === reportGen) lastReport = report;
        }
        if (strictForMode && report.configured && !report.ok) {
          const summary = report.diagnostics.map(formatLeanDiagnostic).join("\n");
          throw new LeanVerificationError(
            report.diagnostics.find((d) => d.severity === "error")?.code ?? "build_failed",
            `denext lean: build blocked by failed Lean verification:\n${summary}`,
            report,
          );
        }
        // Never emit an attestation artifact when verification did not pass.
        if (!options.attestation || !report.configured || !report.ok) return;
        const fileName = typeof options.attestation === "string"
          ? options.attestation
          : "lean-attestation.json";
        const payload = {
          schemaVersion: 1,
          verified: report.ok,
          sourceHash: report.sourceHash,
          leanVersion: report.leanVersion,
          checkedAt: report.checkedAt,
          theorems: report.theorems.map((t) => ({
            qualifiedName: t.qualifiedName,
            axioms: t.axioms ?? [],
          })),
          kernels: report.kernels.map((k) => ({
            name: k.name,
            leanDecl: k.leanDecl,
            file: k.file,
            line: k.line,
          })),
        };
        await emitFile({
          fileName,
          source: JSON.stringify(payload, null, 2) + "\n",
        });
      });

      ctx.addCommand(
        createLeanCommand({
          dir: options.dir,
          lake: options.lake,
          mode: options.mode,
          strict: options.strict,
          allowAxioms: options.allowAxioms,
          executable: options.executable,
          library: options.library,
          host: options.host,
        }),
      );
    },
  };
}
