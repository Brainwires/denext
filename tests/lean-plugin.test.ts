import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  assertMatchesLeanOracle,
  assertMatchesLeanStateMachine,
  createLeanCommand,
  createLeanFfiKernel,
  createLeanOracleClient,
  createLeanWorkerKernel,
  createVerifiedGuard,
  createVerifiedReducer,
  DEFAULT_LEAN_HOST,
  emitLeanBindings,
  gen,
  lean,
  type LeanCommandResult,
  type LeanHost,
  LeanOracleMismatchError,
  LeanRuntimeError,
  LeanVerificationError,
  parsePrintAxiomsOutput,
  renderLeanBindingsTs,
  renderLeanFfiBridgeC,
  scaffoldLeanProject,
  scanLeanSource,
  shrink,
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
  await assertMatchesLeanOracle({
    name: "string-array-canonical",
    oracle: (s: string) => [s, { b: 1, a: s.length }],
    impl: (s: string) => [s, { a: s.length, b: 1 }],
    generator: gen.string(1, 8),
    count: 20,
    seed: 99,
  });
});

Deno.test("lean: codegen covers all ABI types and undocumented kernels", () => {
  const abiTypes = ["json", "string", "i64", "u64", "f64", "bool"] as const;
  const kernels = abiTypes.map((abi, i) => ({
    name: `fn_${abi}`,
    symbol: `sym_${abi}`,
    leanDecl: `Mod.fn_${abi}`,
    module: "Mod",
    input: abi,
    output: abi,
    file: "Mod.lean",
    line: i + 1,
  }));
  const ts = renderLeanBindingsTs({
    schemaVersion: 1,
    verified: true,
    checkedAt: "2026-01-01T00:00:00Z",
    sourceHash: "abc",
    mode: "worker",
    kernels,
    theorems: [],
  }, {});
  assertStringIncludes(ts, "bigint");
  assertStringIncludes(ts, "boolean");
  assertStringIncludes(ts, "Formally verified Lean kernel");
  const c = renderLeanFfiBridgeC(kernels);
  assertStringIncludes(c, "denext_ffi_sym_string");
});

Deno.test("lean: verify, CLI, plugin, and runtime edge/error branches", async () => {
  // scanLeanSource: nested block comments, escaped string, invalid annotation, unsupported ABI.
  const scan = scanLeanSource(
    "Edge.lean",
    [
      "/- outer /- nested sorry -/ still comment -/",
      'def esc : String := "quote \\" sorry"',
      "-- @denext.export bad syntax",
      '-- @denext.export name="badAbi" input=weird output=json',
      "def badAbi (x : String) : String := x",
    ].join("\n"),
  );
  assert(scan.diagnostics.some((d) => d.code === "invalid_annotation"));
  assert(scan.diagnostics.filter((d) => d.code === "invalid_annotation").length >= 2);

  // Unconfigured dir (no lakefile).
  const emptyDir = await Deno.makeTempDir({ prefix: "denext-lean-empty-" });
  const logs: string[] = [];
  const errs: string[] = [];
  let code = 0;
  const io = {
    log: (s: string) => logs.push(s),
    error: (s: string) => errs.push(s),
    exit: (c: number) => {
      code = c;
    },
  };
  try {
    const rep = await verifyLeanProject({ projectRoot: emptyDir });
    assertEquals(rep.configured, false);
    assertEquals(rep.ok, true);

    const cmd = createLeanCommand({}, io);
    const baseCtx = {
      global: { cwd: emptyDir, json: false, quiet: false, verbose: false },
      flags: {},
      rest: [],
    };
    await cmd.run({ ...baseCtx, positionals: ["init"], flags: { template: "nope" } });
    assertEquals(code, 1);
    code = 0;
    await cmd.run({ ...baseCtx, positionals: ["check"], flags: { static: true } });
    assert(logs.some((l) => l.includes("no lakefile")));
    await cmd.run({ ...baseCtx, positionals: ["wat"], flags: {} });
    assertEquals(code, 1);

    // Plugin setup on unconfigured dir + attestation no-op.
    const cfg: DenextConfig = { plugins: [lean({ dir: "lean", attestation: true })] };
    const rt = await setupAppPlugins({
      config: cfg,
      projectRoot: emptyDir,
      appDir: join(emptyDir, "app"),
      mode: "prod",
      load: () => Promise.resolve({}),
    });
    await rt.runBuildSteps({
      projectRoot: emptyDir,
      appDir: join(emptyDir, "app"),
      outDir: join(emptyDir, "out"),
      config: cfg,
    });
    await rt.teardown();

    // Duplicate export, .lake skip, lakefile.lean skip, build failure, axiom failure.
    await scaffoldLeanProject(emptyDir, "state-machine");
    await Deno.mkdir(join(emptyDir, "lean", ".lake"), { recursive: true });
    await Deno.writeTextFile(join(emptyDir, "lean", ".lake", "ignored.lean"), "theorem x := sorry");
    await Deno.writeTextFile(join(emptyDir, "lean", "lakefile.lean"), "theorem y := sorry");
    await Deno.writeTextFile(
      join(emptyDir, "lean", "Dup.lean"),
      [
        '-- @denext.export name="dup" input=json output=json',
        "def d1 (s : String) : String := s",
        '-- @denext.export name="dup" input=json output=json',
        "def d2 (s : String) : String := s",
      ].join("\n"),
    );
    const dupRep = await verifyLeanProject({ projectRoot: emptyDir, staticOnly: true });
    assert(dupRep.diagnostics.some((d) => d.code === "duplicate_export"));

    code = 0;
    await cmd.run({ ...baseCtx, positionals: ["check"], flags: { static: true } });
    assertEquals(code, 1);

    await Deno.remove(join(emptyDir, "lean", "Dup.lean"));
    const failBuildHost: LeanHost = {
      locateLake: () => Promise.resolve("/fake/lake"),
      run: (_cmd, args): Promise<LeanCommandResult> => {
        if (args[0] === "--version") {
          return Promise.resolve({ success: true, code: 0, stdout: "lake 4", stderr: "" });
        }
        return Promise.resolve({ success: false, code: 1, stdout: "", stderr: "compile error" });
      },
    };
    const failBuild = await verifyLeanProject({ projectRoot: emptyDir, host: failBuildHost });
    assert(failBuild.diagnostics.some((d) => d.code === "build_failed"));

    const failAxiomHost: LeanHost = {
      locateLake: () => Promise.resolve("/fake/lake"),
      run: (_cmd, args): Promise<LeanCommandResult> => {
        if (args[0] === "--version") {
          return Promise.resolve({ success: true, code: 0, stdout: "lake 4", stderr: "" });
        }
        if (args[0] === "build") {
          return Promise.resolve({ success: true, code: 0, stdout: "ok", stderr: "" });
        }
        return Promise.resolve({ success: false, code: 1, stdout: "", stderr: "axiom err" });
      },
    };
    const failAxiom = await verifyLeanProject({ projectRoot: emptyDir, host: failAxiomHost });
    assert(failAxiom.diagnostics.some((d) => d.code === "build_failed"));
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
  }

  // Worker runtime edge cases: blank/non-JSON/unknown-id stdout, default error, timeout, closed call.
  const workerScript = `
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    await Deno.stdout.write(enc.encode("\\nnot-json\\n{\\"id\\":999,\\"ok\\":true}\\n{\\"noId\\":true}\\n"));
    for await (const chunk of Deno.stdin.readable) {
      const line = dec.decode(chunk).trim();
      if (!line) continue;
      const req = JSON.parse(line);
      if (req.kernel === "err-default") {
        await Deno.stdout.write(enc.encode(JSON.stringify({ id: req.id, ok: false }) + "\\n"));
        continue;
      }
      await Deno.stdout.write(enc.encode(JSON.stringify({ id: req.id, ok: true, output: req.input }) + "\\n"));
    }
  `;
  const worker = createLeanWorkerKernel({
    executable: Deno.execPath(),
    args: ["eval", workerScript],
    cwd: Deno.cwd(),
  });
  try {
    assertEquals(await worker.call("fast", { ok: 1 }), { ok: 1 });
    await assertRejects(
      () => worker.call("err-default", {}),
      LeanRuntimeError,
      "Lean kernel returned error",
    );
  } finally {
    await worker.close();
  }
  const timeoutWorker = createLeanWorkerKernel({
    executable: Deno.execPath(),
    args: ["eval", "await new Promise((r) => setTimeout(r, 30_000));"],
    timeoutMs: 80,
  });
  try {
    await assertRejects(
      () => timeoutWorker.call("slow", {}),
      LeanRuntimeError,
      "timed out",
    );
  } finally {
    await timeoutWorker.close();
  }
  await assertRejects(
    () => worker.call("fast", {}),
    LeanRuntimeError,
    "closed",
  );

  // FFI kernel error paths (missing shared library, unknown kernel, close before open).
  const ffi = createLeanFfiKernel({
    library: "/nonexistent/libdenext_lean_missing.so",
    kernels: [
      {
        name: "k",
        symbol: "k",
        leanDecl: "M.k",
        module: "M",
        input: "json",
        output: "json",
        file: "M.lean",
        line: 1,
      },
      {
        name: "n",
        symbol: "n",
        leanDecl: "M.n",
        module: "M",
        input: "i64",
        output: "i64",
        file: "M.lean",
        line: 2,
      },
    ],
  });
  await assertRejects(async () => await ffi.call("unknown", {}), LeanRuntimeError);
  await assertRejects(async () => await ffi.call("k", {}), LeanRuntimeError);
  await ffi.close();

  // Worker mid-flight crash rejects pending call via failAll.
  const crashWorker = createLeanWorkerKernel({
    executable: Deno.execPath(),
    args: ["eval", "Deno.exit(1)"],
    timeoutMs: 2000,
  });
  await assertRejects(() => crashWorker.call("boom", {}), LeanRuntimeError);
  await crashWorker.close();

  // createVerifiedGuard & createVerifiedReducer branches.
  const guardDefault = createVerifiedGuard((allow: boolean) =>
    Promise.resolve(allow ? { allow: true } : { allow: false })
  );
  await guardDefault(true);
  await assertRejects(
    () => guardDefault(false),
    LeanRuntimeError,
    "denied by verified Lean policy",
  );
  const guardCustom = createVerifiedGuard(
    (_x: string) => Promise.resolve({ allow: false, reason: "forbidden" }),
    (reason) => {
      throw new Error(`custom:${reason}`);
    },
  );
  await assertRejects(() => guardCustom("u"), Error, "custom:forbidden");

  const reducerNoFx = createVerifiedReducer(({ state }: { state: number; message: number }) =>
    Promise.resolve({ state: state + 1 })
  );
  assertEquals(await reducerNoFx(1, 0), [2, []]);
  const reducerFx = createVerifiedReducer(({ state }: { state: number; message: number }) =>
    Promise.resolve({ state: state + 1, effects: ["notify"] })
  );
  assertEquals(await reducerFx(1, 0), [2, ["notify"]]);

  // Plugin dev-mode non-strict warning path & custom string attestation filename.
  const devDir = await Deno.makeTempDir({ prefix: "denext-lean-dev-" });
  try {
    await scaffoldLeanProject(join(devDir, "lean"), "rbac");
    await Deno.writeTextFile(
      join(devDir, "lean", "DenextKernel", "Rbac.lean"),
      "theorem t : True := sorry\n",
    );
    const devCfg: DenextConfig = {
      plugins: [lean({
        dir: "lean",
        attestation: "custom-attestation.json",
        host: {
          locateLake: () => Promise.resolve("/usr/local/bin/lake"),
          run: () => Promise.resolve({ success: true, stdout: "Lake 5.0", stderr: "" }),
        },
      })],
    };
    const devRt = await setupAppPlugins({
      config: devCfg,
      projectRoot: devDir,
      appDir: join(devDir, "app"),
      mode: "dev",
      load: () => Promise.resolve({}),
    });
    await devRt.runPrepareSteps({
      projectRoot: devDir,
      appDir: join(devDir, "app"),
      outDir: join(devDir, "out"),
      config: devCfg,
    });
    await devRt.runBuildSteps({
      projectRoot: devDir,
      appDir: join(devDir, "app"),
      outDir: join(devDir, "out"),
      config: devCfg,
    });
    await devRt.teardown();

    // Default lean() options + unconfigured project (no lean/ dir) returns early cleanly.
    const uncfgDir = await Deno.makeTempDir({ prefix: "denext-lean-uncfg-" });
    try {
      const uncfgCfg: DenextConfig = { plugins: [lean()] };
      const uncfgRt = await setupAppPlugins({
        config: uncfgCfg,
        projectRoot: uncfgDir,
        appDir: join(uncfgDir, "app"),
        mode: "build",
        load: () => Promise.resolve({}),
      });
      await uncfgRt.runPrepareSteps({
        projectRoot: uncfgDir,
        appDir: join(uncfgDir, "app"),
        outDir: join(uncfgDir, "out"),
        config: uncfgCfg,
      });
      await uncfgRt.runBuildSteps({
        projectRoot: uncfgDir,
        appDir: join(uncfgDir, "app"),
        outDir: join(uncfgDir, "out"),
        config: uncfgCfg,
      });
      await uncfgRt.teardown();
    } finally {
      await Deno.remove(uncfgDir, { recursive: true });
    }
  } finally {
    await Deno.remove(devDir, { recursive: true });
  }
});

Deno.test("lean: shrinkers & automatic counterexample shrinking minimize failing inputs", async () => {
  // Primitive and composite shrinkers.
  assertEquals(shrink.int(0), []);
  assertEquals(shrink.int(Number.NaN), []);
  assert(shrink.int(10).includes(0));
  assert(shrink.int(10).includes(5));
  assert(shrink.int(10).includes(9));
  assert(shrink.int(-6).includes(0));
  assert(shrink.int(-6).includes(-5));

  assertEquals(shrink.string(""), []);
  assertEquals(shrink.string("a"), [""]);
  assert(shrink.string("abcd").includes(""));
  assert(shrink.string("abcd").includes("ab"));
  assert(shrink.string("abcd").includes("bcd"));

  assertEquals(shrink.array<number>()([]), []);
  assertEquals(shrink.array<number>()([1]), [[]]);
  const arrShrunk = shrink.array(shrink.int)([4, 8]);
  assert(arrShrunk.some((a) => a.length === 0));
  assert(arrShrunk.some((a) => a.length === 1 && a[0] === 4));
  assert(arrShrunk.some((a) => a.length === 2 && a[0] === 0 && a[1] === 8));
  // Hit the 32-candidate cap on shrink.array with an element shrinker.
  const manyShrunk = shrink.array(shrink.int)([100, 200, 300, 400, 500, 600, 700, 800, 900]);
  assertEquals(manyShrunk.length, 32);

  const optShrink = shrink.optional(shrink.int);
  assertEquals(optShrink(undefined), []);
  assertEquals(optShrink(2)[0], undefined);

  interface Pair {
    n: number;
    s: string;
    keep: boolean;
  }
  const pairShrink = shrink.record<Pair>({ n: shrink.int, s: shrink.string, keep: undefined });
  const pairs = pairShrink({ n: 4, s: "hi", keep: true });
  assert(pairs.some((p) => p.n === 0 && p.s === "hi" && p.keep === true));
  assert(pairs.some((p) => p.n === 4 && p.s === "" && p.keep === true));

  // Exercise gen.array, gen.record, gen.optional, and gen.oneOf (rng.pick) deterministically.
  const recGen = gen.record({
    tags: gen.array(gen.oneOf(["a", "b", "c"]), 1, 3),
    opt: gen.optional(gen.int(0, 5)),
    flag: gen.bool(),
  });
  await assertMatchesLeanOracle({
    name: "gen-record-array-identity",
    oracle: (v) => v.tags.length >= 1 && v.tags.length <= 3,
    impl: (v) => v.tags.every((t) => t === "a" || t === "b" || t === "c"),
    generator: recGen,
    count: 10,
    seed: 123,
  });

  // assertMatchesLeanOracle shrinks a failing counterexample to the minimal violating input.
  let err: LeanOracleMismatchError | null = null;
  try {
    await assertMatchesLeanOracle<{ n: number; s: string }, boolean>({
      name: "threshold-bug",
      oracle: () => true,
      impl: ({ n }) => n < 10, // bug triggers for any n >= 10
      cases: [{ n: 1000, s: "noise-payload" }],
      shrink: shrink.record<{ n: number; s: string }>({ n: shrink.int, s: shrink.string }),
      maxShrinkSteps: 64,
    });
  } catch (e) {
    if (e instanceof LeanOracleMismatchError) err = e;
    else throw e;
  }
  assert(err !== null);
  assertEquals(err.input, { n: 10, s: "" });
  assertEquals(err.shrunkFrom, { n: 1000, s: "noise-payload" });
  assert((err.shrinkSteps ?? 0) > 0);
  assertStringIncludes(err.message, "shrunk in");
});

Deno.test("lean: assertMatchesLeanStateMachine validates traces and shrinks failing sequences", async () => {
  type Action = { kind: "inc"; by: number } | { kind: "reset" };
  const runSpec = (actions: readonly Action[]): number[] => {
    let n = 0;
    return actions.map((a) => {
      n = a.kind === "reset" ? 0 : n + a.by;
      return n;
    });
  };

  // Passing stateful trace run.
  const ok = await assertMatchesLeanStateMachine<Action, number>({
    name: "counter-ok",
    oracleTrace: runSpec,
    implTrace: runSpec,
    cases: [[{ kind: "inc", by: 3 }, { kind: "reset" }]],
    actionGenerator: (rng) =>
      rng.bool(0.3) ? { kind: "reset" } : { kind: "inc", by: rng.int(1, 5) },
    minLength: 1,
    maxLength: 8,
    count: 25,
    seed: 42,
  });
  assertEquals(ok.checked, 26);

  // Failing stateful trace: bug only triggers on reset when n >= 5; shrinker isolates minimal sequence.
  let err: LeanOracleMismatchError | null = null;
  try {
    await assertMatchesLeanStateMachine<Action, number>({
      name: "counter-bug",
      oracleTrace: runSpec,
      implTrace: (actions) => {
        let n = 0;
        return actions.map((a) => {
          if (a.kind === "reset") {
            n = n >= 5 ? -1 : 0; // bug!
          } else {
            n += a.by;
          }
          return n;
        });
      },
      cases: [[
        { kind: "inc", by: 1 },
        { kind: "inc", by: 9 },
        { kind: "inc", by: 2 },
        { kind: "reset" },
        { kind: "inc", by: 4 },
      ]],
      shrinkAction: (a) =>
        a.kind === "inc" ? shrink.int(a.by).map((by) => ({ kind: "inc", by })) : [],
    });
  } catch (e) {
    if (e instanceof LeanOracleMismatchError) err = e;
    else throw e;
  }
  assert(err !== null);
  assertEquals(err.input, [{ kind: "inc", by: 5 }, { kind: "reset" }]);
});

Deno.test("lean: createLeanOracleClient speaks JSON-lines, surfaces errors, and disposes cleanly", async () => {
  const echoScript = `
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    let buf = "";
    for await (const chunk of Deno.stdin.readable) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        const resp = req.op === "fail"
          ? { ok: false, error: "boom-op" }
          : { ok: true, result: { echoed: req.input, op: req.op } };
        await Deno.stdout.write(enc.encode(JSON.stringify(resp) + "\\n"));
      }
    }
  `;
  const client = createLeanOracleClient({
    binaryPath: Deno.execPath(),
    args: ["eval", echoScript],
  });
  try {
    const res = await client.call<{ x: number }, { echoed: { x: number }; op: string }>(
      "ping",
      { x: 7 },
    );
    assertEquals(res, { echoed: { x: 7 }, op: "ping" });
    await assertRejects(
      () => client.call("fail", {}),
      Error,
      "[lean-oracle:fail] boom-op",
    );
  } finally {
    await client.close();
    // Idempotent close
    await client.close();
  }

  await assertRejects(
    () => client.call("ping", {}),
    Error,
    "Lean oracle client is closed",
  );

  // Unexpected early exit includes stderr in the error message.
  const crashClient = createLeanOracleClient({
    binaryPath: Deno.execPath(),
    args: ["eval", 'console.error("fatal-oracle"); Deno.exit(2);'],
  });
  try {
    await assertRejects(
      () => crashClient.call("ping", {}),
      Error,
      "fatal-oracle",
    );
  } finally {
    await crashClient[Symbol.asyncDispose]();
  }

  // DEFAULT_LEAN_HOST.run supports stdin piping and locateLake rejects a nonexistent configured path.
  const stdinRes = await DEFAULT_LEAN_HOST.run(
    Deno.execPath(),
    ["eval", "const t = await new Response(Deno.stdin.readable).text(); console.log(t.trim());"],
    ".",
    "hello-lean\n",
  );
  assertEquals(stdinRes.success, true);
  assertEquals(stdinRes.stdout.trim(), "hello-lean");
  const missingCmd = await DEFAULT_LEAN_HOST.run("definitely-missing-lean-tool-xyz", [], ".");
  assertEquals(missingCmd.success, false);
  const located = await DEFAULT_LEAN_HOST.locateLake("/nonexistent/definitely-no-lake-here");
  assert(located !== "/nonexistent/definitely-no-lake-here");

  // Empty Lean project (lakefile.lean + no theorems/kernels) exercises the empty-audit short-circuit
  // and stdout fallback when --version / build fail with empty stderr.
  const emptyDir = await Deno.makeTempDir({ prefix: "denext-lean-empty-" });
  try {
    await Deno.writeTextFile(join(emptyDir, "lakefile.lean"), "import Lake\n");
    const emptyReport = await verifyLeanProject({
      projectRoot: emptyDir,
      dir: ".",
      host: {
        locateLake: () => Promise.resolve("/usr/local/bin/lake"),
        run: (_c, args) =>
          Promise.resolve(
            args[0] === "--version"
              ? { success: false, stdout: "", stderr: "" }
              : { success: true, stdout: "", stderr: "" },
          ),
      },
    });
    assertEquals(emptyReport.ok, true);
    assertEquals(emptyReport.leanVersion, undefined);
    const buildFailStdout = await verifyLeanProject({
      projectRoot: emptyDir,
      dir: ".",
      host: {
        locateLake: () => Promise.resolve("/usr/local/bin/lake"),
        run: (_c, args) =>
          Promise.resolve(
            args[0] === "build"
              ? { success: false, stdout: "stdout-build-err", stderr: "" }
              : { success: true, stdout: "", stderr: "Lake 5.0" },
          ),
      },
    });
    assertEquals(buildFailStdout.ok, false);
    assertStringIncludes(buildFailStdout.diagnostics[0].message, "stdout-build-err");
  } finally {
    await Deno.remove(emptyDir, { recursive: true });
  }
});
