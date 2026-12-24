// Audit tests for Cluster 5: Build Pipeline, Dev Watcher, Image-Ops, Image-Optimizer, @denext/avif.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { scanAppFeatures } from "../src/build/bundle.ts";
import { classifyHydrationRoutes, hydratedRoutesForManifest } from "../src/build/hydration.ts";
import { stripLiteralsAndComments } from "../src/build/server-only-scan.ts";
import { discoverCssFiles, primeCssGraph } from "../src/build/css.ts";
import { resetModuleGraphCache } from "../src/build/module-graph.ts";
import { precompressDir } from "../src/build/precompress.ts";
import { writeTransformedModules } from "../src/build/swc-ast.ts";
import { type PageRoute, type RouteManifest, scanRoutes } from "../src/router/manifest.ts";
import { watch } from "../src/build/dev-server/watch.ts";
import { createDevState } from "../src/build/dev-server/state.ts";
import type { ProjectPaths } from "../src/build/paths.ts";
import { fetchRemoteImage, probeImageDimensions } from "../src/server/image-optimizer.ts";
import {
  type CompositeGravity,
  image,
  type ResizeFit,
  type ResizeKernel,
  type ResizePosition,
} from "../src/server/image-ops.ts";
import { decode as decodeAvif, encode as encodeAvif } from "@denext/avif";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix });
  try {
    return await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function makePageRoute(routePath: string, filePath: string, layoutChain: string[] = []): PageRoute {
  return {
    kind: "page",
    pattern: [],
    routePath,
    filePath,
    layoutChain,
    templateChain: [],
    loading: null,
    error: null,
    notFound: null,
    forbidden: null,
    unauthorized: null,
  };
}

// ---------------------------------------------------------------------------
// 1. Single-pass concurrent build feature scan (scanAppFeatures)
// ---------------------------------------------------------------------------

Deno.test("cluster5: scanAppFeatures detects all 12 flags in one pass, skips comments & exports, supports subsets", async () => {
  await withTempDir("denext-c5-scan-", async (dir) => {
    const appDir = join(dir, "app");
    const subDir = join(appDir, "nested");
    const exportDir = join(dir, "custom-export");
    await Deno.mkdir(subDir, { recursive: true });
    await Deno.mkdir(join(exportDir, "_denext"), { recursive: true });
    await Deno.mkdir(join(dir, "out"), { recursive: true });
    await Deno.mkdir(join(dir, "dist"), { recursive: true });

    // Stale export & out/dist bundles naming everything must be ignored.
    const poison = `
      import "denext/live";
      defineLiveView({});
      NextIntlClientProvider;
      class X extends Component {}
      <Activity /><ViewTransition /><Chart client:visible />
      <html><body></body></html>
      <img placeholder="blur" />
      <form action={fn} />
      const href = "/blog/[slug]";
      useErrorBoundary();
      useLinkStatus();
      legacyBehavior;
      useSelectedLayoutSegments();
    `;
    await Deno.writeTextFile(join(exportDir, "bundle.js"), poison);
    await Deno.writeTextFile(join(dir, "out", "bundle.js"), poison);
    await Deno.writeTextFile(join(dir, "dist", "bundle.js"), poison);

    // Comments in real app code must not trip comment-stripped detectors.
    await Deno.writeTextFile(
      join(appDir, "comments.tsx"),
      `
        // extends Component, <html>, blurDataURL, action={x}, "/blog/[slug]", useErrorBoundary, useLinkStatus, legacyBehavior, useSelectedLayoutSegments
        /* <body> formAction={y} placeholder="blur" */
        export const Plain = () => <input placeholder="Search" />;
      `,
    );
    const none = await scanAppFeatures(dir);
    assertEquals(Object.values(none).every((v) => v === false), true);

    // Real usage spread across nested files and sibling extraFiles.
    await Deno.writeTextFile(
      join(subDir, "features.tsx"),
      `
        import { useChannel } from "denext/live";
        export const view = defineLiveView({});
        export const A = () => <Activity><ViewTransition><Chart client:visible /></ViewTransition></Activity>;
        export const Root = () => <html><body><form action={save} /></body></html>;
        export const Link = () => "/posts/[id]";
        export const S = () => [useLinkStatus(), useSelectedLayoutSegment()];
      `,
    );
    const sibling = join(dir, "..", `denext-c5-sibling-${crypto.randomUUID()}.tsx`);
    await Deno.writeTextFile(
      sibling,
      `
        import { Component } from "denext";
        import { NextIntlClientProvider } from "next-intl";
        import { useErrorBoundary } from "preact/hooks";
        export class C extends Component {}
        export const img = { blurDataURL: "data:image/png;base64,abc" };
        export const legacy = { legacyBehavior: true };
        export { NextIntlClientProvider, useErrorBoundary };
      `,
    );
    try {
      const all = await scanAppFeatures(dir, { extraFiles: [sibling] });
      assertEquals(all, {
        usesLive: true,
        usesLiveView: true,
        usesNextIntl: true,
        usesClassComponents: true,
        usesActivity: true,
        usesViewTransition: true,
        usesIsoIslands: true,
        rendersDocumentTags: true,
        usesImageBlur: true,
        usesFormActions: true,
        usesHrefParams: true,
        usesHookBoundaries: true,
        usesLinkStatus: true,
        usesLegacyLink: true,
        usesLayoutSegments: true,
      });

      // Subset flags: unrequested flags stay false and early-terminate on extraFiles alone.
      const sub = await scanAppFeatures(dir, {
        extraFiles: [sibling],
        flags: ["usesClassComponents", "usesImageBlur"],
      });
      assertEquals(sub.usesClassComponents, true);
      assertEquals(sub.usesImageBlur, true);
      assertEquals(sub.usesActivity, false);
      assertEquals(sub.usesLive, false);
    } finally {
      await Deno.remove(sibling).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Memoized batch hydration classification & manifest caching
// ---------------------------------------------------------------------------

Deno.test("cluster5: classifyHydrationRoutes memoizes per-file reads across routes and handles failures", async () => {
  const layout = "/virtual/app/layout.tsx";
  const shared = "/virtual/app/shared.tsx";
  const pageStaticA = "/virtual/app/a/page.tsx";
  const pageStaticB = "/virtual/app/b/page.tsx";
  const pageInteractive = "/virtual/app/c/page.tsx";
  const pageUnreadable = "/virtual/app/d/page.tsx";
  const pageBrokenCrawl = "/virtual/app/e/page.tsx";

  const files: Record<string, string> = {
    [layout]: `export default function Layout({ children }) { return <main>{children}</main>; }`,
    [shared]: `export function Card() { return <p>It's static: "useState(0)" // onClick={x}</p>; }`,
    [pageStaticA]: `export default function A() { return <Card />; }`,
    [pageStaticB]: `export default function B() { return <Card />; }`,
    [pageInteractive]:
      `import { useState } from "denext"; export default function C() { const [n] = useState(0); return <p>{n}</p>; }`,
  };

  const reads = new Map<string, number>();
  const readFile = (p: string): Promise<string> => {
    reads.set(p, (reads.get(p) ?? 0) + 1);
    if (!(p in files)) return Promise.reject(new Deno.errors.NotFound(p));
    return Promise.resolve(files[p]);
  };
  const crawl = (roots: string[]): Promise<string[]> => {
    if (roots.includes(pageBrokenCrawl)) return Promise.reject(new Error("crawl failed"));
    return Promise.resolve([...roots, shared]);
  };

  const rA = makePageRoute("/a", pageStaticA, [layout]);
  const rB = makePageRoute("/b", pageStaticB, [layout]);
  const rC = makePageRoute("/c", pageInteractive, [layout]);
  const rD = makePageRoute("/d", pageUnreadable, [layout]);
  const rE = makePageRoute("/e", pageBrokenCrawl, [layout]);

  const hydrated = await classifyHydrationRoutes([rA, rB, rC, rD, rE], { readFile, crawl });
  assertEquals(hydrated.has(rA), false);
  assertEquals(hydrated.has(rB), false);
  assertEquals(hydrated.has(rC), true);
  assertEquals(hydrated.has(rD), true, "unreadable file fails safe to hydrated");
  assertEquals(hydrated.has(rE), true, "failed crawl fails safe to hydrated");
  assertEquals(reads.get(layout), 1, "shared layout read exactly once across all routes");
  assertEquals(reads.get(shared), 1, "shared component read exactly once across all routes");
});

Deno.test("cluster5: hydratedRoutesForManifest caches classification per (manifest, flightRoutes)", async () => {
  const manifest: RouteManifest = {
    pages: [],
    api: [],
    rootLayout: null,
    rootNotFound: null,
    rootGlobalError: null,
  };
  const flightRoutes = new Set<string>();
  const p1 = hydratedRoutesForManifest(manifest, flightRoutes);
  const p2 = hydratedRoutesForManifest(manifest, flightRoutes);
  assertEquals(p1, p2, "second build stage reuses exact memoized promise");
  assertEquals((await p1).size, 0);
});

// ---------------------------------------------------------------------------
// 3. Span-sliced stripLiteralsAndComments correctness & speed
// ---------------------------------------------------------------------------

Deno.test("cluster5: stripLiteralsAndComments preserves exact offsets, newlines, JSX, templates, regexes", () => {
  const samples: Array<
    { name: string; src: string; jsx: boolean; expectContain: string[]; expectNotContain: string[] }
  > = [
    {
      name: "plain code without literals",
      src: "export const add = (a: number, b: number) => a + b;\n",
      jsx: false,
      expectContain: ["export const add", "a + b"],
      expectNotContain: [],
    },
    {
      name: "comments, strings, templates, regex, division",
      src: [
        `// useState(0) onClick={x}`,
        `/* multi\nline Deno.env.get("SECRET") */`,
        `const s = "useState\\"still string\\"";`,
        `const re = /useEffect\\/foo/[0];`,
        `const div = a / b / c;`,
        `const tpl = \`hello \${useState(1)} world\\\`still tpl\`;`,
      ].join("\n"),
      jsx: false,
      expectContain: ["const s =", "const div = a / b / c;", "${useState(1)}"],
      expectNotContain: ["Deno.env", "useEffect", "still string", "still tpl"],
    },
    {
      name: "JSX prose with apostrophes and nested tags",
      src: [
        `export function Doc() {`,
        `  return <section title="onClick={bad}">`,
        `    <p>It's a guide: useState(0) and node:fs</p>`,
        `    <button onClick={realHandler}>Click's here</button>`,
        `  </section>;`,
        `}`,
      ].join("\n"),
      jsx: true,
      expectContain: ["onClick={realHandler}", "<section title=", "</section>"],
      expectNotContain: ["onClick={bad}", "useState(0)", "node:fs", "Click's here"],
    },
    {
      name: "unterminated string and template",
      src: `const a = "unterminated useState(1)\\\nline2`,
      jsx: false,
      expectContain: ['const a = "'],
      expectNotContain: ["useState", "line2"],
    },
  ];

  for (const s of samples) {
    const out = stripLiteralsAndComments(s.src, { jsx: s.jsx });
    assertEquals(out.length, s.src.length, `${s.name}: output length must match input`);
    // Every newline position must match verbatim.
    for (let i = 0; i < s.src.length; i++) {
      assertEquals(out[i] === "\n", s.src[i] === "\n", `${s.name}: newline mismatch at ${i}`);
    }
    for (const token of s.expectContain) {
      assert(out.includes(token), `${s.name}: expected "${token}" in stripped output`);
    }
    for (const token of s.expectNotContain) {
      assert(!out.includes(token), `${s.name}: did not expect "${token}" in stripped output`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. CSS cache check skips stripCssShims / deno.json rewrites on cache hit
// ---------------------------------------------------------------------------

Deno.test("cluster5: discoverCssFiles skips deno.json strip/restore when CSS graph cache hits", async () => {
  await withTempDir("denext-c5-css-", async (dir) => {
    resetModuleGraphCache();
    const appDir = join(dir, "app");
    const shimDir = join(dir, ".denext", "css-shims");
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.mkdir(shimDir, { recursive: true });

    const cssFile = join(appDir, "styles.css");
    const pageFile = join(appDir, "page.tsx");
    const shimFile = join(shimDir, "css_0.js");
    const configPath = join(dir, "deno.json");
    await Deno.writeTextFile(cssFile, "body { color: red; }\n");
    await Deno.writeTextFile(shimFile, "export default {};\n");
    await Deno.writeTextFile(pageFile, 'import "./styles.css";\nexport default () => <div />;\n');
    const configText = JSON.stringify(
      {
        imports: {
          [`file://${cssFile}`]: `file://${shimFile}`,
        },
      },
      null,
      2,
    ) + "\n";
    await Deno.writeTextFile(configPath, configText);

    try {
      await primeCssGraph([pageFile], configPath);
      // Make deno.json read-only: any attempt by stripCssShims to rewrite it will fail.
      await Deno.chmod(configPath, 0o444);
      const found = await discoverCssFiles([pageFile], configPath);
      assertEquals(found.length, 1);
      assert(found[0].endsWith("styles.css"));
    } finally {
      await Deno.chmod(configPath, 0o644).catch(() => {});
      resetModuleGraphCache();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Parallel scanRoutes determinism, levels, slots, rootFiles
// ---------------------------------------------------------------------------

Deno.test("cluster5: scanRoutes parallel walk produces deterministic routes, levels, slots, and rootFiles", async () => {
  await withTempDir("denext-c5-manifest-", async (dir) => {
    const appDir = join(dir, "app");
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.writeTextFile(
      join(appDir, "layout.tsx"),
      "export default ({ children }) => children;\n",
    );
    await Deno.writeTextFile(join(appDir, "page.tsx"), "export default () => <main />;\n");
    await Deno.writeTextFile(join(appDir, "not-found.tsx"), "export default () => <p>404</p>;\n");
    await Deno.writeTextFile(
      join(appDir, "global-error.tsx"),
      "export default () => <p>err</p>;\n",
    );
    await Deno.writeTextFile(join(appDir, "robots.txt"), "User-agent: *\n");
    await Deno.writeTextFile(join(appDir, "favicon.ico"), "ico");
    await Deno.writeTextFile(join(appDir, "apple-icon.png"), "png");
    await Deno.writeTextFile(join(appDir, "icon.png"), "png");

    // 16 parallel subdirectories + parallel slot + route group + nested boundaries
    for (let i = 0; i < 16; i++) {
      const sub = join(appDir, `section-${String(i).padStart(2, "0")}`);
      await Deno.mkdir(sub, { recursive: true });
      await Deno.writeTextFile(join(sub, "page.tsx"), `export default () => <div>${i}</div>;\n`);
      if (i === 0) {
        await Deno.writeTextFile(join(sub, "loading.tsx"), "export default () => <p>...</p>;\n");
        await Deno.writeTextFile(join(sub, "error.tsx"), "export default () => <p>!</p>;\n");
        await Deno.writeTextFile(join(sub, "opengraph-image.png"), "og");
      }
    }
    const dash = join(appDir, "dashboard");
    await Deno.mkdir(join(dash, "@panel", "stats"), { recursive: true });
    await Deno.writeTextFile(
      join(dash, "layout.tsx"),
      "export default ({ children, panel }) => children;\n",
    );
    await Deno.writeTextFile(join(dash, "default.tsx"), "export default () => <p>def</p>;\n");
    await Deno.writeTextFile(join(dash, "page.tsx"), "export default () => <p>dash</p>;\n");
    await Deno.writeTextFile(
      join(dash, "@panel", "default.tsx"),
      "export default () => <p>pdef</p>;\n",
    );
    await Deno.writeTextFile(
      join(dash, "@panel", "stats", "page.tsx"),
      "export default () => <p>stats</p>;\n",
    );

    const m1 = await scanRoutes(appDir);
    const m2 = await scanRoutes(appDir);
    assertEquals(m1.pages.map((p) => p.routePath), m2.pages.map((p) => p.routePath));
    assertEquals(m1.rootNotFound, join(appDir, "not-found.tsx"));
    assertEquals(m1.rootGlobalError, join(appDir, "global-error.tsx"));
    assertEquals(m1.robots, join(appDir, "robots.txt"));
    assertEquals(m1.favicon, join(appDir, "favicon.ico"));
    assertEquals(m1.appleIcon, join(appDir, "apple-icon.png"));
    assertEquals(m1.icon, join(appDir, "icon.png"));
    assertEquals(
      m1.imageRoutes?.get("/section-00/opengraph-image"),
      join(appDir, "section-00", "opengraph-image.png"),
    );
    const sec0 = m1.pages.find((p) => p.routePath === "/section-00")!;
    assertEquals(sec0.loading, join(appDir, "section-00", "loading.tsx"));
    assertEquals(sec0.error, join(appDir, "section-00", "error.tsx"));
    assert(m1.pages.some((p) => p.routePath === "/dashboard/stats" && p.slotOnly === true));
  });
});

// ---------------------------------------------------------------------------
// 6. Bounded-concurrency precompressDir & writeTransformedModules
// ---------------------------------------------------------------------------

Deno.test("cluster5: precompressDir compresses nested assets in parallel", async () => {
  await withTempDir("denext-c5-precompress-", async (dir) => {
    const sub = join(dir, "chunks");
    await Deno.mkdir(sub, { recursive: true });
    const payload = "export const hello = 'world';\n".repeat(100);
    for (let i = 0; i < 24; i++) {
      await Deno.writeTextFile(join(i % 2 === 0 ? dir : sub, `chunk-${i}.js`), payload);
    }
    const count = await precompressDir(dir);
    assertEquals(count, 24);
    const gz = await Deno.stat(join(sub, "chunk-1.js.gz"));
    assert(gz.isFile && gz.size > 0 && gz.size < payload.length);
  });
});

Deno.test("cluster5: writeTransformedModules runs with bounded concurrency (<= 12) and skips failures", async () => {
  await withTempDir("denext-c5-swc-write-", async (dir) => {
    const srcDir = join(dir, "src");
    const outDir = join(dir, "out");
    await Deno.mkdir(srcDir, { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < 25; i++) {
      const p = join(srcDir, `m${i}.tsx`);
      await Deno.writeTextFile(p, `export const v = ${i};\n`);
      files.push(p);
    }
    files.push(join(srcDir, "missing.tsx"));

    let active = 0;
    let maxActive = 0;
    const map = await writeTransformedModules(files, outDir, async (src, url) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 10));
      active--;
      if (url.endsWith("m0.tsx")) return { code: src, changed: false };
      if (url.endsWith("m1.tsx")) throw new Error("boom");
      return { code: `${src}// transformed\n`, changed: true };
    });
    assertEquals(Object.keys(map).length, 23, "25 files minus 1 unchanged minus 1 throwing");
    assert(maxActive > 1 && maxActive <= 12, `expected 1 < maxActive <= 12, got ${maxActive}`);
  });
});

// ---------------------------------------------------------------------------
// 7. Dev watcher early-abort hang & debounce cleanup
// ---------------------------------------------------------------------------

Deno.test("cluster5: dev watcher returns immediately on pre-abort and clears pending debounce on abort", async () => {
  await withTempDir("denext-c5-watch-", async (dir) => {
    const appDir = join(dir, "app");
    const outDir = join(dir, ".denext");
    const publicDir = join(dir, "public");
    await Deno.mkdir(appDir, { recursive: true });
    await Deno.mkdir(outDir, { recursive: true });
    await Deno.mkdir(publicDir, { recursive: true });
    const configPath = join(dir, "deno.json");
    await Deno.writeTextFile(configPath, "{}\n");

    const paths = {
      projectDir: dir,
      appDir,
      outDir,
      publicDir,
      configPath,
      middlewarePath: null,
      instrumentationPath: null,
      instrumentationClientPath: null,
      config: {},
    } as unknown as ProjectPaths;

    // 1) Pre-aborted signal: must return cleanly after watchWorkspaceMembers without hanging.
    const ac1 = new AbortController();
    ac1.abort();
    await watch(createDevState({ paths, signal: ac1.signal }));

    // 2) Active watch: trigger an fs event to arm the 60ms debounce timer, then abort immediately.
    // Deno's built-in timer/resource sanitizer verifies `clearTimeout(debounce)` and `watcher.close()`.
    const ac2 = new AbortController();
    const st2 = createDevState({ paths, signal: ac2.signal });
    const running = watch(st2);
    await new Promise((r) => setTimeout(r, 20));
    await Deno.writeTextFile(join(appDir, "page.tsx"), "export default () => <p>hi</p>;\n");
    await new Promise((r) => setTimeout(r, 15));
    ac2.abort();
    await running;
    await Promise.all([...st2.background]);
    // Give background `watchProjectStructure` consume loops one event-loop turn to exit after close.
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ---------------------------------------------------------------------------
// 8. image-optimizer: JPEG FF 01 desync bomb, SOS stop, multi-SOF max, body cancel
// ---------------------------------------------------------------------------

Deno.test("cluster5: probeImageDimensions handles JPEG FF 01 (TEM), FF 00, SOS stop, and multi-SOF max", () => {
  // Craft a JPEG with FF 01 (TEM, 2-byte standalone) right before a real 20000x20000 SOF0 bomb.
  // An old parser treating FF 01 as having a 2-byte length reads 0xFF 0xC0 as length and skips past SOF0.
  const temBomb = new Uint8Array([
    0xff,
    0xd8, // SOI
    0xff,
    0x01, // TEM (standalone 2-byte marker)
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08, // SOF0, len=17
    0x4e,
    0x20, // height = 20000
    0x4e,
    0x20, // width = 20000
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x08, // SOS
  ]);
  assertEquals(probeImageDimensions(temBomb), { width: 20000, height: 20000 });

  // Byte-stuffed FF 00 followed by a valid SOF0
  const stuffed = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x64, // height = 100
    0x00,
    0xc8, // width = 200
    0x01,
    0x01,
    0x11,
    0x00,
  ]);
  assertEquals(probeImageDimensions(stuffed), { width: 200, height: 100 });

  // Small decoy SOF0 (10x10) followed by huge SOF2 (15000x12000) before SOS → max wins
  const multiSof = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x0a,
    0x00,
    0x0a,
    0x01,
    0x01,
    0x11,
    0x00, // 10x10
    0xff,
    0xc2,
    0x00,
    0x0b,
    0x08,
    0x2e,
    0xe0,
    0x3a,
    0x98,
    0x01,
    0x01,
    0x11,
    0x00, // 15000x12000
    0xff,
    0xda,
    0x00,
    0x08, // SOS
  ]);
  assertEquals(probeImageDimensions(multiSof), { width: 15000, height: 12000 });

  // Valid SOF0 (320x240), then SOS, then fake FF C0 inside entropy-coded data → stops at SOS
  const afterSos = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0xf0,
    0x01,
    0x40,
    0x01,
    0x01,
    0x11,
    0x00, // 320x240
    0xff,
    0xda,
    0x00,
    0x02, // SOS
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0xff,
    0xff,
    0xff,
    0xff,
    0x01,
    0x01,
    0x11,
    0x00, // scan data
  ]);
  assertEquals(probeImageDimensions(afterSos), { width: 320, height: 240 });
});

Deno.test("cluster5: fetchRemoteImage cancels response body on !res.ok and oversized content-length", async () => {
  let cancelledNotOk = false;
  const notOkStream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelledNotOk = true;
    },
  });
  const res1 = await fetchRemoteImage(
    new URL("https://cdn.example.com/missing.png"),
    { allowedHosts: ["cdn.example.com"] },
    () => Promise.resolve(new Response(notOkStream, { status: 404 })),
  );
  assertEquals(res1, null);
  assertEquals(cancelledNotOk, true, "body must be cancelled on !res.ok");

  let cancelledOversize = false;
  const oversizeStream = new ReadableStream<Uint8Array>({
    cancel() {
      cancelledOversize = true;
    },
  });
  const res2 = await fetchRemoteImage(
    new URL("https://cdn.example.com/huge.png"),
    { allowedHosts: ["cdn.example.com"] },
    () =>
      Promise.resolve(
        new Response(oversizeStream, {
          status: 200,
          headers: { "content-length": String(100 * 1024 * 1024) },
        }),
      ),
  );
  assertEquals(res2, null);
  assertEquals(cancelledOversize, true, "body must be cancelled when content-length exceeds max");
});

// ---------------------------------------------------------------------------
// 9. image-ops: prototype-key safety, nested maxPixels, blur underflow/DoS, optimized ops
// ---------------------------------------------------------------------------

Deno.test("cluster5: image-ops rejects prototype keys in fit, position, kernel, and gravity", async () => {
  const base = { create: { width: 8, height: 8, background: { r: 100, g: 120, b: 140 } } };
  const overlay = { create: { width: 2, height: 2, background: { r: 255, g: 0, b: 0 } } };

  for (const key of ["toString", "constructor", "valueOf"]) {
    await assertRejects(
      () => image(base).resize(4, 4, { fit: key as unknown as ResizeFit }).toBuffer(),
      RangeError,
      "unsupported resize fit",
    );
    await assertRejects(
      () =>
        image(base).resize(4, 4, { fit: "contain", position: key as unknown as ResizePosition })
          .toBuffer(),
      RangeError,
      "unsupported resize position",
    );
    await assertRejects(
      () =>
        image(base).resize(4, 4, { fit: "fill", kernel: key as unknown as ResizeKernel })
          .toBuffer(),
      RangeError,
      "unsupported resize kernel",
    );
    await assertRejects(
      () =>
        image(base).composite([{ input: overlay, gravity: key as unknown as CompositeGravity }])
          .toBuffer(),
      RangeError,
      "unsupported composite gravity",
    );
  }
});

Deno.test("cluster5: image-ops enforces parent maxInputPixels on nested ImagePipeline composite layers", async () => {
  const parentBase = { create: { width: 10, height: 10, background: { r: 0, g: 0, b: 0 } } };
  const hugeNested = image({
    create: { width: 20, height: 20, background: { r: 255, g: 0, b: 0 } },
  });
  await assertRejects(
    () =>
      image(parentBase, { maxInputPixels: 100 })
        .composite([{ input: hugeNested }])
        .toBuffer(),
    RangeError,
    "exceeds maxInputPixels",
  );
});

Deno.test("cluster5: image-ops blur handles tiny sigma underflow cleanly and caps DoS work", async () => {
  const tiny = await image({
    create: { width: 4, height: 4, background: { r: 42, g: 84, b: 126, alpha: 1 } },
  }).blur(1e-200).stats();
  assertEquals(tiny.channels[0].mean, 42);
  assertEquals(tiny.channels[1].mean, 84);
  assertEquals(tiny.channels[2].mean, 126);
  assertEquals(tiny.isOpaque, true);

  // 2000 x 2000 x radius(100) = 400_000_000 > MAX_BLUR_WORK (250_000_000)
  await assertRejects(
    () =>
      image({
        create: { width: 2000, height: 2000, background: { r: 0, g: 0, b: 0 } },
      }).blur(100).toBuffer(),
    RangeError,
    "blur work",
  );
});

Deno.test("cluster5: image-ops cover downscale pre-crop & alpha/opaque blur produce exact results", async () => {
  // 40x20 image: left 20px red, right 20px blue -> cover 10x10 left/right
  const { PhotonImage } = await import("@denext/photon");
  const px = new Uint8Array(40 * 20 * 4);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 40; x++) {
      const i = (y * 40 + x) * 4;
      if (x < 20) px[i] = 255;
      else px[i + 2] = 255;
      px[i + 3] = 255;
    }
  }
  const srcImg = new PhotonImage(px, 40, 20);
  const png = srcImg.get_bytes();
  srcImg.free();

  const leftStats = await image(png)
    .resize(10, 10, { fit: "cover", position: "left", kernel: "nearest" })
    .stats();
  assertEquals(leftStats.channels[0].min, 255);
  assertEquals(leftStats.channels[2].max, 0);

  const rightStats = await image(png)
    .resize(10, 10, { fit: "cover", position: "right", kernel: "nearest" })
    .stats();
  assertEquals(rightStats.channels[2].min, 255);
  assertEquals(rightStats.channels[0].max, 0);

  // Alpha blur on wider image (exercises both border and unclamped interior loops)
  const alphaBlur = await image({
    create: { width: 20, height: 20, background: { r: 100, g: 150, b: 200, alpha: 0.5 } },
  }).blur(1.5).stats();
  assertEquals(Math.round(alphaBlur.channels[0].mean), 100);
  assertEquals(Math.round(alphaBlur.channels[1].mean), 150);
  assertEquals(Math.round(alphaBlur.channels[2].mean), 200);
  assertEquals(alphaBlur.isOpaque, false);

  // Opaque blur on wider image (exercises opaque fast path with unclamped interior loops)
  const opaqueBlur = await image({
    create: { width: 20, height: 20, background: { r: 60, g: 120, b: 180, alpha: 1 } },
  }).blur(1.5).stats();
  assertEquals(Math.round(opaqueBlur.channels[0].mean), 60);
  assertEquals(Math.round(opaqueBlur.channels[1].mean), 120);
  assertEquals(Math.round(opaqueBlur.channels[2].mean), 180);
  assertEquals(opaqueBlur.isOpaque, true);
});

// ---------------------------------------------------------------------------
// 10. @denext/avif instance reuse, concurrent serialization, error recovery
// ---------------------------------------------------------------------------

Deno.test("cluster5: @denext/avif reuses cached instance across concurrent encode/decode and recovers from errors", async () => {
  const colors: Array<[number, number, number]> = [
    [220, 40, 40],
    [40, 220, 40],
    [40, 40, 220],
    [220, 220, 40],
    [40, 220, 220],
    [220, 40, 220],
  ];
  const frames = colors.map(([r, g, b]) => {
    const data = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
    return { data, width: 16, height: 16 };
  });

  // Transient WASM load failure is evicted so subsequent encode calls recover cleanly.
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error("transient wasm fetch"));
  try {
    await assertRejects(() => encodeAvif(frames[0]), Error, "transient wasm fetch");
  } finally {
    globalThis.fetch = origFetch;
  }

  // Concurrent encode calls must serialize cleanly without stomping Emscripten state.
  const encoded = await Promise.all(frames.map((f) => encodeAvif(f, { quality: 80 })));
  assertEquals(encoded.length, colors.length);
  for (const buf of encoded) assert(buf.byteLength > 0);

  // Invalid encode input throws cleanly and does not poison the cached encoder slot.
  await assertRejects(
    () => encodeAvif({ data: new Uint8Array(0), width: 0, height: 0 }),
    Error,
    "encoding failed",
  );

  // Subsequent encode with Uint8Array input recovers cleanly.
  const recovered = await encodeAvif({
    data: new Uint8Array(frames[0].data.buffer),
    width: 16,
    height: 16,
  });
  assert(recovered.byteLength > 0);
  const recoveredDec = await decodeAvif(new Uint8Array(recovered));
  assertEquals([recoveredDec.width, recoveredDec.height], [16, 16]);

  // Corrupt decode throws cleanly and does not poison the cached decoder slot.
  await assertRejects(
    () => decodeAvif(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    Error,
    "decoding failed",
  );

  // Concurrent decode calls recover and produce exact dimensions & dominant channels.
  const decoded = await Promise.all(encoded.map((buf) => decodeAvif(buf)));
  for (let i = 0; i < decoded.length; i++) {
    assertEquals(decoded[i].width, 16);
    assertEquals(decoded[i].height, 16);
    const [er, eg, eb] = colors[i];
    assert(Math.abs(decoded[i].data[0] - er) < 25, `frame ${i} R mismatch`);
    assert(Math.abs(decoded[i].data[1] - eg) < 25, `frame ${i} G mismatch`);
    assert(Math.abs(decoded[i].data[2] - eb) < 25, `frame ${i} B mismatch`);
  }
});
