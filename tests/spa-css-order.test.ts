// SPA CSS: a stylesheet's local `@import`s are inlined (postcss-import, as Vite's build does) and
// the app's stylesheets are concatenated in the order the modules import them, not by path. Left
// as they were, a relative `@import` resolved against the extracted stylesheet's URL (the client
// directory) and loaded nothing, an `@import` concatenated after another sheet's rules was invalid
// CSS, and `z.css` imported first still came after `a.css`.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { concatCssInOrder, inlineCssImports, parseImportRule } from "../src/build/css-imports.ts";
import { concatCss, generateCssAssets } from "../src/build/css.ts";
import { importOrderedModules } from "../src/build/module-graph.ts";
import { exportInChild } from "./helpers/bounded-build.ts";

const abs = (rel: string) => new URL(`../${rel}`, import.meta.url).href;

/** Write `files` (relative path → text) under a fresh temp dir. */
async function tree(files: Record<string, string>): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_css_order_" });
  for (const [rel, text] of Object.entries(files)) {
    await Deno.mkdir(dirname(join(dir, rel)), { recursive: true });
    await Deno.writeTextFile(join(dir, rel), text);
  }
  return dir;
}

/** `css` without blank lines or indentation, for comparing structure. */
const squash = (css: string) =>
  css.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).join("\n");

Deno.test("parseImportRule: string / url() forms, layer, supports and media", () => {
  assertEquals(parseImportRule("", `"a.css"`), {
    text: "",
    url: "a.css",
    layer: undefined,
    supports: undefined,
    media: undefined,
  });
  assertEquals(parseImportRule("", `url('b.css') layer(base) supports(display: grid) print`), {
    text: "",
    url: "b.css",
    layer: "base",
    supports: "display: grid",
    media: "print",
  });
  assertEquals(parseImportRule("", `url(c.css) layer screen and (min-width: 1px)`)?.layer, "");
  assertEquals(
    parseImportRule("", `url(c.css) layer screen and (min-width: 1px)`)?.media,
    "screen and (min-width: 1px)",
  );
  assertEquals(parseImportRule("", `theme`), null);
});

Deno.test("inlineCssImports: local imports inlined in order, wrapped in their conditions", async () => {
  const dir = await tree({
    "src/app.css": [
      `@charset "utf-8";`,
      `/* the theme first */`,
      `@layer reset, base;`,
      `@import "./theme.css";`,
      `@import url("./print.css") print;`,
      `@import './grid.css' layer(layout) supports(display: grid);`,
      `.app { color: red }`,
    ].join("\n"),
    "src/theme.css": `@import "./tokens/colors.css";\n:root { --x: 1 }\n`,
    "src/tokens/colors.css": `:root { --red: #f00 }\n`,
    "src/print.css": `.app { color: black }\n`,
    "src/grid.css": `.app { display: grid }\n`,
  });
  try {
    const file = join(dir, "src/app.css");
    const out = await inlineCssImports(await Deno.readTextFile(file), file);
    assertEquals(
      squash(out.css),
      squash(`@layer reset, base;
:root { --red: #f00 }
:root { --x: 1 }
@media print {
.app { color: black }
}
@supports (display: grid) {
@layer layout {
.app { display: grid }
}
}
.app { color: red }`),
    );
    assertEquals(out.files, [
      join(dir, "src/theme.css"),
      join(dir, "src/tokens/colors.css"),
      join(dir, "src/print.css"),
      join(dir, "src/grid.css"),
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("inlineCssImports: remote and unresolved imports are hoisted; cycles and repeats inline once", async () => {
  const dir = await tree({
    "a.css": [
      `@import "./b.css";`,
      `@import "https://fonts.example/f.css";`,
      `@import "./missing.css";`,
      `@import "./b.css";`,
      `.a { color: red }`,
    ].join("\n"),
    "b.css": `@import "//cdn.example/x.css";\n@import "./a.css";\n.b { color: blue }\n`,
  });
  try {
    const file = join(dir, "a.css");
    const out = await inlineCssImports(await Deno.readTextFile(file), file);
    const lines = squash(out.css).split("\n");
    // Every leftover @import leads the sheet, so it stays valid CSS.
    assertEquals(lines.slice(0, 3), [
      `@import "//cdn.example/x.css";`,
      `@import "https://fonts.example/f.css";`,
      `@import "./missing.css";`,
    ]);
    assertEquals(lines.slice(3), [".b { color: blue }", ".a { color: red }"]);
    assertEquals(out.files, [join(dir, "b.css")], "b once; a (the sheet itself) never");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("inlineCssImports: a package's file, or its style entry, from node_modules", async () => {
  const dir = await tree({
    "src/app.css": `@import "normalize/normalize.css";\n@import "styled";\n.app {}\n`,
    "node_modules/normalize/normalize.css": `html { margin: 0 }\n`,
    "node_modules/styled/package.json": JSON.stringify({ style: "dist/styled.css" }),
    "node_modules/styled/dist/styled.css": `.styled { color: teal }\n`,
  });
  try {
    const file = join(dir, "src/app.css");
    const out = await inlineCssImports(await Deno.readTextFile(file), file, {
      preprocess: (css) => css.replace("teal", "navy"),
    });
    assertEquals(squash(out.css), "html { margin: 0 }\n.styled { color: navy }\n.app {}");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("inlineCssImports: a sheet without @import is returned as is", async () => {
  const css = ".a { background: url(./x.png) }\n";
  assertEquals(await inlineCssImports(css, "/nowhere/a.css"), { css, files: [] });
});

Deno.test("concatCssInOrder: the given order kept, leading @imports hoisted once", () => {
  assertEquals(
    concatCssInOrder([
      `.z{color:red}`,
      `@import "https://f.example/a.css";\n.a{color:blue}`,
      "",
      `@import "https://f.example/a.css";@import url(https://f.example/b.css);.m{}`,
    ]),
    [
      `@import "https://f.example/a.css";`,
      `@import url(https://f.example/b.css);`,
      `.z{color:red}`,
      `.a{color:blue}`,
      `.m{}`,
    ].join("\n"),
  );
  // concatCss keeps its path order and hoists the same way.
  assertEquals(
    concatCss(new Map([["/b.css", `@import "https://x/y.css";.b{}`], ["/a.css", ".a{}"]])),
    `@import "https://x/y.css";\n.a{}\n.b{}`,
  );
});

Deno.test("generateCssAssets: a stylesheet's local @import is inlined before the transform", async () => {
  const dir = await tree({
    "app.css": `@import "./base.css";\n.app { color: red }\n`,
    "base.css": `@import "tailwindcss";\nbody { margin: 0 }\n`,
  });
  try {
    await Deno.mkdir(join(dir, "shims"));
    const { css } = await generateCssAssets([join(dir, "app.css")], join(dir, "shims"));
    const out = css.get(join(dir, "app.css"))!;
    assertFalse(out.includes("@import"), out);
    assert(out.indexOf("margin: 0") < out.indexOf("color: red"), out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A synthetic `deno info` module. */
function mod(
  specifier: string,
  deps: Array<[spec: string, line: number, dynamic?: boolean]> = [],
): { specifier: string; dependencies: unknown[] } {
  return {
    specifier,
    dependencies: deps.map(([spec, line, dynamic]) => ({
      specifier: spec,
      code: { specifier: spec, span: { start: { line, character: 0 } } },
      ...(dynamic ? { isDynamic: true } : {}),
    })),
  };
}

Deno.test("importOrderedModules: depth first in source order, dynamic imports after the static graph", () => {
  const info = {
    modules: [
      // Listed out of source order: the span decides.
      mod("main", [["b", 3], ["lazy", 4, true], ["a.css", 0], ["a", 1]]),
      mod("a", [["shared.css", 0], ["z.css", 1]]),
      mod("b", [["shared.css", 0], ["b.css", 1]]),
      mod("lazy", [["lazy.css", 0], ["a", 1]]),
      mod("a.css"),
      mod("b.css"),
      mod("z.css"),
      mod("shared.css"),
      mod("lazy.css"),
    ],
  };
  assertEquals(importOrderedModules(info as never, ["main"]), [
    "a.css",
    "shared.css",
    "z.css",
    "a",
    "b.css",
    "b",
    "main",
    "lazy.css",
    "lazy",
  ]);
  // A specifier the graph does not hold (an unresolved import) is skipped.
  assertEquals(importOrderedModules({ modules: [mod("x", [["gone", 0]])] } as never, ["x"]), ["x"]);
});

/** The href of the shell's stylesheet `<link>`. */
function styleHref(html: string): string {
  const href = /<link rel="stylesheet" href="([^"]+)"/.exec(html)?.[1];
  assert(href, html);
  return href;
}

for (const compat of [false, true]) {
  const path = compat ? "esbuild" : "native";
  Deno.test(`SPA export (${path} path): the stylesheet follows import order and inlines @import`, async () => {
    const dir = await tree({
      "deno.json": JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: compat ? "react" : "denext" },
        imports: {
          "denext": abs("mod.ts"),
          "denext/jsx-runtime": abs("src/jsx/jsx-runtime.ts"),
          "denext/jsx-dev-runtime": abs("src/jsx/jsx-runtime.ts"),
          "denext/client": abs("src/client/mod.ts"),
          "react": abs("src/compat/react.ts"),
          "react/jsx-runtime": abs("src/jsx/jsx-runtime.ts"),
        },
      }),
      "denext.config.ts": `export default { mode: "spa"${
        compat ? ", compatibilityMode: true" : ""
      }, spa: { entry: "./src/main.ts" } };\n`,
      // z.css first in source, then a module importing a.css: path order would put a.css first.
      "src/main.ts": `import "./z.css";\nimport "./widgets/a.ts";\nconsole.log("app");\n`,
      "src/widgets/a.ts": `import "./a.css";\nexport const a = 1;\n`,
      "src/z.css": `.zfirst { color: red }\n`,
      "src/widgets/a.css": `@import "../theme/tokens.css";\n.asecond { color: blue }\n`,
      "src/theme/tokens.css": `.tokens { color: green }\n`,
    });
    try {
      await exportInChild(dir);
      const out = join(dir, "out");
      const html = await Deno.readTextFile(join(out, "index.html"));
      const css = await Deno.readTextFile(join(out, ...styleHref(html).split("/")));
      assertFalse(css.includes("@import"), css);
      const z = css.indexOf(".zfirst");
      const tokens = css.indexOf(".tokens");
      const a = css.indexOf(".asecond");
      assert(z >= 0 && tokens >= 0 && a >= 0, css);
      assert(z < tokens && tokens < a, `z.css, then a.css with its import inlined first:\n${css}`);
      assertStringIncludes(css, "green");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
