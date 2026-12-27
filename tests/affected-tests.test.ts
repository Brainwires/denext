// scripts/affected-tests.ts: the changed test files plus the test files that import a changed
// module directly, resolved by specifier (relative paths and the repo's own aliases).

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  affectedTests,
  buildModuleGraph,
  buildModuleGraphFromSources,
  computeAffectedTests,
  formatAffectedSummary,
  GLOBAL_TEST_TRIGGERS,
  importSpecifiers,
  INDIRECT_TESTS,
  isTestFile,
  loadWorkspaceAliases,
  parseAffectedArgs,
  resolveSpecifier,
  WORKSPACE_ALIASES,
} from "../scripts/affected-tests.ts";

const TESTS = new Map<string, string>([
  ["tests/a.test.ts", `import { x } from "../src/build/x.ts";\n`],
  ["tests/integration/b.test.ts", `import { y } from "../../src/build/y.ts";\n`],
  ["tests/c.test.ts", `import { port } from "./helpers/port.ts";\nimport "denext/server";\n`],
  // A specifier inside a template string is code for a child process, not an import of this file.
  ["tests/d.test.ts", 'const body = `import { x } from "../src/build/x.ts";`;\n'],
  ["tests/e.test.ts", `const m = await import("../src/build/y.ts");\n`],
  ["tests/e2e/f.e2e.test.ts", `import { x } from "../../src/build/x.ts";\n`],
  ["tests/helpers/port.ts", `export const port = 0;\n`],
]);

Deno.test("affected tests: a changed module selects its direct importers", () => {
  assertEquals(affectedTests(["src/build/x.ts"], TESTS), ["tests/a.test.ts"]);
  assertEquals(affectedTests(["src/build/y.ts"], TESTS), [
    "tests/e.test.ts",
    "tests/integration/b.test.ts",
  ]);
  assertEquals(affectedTests(["tests/helpers/port.ts"], TESTS), ["tests/c.test.ts"]);
  assertEquals(affectedTests(["src/server/mod.ts"], TESTS), ["tests/c.test.ts"], "an alias");
});

Deno.test("affected tests: a changed test file selects itself; e2e and non-tests never", () => {
  assertEquals(affectedTests(["tests/d.test.ts", "README.md"], TESTS), ["tests/d.test.ts"]);
  assertEquals(affectedTests(["tests/e2e/f.e2e.test.ts"], TESTS), []);
  assertEquals(isTestFile("tests/fixtures/x/y.test.ts"), false);
  assertEquals(isTestFile("tests/migration-bed/a.test.ts"), false);
  assertEquals(isTestFile("tests/integration/a.test.ts"), true);
});

Deno.test("affected tests: specifiers resolve relative paths and the repo's aliases only", () => {
  assertEquals(
    importSpecifiers(`import a from "./a.ts";\nexport { b } from "../b.ts";\nimport("./c.ts");`),
    ["./a.ts", "../b.ts", "./c.ts"],
  );
  assertEquals(resolveSpecifier("tests/x.test.ts", "../src/a.ts"), "src/a.ts");
  assertEquals(resolveSpecifier("tests/x.test.ts", "jsr:@std/assert"), null);
  assertEquals(resolveSpecifier("tests/x.test.ts", "denext/server"), "src/server/mod.ts");
});

Deno.test("affected tests: a module's indirect tests are selected without importing it", () => {
  const tests = new Map<string, string>([
    ["tests/deno-version.test.ts", `import "../src/build/deno-version.ts";\n`],
    ["tests/deno-toolchain.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/deno-toolchain-tsgo.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/deno-toolchain-windows.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/toolchain-audit.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/runtime-prune.test.ts", `import "../src/build/toolchain-prune.ts";\n`],
    ["tests/esbuild-binary.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/gleam-toolchain.test.ts", `import "../src/build/deno-toolchain.ts";\n`],
    ["tests/e2e/deno-toolchain.e2e.test.ts", ""],
  ]);
  assertEquals(affectedTests(["src/build/deno-version.ts"], tests), [
    "tests/deno-toolchain-tsgo.test.ts",
    "tests/deno-toolchain-windows.test.ts",
    "tests/deno-toolchain.test.ts",
    "tests/deno-version.test.ts",
    "tests/esbuild-binary.test.ts",
    "tests/runtime-prune.test.ts",
    "tests/toolchain-audit.test.ts",
  ]);
  // Only for the module that lists them.
  assertEquals(affectedTests(["src/build/other.ts"], tests), []);
  assertEquals(affectedTests(["src/build/deno-version.ts"], tests, {}), [
    "tests/deno-version.test.ts",
  ]);
  // Every listed pattern names a test file that exists.
  for (const [module, patterns] of Object.entries(INDIRECT_TESTS)) {
    for (const re of patterns) {
      const hits = [...Deno.readDirSync("tests")].filter((e) => re.test(`tests/${e.name}`));
      assertEquals(hits.length > 0, true, `${module}: ${re}`);
    }
  }
});

Deno.test("module graph: transitive imports, re-exports, dynamic imports, and cycles", () => {
  const files = new Map<string, string>([
    ["src/leaf.ts", `export const leaf = 1;\n`],
    ["src/mid.ts", `export { leaf } from "./leaf.ts";\nimport "./cycle-a.ts";\n`],
    ["src/cycle-a.ts", `import "./cycle-b.ts";\n`],
    ["src/cycle-b.ts", `import "./cycle-a.ts";\n`],
    ["src/top.ts", `import { leaf } from "./mid.ts";\nexport const top = leaf;\n`],
    ["src/unrelated.ts", `export const x = 2;\n`],
    // JSDoc comments and line comments must NOT produce false dependency edges.
    [
      "src/doc-only.ts",
      `/**\n * import { leaf } from "./leaf.ts";\n */\n// import "./mid.ts";\nexport const ok = true;\n`,
    ],
    ["tests/top.test.ts", `import { top } from "../src/top.ts";\n`],
    ["tests/dynamic.test.ts", `const m = await import("../src/mid.ts");\n`],
    ["tests/doc.test.ts", `import { ok } from "../src/doc-only.ts";\n`],
    ["tests/unrelated.test.ts", `import { x } from "../src/unrelated.ts";\n`],
    ["tests/live.vitest.ts", `import { leaf } from "../src/leaf.ts";\n`],
    ["tests/e2e/flow.e2e.test.ts", `import { leaf } from "../../src/leaf.ts";\n`],
  ]);

  const graph = buildModuleGraphFromSources(files, {});
  assertEquals(graph.allTests, [
    "tests/doc.test.ts",
    "tests/dynamic.test.ts",
    "tests/live.vitest.ts",
    "tests/top.test.ts",
    "tests/unrelated.test.ts",
  ]);

  // Changing src/leaf.ts transitively affects top.test.ts, dynamic.test.ts, and live.vitest.ts,
  // handles the cycle-a <-> cycle-b loop without hanging, ignores doc-only.ts JSDoc, and skips e2e.
  const res = computeAffectedTests(["src/leaf.ts"], graph);
  assertEquals(res.mode, "affected");
  assertEquals(res.tests, ["tests/dynamic.test.ts", "tests/live.vitest.ts", "tests/top.test.ts"]);
  assertEquals(res.totalTests, 5);
  assertEquals(res.skippedPercent, 40);
  assertStringIncludes(formatAffectedSummary(res), "3 / 5 test files affected (40.0% skipped)");

  // Directly changed test file is selected even when nothing imports it.
  const directTest = computeAffectedTests(["tests/unrelated.test.ts"], graph);
  assertEquals(directTest.mode, "affected");
  assertEquals(directTest.tests, ["tests/unrelated.test.ts"]);

  // Including e2e adds tests/e2e/flow.e2e.test.ts.
  const withE2e = buildModuleGraphFromSources(files, {}, { includeE2e: true });
  const e2eRes = computeAffectedTests(["src/leaf.ts"], withE2e, { includeE2e: true });
  assert(e2eRes.tests.includes("tests/e2e/flow.e2e.test.ts"));
});

Deno.test("module graph: workspace package resolution (@denext/auth, @denext/backend, etc.)", async () => {
  const aliases = await loadWorkspaceAliases();
  assertEquals(aliases["@denext/auth"], "packages/auth/mod.ts");
  assertEquals(aliases["@denext/auth/next-auth"], "packages/auth/next-auth/index.ts");
  assertEquals(aliases["@denext/backend/server"], "packages/backend/server.ts");
  assertEquals(aliases["@denext/denext/server"], "src/server/mod.ts");
  assertEquals(WORKSPACE_ALIASES["@denext/auth"], "packages/auth/mod.ts");

  assertEquals(resolveSpecifier("tests/auth.test.ts", "@denext/auth"), "packages/auth/mod.ts");
  assertEquals(
    resolveSpecifier("packages/backend/server.ts", "jsr:@denext/auth@^5.2.1"),
    "packages/auth/mod.ts",
  );

  const files = new Map<string, string>([
    ["packages/auth/src/session.ts", `export const s = 1;\n`],
    ["packages/auth/mod.ts", `export { s } from "./src/session.ts";\n`],
    ["packages/backend/server.ts", `import { s } from "@denext/auth";\nexport const b = s;\n`],
    ["tests/backend.test.ts", `import { b } from "@denext/backend/server";\n`],
    ["tests/other.test.ts", `export {};\n`],
  ]);
  const graph = buildModuleGraphFromSources(files, aliases);
  const res = computeAffectedTests(["packages/auth/src/session.ts"], graph);
  assertEquals(res.tests, ["tests/backend.test.ts"]);
});

Deno.test("module graph: global/config file change falls back to running all unit tests", () => {
  const files = new Map<string, string>([
    ["tests/a.test.ts", `export {};\n`],
    ["tests/b.test.ts", `export {};\n`],
  ]);
  const graph = buildModuleGraphFromSources(files, {});

  for (const trigger of GLOBAL_TEST_TRIGGERS) {
    const res = computeAffectedTests([trigger], graph);
    assertEquals(res.mode, "all", `${trigger} must trigger mode=all`);
    assertEquals(res.tests, ["tests/a.test.ts", "tests/b.test.ts"]);
    assertEquals(res.skippedPercent, 0);
    assertStringIncludes(res.reason, trigger);
  }
});

Deno.test("affected-tests CLI arg parsing", () => {
  assertEquals(
    parseAffectedArgs([
      "--print",
      "--files",
      "src/a.ts,src/b.ts",
      "--base=origin/main",
      "--include-e2e",
      "--",
      "--filter",
      "foo",
    ]),
    {
      print: true,
      json: false,
      includeE2e: true,
      unitOnly: false,
      base: "origin/main",
      files: ["src/a.ts", "src/b.ts"],
      passThrough: ["--filter", "foo"],
    },
  );
  assertEquals(parseAffectedArgs(["--unit", "--base", "abc"]).unitOnly, true);
});

Deno.test("module graph: builds real repository graph quickly and selects focused test slices", async () => {
  const t0 = performance.now();
  const graph = await buildModuleGraph();
  const elapsedMs = performance.now() - t0;

  assert(graph.allTests.length > 500, `expected >500 unit tests, got ${graph.allTests.length}`);
  assert(
    elapsedMs < 10_000,
    `real repo graph build took ${elapsedMs.toFixed(0)}ms (limit 10000ms)`,
  );

  const authRes = computeAffectedTests(["packages/auth/mod.ts"], graph);
  assertEquals(authRes.mode, "affected");
  assert(authRes.tests.length > 0 && authRes.tests.length < graph.allTests.length * 0.25);
  assert(authRes.skippedPercent > 75);

  const gqlRes = computeAffectedTests(["packages/graphql/mod.ts"], graph);
  assertEquals(gqlRes.mode, "affected");
  assert(gqlRes.tests.includes("tests/graphql.test.ts"));
  assert(gqlRes.skippedPercent > 95);

  // Extracted workspace package tests (`packages/drive/tests/*`) are discovered cleanly:
  // editing `packages/drive/actions.ts` selects `packages/drive/tests/drive.test.ts`, while
  // editing `src/client/mod.ts` skips `packages/drive/tests/drive.test.ts` completely.
  assertEquals(isTestFile("packages/drive/tests/drive.test.ts"), true);
  assertEquals(isTestFile("packages/drive/actions.ts"), false);
  const driveRes = computeAffectedTests(["packages/drive/actions.ts"], graph);
  assertEquals(driveRes.mode, "affected");
  assert(driveRes.tests.includes("packages/drive/tests/drive.test.ts"));
  assert(driveRes.skippedPercent > 95);

  const clientRes = computeAffectedTests(["src/client/mod.ts"], graph);
  assert(!clientRes.tests.includes("packages/drive/tests/drive.test.ts"));

  // `--unit` excludes tests/integration/ (matching `deno task test:unit` in CI's `check` job).
  assertEquals(isTestFile("tests/integration/build-smoke.test.ts", false, true), false);
  assertEquals(isTestFile("tests/integration/build-smoke.test.ts", false, false), true);
});
