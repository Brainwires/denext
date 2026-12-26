// Regression tests for Wave 3 Sections A & B (dev server, proxy, esbuild, module graph,
// prod server manifest, use-cache loader, CSS redirects).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { createWsBridgeScope } from "../src/build/dev-proxy.ts";
import { injectAppConfigRedirects, restoreAppConfig } from "../src/build/css.ts";
import { DevCopies } from "../src/build/use-cache-loader.ts";
import { createDevState } from "../src/build/dev-server/state.ts";
import { createSpaDevState, ensureBuilt } from "../src/build/spa/dev-state.ts";
import type { ProjectPaths } from "../src/build/paths.ts";

Deno.test("A6: createWsBridgeScope isolates bridges per server and closes cleanly", async () => {
  const scopeA = createWsBridgeScope();
  const scopeB = createWsBridgeScope();
  // Closing an empty scope resolves immediately and does not disturb sibling scopes.
  scopeA.close();
  await scopeA.closed();
  await scopeB.closed();
});

Deno.test("A1/A2/A5: createDevState initializes explicit generation and lifecycle fields", () => {
  const paths = {
    projectDir: "/tmp/p",
    appDir: "/tmp/p/app",
    publicDir: "/tmp/p/public",
    outDir: "/tmp/p/.denext",
    middlewarePath: null,
    configPath: undefined,
    i18n: null,
    config: {},
  } as unknown as ProjectPaths;
  const st = createDevState({ paths });
  assertEquals(st.stopped, false);
  assertEquals(st.disposeJobs, null);
  assertEquals(st.compatBuilds.size, 0);
});

Deno.test("A4: SpaDevState ensureBuilt returns immediately when stopped", async () => {
  const paths = {
    projectDir: "/tmp/spa-stopped",
    appDir: "/tmp/spa-stopped/app",
    publicDir: "/tmp/spa-stopped/public",
    outDir: "/tmp/spa-stopped/.denext",
    middlewarePath: null,
    configPath: undefined,
    i18n: null,
    config: { mode: "spa", spa: { entry: "./src/main.tsx" } },
  } as unknown as ProjectPaths;
  const st = createSpaDevState({ paths, allowedDevOrigins: [] });
  st.stopped = true;
  await ensureBuilt(st, "web");
  assertEquals(st.builds.size, 0);
});

Deno.test("B5: DevCopies serializes eviction vs revert and evicts failed writes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-devcopies-" });
  try {
    const copies = new DevCopies(dir);
    const mod = `file://${join(dir, "mod.ts")}`;
    const c1 = join(dir, "c1.ts");
    const c2 = join(dir, "c2.ts");
    const c3 = join(dir, "c3.ts");

    // Failed write is evicted so retry succeeds.
    await assertRejects(
      () => copies.write(dir, mod, c1, () => Promise.reject(new Error("transient disk error"))),
      Error,
      "transient disk error",
    );
    await copies.write(dir, mod, c1, () => Deno.writeTextFile(c1, "v1"));
    assertEquals(await Deno.readTextFile(c1), "v1");

    // Write c2 and c3 (evicting c1), then immediately revert back to c1.
    await copies.write(dir, mod, c2, () => Deno.writeTextFile(c2, "v2"));
    const p3 = copies.write(dir, mod, c3, () => Deno.writeTextFile(c3, "v3"));
    // Immediately revert to c1 before c1's async unlink can race.
    const p1Again = copies.write(dir, mod, c1, () => Deno.writeTextFile(c1, "v1-reverted"));
    await Promise.all([p3, p1Again]);
    // Wait a tick for any queued background unlink to settle.
    await new Promise((r) => setTimeout(r, 30));
    const stat = await Deno.stat(c1).catch(() => null);
    assert(
      stat?.isFile,
      "reverted copy c1 must remain on disk and not be deleted by stale unlink",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("B6: injectAppConfigRedirects restores existing backup instead of clobbering original", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-sm-w3-cssbak-" });
  try {
    const configPath = join(dir, "deno.json");
    const outDir = join(dir, ".denext");
    const original = JSON.stringify({ imports: { "denext": "jsr:@denext/denext" } }, null, 2) +
      "\n";
    await Deno.writeTextFile(configPath, original);

    // First injection (simulates a run that crashed before restoring).
    await injectAppConfigRedirects(configPath, outDir, {
      "./a.css": "./.denext/css-shims/a.js",
    });
    const afterFirst = JSON.parse(await Deno.readTextFile(configPath));
    assertEquals(afterFirst.imports["./a.css"], "./.denext/css-shims/a.js");

    // Second injection without prior restore must restore the original first so the backup
    // never records `./a.css` as the original config.
    await injectAppConfigRedirects(configPath, outDir, {
      "./b.css": "./.denext/css-shims/b.js",
    });
    const afterSecond = JSON.parse(await Deno.readTextFile(configPath));
    assertEquals(afterSecond.imports["./a.css"], undefined);
    assertEquals(afterSecond.imports["./b.css"], "./.denext/css-shims/b.js");

    // Restoring puts back the exact original bytes.
    await restoreAppConfig(configPath, outDir);
    assertEquals(await Deno.readTextFile(configPath), original);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
