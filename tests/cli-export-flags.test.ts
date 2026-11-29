// `denext export`'s own flags as the CLI parses them (src/cli/commands/meta/serve.ts) and reads
// them (src/cli/commands/serve.ts): `--out` / `-o` names the output directory, which the export
// checks and replaces wholesale (src/build/export-pipeline/out-dir.ts).

import { assertEquals, assertThrows } from "@std/assert";
import { buildLazyRegistry } from "../src/cli/lazy-registry.ts";
import { exportOutDir } from "../src/cli/commands/serve.ts";

/** The parsed `denext <argv>`, which must be a run. */
function parsed(argv: string[]) {
  const outcome = buildLazyRegistry().parse(argv);
  if (outcome.kind !== "run") throw new Error(`not a run: ${JSON.stringify(outcome)}`);
  return outcome;
}

Deno.test("denext export --out / -o: the output directory, beside the project directory", () => {
  assertEquals(parsed(["export", "--out", "out-web"]).ctx.flags.out, "out-web");
  assertEquals(parsed(["export", "--out=dist/web"]).ctx.flags.out, "dist/web");
  const short = parsed(["export", "./site", "-o", "build/static"]).ctx;
  assertEquals(short.flags.out, "build/static");
  assertEquals(short.positionals, ["./site"]);
  assertEquals(parsed(["export"]).ctx.flags.out, undefined);
});

Deno.test("exportOutDir: out by default, the flag's directory as given, never an empty one", () => {
  assertEquals(exportOutDir(undefined), "out");
  assertEquals(exportOutDir("out-web"), "out-web");
  assertEquals(exportOutDir("/abs/project/dist"), "/abs/project/dist"); // the export checks it
  for (const bad of ["", "   ", true]) {
    assertThrows(() => exportOutDir(bad), Error, "--out takes a directory");
  }
});
