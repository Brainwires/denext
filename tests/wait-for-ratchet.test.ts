// Anti-flake polling ratchet & unit tests for `tests/helpers/wait-for.ts`.
//
// Prevents new test files from introducing hand-rolled `async function until(...)` /
// `async function waitFor(...)` loops with unscaled wall-clock timeouts that flake under
// `--coverage --parallel` CI load. New tests must import `waitFor` / `waitUntil` from
// `./helpers/wait-for.ts` (which scales deadlines automatically in CI/coverage runs).

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { ciTimeoutScale, scaledTimeoutMs, waitFor, waitUntil } from "./helpers/wait-for.ts";

const TESTS_DIR = fromFileUrl(new URL("./", import.meta.url));

/**
 * Frozen legacy allowlist of test files that still contain a hand-rolled `async function until`
 * or `async function waitFor`. Entries may ONLY be removed as files migrate to
 * `tests/helpers/wait-for.ts` — never added.
 */
const LEGACY_HAND_ROLLED_POLLERS = new Set([
  "audit-501-server.test.ts",
  "backend-auth-integration.test.ts",
  "cli-cache.test.ts",
  "cli-desktop-branches.test.ts",
  "desktop-keep-awake-driver.test.ts",
  "desktop-pty-real.test.ts",
  "desktop-pty.test.ts",
  "desktop-sidecar-paths.test.ts",
  "desktop-sidecar.test.ts",
  "expo-auth-providers.test.ts",
  "helpers/mobile-fakes.ts",
  "helpers/realtime-harness.ts",
  "live-channels.test.ts",
  "live-data.test.ts",
  "services.test.ts",
  "spa-dev-plugins.test.ts",
  "ui-dev-start.test.ts",
]);

const HAND_ROLLED_RE = /^\s*(?:export\s+)?async\s+function\s+(?:until|waitFor)\s*\(/m;

async function collectTsFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      if (entry.name === "fixtures" || entry.name === "node_modules") continue;
      out.push(...(await collectTsFiles(full, rel)));
    } else if (entry.isFile && entry.name.endsWith(".ts")) {
      out.push(rel);
    }
  }
  return out;
}

Deno.test("wait-for helper: ciTimeoutScale respects CI, coverage, and explicit overrides", () => {
  const mk = (vars: Record<string, string | undefined>) => (k: string) => vars[k];
  assertEquals(ciTimeoutScale(mk({})), 1);
  assertEquals(ciTimeoutScale(mk({ CI: "false" })), 1);
  assertEquals(ciTimeoutScale(mk({ CI: "true" })), 3);
  assertEquals(ciTimeoutScale(mk({ GITHUB_ACTIONS: "true" })), 3);
  assertEquals(ciTimeoutScale(mk({ DENO_COVERAGE_DIR: "/tmp/cov" })), 3);
  assertEquals(ciTimeoutScale(mk({ DENEXT_TEST_TIMEOUT_SCALE: "4" })), 4);
  assertEquals(ciTimeoutScale(mk({ DENEXT_TEST_TIMEOUT_SCALE: "99" })), 10);
  assertEquals(ciTimeoutScale(mk({ DENEXT_TEST_TIMEOUT_SCALE: "0.5", CI: "true" })), 3);
});

Deno.test("wait-for helper: scaledTimeoutMs never shrinks below base", () => {
  assertEquals(scaledTimeoutMs(5_000, 1), 5_000);
  assertEquals(scaledTimeoutMs(5_000, 3), 15_000);
  assertEquals(scaledTimeoutMs(5_000, 0.5), 5_000);
  assertEquals(scaledTimeoutMs(5_000, Number.NaN), 5_000);
});

Deno.test("wait-for helper: waitFor resolves when predicate flips true and reports diagnostics on timeout", async () => {
  let count = 0;
  await waitFor(() => ++count >= 3, { timeoutMs: 500, intervalMs: 5, scale: 1, label: "counter" });
  assert(count >= 3);

  const err = await assertRejects(
    () =>
      waitFor(() => false, {
        timeoutMs: 20,
        intervalMs: 5,
        scale: 2,
        label: "never-ready",
        describe: () => "state=booting",
      }),
    Error,
  );
  assertStringIncludes(err.message, "waiting for never-ready");
  assertStringIncludes(err.message, "limit 40 ms (base 20 ms × 2)");
  assertStringIncludes(err.message, "state=booting");
});

Deno.test("wait-for helper: waitUntil returns boolean without throwing on timeout", async () => {
  assertEquals(await waitUntil(() => true, { timeoutMs: 50, scale: 1 }), true);
  assertEquals(await waitUntil(() => false, { timeoutMs: 20, intervalMs: 5, scale: 1 }), false);
});

Deno.test("anti-flake ratchet: no new hand-rolled async until()/waitFor() pollers in tests/", async () => {
  const files = (await collectTsFiles(TESTS_DIR)).sort();
  const unexpected: string[] = [];
  const found = new Set<string>();

  for (const rel of files) {
    if (rel === "helpers/wait-for.ts" || rel === "wait-for-ratchet.test.ts") continue;
    const text = await Deno.readTextFile(join(TESTS_DIR, rel));
    if (HAND_ROLLED_RE.test(text)) {
      found.add(rel);
      if (!LEGACY_HAND_ROLLED_POLLERS.has(rel)) {
        unexpected.push(rel);
      }
    }
  }

  assertEquals(
    unexpected,
    [],
    "Import waitFor/waitUntil from ./helpers/wait-for.ts instead of writing a new unscaled poller",
  );

  // Keep the legacy allowlist strictly trimmed as files are migrated.
  const stale = [...LEGACY_HAND_ROLLED_POLLERS].filter((f) => !found.has(f));
  assertEquals(stale, [], "Remove migrated files from LEGACY_HAND_ROLLED_POLLERS");
});
