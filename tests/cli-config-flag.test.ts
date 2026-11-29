// The global `--config <path>` is read by the verbs that declare `usesConfig`: the ones that run
// Deno hand it to Deno as its config, and `denext export` exports with that denext config in place
// of the project's own (src/cli/config-flag.ts → DENEXT_CONFIG_FILE → src/build/paths.ts). Every
// other first-party verb refuses it instead of ignoring it, which used to accept even a path that
// did not exist.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { buildLazyRegistry } from "../src/cli/lazy-registry.ts";
import { CommandRegistry } from "../src/cli/command.ts";
import { denextConfigFile } from "../src/cli/config-flag.ts";
import { CONFIG_FILE_ENV } from "../src/build/config-files.ts";
import { quietDeno } from "./helpers/quiet-deno.ts";

const ROOT = new URL("../", import.meta.url);

const parse = (argv: string[]) => buildLazyRegistry().parse(argv);

Deno.test("--config: a verb that does not read it refuses it, before or after the verb", () => {
  for (
    const argv of [
      ["build", "--config", "missing.json"],
      ["--config", "denext.config.ts", "dev"],
      ["start", "--config=deno.json"],
      ["doctor", ".", "--config", "x.ts"],
      ["routes", "--config", "x.ts"],
    ]
  ) {
    const outcome = parse(argv);
    assert(outcome.kind === "error", `${argv.join(" ")}: ${outcome.kind}`);
    const verb = argv.find((a) => !a.startsWith("-") && !a.includes("."))!;
    assertStringIncludes(outcome.message, `denext ${verb} does not take --config`);
    assertStringIncludes(outcome.message, "from the project directory");
  }
});

Deno.test("--config: the verbs that run Deno, and export, take it as before", () => {
  for (
    const argv of [
      ["test", "--config", "deno.json"],
      ["lint", "--config", "deno.json"],
      ["fmt", "--config", "deno.json"],
      ["check", "--config", "deno.json"],
      ["task", "--config", "deno.json", "build"],
      ["add", "--config", "deno.json", "jsr:@std/path"],
      ["remove", "--config", "deno.json", "@std/path"],
      ["update", "--config", "deno.json"],
      ["info", "--config", "deno.json", "main.ts"],
      ["audit", "--config", "deno.json"],
      ["--config", "denext.config.web.ts", "export", "--out", "out-web"],
    ]
  ) {
    const outcome = parse(argv);
    assert(outcome.kind === "run", `${argv.join(" ")}: ${JSON.stringify(outcome)}`);
    assert(outcome.ctx.global.config !== undefined);
  }
  // Without --config nothing changes for a verb that does not read it.
  assertEquals(parse(["build"]).kind, "run");
});

Deno.test("--config: a plugin's or the project's verb receives it and decides for itself", () => {
  const registry = new CommandRegistry();
  registry.register({ name: "seed", summary: "Seed", source: "project", run: () => {} });
  registry.register({ name: "openapi", summary: "OpenAPI", source: "plugin", run: () => {} });
  for (const verb of ["seed", "openapi"]) {
    const outcome = registry.parse([verb, "--config", "c.ts"]);
    assert(outcome.kind === "run", verb);
    assertEquals(outcome.ctx.global.config, "c.ts");
  }
  // A core verb registered the same way, without usesConfig, refuses it.
  registry.register({ name: "core-verb", summary: "Core", run: () => {} });
  assertEquals(registry.parse(["core-verb", "--config", "c.ts"]).kind, "error");
});

Deno.test("denextConfigFile: a denext config module that exists, resolved from the cwd", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_config_flag_" });
  try {
    await Deno.writeTextFile(join(dir, "denext.config.web.ts"), "export default {};\n");
    await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
    await Deno.writeTextFile(join(dir, "settings.json"), "{}\n");
    await Deno.mkdir(join(dir, "folder.ts"));
    assertEquals(
      await denextConfigFile("denext.config.web.ts", dir),
      join(dir, "denext.config.web.ts"),
    );
    const abs = join(dir, "denext.config.web.ts");
    assertEquals(await denextConfigFile(abs, "/elsewhere"), abs);
    await assertRejects(() => denextConfigFile("deno.json", dir), Error, "names the denext config");
    await assertRejects(() => denextConfigFile("package.json", dir), Error, "names the denext");
    await assertRejects(
      () => denextConfigFile("settings.json", dir),
      Error,
      "a denext config is a .ts / .mts / .js / .mjs module",
    );
    await assertRejects(() => denextConfigFile("missing.ts", dir), Error, "no such file");
    await assertRejects(() => denextConfigFile("folder.ts", dir), Error, "not a file");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("DENEXT_CONFIG_FILE: the project resolves with the named config, not its own", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_config_env_" });
  try {
    await Deno.mkdir(join(dir, "app"));
    await Deno.writeTextFile(
      join(dir, "denext.config.ts"),
      `export default { basePath: "/own" };\n`,
    );
    await Deno.writeTextFile(join(dir, "web.config.ts"), `export const basePath = "/web";\n`);
    const paths = new URL("src/build/paths.ts", ROOT).href;
    await Deno.writeTextFile(
      join(dir, "probe.ts"),
      `import { resolveProject } from "${paths}";
const { config } = await resolveProject(Deno.args[0]);
console.log(JSON.stringify(config?.basePath ?? null));
`,
    );
    // In a child: the variable is process-wide, and the loader caches the module it imports.
    const run = async (env: Record<string, string>) => {
      const out = await quietDeno(
        [
          "run",
          "-A",
          "--config",
          fromFileUrl(new URL("deno.json", ROOT)),
          join(dir, "probe.ts"),
          dir,
        ],
        { env },
      );
      assertEquals(out.code, 0, out.stderr);
      return JSON.parse(out.stdout.trim());
    };
    assertEquals(await run({}), "/own");
    assertEquals(await run({ [CONFIG_FILE_ENV]: join(dir, "web.config.ts") }), "/web");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
