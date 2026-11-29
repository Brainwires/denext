// SPA mode: `new URL("./x.wasm", import.meta.url)` names a file shipped beside the module (Vite's
// asset-URL form). Neither bundler emits it nor rewrites the URL, so the browser resolved the path
// against the chunk's URL and fetched nothing. The build now copies the file into the client
// directory under a content-hashed name and rewrites the literal to its URL — on the native
// (`deno bundle`) and the esbuild path, in an export and in dev (bundled and unbundled loops).

import { assert, assertEquals, assertFalse, assertMatch, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  emitHashedAsset,
  metafileChunks,
  rewriteAssetUrls,
  rewriteChunkAssetUrls,
} from "../src/build/spa/asset-urls.ts";
import { isContentHashed } from "../src/server/serve-utils.ts";
import * as esbuild from "../src/build/esbuild/mod.ts";
import { createUnbundledState, norm } from "../src/build/dev-unbundled/state.ts";
import { transform } from "../src/build/dev-unbundled/transform.ts";
import { handle } from "../src/build/dev-unbundled/handler.ts";
import { startSpaDevOnDir } from "./e2e/harness.ts";
import { exportInChild } from "./helpers/bounded-build.ts";

const abs = (rel: string) => new URL(`../${rel}`, import.meta.url).href;

/** Write `files` (relative path → text) under a fresh temp dir. */
async function tree(files: Record<string, string>): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "denext_asset_urls_" });
  for (const [rel, text] of Object.entries(files)) {
    await Deno.mkdir(dirname(join(dir, rel)), { recursive: true });
    await Deno.writeTextFile(join(dir, rel), text);
  }
  return dir;
}

/** An `emit` that records each file and names it `/x/<basename>`. */
function recorder(): { emit: (f: string) => Promise<string>; files: string[] } {
  const files: string[] = [];
  return {
    files,
    emit: (f) => {
      files.push(f);
      return Promise.resolve(`/x/${f.slice(f.lastIndexOf("/") + 1)}`);
    },
  };
}

Deno.test("rewriteAssetUrls: a relative literal beside a module becomes the emitted URL", async () => {
  const dir = await tree({
    "src/a.ts": "",
    "src/codec.wasm": "WASM",
    "src/img/logo.svg": "<svg/>",
  });
  try {
    const { emit, files } = recorder();
    const code = [
      `const a = new URL("./codec.wasm", import.meta.url);`,
      `const b = new URL('./codec.wasm', import.meta.url).href;`,
      "const c = new URL(`./img/logo.svg?v=1#top`, import.meta.url);",
      `const d=new URL("./codec.wasm",import.meta.url);`, // minified
    ].join("\n");
    const out = await rewriteAssetUrls(code, [join(dir, "src/a.ts")], emit);
    assertEquals(files.length, 2, "each file is emitted once");
    assertStringIncludes(out.code, `new URL("/x/codec.wasm", import.meta.url)`);
    assertStringIncludes(out.code, `new URL("/x/codec.wasm", import.meta.url).href`);
    assertStringIncludes(out.code, `new URL("/x/logo.svg?v=1#top", import.meta.url)`);
    assertStringIncludes(out.code, `d=new URL("/x/codec.wasm",import.meta.url)`);
    assertEquals(out.emitted.size, 2);
    assertEquals(out.ambiguous, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rewriteAssetUrls: missing files, modules, absolute and non-meta URLs stay as written", async () => {
  const dir = await tree({ "src/a.ts": "", "src/worker.ts": "", "src/x.bin": "1" });
  try {
    const { emit, files } = recorder();
    const code = [
      `new URL("./missing.wasm", import.meta.url);`,
      `new URL("./worker.ts", import.meta.url);`, // a module: bundled or a worker's, never copied
      `new URL("/x.bin", import.meta.url);`,
      `new URL("./x.bin", location.href);`,
      `new URL("./x.${"${n}"}.bin", import.meta.url);`,
    ].join("\n");
    const out = await rewriteAssetUrls(code, [join(dir, "src/a.ts")], emit);
    assertEquals(out.code, code);
    assertEquals(files, []);
    // No module to resolve against: nothing to do.
    assertEquals(
      (await rewriteAssetUrls(`new URL("./x.bin", import.meta.url)`, [], emit)).code,
      `new URL("./x.bin", import.meta.url)`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("rewriteAssetUrls: a literal naming files beside two modules is ambiguous and left alone", async () => {
  const dir = await tree({ "a/m.ts": "", "a/data.bin": "A", "b/m.ts": "", "b/data.bin": "B" });
  try {
    const { emit, files } = recorder();
    const code = `new URL("./data.bin", import.meta.url)`;
    const out = await rewriteAssetUrls(code, [join(dir, "a/m.ts"), join(dir, "b/m.ts")], emit);
    assertEquals(out.code, code);
    assertEquals(out.ambiguous, ["./data.bin"]);
    assertEquals(files, []);
    // The same file reached through two of the chunk's modules is one file, not two.
    const one = await rewriteAssetUrls(code, [join(dir, "a/m.ts"), join(dir, "a/other.ts")], emit);
    assertStringIncludes(one.code, `"/x/data.bin"`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("emitHashedAsset: a content-hashed name under assets/, or flat beside the chunks", async () => {
  const dir = await tree({ "src/my codec.wasm": "WASM BYTES" });
  try {
    const client = join(dir, "client");
    const url = await emitHashedAsset(join(dir, "src/my codec.wasm"), {
      clientDir: client,
      publicPrefix: "/_denext/client/",
    });
    assertMatch(url, /^\/_denext\/client\/assets\/my_codec-[A-Z2-7]{8}\.wasm$/);
    const rel = url.slice("/_denext/client/".length);
    assert(isContentHashed(rel), `${rel} is served immutable`);
    assertEquals(await Deno.readTextFile(join(client, rel)), "WASM BYTES");
    const flat = await emitHashedAsset(join(dir, "src/my codec.wasm"), {
      clientDir: client,
      publicPrefix: "/assets/",
      flat: true,
    });
    assertEquals(flat, `/assets/${rel.slice("assets/".length)}`);
    // Other bytes, another name.
    await Deno.writeTextFile(join(dir, "src/my codec.wasm"), "OTHER");
    assert(
      (await emitHashedAsset(join(dir, "src/my codec.wasm"), {
        clientDir: client,
        publicPrefix: "/_denext/client/",
      })) !== url,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("metafileChunks + rewriteChunkAssetUrls: each chunk resolves against its own inputs", async () => {
  const dir = await tree({
    "src/a.ts": "",
    "src/a.png": "PNG",
    "out/index.js": `export const u = new URL("./a.png", import.meta.url);`,
    "out/chunk-AAAAAAAA.js": `export const v = new URL("./a.png", import.meta.url);`,
  });
  try {
    const chunks = metafileChunks({
      outputs: {
        "out/index.js": { inputs: { "src/a.ts": {}, "denext-virtual:x": {} } },
        "out/chunk-AAAAAAAA.js": { inputs: { "denext-virtual:y": {} } },
        "out/index.css": { inputs: {} },
      },
    }, dir);
    assertEquals([...chunks.keys()].sort(), [
      join(dir, "out/chunk-AAAAAAAA.js"),
      join(dir, "out/index.js"),
    ]);
    assertEquals(chunks.get(join(dir, "out/index.js")), [join(dir, "src/a.ts")]);
    const copied = await rewriteChunkAssetUrls(chunks, {
      clientDir: join(dir, "out"),
      publicPrefix: "/_denext/client/",
    });
    assertEquals(copied, 1);
    assertMatch(
      await Deno.readTextFile(join(dir, "out/index.js")),
      /new URL\("\/_denext\/client\/assets\/a-[A-Z2-7]{8}\.png", import\.meta\.url\)/,
    );
    // A chunk none of whose inputs has the file keeps its literal.
    assertStringIncludes(await Deno.readTextFile(join(dir, "out/chunk-AAAAAAAA.js")), `"./a.png"`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A SPA whose entry and a lazily imported module both name files with `new URL`. */
async function spaFixture(compat: boolean, spaExtra = ""): Promise<string> {
  return await tree({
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
    }, spa: { entry: "./src/main.ts"${spaExtra} } };\n`,
    "src/main.ts": `export const codec = new URL("./codec.wasm", import.meta.url).href;\n` +
      `console.log(codec);\n` +
      `document.body.onclick = async () => console.log((await import("./lazy/lazy.ts")).font);\n`,
    "src/codec.wasm": "\0asm-codec",
    "src/lazy/lazy.ts": `export const font = new URL("../fonts/brand.woff2", import.meta.url);\n` +
      `export const pad = ${JSON.stringify("lazy ".repeat(400))};\n`,
    "src/fonts/brand.woff2": "WOFF2",
  });
}

/** Every file under `dir`, relative, `/`-separated. */
async function filesUnder(dir: string, sub = ""): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(join(dir, sub))) {
    const rel = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory) out.push(...await filesUnder(dir, rel));
    else out.push(rel);
  }
  return out;
}

/** The text of every `.js` file under `dir`, joined. */
async function allJs(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const rel of await filesUnder(dir)) {
    if (rel.endsWith(".js")) parts.push(await Deno.readTextFile(join(dir, rel)));
  }
  return parts.join("\n");
}

for (const compat of [false, true]) {
  const path = compat ? "esbuild" : "native";
  Deno.test(`SPA export (${path} path): new URL(…, import.meta.url) files are emitted hashed and the URLs rewritten`, async () => {
    const dir = await spaFixture(compat);
    try {
      await exportInChild(dir);
      const client = join(dir, "out", "_denext", "client");
      const files = await filesUnder(client);
      const wasm = files.find((f) => /^assets\/codec-[A-Z2-7]{8}\.wasm$/.test(f));
      const font = files.find((f) => /^assets\/brand-[A-Z2-7]{8}\.woff2$/.test(f));
      assert(wasm, `the wasm is emitted: ${files.join(", ")}`);
      assert(font, `the lazy module's font is emitted: ${files.join(", ")}`);
      assertEquals(await Deno.readTextFile(join(client, wasm)), "\0asm-codec");
      const js = await allJs(client);
      assertStringIncludes(js, `"/_denext/client/${wasm}"`);
      assertStringIncludes(js, `"/_denext/client/${font}"`);
      assertFalse(js.includes(`"./codec.wasm"`), "no literal is left to resolve against a chunk");
      assertFalse(js.includes(`"../fonts/brand.woff2"`));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("SPA export: under spa.assetsDir the files sit beside the chunks", async () => {
  const dir = await spaFixture(false, `, assetsDir: "assets"`);
  try {
    await exportInChild(dir);
    const files = await filesUnder(join(dir, "out", "assets"));
    const wasm = files.find((f) => /^codec-[A-Z2-7]{8}\.wasm$/.test(f));
    assert(wasm, files.join(", "));
    assertStringIncludes(await allJs(join(dir, "out", "assets")), `"/assets/${wasm}"`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("SPA dev (bundled loop): the generation serves the emitted file at the rewritten URL", async () => {
  const dir = await spaFixture(true);
  const server = await startSpaDevOnDir(dir, { DENEXT_DEV_TYPECHECK: "0" }, { unbundled: false });
  try {
    await (await fetch(server.origin + "/", { headers: { accept: "text/html" } })).body?.cancel();
    // The app module may land in a split chunk, so follow the entry's chunk imports.
    const seen = new Set<string>();
    const queue = ["/_denext/client/index.js"];
    let url: string | undefined;
    while (queue.length > 0 && !url && seen.size < 50) {
      const path = queue.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const code = await (await fetch(server.origin + path)).text();
      url = /"(\/_denext\/client\/assets\/codec-[A-Z2-7]{8}\.wasm)"/.exec(code)?.[1];
      for (const m of code.matchAll(/["'](\/_denext\/client\/[^"']+\.js)["']/g)) queue.push(m[1]);
    }
    assert(url, [...seen].join(", "));
    const res = await fetch(server.origin + url);
    assertEquals(res.status, 200);
    assertEquals(await res.text(), "\0asm-codec");
  } finally {
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("unbundled dev: a module's new URL file is served under /_denext/@asset, nothing else is", async () => {
  const dir = await tree({
    "deno.json": "{}",
    "src/m.ts": `export const u = new URL("./data.bin", import.meta.url).href;\n`,
    "src/data.bin": "BYTES",
    "src/secret.bin": "NO",
  });
  try {
    const st = createUnbundledState({
      projectDir: dir,
      appDir: join(dir, "src"),
      configPath: join(dir, "deno.json"),
      outDir: join(dir, "out"),
    });
    const code = (await transform(st, norm(join(dir, "src/m.ts")))).code;
    const url = /"(\/_denext\/@asset[^"]+)"/.exec(code)?.[1];
    assert(url, code);
    assert(url.endsWith("/src/data.bin"), url);
    const manifest = { pages: [] } as never;
    const served = await handle(st, new URL(url, "http://localhost"), manifest);
    assertEquals(served?.status, 200);
    assertEquals(await served?.text(), "BYTES");
    // A file no module named is refused, though it sits right beside the one that was.
    const other = await handle(
      st,
      new URL(url.replace("data.bin", "secret.bin"), "http://localhost"),
      manifest,
    );
    assertEquals(other?.status, 403);
    await other?.body?.cancel();
  } finally {
    await esbuild.stop();
    await Deno.remove(dir, { recursive: true });
  }
});
