import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  assertMatchesLeanOracle,
  createLeanCommand,
  createLeanWorkerKernel,
  createVerifiedGuard,
  createVerifiedReducer,
  emitLeanBindings,
  gen,
  lean,
  type LeanCommandResult,
  type LeanHost,
  LeanOracleMismatchError,
  LeanRuntimeError,
  LeanVerificationError,
  parsePrintAxiomsOutput,
  renderLeanFfiBridgeC,
  scaffoldLeanProject,
  scanLeanSource,
  verifyLeanProject,
} from "../packages/lean/mod.ts";
import {
  applyPlugins,
  getPluginCommands,
  resetPlugins,
  setupAppPlugins,
} from "../src/plugin/mod.ts";
import type { DenextConfig } from "../src/server/config.ts";

Deno.test("lean: scanLeanSource extracts @denext.export kernels, theorems, and rejects proof escapes", () => {
  const source = `
namespace MyApp.Auth
/- block comment mentioning sorry and admit should be ignored -/
-- line comment mentioning sorry and axiom should be ignored

def note : String := "sorry inside a string literal is fine"

theorem safe_thm : True := trivial

-- @denext.export name="authorize" input=json output=json inputType="{ role: string }" outputType="{ allow: boolean }" description="RBAC check"
@[export denext_authorize]
def authorizeImpl (s : String) : String := s

theorem bad_thm : False := by
  sorry

axiom sneaky : False

@[implemented_by fakeFast]
def swapped : Nat := 0

@[extern "c_unsafe"]
def nativeHole : Nat := 0
end MyApp.Auth
`;
  const scan = scanLeanSource("MyApp/Auth.lean", source);
  assertEquals(scan.kernels.length, 1);
  assertEquals(scan.kernels[0].name, "authorize");
  assertEquals(scan.kernels[0].symbol, "denext_authorize");
  assertEquals(scan.kernels[0].module, "MyApp.Auth");
  assertEquals(scan.kernels[0].leanDecl, "MyApp.Auth.authorizeImpl");
  assertEquals(scan.kernels[0].inputType, "{ role: string }");
  assertEquals(scan.kernels[0].outputType, "{ allow: boolean }");

  assertEquals(scan.theorems.map((t) => t.qualifiedName), [
    "MyApp.Auth.safe_thm",
    "MyApp.Auth.bad_thm",
  ]);

  const codes = scan.diagnostics.map((d) => d.code);
  assert(codes.includes("sorry_found"));
  assert(codes.includes("axiom_declared"));
  assert(codes.includes("implemented_by_found"));
  assert(codes.includes("extern_found"));
  // Comments and string literals must not produce false positives (only 1 sorry_found).
  assertEquals(codes.filter((c) => c === "sorry_found").length, 1);
});

Deno.test("lean: parsePrintAxiomsOutput parses both zero-axiom and multi-axiom Lean outputs", () => {
  const stdout = [
    "'DenextKernel.Rbac.guest_cannot_delete' does not depend on any axioms",
    "'DenextKernel.Rbac.admin_can_perform_all' depends on axioms: [propext, Classical.choice, Quot.sound]",
    "'DenextKernel.Rbac.broken' depends on axioms: [propext, sorryAx]",
  ].join("\n");
  const parsed = parsePrintAxiomsOutput(stdout);
  assertEquals(parsed.get("DenextKernel.Rbac.guest_cannot_delete"), []);
  assertEquals(parsed.get("DenextKernel.Rbac.admin_can_perform_all"), [
    "propext",
    "Classical.choice",
    "Quot.sound",
  ]);
  assertEquals(parsed.get("DenextKernel.Rbac.broken"), ["propext", "sorryAx"]);
});

Deno.test("lean: verifyLeanProject enforces #print axioms audit and rejects sorryAx / untrusted axioms", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lean-verify-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "rbac");

    const cleanHost: LeanHost = {
      locateLake: () => Promise.resolve("/mock/lake"),
      run(_cmd, args): Promise<LeanCommandResult> {
        if (args[0] === "--version") {
          return Promise.resolve({
            success: true,
            stdout: "Lake version 5.0.0 (Lean 4.16.0)",
            stderr: "",
          });
        }
        if (args[0] === "build") {
          return Promise.resolve({
            success: true,
            stdout: "Build completed successfully.",
            stderr: "",
          });
        }
        return Promise.resolve({
          success: true,
          stdout: [
            "'DenextKernel.Rbac.authorizeJson' depends on axioms: [propext, Quot.sound]",
            "'DenextKernel.Rbac.guest_cannot_delete' does not depend on any axioms",
            "'DenextKernel.Rbac.member_cannot_delete' does not depend on any axioms",
            "'DenextKernel.Rbac.admin_can_perform_all' does not depend on any axioms",
            "'DenextKernel.Rbac.member_requires_ownership_to_write' does not depend on any axioms",
          ].join("\n"),
          stderr: "",
        });
      },
    };

    const okReport = await verifyLeanProject({ projectRoot: root, host: cleanHost });
    assertEquals(okReport.ok, true);
    assertEquals(okReport.configured, true);
    assertEquals(okReport.kernels.length, 1);
    assertEquals(okReport.theorems.length, 4);
    assertEquals(okReport.leanVersion, "Lake version 5.0.0 (Lean 4.16.0)");
    assert(okReport.sourceHash.length === 64);

    // Now simulate Lean reporting sorryAx and an untrusted custom axiom.
    const dirtyHost: LeanHost = {
      locateLake: () => Promise.resolve("/mock/lake"),
      run(_cmd, args): Promise<LeanCommandResult> {
        if (args[0] === "--version") {
          return Promise.resolve({ success: true, stdout: "Lake 5.0.0", stderr: "" });
        }
        if (args[0] === "build") {
          return Promise.resolve({ success: true, stdout: "", stderr: "" });
        }
        return Promise.resolve({
          success: true,
          stdout: [
            "'DenextKernel.Rbac.guest_cannot_delete' depends on axioms: [sorryAx]",
            "'DenextKernel.Rbac.member_cannot_delete' depends on axioms: [MyCustomAxiom]",
          ].join("\n"),
          stderr: "",
        });
      },
    };

    const badReport = await verifyLeanProject({ projectRoot: root, host: dirtyHost });
    assertEquals(badReport.ok, false);
    assert(badReport.diagnostics.some((d) => d.code === "sorry_found"));
    assert(badReport.diagnostics.some((d) => d.code === "untrusted_axiom"));

    // Allowing MyCustomAxiom still rejects sorryAx.
    const partialReport = await verifyLeanProject({
      projectRoot: root,
      allowAxioms: ["MyCustomAxiom"],
      host: dirtyHost,
    });
    assertEquals(partialReport.ok, false);
    assertEquals(
      partialReport.diagnostics.filter((d) => d.code === "untrusted_axiom").length,
      0,
    );
    assertEquals(
      partialReport.diagnostics.filter((d) => d.code === "sorry_found").length,
      1,
    );

    // Missing toolchain: hard error in strict mode, warning in non-strict mode.
    const missingHost: LeanHost = {
      locateLake: () => Promise.resolve(null),
      run: () => Promise.resolve({ success: false, stdout: "", stderr: "" }),
    };
    const strictMissing = await verifyLeanProject({
      projectRoot: root,
      strict: true,
      host: missingHost,
    });
    assertEquals(strictMissing.ok, false);
    assertEquals(strictMissing.diagnostics[0].code, "toolchain_missing");
    const nonStrictMissing = await verifyLeanProject({
      projectRoot: root,
      strict: false,
      host: missingHost,
    });
    assertEquals(nonStrictMissing.ok, true);
    assertEquals(nonStrictMissing.diagnostics[0].severity, "warning");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: emitLeanBindings writes manifest, typed bindings, and C FFI bridge", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lean-emit-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "state-machine");
    const report = await verifyLeanProject({ projectRoot: root, staticOnly: true });
    assertEquals(report.ok, true);

    const emitted = await emitLeanBindings({
      projectRoot: root,
      report,
      mode: "ffi",
      library: "./.denext/lean/libdenext_lean.dylib",
    });

    const manifestText = await Deno.readTextFile(emitted.manifestPath);
    const bindingsText = await Deno.readTextFile(emitted.bindingsPath);
    assert(emitted.bridgeCPath !== undefined);
    const bridgeC = await Deno.readTextFile(emitted.bridgeCPath!);

    assertStringIncludes(manifestText, '"verified": true');
    assertStringIncludes(manifestText, '"transitionOrder"');
    assertStringIncludes(bindingsText, "export function transitionOrder(");
    assertStringIncludes(bindingsText, "createLeanFfiKernel");
    assertStringIncludes(bridgeC, "denext_ffi_denext_transition_order");
    assertStringIncludes(bridgeC, "lean_initialize_runtime_module");
    assertStringIncludes(renderLeanFfiBridgeC(report.kernels), "denext_lean_free");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: createLeanWorkerKernel runs live JSON-RPC roundtrip, errors, and clean close", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lean-worker-" });
  const workerScript = join(root, "mock-lean-worker.ts");
  try {
    await Deno.writeTextFile(
      workerScript,
      `
const dec = new TextDecoder();
const enc = new TextEncoder();
let buf = "";
for await (const chunk of Deno.stdin.readable) {
  buf += dec.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.kernel === "authorize") {
      const allow = req.input.role === "admin";
      const res = { id: req.id, ok: true, output: { allow, reason: allow ? undefined : "forbidden" } };
      await Deno.stdout.write(enc.encode(JSON.stringify(res) + "\\n"));
    } else if (req.kernel === "transition") {
      const next = req.input.state === "draft" && req.input.message === "pay" ? "paid" : req.input.state;
      const res = { id: req.id, ok: true, output: { state: next, effects: ["audit"] } };
      await Deno.stdout.write(enc.encode(JSON.stringify(res) + "\\n"));
    } else {
      const res = { id: req.id, ok: false, error: "unknown kernel: " + req.kernel };
      await Deno.stdout.write(enc.encode(JSON.stringify(res) + "\\n"));
    }
  }
}
`,
    );

    const client = createLeanWorkerKernel({
      executable: Deno.execPath(),
      args: ["run", "--no-config", workerScript],
      timeoutMs: 3000,
    });

    try {
      const guard = createVerifiedGuard<{ role: string }>((input) =>
        client.call("authorize", input)
      );
      await guard({ role: "admin" });
      await assertRejects(() => guard({ role: "guest" }), LeanRuntimeError, "forbidden");

      const reducer = createVerifiedReducer<string, string, string>((input) =>
        client.call("transition", input)
      );
      const [nextState, effects] = await reducer("draft", "pay");
      assertEquals(nextState, "paid");
      assertEquals(effects, ["audit"]);

      await assertRejects(
        () => client.call("missing", {}),
        LeanRuntimeError,
        "unknown kernel",
      );
    } finally {
      await client.close();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: plugin integrates with Denext PluginRegistry (prepare, attestation build, CLI)", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lean-plugin-" });
  try {
    await scaffoldLeanProject(join(root, "lean"), "rbac");
    const mockHost: LeanHost = {
      locateLake: () => Promise.resolve("/mock/lake"),
      run(_cmd, args): Promise<LeanCommandResult> {
        if (args[0] === "--version") {
          return Promise.resolve({ success: true, stdout: "Lake 5.0", stderr: "" });
        }
        if (args[0] === "build") return Promise.resolve({ success: true, stdout: "", stderr: "" });
        return Promise.resolve({
          success: true,
          stdout: "'DenextKernel.Rbac.guest_cannot_delete' does not depend on any axioms",
          stderr: "",
        });
      },
    };

    const plugin = lean({ dir: "lean", strict: true, attestation: true, host: mockHost });
    const config: DenextConfig = { plugins: [plugin] };
    resetPlugins();
    await applyPlugins({
      projectRoot: root,
      appDir: join(root, "app"),
      config,
      mode: "build",
      load: () => Promise.resolve({}),
    });
    assertEquals(getPluginCommands().map((c) => c.name), ["lean"]);
    resetPlugins();

    const reg = await setupAppPlugins({
      projectRoot: root,
      appDir: join(root, "app"),
      config,
      mode: "build",
      load: () => Promise.resolve({}),
    });

    const outDir = join(root, ".denext");
    await reg.runPrepareSteps({
      projectRoot: root,
      appDir: join(root, "app"),
      outDir,
      config,
    });
    await reg.runBuildSteps({
      projectRoot: root,
      appDir: join(root, "app"),
      outDir,
      config,
    });

    const attestationText = await Deno.readTextFile(
      join(outDir, "emitted", "lean-attestation.json"),
    );
    assertStringIncludes(attestationText, '"verified": true');

    // Injecting a `sorry` into the Lean file causes strict build step to throw LeanVerificationError.
    await Deno.writeTextFile(
      join(root, "lean", "DenextKernel", "Rbac.lean"),
      "theorem broken : False := by sorry\n",
    );
    await reg.runPrepareSteps({
      projectRoot: root,
      appDir: join(root, "app"),
      outDir,
      config,
    });
    await assertRejects(
      () =>
        reg.runBuildSteps({
          projectRoot: root,
          appDir: join(root, "app"),
          outDir,
          config,
        }),
      LeanVerificationError,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: CLI command handles init, check --static, build --static, and status", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext-lean-cli-" });
  const logs: string[] = [];
  const errs: string[] = [];
  let exitCode = 0;
  const cmd = createLeanCommand({}, {
    log: (s) => logs.push(s),
    error: (s) => errs.push(s),
    exit: (c) => {
      exitCode = c;
    },
  });
  const baseCtx = {
    global: { cwd: root, json: false, quiet: false, verbose: false },
    flags: {},
    rest: [],
  };
  try {
    await cmd.run({ ...baseCtx, positionals: ["init"], flags: { template: "rbac" } });
    assertEquals(exitCode, 0);
    assert(logs.some((l) => l.includes("scaffolded rbac project")));

    await cmd.run({ ...baseCtx, positionals: ["check"], flags: { static: true } });
    assertEquals(exitCode, 0);
    assert(logs.some((l) => l.includes("denext lean: ok")));

    await cmd.run({ ...baseCtx, positionals: ["build"], flags: { static: true } });
    assertEquals(exitCode, 0);
    assert(await Deno.stat(join(root, ".denext", "lean.ts")).then(() => true, () => false));

    await cmd.run({ ...baseCtx, positionals: ["status"], flags: {} });
    assertEquals(exitCode, 0);
    assert(logs.some((l) => l.includes("Theorems:")));
    assertEquals(errs.length, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lean: assertMatchesLeanOracle catches counterexample mismatches with seed", async () => {
  await assertRejects(
    () =>
      assertMatchesLeanOracle({
        name: "double-check",
        oracle: (x: number) => x * 2,
        impl: (x: number) => (x === 7 ? 15 : x * 2),
        generator: gen.int(0, 10),
        count: 100,
        seed: 12345,
      }),
    LeanOracleMismatchError,
    "seed=12345",
  );
});
