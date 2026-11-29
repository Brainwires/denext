// SPA mode under `basePath` (Next's semantics): the app is served under a sub-path. Every client
// URL the shell and the bundle name carries it (`/docs/_denext/client/…`), the export keeps its
// files at the root of `out/` (the host maps the sub-path onto it, as for a Next export),
// `denext start` and `denext dev` serve the app under the base and 404 outside it (denext's own
// `/_denext/` paths keep their names), `import.meta.env.BASE_URL` is the base, and denext's router
// (`<Link>`, `usePathname`) reads it from the shell before any module runs.

import { assert, assertEquals, assertFalse, assertMatch, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { startSpaProdServer } from "../src/build/spa.ts";
import {
  spaBasePath,
  spaPublicPrefix,
  spaRequestUnderBase,
  spaShellHtml,
  stripSpaBasePath,
} from "../src/build/spa/shared.ts";
import { spaDefines } from "../src/build/spa/bundle.ts";
import { sha256Base64 } from "../src/server/csp.ts";
import { startSpaDevOnDir } from "./e2e/harness.ts";
import { buildInChild, exportInChild } from "./helpers/bounded-build.ts";
import { spaExportFiles } from "./helpers/spa-export.ts";

const abs = (rel: string) => new URL(`../${rel}`, import.meta.url).href;

Deno.test("spaBasePath / spaPublicPrefix: the base without its slash, before the client prefix", () => {
  assertEquals(spaBasePath(undefined), "");
  assertEquals(spaBasePath({}), "");
  assertEquals(spaBasePath({ basePath: "/docs" }), "/docs");
  assertEquals(spaPublicPrefix({ basePath: "/docs" }), "/docs/_denext/client/");
  assertEquals(
    spaPublicPrefix({ basePath: "/a/b", spa: { entry: "x", assetsDir: "assets" } }),
    "/a/b/assets/",
  );
  assertEquals(spaPublicPrefix({ spa: { entry: "x" } }), "/_denext/client/");
});

Deno.test("stripSpaBasePath: under the base stripped, /_denext/ kept, the rest outside", () => {
  assertEquals(stripSpaBasePath("/x", ""), "/x");
  assertEquals(stripSpaBasePath("/docs", "/docs"), "/");
  assertEquals(stripSpaBasePath("/docs/", "/docs"), "/");
  assertEquals(stripSpaBasePath("/docs/a/b", "/docs"), "/a/b");
  assertEquals(stripSpaBasePath("/docs/_denext/client/x.js", "/docs"), "/_denext/client/x.js");
  assertEquals(stripSpaBasePath("/_denext/reload", "/docs"), "/_denext/reload");
  assertEquals(stripSpaBasePath("/", "/docs"), null);
  assertEquals(stripSpaBasePath("/docsy", "/docs"), null, "a prefix of a segment is not the base");
  assertEquals(stripSpaBasePath("/other/docs", "/docs"), null);
});

Deno.test("spaRequestUnderBase: the request rebuilt at the stripped URL, or null", async () => {
  const req = new Request("http://h/docs/a?q=1", { headers: { accept: "text/html" } });
  const routed = spaRequestUnderBase(req, new URL(req.url), "/docs");
  assertEquals(routed?.url.href, "http://h/a?q=1");
  assertEquals(routed?.request.url, "http://h/a?q=1");
  assertEquals(routed?.request.headers.get("accept"), "text/html");
  const same = new Request("http://h/_denext/x");
  assertEquals(spaRequestUnderBase(same, new URL(same.url), "/docs")?.request, same);
  assertEquals(spaRequestUnderBase(req, new URL("http://h/elsewhere"), "/docs"), null);
  // A body survives the rebuild.
  const post = new Request("http://h/docs/api", { method: "POST", body: "payload" });
  assertEquals(
    await spaRequestUnderBase(post, new URL(post.url), "/docs")!.request.text(),
    "payload",
  );
});

Deno.test("spaShellHtml: basePath hands the base to the router in a CSP-hashed inline script", async () => {
  const html = await spaShellHtml({
    spa: { entry: "./src/main.tsx", csp: "strict" },
    scriptSrc: "/docs/_denext/client/index.js",
    basePath: "/docs",
  });
  const script = `globalThis.__denextBasePath="/docs";`;
  assertStringIncludes(html, `<script>${script}</script>`);
  assertStringIncludes(html, `'sha256-${await sha256Base64(script)}'`);
  // Ahead of the entry module, which is deferred anyway.
  assert(html.indexOf(script) < html.indexOf(`src="/docs/_denext/client/index.js"`));
  // A base that would close the script is escaped.
  const odd = await spaShellHtml({
    spa: { entry: "./src/main.tsx" },
    scriptSrc: "/x.js",
    basePath: "/</script>",
  });
  assertFalse(odd.includes(`"/</script>"`), odd);
  // No base, no script.
  const plain = await spaShellHtml({ spa: { entry: "./src/main.tsx" }, scriptSrc: "/x.js" });
  assertFalse(plain.includes("__denextBasePath"));
});

Deno.test("spaDefines: import.meta.env.BASE_URL is the basePath with its slash", () => {
  assertEquals(spaDefines({ entry: "x" }, false)["import.meta.env.BASE_URL"], `"/"`);
  assertEquals(spaDefines({ entry: "x" }, true, "/docs")["import.meta.env.BASE_URL"], `"/docs/"`);
});

/** A SPA under `basePath: "/docs"`: a stylesheet, a lazy chunk, a `new URL` file, a public file. */
async function spaFixture(compat: boolean, extra = ""): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_spa_basepath_" });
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
    "denext.config.ts": `export default { mode: "spa", basePath: "/docs"${
      compat ? ", compatibilityMode: true" : ""
    }, spa: { entry: "./src/main.ts"${extra} } };\n`,
    "src/main.ts": `import "./app.css";\n` +
      `console.log(new URL("./data.bin", import.meta.url).href);\n` +
      `document.body.onclick = async () => console.log((await import("./lazy.ts")).msg);\n`,
    "src/app.css": `body { color: red }\n`,
    "src/data.bin": "DATA",
    "src/lazy.ts": `export const msg = ${JSON.stringify("lazy ".repeat(400))};\n`,
    "public/logo.txt": "LOGO",
  };
  for (const [rel, text] of Object.entries(files)) {
    await Deno.mkdir(dirname(join(dir, rel)), { recursive: true });
    await Deno.writeTextFile(join(dir, rel), text);
  }
  return dir;
}

/** The text of every `.js` file directly under `dir`. */
async function allJs(dir: string): Promise<string> {
  let all = "";
  for await (const e of Deno.readDir(dir)) {
    if (e.isFile && e.name.endsWith(".js")) all += await Deno.readTextFile(join(dir, e.name));
  }
  return all;
}

for (const compat of [false, true]) {
  const path = compat ? "esbuild" : "native";
  Deno.test(`SPA export under basePath (${path} path): URLs carry the base, files stay at the root`, async () => {
    const dir = await spaFixture(compat);
    try {
      await exportInChild(dir);
      const out = join(dir, "out");
      const html = await Deno.readTextFile(join(out, "index.html"));
      assertMatch(html, /src="\/docs\/_denext\/client\/index-[A-Z2-7]{8}\.js"/);
      assertMatch(html, /href="\/docs\/_denext\/client\/index-[A-Z2-7]{8}\.css"/);
      assertStringIncludes(html, `globalThis.__denextBasePath="/docs";`);
      // The files are where they are without a base (the host maps /docs onto out/).
      const { entry, style } = await spaExportFiles(out, "/docs");
      assert((await Deno.stat(join(out, ...entry.split("/")))).isFile, entry);
      assert((await Deno.stat(join(out, ...style!.split("/")))).isFile, style!);
      assertFalse(await Deno.stat(join(out, "docs")).then(() => true, () => false));
      assertEquals(await Deno.readTextFile(join(out, "logo.txt")), "LOGO");
      // The bundle's own URLs carry it too: the emitted file, and on esbuild the chunk imports.
      const js = await allJs(join(out, "_denext", "client"));
      assertMatch(js, /"\/docs\/_denext\/client\/assets\/data-[A-Z2-7]{8}\.bin"/);
      if (compat) assertStringIncludes(js, `"/docs/_denext/client/`);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("SPA export under basePath: a native target's export is served from the root", async () => {
  const dir = await spaFixture(false);
  try {
    await exportInChild(dir, { platform: "ios" });
    const html = await Deno.readTextFile(join(dir, "out", "index.html"));
    assertMatch(html, /src="\/_denext\/client\/index-[A-Z2-7]{8}\.js"/);
    assertFalse(html.includes("/docs"), html);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("SPA export under basePath with spa.assetsDir: /docs/assets/", async () => {
  const dir = await spaFixture(false, `, assetsDir: "assets"`);
  try {
    await exportInChild(dir);
    const html = await Deno.readTextFile(join(dir, "out", "index.html"));
    assertMatch(html, /src="\/docs\/assets\/index-[A-Z2-7]{8}\.js"/);
    const { entry } = await spaExportFiles(join(dir, "out"), "/docs");
    assertMatch(entry, /^assets\/index-[A-Z2-7]{8}\.js$/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("denext start under basePath: the app under /docs, a 404 outside it", async () => {
  const dir = await spaFixture(false);
  const controller = new AbortController();
  try {
    await buildInChild(dir);
    const { promise, resolve } = Promise.withResolvers<{ hostname: string; port: number }>();
    const server = await startSpaProdServer({
      projectDir: dir,
      port: 0,
      hostname: "127.0.0.1",
      signal: controller.signal,
      onListen: resolve,
    });
    const { hostname, port } = await promise;
    const origin = `http://${hostname}:${port}`;
    const get = (path: string, accept = "*/*") => fetch(origin + path, { headers: { accept } });
    try {
      for (const nav of ["/docs", "/docs/", "/docs/some/route"]) {
        const res = await get(nav, "text/html");
        assertEquals(res.status, 200, nav);
        assertStringIncludes(await res.text(), `src="/docs/_denext/client/index.js"`);
      }
      const entry = await get("/docs/_denext/client/index.js");
      assertEquals(entry.status, 200);
      await entry.body?.cancel();
      assertEquals(await (await get("/docs/logo.txt")).text(), "LOGO");
      for (const outside of ["/", "/logo.txt", "/some/route", "/_denext/client/nope.js"]) {
        const res = await get(outside, "text/html");
        assertEquals(res.status, 404, outside);
        await res.body?.cancel();
      }
    } finally {
      controller.abort();
      await server.finished;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const unbundled of [false, true]) {
  Deno.test(`denext dev under basePath (${unbundled ? "unbundled" : "bundled"} loop): served under /docs`, async () => {
    const dir = await spaFixture(true);
    const server = await startSpaDevOnDir(dir, { DENEXT_DEV_TYPECHECK: "0" }, { unbundled });
    try {
      const shell = await (await fetch(server.origin + "/docs/route", {
        headers: { accept: "text/html" },
      })).text();
      assertStringIncludes(shell, `globalThis.__denextBasePath="/docs";`);
      const src = [...shell.matchAll(/<script type="module" src="([^"]+)"/g)].at(-1)?.[1];
      assert(src, shell);
      if (!unbundled) assertEquals(src, "/docs/_denext/client/index.js");
      const entry = await fetch(server.origin + src);
      assertEquals(entry.status, 200, src);
      await entry.body?.cancel();
      const reload = await fetch(server.origin + "/_denext/dev-reload.js");
      assertEquals(reload.status, 200, "denext's dev endpoints keep their names");
      await reload.body?.cancel();
      assertEquals(await (await fetch(server.origin + "/docs/logo.txt")).text(), "LOGO");
      const outside = await fetch(server.origin + "/", { headers: { accept: "text/html" } });
      assertEquals(outside.status, 404);
      await outside.body?.cancel();
    } finally {
      await server.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
