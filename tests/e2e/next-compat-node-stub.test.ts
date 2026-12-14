// e2e: a next-compat **browser** bundle stubs Node built-ins (fs/path/…) that appear
// in npm libraries' Node-only code paths, so browser-capable libs like
// @techstark/opencv-js and scribe.js-ocr (which `require("fs")`) bundle without
// esbuild's "Could not resolve" error. The SSR (deno) bundle keeps the real
// built-ins. Excluded from CI (tests/e2e/ is ignored) — it runs esbuild.
//
// Run manually:  deno test -A --unstable-kv tests/e2e/next-compat-node-stub.test.ts

import { assert, assertRejects, assertStringIncludes } from "@std/assert";
import { buildNextCompatPages, renderNextCompatPage } from "../../src/build/next-compat-build.ts";

const LIB = `const path = require("node:path");
const { readFileSync } = require("fs");
module.exports = { marker: typeof readFileSync + ":" + typeof path };
`;

const PAGE = `import { createElement as h } from "react";
import lib from "fake-browser-lib";
export default function Page() {
  return h("p", null, "ok");
}
export const __marker = lib.marker;
`;

Deno.test("next-compat: browser bundle stubs Node built-ins in node_modules but rejects them in app code", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_nodestub_" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ nodeModulesDir: "auto", imports: {} }),
    );
    await Deno.mkdir(`${dir}/node_modules/fake-browser-lib`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/node_modules/fake-browser-lib/package.json`,
      JSON.stringify({ name: "fake-browser-lib", main: "index.js" }),
    );
    await Deno.writeTextFile(`${dir}/node_modules/fake-browser-lib/index.js`, LIB);
    await Deno.writeTextFile(`${dir}/page.tsx`, PAGE);

    // Must not throw — npm libraries' Node-only branches stub cleanly.
    const [page] = await buildNextCompatPages({
      projectDir: dir,
      configPath: `${dir}/deno.json`,
      outDir: `${dir}/.denext`,
      pages: [{ routePath: "/", filePath: `${dir}/page.tsx` }],
    });

    const client = await Deno.readTextFile(page.clientBundle);
    assert(client.length > 0, "client bundle built");
    assert(!/require\(["']fs["']\)/.test(client), "no live require('fs') in the browser bundle");

    // SSR (deno platform) keeps the real built-ins and still renders.
    const html = await renderNextCompatPage(page, {}, "/c.js");
    assertStringIncludes(html, "<p>ok</p>");

    // App code importing `node:fs` directly into a client bundle must fail the build.
    await Deno.writeTextFile(
      `${dir}/bad.tsx`,
      `import fs from "node:fs";\nexport default function Bad() { return String(typeof fs); }\n`,
    );
    await assertRejects(
      () =>
        buildNextCompatPages({
          projectDir: dir,
          configPath: `${dir}/deno.json`,
          outDir: `${dir}/.denext`,
          pages: [{ routePath: "/bad", filePath: `${dir}/bad.tsx` }],
        }),
      Error,
      "CLIENT bundle",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
