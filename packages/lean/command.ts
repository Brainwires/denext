/**
 * The `denext lean` CLI verb, contributed by `@denext/lean`:
 *
 * - `denext lean init [--dir <dir>] [--template rbac|state-machine]` — scaffold a Lean 4 Lake
 *   project with a proved starter kernel, theorems, and JSON-RPC worker executable.
 * - `denext lean check [--strict] [--static]` — verify proofs, reject `sorry` and untrusted
 *   axioms via `#print axioms`.
 * - `denext lean build` — run verification and emit `.denext/lean.ts` + `.denext/lean-manifest.json`
 *   (and `.denext/lean/bridge.c` in FFI mode).
 * - `denext lean status` — print toolchain status, discovered kernels/theorems, and provenance hash.
 *
 * @module
 */

import { join, resolve } from "@std/path";
import type { CommandContext, CommandSpec } from "@denext/denext/cli/command";
import { emitLeanBindings, type LeanExecutionMode } from "./codegen.ts";
import { type LeanDiagnostic, type LeanHost, verifyLeanProject } from "./verify.ts";

export type {
  CommandContext,
  CommandSpec,
  FlagSpec,
  FlagType,
  GlobalFlags,
  PositionalSpec,
} from "@denext/denext/cli/command";

/** Starter template names supported by `denext lean init`. */
export type LeanTemplate = "rbac" | "state-machine";

/** Injectable I/O seam for testing `denext lean`. */
export interface LeanCommandIo {
  /** Standard output. */
  log: (line: string) => void;
  /** Standard error. */
  error: (line: string) => void;
  /** Exit hook. */
  exit: (code: number) => void;
}

const defaultIo: LeanCommandIo = {
  log: console.log,
  error: console.error,
  exit: Deno.exit,
};

/** Options forwarded from `lean()` plugin configuration into the CLI command. */
export interface LeanCommandOptions {
  /** Lean Lake project directory relative to project root. */
  readonly dir?: string;
  /** Explicit path to the `lake` executable. */
  readonly lake?: string;
  /** Execution mode (`"worker"` | `"ffi"` | `"oracle"`). */
  readonly mode?: LeanExecutionMode;
  /** Strict verification (default: `true`). */
  readonly strict?: boolean;
  /** Additional allowlisted axioms. */
  readonly allowAxioms?: readonly string[];
  /** Compiled worker executable path. */
  readonly executable?: string;
  /** Compiled shared library path (FFI mode). */
  readonly library?: string;
  /** Injectable host seam for tests. */
  readonly host?: LeanHost;
}

/** Format one {@linkcode LeanDiagnostic} for terminal output. */
export function formatLeanDiagnostic(d: LeanDiagnostic): string {
  const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : (d.declaration ?? "lean");
  const icon = d.severity === "error" ? "✗" : "!";
  return `  ${icon} [${d.code}] ${loc}: ${d.message}`;
}

/** Scaffold a starter Lean 4 Lake project under `targetDir`. */
export async function scaffoldLeanProject(
  targetDir: string,
  template: LeanTemplate = "rbac",
): Promise<readonly string[]> {
  const created: string[] = [];
  await Deno.mkdir(join(targetDir, "DenextKernel"), { recursive: true });

  const files: Array<[string, string]> = [
    ["lean-toolchain", "leanprover/lean4:v4.16.0\n"],
    [
      "lakefile.toml",
      [
        'name = "denext_kernel"',
        'version = "0.1.0"',
        'defaultTargets = ["denext-kernel"]',
        "",
        "[[lean_lib]]",
        'name = "DenextKernel"',
        "",
        "[[lean_exe]]",
        'name = "denext-kernel"',
        'root = "Main"',
        "",
      ].join("\n"),
    ],
    [
      "DenextKernel.lean",
      template === "state-machine"
        ? "import DenextKernel.OrderState\n"
        : "import DenextKernel.Rbac\n",
    ],
    template === "state-machine"
      ? ["DenextKernel/OrderState.lean", STATE_MACHINE_LEAN]
      : ["DenextKernel/Rbac.lean", RBAC_LEAN],
    ["Main.lean", template === "state-machine" ? STATE_MACHINE_MAIN_LEAN : RBAC_MAIN_LEAN],
  ];

  for (const [rel, content] of files) {
    const abs = join(targetDir, rel);
    await Deno.writeTextFile(abs, content);
    created.push(rel);
  }
  return created;
}

const RBAC_LEAN = `namespace DenextKernel.Rbac

inductive Role where
  | guest
  | member
  | admin
  deriving DecidableEq, Repr

inductive Action where
  | readPublic
  | readOwn
  | writeOwn
  | deleteAny
  deriving DecidableEq, Repr

def canPerform (role : Role) (action : Action) (isOwner : Bool) : Bool :=
  match role, action with
  | _, .readPublic => true
  | .admin, _ => true
  | .member, .readOwn => isOwner
  | .member, .writeOwn => isOwner
  | _, _ => false

theorem guest_cannot_delete (isOwner : Bool) :
    canPerform .guest .deleteAny isOwner = false := by
  rfl

theorem member_cannot_delete (isOwner : Bool) :
    canPerform .member .deleteAny isOwner = false := by
  rfl

theorem admin_can_perform_all (a : Action) (isOwner : Bool) :
    canPerform .admin a isOwner = true := by
  cases a <;> rfl

theorem member_requires_ownership_to_write :
    canPerform .member .writeOwn false = false := by
  rfl

-- @denext.export name="authorize" input=json output=json inputType="{ role: 'guest' | 'member' | 'admin'; action: 'readPublic' | 'readOwn' | 'writeOwn' | 'deleteAny'; isOwner: boolean }" outputType="{ allow: boolean; reason?: string }" description="Formally verified RBAC decision kernel"
@[export denext_authorize]
def authorizeJson (roleStr : String) (actionStr : String) (isOwner : Bool) : Bool :=
  let role :=
    match roleStr with
    | "admin" => Role.admin
    | "member" => Role.member
    | _ => Role.guest
  let action :=
    match actionStr with
    | "readPublic" => Action.readPublic
    | "readOwn" => Action.readOwn
    | "writeOwn" => Action.writeOwn
    | _ => Action.deleteAny
  canPerform role action isOwner

end DenextKernel.Rbac
`;

const RBAC_MAIN_LEAN = `import DenextKernel.Rbac

def main : IO Unit := do
  IO.println "denext-kernel ready (RBAC)"
`;

const STATE_MACHINE_LEAN = `namespace DenextKernel.OrderState

inductive Status where
  | draft
  | paid
  | shipped
  | refunded
  deriving DecidableEq, Repr

inductive Event where
  | pay
  | ship
  | refund
  deriving DecidableEq, Repr

def transition (s : Status) (e : Event) : Option Status :=
  match s, e with
  | .draft, .pay => some .paid
  | .paid, .ship => some .shipped
  | .paid, .refund => some .refunded
  | .shipped, .refund => some .refunded
  | _, _ => none

theorem draft_cannot_ship : transition .draft .ship = none := by
  rfl

theorem refunded_is_terminal (e : Event) : transition .refunded e = none := by
  cases e <;> rfl

-- @denext.export name="transitionOrder" input=json output=json inputType="{ state: 'draft' | 'paid' | 'shipped' | 'refunded'; message: 'pay' | 'ship' | 'refund' }" outputType="{ state: 'draft' | 'paid' | 'shipped' | 'refunded'; ok: boolean }" description="Formally verified order lifecycle state machine"
@[export denext_transition_order]
def transitionOrder (s : Status) (e : Event) : Status :=
  (transition s e).getD s

end DenextKernel.OrderState
`;

const STATE_MACHINE_MAIN_LEAN = `import DenextKernel.OrderState

def main : IO Unit := do
  IO.println "denext-kernel ready (OrderState)"
`;

async function runInitAction(
  projectRoot: string,
  dirFlag: string | undefined,
  templateFlag: unknown,
  io: LeanCommandIo,
): Promise<void> {
  const tmplRaw = typeof templateFlag === "string" ? templateFlag : "rbac";
  if (tmplRaw !== "rbac" && tmplRaw !== "state-machine") {
    io.error(`denext lean init: unknown template "${tmplRaw}" (use rbac | state-machine)`);
    io.exit(1);
    return;
  }
  const target = join(projectRoot, dirFlag ?? "lean");
  const files = await scaffoldLeanProject(target, tmplRaw);
  io.log(`denext lean: scaffolded ${tmplRaw} project in ${target}`);
  for (const f of files) io.log(`  + ${f}`);
  io.log("Add `lean()` from `@denext/lean` to `denext.config.ts` and run `denext lean check`.");
}

async function runVerifyAction(
  action: "check" | "build" | "status",
  projectRoot: string,
  dirFlag: string | undefined,
  staticOnly: boolean,
  strict: boolean,
  options: LeanCommandOptions,
  io: LeanCommandIo,
): Promise<void> {
  const report = await verifyLeanProject({
    projectRoot,
    dir: dirFlag,
    lake: options.lake,
    strict: action === "status" ? false : strict,
    allowAxioms: options.allowAxioms,
    staticOnly: action === "status" ? true : staticOnly,
    host: options.host,
  });

  if (!report.configured) {
    io.log(
      `denext lean: no lakefile.toml/lakefile.lean found in ${report.dir} (run \`denext lean init\`)`,
    );
    return;
  }

  if (action === "status") {
    io.log(`Lean dir:     ${report.dir}`);
    io.log(`Source hash:  ${report.sourceHash.slice(0, 16)}`);
    io.log(`Kernels:      ${report.kernels.length}`);
    io.log(`Theorems:     ${report.theorems.length}`);
    io.log(`Diagnostics:  ${report.diagnostics.length}`);
    for (const d of report.diagnostics) io.error(formatLeanDiagnostic(d));
    return;
  }

  for (const d of report.diagnostics) io.error(formatLeanDiagnostic(d));
  if (!report.ok) {
    io.error(`denext lean: verification failed (${report.diagnostics.length} finding(s))`);
    io.exit(1);
    return;
  }

  if (action === "build") {
    const emitted = await emitLeanBindings({
      projectRoot,
      report,
      mode: options.mode,
      executable: options.executable,
      library: options.library,
    });
    io.log(
      `denext lean: verified ${report.theorems.length} theorem(s), ${report.kernels.length} kernel(s) -> ${emitted.bindingsPath}`,
    );
    return;
  }

  io.log(
    `denext lean: ok (${report.theorems.length} theorem(s), ${report.kernels.length} kernel(s), hash ${
      report.sourceHash.slice(0, 12)
    })`,
  );
}

/**
 * Create the `denext lean` {@linkcode CommandSpec}.
 *
 * @param options Plugin-level Lean configuration.
 * @param io Injectable I/O seam.
 */
export function createLeanCommand(
  options: LeanCommandOptions = {},
  io: LeanCommandIo = defaultIo,
): CommandSpec {
  return {
    name: "lean",
    summary: "Init, check, build or inspect formally verified Lean 4 kernels",
    usage: [
      "Usage: denext lean <action> [options]",
      "",
      "Actions:",
      "  init [--dir <dir>] [--template rbac|state-machine]",
      "                        Scaffold a starter Lean 4 Lake project with verified theorems",
      "  check [--strict] [--static]",
      "                        Verify proofs, forbid sorry, and audit axioms (#print axioms)",
      "  build [--static]      Verify proofs and emit .denext/lean.ts + .denext/lean-manifest.json",
      "  status                Show Lean toolchain, discovered kernels/theorems, and source digest",
    ].join("\n"),
    positionals: [
      { name: "action", help: "init | check | build | status" },
    ],
    flags: [
      {
        name: "dir",
        type: "string",
        help: "Lean project directory (default: lean)",
        valueName: "<dir>",
      },
      {
        name: "template",
        type: "string",
        help: "init: starter template (rbac | state-machine)",
        valueName: "<name>",
      },
      { name: "strict", type: "boolean", help: "check: fail on warnings or missing toolchain" },
      { name: "static", type: "boolean", help: "run static source checks without invoking lake" },
    ],
    async run(ctx: CommandContext) {
      const action = ctx.positionals[0] ?? "status";
      const projectRoot = resolve(ctx.global.cwd ?? ".");
      const dirFlag = typeof ctx.flags.dir === "string" ? ctx.flags.dir : options.dir;
      const staticOnly = ctx.flags.static === true;
      const strict = ctx.flags.strict === true ? true : (options.strict ?? true);

      if (action === "init") {
        await runInitAction(projectRoot, dirFlag, ctx.flags.template, io);
        return;
      }
      if (action === "check" || action === "build" || action === "status") {
        await runVerifyAction(action, projectRoot, dirFlag, staticOnly, strict, options, io);
        return;
      }
      io.error(`denext lean: unknown action "${action}" (expected init | check | build | status)`);
      io.exit(1);
    },
  };
}
