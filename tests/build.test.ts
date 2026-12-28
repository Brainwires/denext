import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { bundleRoute, generateGlobalErrorEntry, generateRouteEntry } from "../src/build/bundle.ts";
import { routeId } from "../src/build/paths.ts";
import { parsePattern } from "../src/router/segments.ts";
import type { PageRoute } from "../src/router/manifest.ts";

Deno.test("routeId produces stable, filesystem-safe ids", () => {
  assertEquals(routeId("/"), "index");
  assertEquals(routeId("/about"), "about");
  assertEquals(routeId("/blog/[slug]"), "blog___slug_");
  assertEquals(routeId("/docs/[...path]"), "docs__catchall_path_");
});

Deno.test("generateRouteEntry imports page + layouts and hydrates", () => {
  const route: PageRoute = {
    kind: "page",
    pattern: parsePattern("blog/[slug]"),
    routePath: "/blog/[slug]",
    filePath: "/app/blog/[slug]/page.tsx",
    layoutChain: ["/app/layout.tsx", "/app/blog/layout.tsx"],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  const entry = generateRouteEntry(route);

  assertStringIncludes(entry, 'from "denext/client"');
  assertStringIncludes(entry, "startClient");
  assertStringIncludes(entry, "import Page from");
  assertStringIncludes(entry, "page.tsx");
  assertStringIncludes(entry, "import Layout0 from");
  assertStringIncludes(entry, "import Layout1 from");
  // Wraps innermost (Layout1) before outermost (Layout0).
  const l1 = entry.indexOf("h(Layout1,");
  const l0 = entry.indexOf("h(Layout0,");
  assertEquals(l1 < l0 && l1 !== -1, true);
  assertStringIncludes(entry, "startClient(el, tree)");
});

Deno.test("generateGlobalErrorEntry imports the component + hydrates the document", () => {
  const entry = generateGlobalErrorEntry("/app/global-error.tsx");
  assertStringIncludes(entry, "startGlobalErrorClient");
  assertStringIncludes(entry, 'from "denext/client-runtime"');
  assertStringIncludes(entry, "import GlobalError from");
  assertStringIncludes(entry, "global-error.tsx");
  assertStringIncludes(entry, "startGlobalErrorClient(GlobalError)");
});

Deno.test("generateRouteEntry works with no layouts", () => {
  const route: PageRoute = {
    kind: "page",
    pattern: parsePattern("about"),
    routePath: "/about",
    filePath: "/app/about/page.tsx",
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  const entry = generateRouteEntry(route);
  assertStringIncludes(entry, "import Page from");
  assertEquals(entry.includes("Layout0"), false);
  assertStringIncludes(entry, "h(Page,");
});

Deno.test("dev bundles carry an inline source map; production bundles do not", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_srcmap_" });
  try {
    await Deno.writeTextFile(
      join(dir, "deno.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx", jsxImportSource: "denext" },
        imports: {
          "denext": new URL("../mod.ts", import.meta.url).href,
          "denext/jsx-runtime": new URL("../src/jsx/jsx-runtime.ts", import.meta.url).href,
          "denext/client": new URL("../src/client/mod.ts", import.meta.url).href,
        },
      }),
    );
    const pagePath = join(dir, "page.tsx");
    await Deno.writeTextFile(
      pagePath,
      `export default function Page() { return <div>SRCMAP_MARKER</div>; }\n`,
    );
    const route: PageRoute = {
      kind: "page",
      pattern: parsePattern(""),
      routePath: "/",
      filePath: pagePath,
      layoutChain: [],
      templateChain: [],
      loading: null,
      error: null,
      notFound: null,
      unauthorized: null,
      forbidden: null,
    };
    const configPath = join(dir, "deno.json");

    // Dev build → inline source map embedded in the entry.
    const dev = await bundleRoute(route, { configPath, dev: true });
    assertStringIncludes(
      dev.files.get(dev.entry)!,
      "sourceMappingURL=data:application/json",
      "a dev bundle must embed an inline source map",
    );

    // Production build (minified, no dev flag) → no source map.
    const prod = await bundleRoute(route, { configPath, minify: true });
    assert(
      !prod.files.get(prod.entry)!.includes("sourceMappingURL="),
      "a production bundle must not carry a source map",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("generateRouteEntry imports instrumentation-client FIRST when the project has one", () => {
  const route: PageRoute = {
    kind: "page",
    pattern: [],
    routePath: "/",
    filePath: "/app/page.tsx",
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  const entry = generateRouteEntry(route, {
    instrumentationClient: "/proj/instrumentation-client.ts",
  });
  const lines = entry.split("\n");
  assertEquals(
    lines[1],
    'import "file:///proj/instrumentation-client.ts";',
    "before everything else",
  );
  assertStringIncludes(lines[2], "denext/client-runtime");
  assert(!generateRouteEntry(route).includes("instrumentation-client"), "none by default");
});

Deno.test("prodMinify: production builds minify unless DENEXT_NO_MINIFY is set", async () => {
  const { prodMinify } = await import("../src/build/minify.ts");
  const prev = Deno.env.get("DENEXT_NO_MINIFY");
  try {
    Deno.env.delete("DENEXT_NO_MINIFY");
    assertEquals(prodMinify(), true, "minify on by default");
    Deno.env.set("DENEXT_NO_MINIFY", "1");
    assertEquals(prodMinify(), false, "DENEXT_NO_MINIFY=1 disables minify");
  } finally {
    if (prev === undefined) Deno.env.delete("DENEXT_NO_MINIFY");
    else Deno.env.set("DENEXT_NO_MINIFY", prev);
  }
});

Deno.test("appRendersDocumentTags: a document tag in the app's code, not in a comment", async () => {
  const { appRendersDocumentTags } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-doc-tags-" });
  try {
    const app = join(dir, "app");
    await Deno.mkdir(app);
    // examples/hello's layout: denext supplies the document, and a comment says so.
    await Deno.writeTextFile(
      join(app, "layout.tsx"),
      "// denext supplies <html>/<head>/<body>; a layout renders the in-body chrome.\n" +
        "/**\n * <body> is not ours\n */\n" +
        'export default ({ children }) => <div class="app">{children}</div>;\n',
    );
    assertEquals(await appRendersDocumentTags(dir), false, "comments don't count");
    await Deno.writeTextFile(
      join(app, "layout.tsx"),
      'export default ({ children }) => <html lang="en"><body>{children}</body></html>;\n',
    );
    assertEquals(await appRendersDocumentTags(dir), true, "a JSX root layout counts");
    await Deno.writeTextFile(
      join(app, "layout.tsx"),
      'export default (p) => h("body", null, p.children);\n',
    );
    assertEquals(await appRendersDocumentTags(dir), true, "an h() call counts");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("feature scans read the current sources, never a previous export's bundles", async () => {
  const { appUsesActivity, appUsesViewTransition } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-scan-out-" });
  try {
    await Deno.mkdir(join(dir, "src"));
    await Deno.writeTextFile(join(dir, "src", "app.tsx"), "export const App = () => <p />;\n");
    // A stale export from when the app used both (its runtime's dev warning names the
    // component, so the bundle trips a token scan), wherever the export was written.
    const bundle = 'console.error("two <ViewTransition name=x> mounted"); var Activity;\n';
    for (const out of ["out", "out.prev", "www", "ios/App/App/public"]) {
      await Deno.mkdir(join(dir, out, "_denext", "client"), { recursive: true });
      await Deno.writeTextFile(join(dir, out, "_denext", "client", "index.js"), bundle);
      await Deno.writeTextFile(join(dir, out, "sw.js"), bundle);
    }
    await Deno.mkdir(join(dir, "dist", "desktop"), { recursive: true });
    await Deno.writeTextFile(join(dir, "dist", "desktop", "main.js"), bundle);
    assertEquals(await appUsesViewTransition(dir), false, "the stale export doesn't count");
    assertEquals(await appUsesActivity(dir), false);
    // The app's own sources still do, in any folder (a `src/out/` is source, not output).
    await Deno.mkdir(join(dir, "src", "out"));
    await Deno.writeTextFile(
      join(dir, "src", "out", "fade.tsx"),
      'import { ViewTransition } from "denext";\n',
    );
    assertEquals(await appUsesViewTransition(dir), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("generateRouteEntry: the host-singleton install is on unless a scan cleared it", () => {
  const route: PageRoute = {
    kind: "page",
    pattern: parsePattern("x"),
    routePath: "/x",
    filePath: "/app/x/page.tsx",
    layoutChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  assertStringIncludes(generateRouteEntry(route), "installSingletonSupport();");
  assert(!generateRouteEntry(route, { usesSingletons: false }).includes("installSingletonSupport"));
});

Deno.test("generateRouteEntry: provideLayoutSegments is omitted when usesLayoutSegments is false", () => {
  const route: PageRoute = {
    kind: "page",
    pattern: parsePattern("x"),
    routePath: "/x",
    filePath: "/app/x/page.tsx",
    layoutChain: ["/app/layout.tsx"],
    layoutDepths: [0],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
    templateChain: [],
  };
  assertStringIncludes(generateRouteEntry(route), "provideLayoutSegments");
  assertStringIncludes(
    generateRouteEntry(route, { usesLayoutSegments: true }),
    "provideLayoutSegments",
  );
  const off = generateRouteEntry(route, { usesLayoutSegments: false });
  assert(!off.includes("provideLayoutSegments"), "omitted when usesLayoutSegments is false");
  assertStringIncludes(off, 'import { startClient, layoutScope } from "denext/client-runtime";');
  assertStringIncludes(off, "h(layoutScope, { children: tree })");
  const noLayout = generateRouteEntry({ ...route, layoutChain: [], layoutDepths: [] }, {
    usesLayoutSegments: false,
  });
  assertStringIncludes(noLayout, 'import { startClient } from "denext/client-runtime";');
});

Deno.test("appUsesImageBlur: a blur placeholder or blurDataURL in code, not an input's placeholder", async () => {
  const { appUsesImageBlur } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-scan-blur-" });
  try {
    const page = join(dir, "page.tsx");
    const scan = async (src: string) => {
      await Deno.writeTextFile(page, src);
      return await appUsesImageBlur(dir);
    };
    assertEquals(await scan(`<input placeholder="Search" />`), false, "a plain placeholder");
    assertEquals(await scan(`<input placeholder = 'Name' />`), false, "spaced, single quotes");
    assertEquals(await scan(`// <Image placeholder="blur" />\nexport {};`), false, "a comment");
    assertEquals(await scan(`<Image placeholder="blur" />`), true, "placeholder=blur");
    assertEquals(await scan(`h(Image, { "placeholder": "data:image/png;x" })`), true, "data: URL");
    assertEquals(await scan(`<Image placeholder={p} />`), true, "a computed placeholder");
    assertEquals(await scan(`const img = { blurDataURL };`), true, "blurDataURL");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("appUsesHookBoundaries: useErrorBoundary or a preact-iso import in code, not a comment", async () => {
  const { appUsesHookBoundaries } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-scan-hook-boundary-" });
  try {
    const page = join(dir, "page.tsx");
    const scan = async (src: string) => {
      await Deno.writeTextFile(page, src);
      return await appUsesHookBoundaries(dir);
    };
    assertEquals(await scan(`export default () => <ErrorBoundary />;`), false, "no hook");
    assertEquals(await scan(`// useErrorBoundary()\nexport {};`), false, "a comment");
    assertEquals(await scan(`const [e] = useErrorBoundary();`), true, "the hook");
    assertEquals(await scan(`import { Router } from "preact-iso";`), true, "preact-iso");
    assertEquals(await scan(`import { lazy } from 'denext/preact-iso';`), true, "denext's");
    assertEquals(await scan(`import { lazy } from "preact-iso/lazy";`), true, "a subpath");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("appUsesHrefParams: a route-pattern string or template literal in code, not a comment", async () => {
  const { appUsesHrefParams } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-scan-href-" });
  try {
    const page = join(dir, "page.tsx");
    const scan = async (src: string) => {
      await Deno.writeTextFile(page, src);
      return await appUsesHrefParams(dir);
    };
    assertEquals(
      await scan(`export default ({ params }) => params.slug;`),
      false,
      "page params",
    );
    assertEquals(
      await scan(`// <Link href={{ pathname: "/blog/[slug]" }} />`),
      false,
      "comment",
    );
    assertEquals(
      await scan(`const a = xs[i]; const b = "[x]";`),
      false,
      "no route segment",
    );
    assertEquals(
      await scan(`<Link href={{ pathname: "/blog/[slug]", params }} />`),
      true,
      "JSX",
    );
    assertEquals(
      await scan(`push({ pathname: '/docs/[...rest]', params })`),
      true,
      "catch-all",
    );
    assertEquals(
      await scan("const p = `/${s}/[[...opt]]`;"),
      true,
      "optional, template",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("appUsesFormActions: action / formAction props and keys in code, not in a comment", async () => {
  const { appUsesFormActions } = await import("../src/build/bundle.ts");
  const dir = await Deno.makeTempDir({ prefix: "denext-scan-action-" });
  try {
    const page = join(dir, "page.tsx");
    const scan = async (src: string) => {
      await Deno.writeTextFile(page, src);
      return await appUsesFormActions(dir);
    };
    assertEquals(await scan(`const transaction = 1; // <form action={save}>`), false, "comment");
    assertEquals(await scan(`if (action == null) {}`), false, "a comparison");
    assertEquals(await scan(`<form action={save}>`), true, "a JSX prop");
    assertEquals(await scan(`<button formAction={save} />`), true, "formAction");
    assertEquals(await scan(`h("form", { action: save })`), true, "an h() props key");
    // A shorthand property hands the prop over without `=` / `:` (AU5: a silent miss before).
    assertEquals(await scan(`h("form", { action, method: "post" })`), true, "shorthand");
    assertEquals(await scan(`const p = { id, formAction };`), true, "shorthand formAction");
    assertEquals(await scan(`const { actions } = x;`), false, "another name");
    // A module in a `.mts` / `.cts` file is source too.
    await Deno.writeTextFile(page, "");
    await Deno.writeTextFile(join(dir, "form.mts"), `h("form", { action: save })`);
    assertEquals(await appUsesFormActions(dir), true, "an .mts module");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
