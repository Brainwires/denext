// Barrel-import expansion (src/build/client-imports.ts): named imports of `"denext"` and
// `"denext/client"` rewrite directly to their concrete framework submodules during production
// client bundling, preventing `deno bundle --code-splitting` from hoisting route-specific modules
// (e.g. `dynamic.ts`, `use-async-effect.ts`) into the shared runtime chunk through `mod.ts`.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { bundleRoutes, generateRouteEntry } from "../src/build/bundle.ts";
import { frameworkBarrelMaps, rewriteBarrelImports } from "../src/build/client-imports.ts";
import type { PageRoute } from "../src/router/manifest.ts";
import { parsePattern } from "../src/router/segments.ts";

const ROOT = new URL("../", import.meta.url).href;

Deno.test("rewriteBarrelImports: expands named imports, aliases, keeps types/VERSION/default/namespace", async () => {
  const { root, client } = await frameworkBarrelMaps();
  const barrels = new Map([["denext", root], ["denext/client", client]]);
  const modUrl = "file:///proj/app/page.tsx";

  const src = [
    `import { dynamic, useAsyncEffect, useState as s, createElement, VERSION, type VNode } from "denext";`,
    `import { createRoot } from "denext/client";`,
    `import * as D from "denext";`,
    `import Island from "./island.tsx";`,
    `const Lazy = dynamic(() => import("./lazy.tsx"));`,
    `export default [dynamic, useAsyncEffect, s, createElement, VERSION, createRoot, D, Island, Lazy];`,
  ].join("\n");

  const out = await rewriteBarrelImports(src, modUrl, barrels);
  assert(out !== null, "expected rewrite");
  assertStringIncludes(out, `import { dynamic } from "${ROOT}src/runtime/dynamic.ts";`);
  assertStringIncludes(
    out,
    `import { useAsyncEffect } from "${ROOT}src/utils/use-async-effect.ts";`,
  );
  assertStringIncludes(out, `import { useState as s } from "${ROOT}src/runtime/hooks.ts";`);
  assertStringIncludes(
    out,
    `import { h as createElement } from "${ROOT}src/jsx/jsx-runtime.ts";`,
  );
  assertStringIncludes(out, `import { VERSION, type VNode } from "denext";`);
  assertStringIncludes(out, `import { createRoot } from "${ROOT}src/client/reconciler.ts";`);
  // Namespace import left untouched.
  assertStringIncludes(out, `import * as D from "denext";`);
  // Relative imports (static and dynamic) absolutized against original module URL.
  assertStringIncludes(out, `"file:///proj/app/island.tsx"`);
  assertStringIncludes(out, `"file:///proj/app/lazy.tsx"`);
});

Deno.test("rewriteBarrelImports: resolves workspace package re-exports (VirtualList, SwipeableRow) to real module URLs", async () => {
  const { root } = await frameworkBarrelMaps();
  const barrels = new Map([["denext", root]]);
  const src = [
    `import { VirtualList, SwipeableRow } from "denext";`,
    `export default [VirtualList, SwipeableRow];`,
  ].join("\n");
  const out = await rewriteBarrelImports(src, "file:///proj/src/lists.tsx", barrels);
  assert(out !== null, "expected rewrite");
  assertStringIncludes(
    out,
    `import { VirtualList } from "${ROOT}packages/virtual/virtual-list.ts";`,
  );
  assertStringIncludes(
    out,
    `import { SwipeableRow } from "${ROOT}packages/mobile/swipe-row/swipeable-row.ts";`,
  );
});

Deno.test("rewriteBarrelImports: returns null for namespace-only or non-barrel modules", async () => {
  const { root } = await frameworkBarrelMaps();
  const barrels = new Map([["denext", root]]);
  assertEquals(
    await rewriteBarrelImports(
      `import * as D from "denext"; export { D };`,
      "file:///a.ts",
      barrels,
    ),
    null,
  );
  assertEquals(
    await rewriteBarrelImports(
      `import { x } from "./local.ts"; export { x };`,
      "file:///a.ts",
      barrels,
    ),
    null,
  );
});

Deno.test("bundleRoutes: route-specific denext imports stay in their route entry, not shared chunk-*", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_barrel_hoist_" });
  try {
    await Deno.mkdir(join(dir, "app", "about"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "denext" },
        imports: {
          "denext": `${ROOT}mod.ts`,
          "denext/jsx-runtime": `${ROOT}src/jsx/jsx-runtime.ts`,
          "denext/client": `${ROOT}src/client/mod.ts`,
        },
      }),
    );
    await Deno.writeTextFile(
      join(dir, "app", "layout.tsx"),
      `import { Link } from "denext";\nexport default function Layout({ children }: { children?: unknown }) { return <main><Link href="/">Home</Link>{children}</main>; }\n`,
    );
    await Deno.writeTextFile(
      join(dir, "app", "island.tsx"),
      `export default function Island() { return <p>ISLAND_OK</p>; }\n`,
    );
    await Deno.writeTextFile(
      join(dir, "app", "page.tsx"),
      `import { dynamic, useAsyncEffect, useState } from "denext";\n` +
        `const Lazy = dynamic(() => import("./island.tsx"), { ssr: false });\n` +
        `export default function Home() {\n` +
        `  const [n, setN] = useState(0);\n` +
        `  useAsyncEffect(async ({ sleep }) => { await sleep(1); setN(1); }, []);\n` +
        `  return <div>{n}<Lazy /></div>;\n` +
        `}\n`,
    );
    await Deno.writeTextFile(
      join(dir, "app", "about", "page.tsx"),
      `export default function About() { return <p>About</p>; }\n`,
    );

    const mkRoute = (routePath: string, filePath: string): PageRoute => ({
      kind: "page",
      pattern: parsePattern(routePath.replace(/^\//, "")),
      routePath,
      filePath,
      layoutChain: [join(dir, "app", "layout.tsx")],
      layoutDepths: [0],
      loading: null,
      error: null,
      notFound: null,
      forbidden: null,
      unauthorized: null,
      templateChain: [],
    });

    const out = await bundleRoutes(
      [
        { key: "index", source: generateRouteEntry(mkRoute("/", join(dir, "app", "page.tsx"))) },
        {
          key: "about",
          source: generateRouteEntry(mkRoute("/about", join(dir, "app", "about", "page.tsx"))),
        },
      ],
      { configPath: join(dir, "deno.json"), minify: true },
    );

    const indexCode = out.files.get(out.entries.get("index")!)!;
    const aboutCode = out.files.get(out.entries.get("about")!)!;
    const sharedChunks = [...out.files.entries()]
      .filter(([name]) => /^chunk-.*\.js$/.test(name))
      .map(([, code]) => code)
      .join("\n");

    // `AbortController` from useAsyncEffect lives in index.js, NOT hoisted into shared chunk-*.js.
    assertStringIncludes(indexCode, "AbortController", "useAsyncEffect stays in index.js");
    assert(!sharedChunks.includes("AbortController"), "useAsyncEffect not hoisted into chunk-*.js");
    assert(aboutCode.length < 3000, `about.js stayed tiny (${aboutCode.length} B)`);
    assert(
      [...out.files.keys()].some((k) => k.startsWith("island-")),
      `island chunk kept basename: ${[...out.files.keys()].join(", ")}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
