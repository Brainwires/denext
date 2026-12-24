import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildScorecardData,
  buildSmokeCommandArgs,
  extractFailureDiagnostics,
  formatResultLines,
  loadCatalog,
  parseMatrixFlags,
  runPackageSmokeTest,
  sanitizeCommandOutput,
} from "../scripts/parity/node-ecosystem-matrix.ts";
import { VERSION as DENEXT_VERSION } from "../src/version.ts";
import scorecardData from "../site/app/docs/node-scorecard/data.json" with { type: "json" };

Deno.test("node-ecosystem-matrix: denextVersion defaults to src/version.ts VERSION", async () => {
  const catalog = await loadCatalog();
  const fresh = buildScorecardData(catalog, [], undefined, {
    runtimeVersion: "denext 3.0.0-test",
    os: "darwin/aarch64",
    updatedAt: "2026-12-24T00:00:00.000Z",
  });
  assertEquals(fresh.denextVersion, DENEXT_VERSION);

  // Refreshing an older scorecard upgrades stale denextVersion to current DENEXT_VERSION
  const staleExisting = { ...fresh, denextVersion: "5.0.1" };
  const refreshed = buildScorecardData(catalog, [], staleExisting, {
    runtimeVersion: "denext 3.0.0-test",
    os: "darwin/aarch64",
    updatedAt: "2026-12-24T00:00:00.000Z",
  });
  assertEquals(refreshed.denextVersion, DENEXT_VERSION);

  // Explicit override still wins
  const custom = buildScorecardData(catalog, [], staleExisting, {
    denextVersion: "9.9.9-rc.1",
  });
  assertEquals(custom.denextVersion, "9.9.9-rc.1");
});

Deno.test("node-ecosystem-matrix: buildSmokeCommandArgs handles per-package and global --allow-scripts", () => {
  assertEquals(
    buildSmokeCommandArgs({}, "/tmp/smoke.ts"),
    ["run", "-A", "--no-config", "--no-lock", "--node-modules-dir=auto", "/tmp/smoke.ts"],
  );
  assertEquals(
    buildSmokeCommandArgs({ allowScripts: ["npm:canvas"] }, "/tmp/smoke.ts"),
    [
      "run",
      "-A",
      "--no-config",
      "--no-lock",
      "--node-modules-dir=auto",
      "--allow-scripts=npm:canvas",
      "/tmp/smoke.ts",
    ],
  );
  assertEquals(
    buildSmokeCommandArgs({ allowScripts: ["npm:canvas"] }, "/tmp/smoke.ts", {
      allowScripts: true,
    }),
    [
      "run",
      "-A",
      "--no-config",
      "--no-lock",
      "--node-modules-dir=auto",
      "--allow-scripts",
      "/tmp/smoke.ts",
    ],
  );
  assertEquals(parseMatrixFlags(["--allow-scripts"]).allowScripts, true);
  assertEquals(parseMatrixFlags([]).allowScripts, false);
});

Deno.test("node-ecosystem-matrix: failure diagnostics strip ANSI/spinners and surface --allow-scripts & jail output", () => {
  const rawStderr = [
    "Blocking waiting for file lock on package cache",
    "Initialize ▰▰▱▱▱▱ [00:00] 1/5\rInitialize ▰▰▰▱▱▱ [00:01] 1/5",
    "╭ Warning",
    "│  Ignored build scripts for packages:",
    "│  npm:canvas@3.2.5",
    "│  Run `deno install --allow-scripts=npm:canvas` or sandbox jail blocked write",
    "╰─",
    "\u001b[0m\u001b[1m\u001b[31merror\u001b[0m: Uncaught Error: Cannot find module '../build/Release/canvas.node'",
  ].join("\n");
  const rawStdout = "prebuild-install WARN install EACCES jail denied";

  const sanitized = sanitizeCommandOutput(rawStderr);
  assert(!sanitized.includes("\u001b["), "ANSI codes must be stripped");
  assert(!sanitized.includes("Initialize ▰▰"), "Progress spinner lines should be stripped");
  assertStringIncludes(sanitized, "Ignored build scripts for packages:");
  assertStringIncludes(sanitized, "--allow-scripts=npm:canvas");

  const { error, diagnostics } = extractFailureDiagnostics(rawStderr, rawStdout, 1);
  assert(!error.includes("Blocking waiting for file lock"), "Lock noise must not mask real error");
  assertStringIncludes(error, "Cannot find module '../build/Release/canvas.node'");
  assertStringIncludes(error, "Ignored build scripts");
  assertStringIncludes(diagnostics, "[stderr]");
  assertStringIncludes(diagnostics, "[stdout]");
  assertStringIncludes(diagnostics, "--allow-scripts=npm:canvas");
  assertStringIncludes(diagnostics, "EACCES jail denied");

  const lines = formatResultLines({
    name: "canvas",
    category: "native-and-media",
    version: "^3.0.0",
    description: "canvas",
    nativeAddon: true,
    status: "fail",
    durationMs: 120,
    error,
    diagnostics,
  });
  const formatted = lines.join("\n");
  assertStringIncludes(
    formatted,
    "failure output (stderr/stdout, --allow-scripts / jail diagnostics)",
  );
  assertStringIncludes(formatted, "--allow-scripts=npm:canvas");
  assertStringIncludes(formatted, "EACCES jail denied");
});

Deno.test("node-ecosystem-matrix: runPackageSmokeTest preserves stdout and stderr diagnostics on failure", async () => {
  const res = await runPackageSmokeTest(
    {
      name: "synthetic-fail",
      category: "validation-and-utils",
      version: "0.0.0",
      description: "synthetic failing check",
      nativeAddon: false,
      smokeCode:
        "console.log('jail-stdout: lifecycle script output'); console.error('Ignored build scripts: --allow-scripts=npm:fake'); Deno.exit(2);",
    },
    { denoBin: Deno.execPath(), timeoutMs: 15_000 },
  );
  assertEquals(res.status, "fail");
  assert(res.diagnostics, "Failed smoke run must populate diagnostics");
  assertStringIncludes(res.diagnostics, "jail-stdout: lifecycle script output");
  assertStringIncludes(res.diagnostics, "--allow-scripts=npm:fake");
  assertStringIncludes(res.error ?? "", "--allow-scripts=npm:fake");
});

Deno.test("node-scorecard/data.json: all 100 catalog packages are tested with current denextVersion", () => {
  assertEquals(scorecardData.denextVersion, DENEXT_VERSION);
  assertEquals(scorecardData.ecosystem.totalPackages, 100);
  assertEquals(scorecardData.ecosystem.testedCount, 100);
  assertEquals(scorecardData.ecosystem.pendingCount, 0);
  assertEquals(
    scorecardData.ecosystem.passedCount + scorecardData.ecosystem.failedCount,
    100,
  );
});
