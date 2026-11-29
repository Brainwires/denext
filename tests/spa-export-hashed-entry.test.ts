// SPA export: the entry script and stylesheet are named by content (`index-HASH.js`,
// `index-HASH.css`), like the split chunks, so a static host may cache them `immutable` and a
// redeploy is picked up by the new name the shell links. `denext build` (served by `denext start`,
// which revalidates them) and `denext dev` keep `index.js` / `index.css`.

import { assert, assertEquals, assertFalse, assertMatch, assertNotEquals } from "@std/assert";
import { join } from "@std/path";
import { hashEntryNames } from "../src/build/spa/build.ts";
import { isContentHashed } from "../src/server/serve-utils.ts";
import { buildInChild, exportInChild } from "./helpers/bounded-build.ts";
import { spaExportFiles } from "./helpers/spa-export.ts";

const abs = (rel: string) => new URL(`../${rel}`, import.meta.url).href;

const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

Deno.test("hashEntryNames: index.js / index.css renamed by content, the entry's map following", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_hash_entry_" });
  try {
    await Deno.writeTextFile(join(dir, "index.js"), "console.log(1);\n");
    await Deno.writeTextFile(join(dir, "index.js.map"), JSON.stringify({ file: "index.js" }));
    await Deno.writeTextFile(join(dir, "index.css"), "body{color:red}");
    const names = await hashEntryNames(dir, true);
    assertMatch(names.entry, /^index-[A-Z2-7]{8}\.js$/);
    assertMatch(names.style ?? "", /^index-[A-Z2-7]{8}\.css$/);
    assert(isContentHashed(names.entry) && isContentHashed(names.style!), "served immutable");
    assertEquals(await Deno.readTextFile(join(dir, names.entry)), "console.log(1);\n");
    assertEquals(await Deno.readTextFile(join(dir, names.style!)), "body{color:red}");
    assertFalse(await exists(join(dir, "index.js")));
    assertFalse(await exists(join(dir, "index.css")));
    assertFalse(await exists(join(dir, "index.js.map")));
    const map = JSON.parse(await Deno.readTextFile(join(dir, `${names.entry}.map`)));
    assertEquals(map.file, names.entry);

    // The same bytes, the same name; other bytes, another; no stylesheet, no style name.
    const again = await Deno.makeTempDir({ prefix: "denext_hash_entry_" });
    try {
      await Deno.writeTextFile(join(again, "index.js"), "console.log(1);\n");
      assertEquals(await hashEntryNames(again, false), { entry: names.entry });
      await Deno.writeTextFile(join(again, "index.js"), "console.log(2);\n");
      assertNotEquals((await hashEntryNames(again, false)).entry, names.entry);
    } finally {
      await Deno.remove(again, { recursive: true });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A SPA with a stylesheet and a lazily imported module. */
async function spaFixture(compat: boolean): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_hash_entry_spa_" });
  const files: Record<string, string> = {
    "deno.json": JSON.stringify({
      compilerOptions: { jsx: "react-jsx", jsxImportSource: compat ? "react" : "denext" },
      imports: {
        "denext": abs("mod.ts"),
        "denext/jsx-runtime": abs("src/jsx/jsx-runtime.ts"),
        "denext/jsx-dev-runtime": abs("src/jsx/jsx-runtime.ts"),
        "denext/server": abs("src/server/mod.ts"),
        "denext/client": abs("src/client/mod.ts"),
        "react": abs("src/compat/react.ts"),
        "react/jsx-runtime": abs("src/jsx/jsx-runtime.ts"),
      },
    }),
    "denext.config.ts": `export default { mode: "spa"${
      compat ? ", compatibilityMode: true" : ""
    }, spa: { entry: "./src/main.ts" } };\n`,
    "src/main.ts": `import "./app.css";\n` +
      `document.body.onclick = async () => console.log((await import("./lazy.ts")).msg);\n`,
    "src/app.css": `body { color: rebeccapurple }\n`,
    "src/lazy.ts": `export const msg = ${JSON.stringify("lazy ".repeat(400))};\n`,
  };
  await Deno.mkdir(join(dir, "src"));
  for (const [rel, text] of Object.entries(files)) await Deno.writeTextFile(join(dir, rel), text);
  return dir;
}

for (const compat of [false, true]) {
  const path = compat ? "esbuild" : "native";
  Deno.test(`SPA export (${path} path): the shell links a content-named entry and stylesheet`, async () => {
    const dir = await spaFixture(compat);
    try {
      await exportInChild(dir);
      const out = join(dir, "out");
      const { entry, style } = await spaExportFiles(out);
      assertMatch(entry, /^_denext\/client\/index-[A-Z2-7]{8}\.js$/);
      assertMatch(style ?? "", /^_denext\/client\/index-[A-Z2-7]{8}\.css$/);
      assert(await exists(join(out, ...entry.split("/"))));
      assert(await exists(join(out, ...style!.split("/"))));
      // Precompressed under its new name; nothing is left under the old ones.
      assert(await exists(join(out, ...`${entry}.gz`.split("/"))));
      for (const old of ["index.js", "index.js.gz", "index.css", "index.css.gz"]) {
        assertFalse(await exists(join(out, "_denext", "client", old)), old);
      }
      // The entry's static imports are still preloaded, from the shell that links the new name.
      const html = await Deno.readTextFile(join(out, "index.html"));
      assertFalse(html.includes(`/_denext/client/index.js"`), html);
      // A rebuild of the same source names the files the same way.
      await exportInChild(dir);
      assertEquals(await spaExportFiles(out), { entry, style });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("SPA build: denext build keeps index.js / index.css (denext start revalidates them)", async () => {
  const dir = await spaFixture(false);
  try {
    await buildInChild(dir);
    const client = join(dir, ".denext", "client");
    assert(await exists(join(client, "index.js")));
    assert(await exists(join(client, "index.css")));
    const shell = await Deno.readTextFile(join(client, "index.html"));
    assert(shell.includes(`src="/_denext/client/index.js"`), shell);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
