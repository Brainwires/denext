import { assert, assertEquals } from "@std/assert";
import { loadUiPackage, resolveUiPackageSpecifier } from "../src/cli/ui-package.ts";
import { VERSION } from "../src/version.ts";

Deno.test("resolveUiPackageSpecifier: prefers local checkout URL and falls back to exact JSR sibling", () => {
  assertEquals(
    resolveUiPackageSpecifier("file:///workspace/packages/ui/mod.ts", "5.3.1"),
    "file:///workspace/packages/ui/mod.ts",
  );
  assertEquals(resolveUiPackageSpecifier(null, "5.3.1"), "jsr:@denext/ui@5.3.1");
  assert(resolveUiPackageSpecifier().endsWith("/packages/ui/mod.ts"));
  assertEquals(resolveUiPackageSpecifier(null), `jsr:@denext/ui@${VERSION}`);
});

Deno.test("loadUiPackage: loads @denext/ui once and caches the promise", async () => {
  const first = loadUiPackage();
  const second = loadUiPackage();
  assertEquals(first, second);
  const mod = await first;
  assertEquals(typeof mod.startUiServer, "function");
  assertEquals(typeof mod.relayToken, "function");
});
