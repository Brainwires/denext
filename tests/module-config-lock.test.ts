// The merged framework+app config the CLI's module re-exec runs under (src/build/module-config.ts)
// resolves with the APP's lockfile: a copy seeded beside the merged config, so the child resolves
// the versions the app's `deno.lock` pins instead of whatever its ranges resolve to that day (and,
// on a cold cache, downloading them while the project's verbs are discovered under a budget).
// No network: the lockfiles are fixtures.

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { writeMergedModuleConfig } from "../src/build/module-config.ts";

/** A v5 lockfile pinning `npm:graphql@^16.9.0` to `version`, with a `workspace` section. */
function lockPinning(version: string): Record<string, unknown> {
  return {
    version: "5",
    specifiers: { "npm:graphql@^16.9.0": version },
    npm: { [`graphql@${version}`]: { integrity: "sha512-fixture" } },
    workspace: { dependencies: ["npm:graphql@^16.9.0"] },
  };
}

/** Write `value` as JSON to `path`. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(value, null, 2));
}

/** The merged config written for the app at `appConfig`, with its `lock` value. */
async function merge(project: string, appConfig: string): Promise<{
  cfg: { lock?: unknown };
  outDir: string;
}> {
  const fwConfig = join(project, "fw.json");
  await writeJson(fwConfig, { imports: { graphql: "npm:graphql@^16.9.0" } });
  const outDir = join(project, ".denext");
  const written = await writeMergedModuleConfig(outDir, appConfig, fwConfig);
  return { cfg: JSON.parse(await Deno.readTextFile(written)), outDir };
}

Deno.test("writeMergedModuleConfig: the merged config resolves with a copy of the app's lockfile", async () => {
  const project = await Deno.makeTempDir({ prefix: "denext_modlock_" });
  try {
    const appConfig = join(project, "deno.json");
    await writeJson(appConfig, { imports: { graphql: "npm:graphql@^16.9.0" } });
    const appLockText = JSON.stringify(lockPinning("16.14.2"), null, 2);
    await Deno.writeTextFile(join(project, "deno.lock"), appLockText);
    // A previous run's copy (an older app lock) must not pin this one.
    await Deno.mkdir(join(project, ".denext"));
    await writeJson(join(project, ".denext", "deno.lock"), lockPinning("16.15.0"));

    const { cfg, outDir } = await merge(project, appConfig);
    assertEquals(cfg.lock, "./deno.lock");
    const seeded = JSON.parse(await Deno.readTextFile(join(outDir, "deno.lock")));
    assertEquals(seeded.specifiers, { "npm:graphql@^16.9.0": "16.14.2" });
    assertEquals(Object.keys(seeded.npm), ["graphql@16.14.2"]);
    // The workspace section describes the app's config, not the merged one: dropped.
    assertEquals(seeded.workspace, undefined);
    // The app's own lockfile is never written.
    assertEquals(await Deno.readTextFile(join(project, "deno.lock")), appLockText);
  } finally {
    await Deno.remove(project, { recursive: true });
  }
});

Deno.test("writeMergedModuleConfig: a named lock path and a lock turned off are honoured", async () => {
  const project = await Deno.makeTempDir({ prefix: "denext_modlock_" });
  try {
    const appConfig = join(project, "deno.json");
    await writeJson(appConfig, {
      lock: { path: "./locks/app.lock", frozen: true },
      imports: { graphql: "npm:graphql@^16.9.0" },
    });
    await Deno.mkdir(join(project, "locks"));
    await writeJson(join(project, "locks", "app.lock"), lockPinning("16.14.2"));
    const named = await merge(project, appConfig);
    // Not frozen: the merged config adds the framework's own dependencies.
    assertEquals(named.cfg.lock, "./deno.lock");
    const seeded = JSON.parse(await Deno.readTextFile(join(named.outDir, "deno.lock")));
    assertEquals(seeded.specifiers, { "npm:graphql@^16.9.0": "16.14.2" });

    await writeJson(appConfig, { lock: false, imports: { graphql: "npm:graphql@^16.9.0" } });
    assertEquals((await merge(project, appConfig)).cfg.lock, false);
  } finally {
    await Deno.remove(project, { recursive: true });
  }
});

Deno.test("writeMergedModuleConfig: an app with no lockfile yet gets no stale copy", async () => {
  const project = await Deno.makeTempDir({ prefix: "denext_modlock_" });
  try {
    const appConfig = join(project, "deno.json");
    await writeJson(appConfig, { imports: { graphql: "npm:graphql@^16.9.0" } });
    await Deno.mkdir(join(project, ".denext"));
    await writeJson(join(project, ".denext", "deno.lock"), lockPinning("16.15.0"));
    const { cfg, outDir } = await merge(project, appConfig);
    assertEquals(cfg.lock, "./deno.lock");
    assert(!(await Deno.stat(join(outDir, "deno.lock")).then(() => true, () => false)));
  } finally {
    await Deno.remove(project, { recursive: true });
  }
});

Deno.test("writeMergedModuleConfig: a workspace member resolves with the workspace root's lockfile", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext_modlock_ws_" });
  try {
    await writeJson(join(root, "deno.json"), { workspace: ["./apps/web"] });
    await writeJson(join(root, "deno.lock"), lockPinning("16.14.2"));
    const app = join(root, "apps", "web");
    await Deno.mkdir(app, { recursive: true });
    const appConfig = join(app, "deno.json");
    await writeJson(appConfig, { imports: { graphql: "npm:graphql@^16.9.0" } });
    const { cfg, outDir } = await merge(app, appConfig);
    assertEquals(cfg.lock, "./deno.lock");
    const seeded = JSON.parse(await Deno.readTextFile(join(outDir, "deno.lock")));
    assertEquals(seeded.specifiers, { "npm:graphql@^16.9.0": "16.14.2" });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
