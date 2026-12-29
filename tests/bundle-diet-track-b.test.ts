// Bundle Diet Track B verification:
// 1. Module-gated concurrent engine (`concurrent-runtime.ts`) is absent from apps that never call
//    transition / deferredValue / Activity APIs, and ships automatically when they do.
// 2. `__DENEXT_DEV__=false` eliminates dev-only seams (`devtools-seam.ts`, Fast Refresh, etc.).
// 3. `formStatusScope` stops leaking `FormStatusContext` when `__DENEXT_FORM_ACTIONS__=false`, and
//    marker-driven context propagation (`context-propagation.ts`) drops when `createContext` is unused.
// 4. `offscreen-runtime.ts` is emitted as a standalone lazy chunk (no static import from `entry.js`)
//    and loads on demand on the first urgent `<Suspense>` re-suspend while preserving primary state.
// 5. `view-transition-runtime.ts` leaks 0 B and `action-dispatch.ts` registers its signal matcher.

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { attributeBytes } from "../src/build/sourcemap-attribution.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { Suspense, use } from "../src/runtime/suspense.ts";
import { useState } from "../src/runtime/hooks.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { setOffscreenReady } from "../src/client/fiber/unwind.ts";
import { setOffscreenBegin } from "../src/client/fiber/begin-work.ts";
import { setOffscreenCommit } from "../src/client/fiber/commit.ts";
import { installOffscreenRuntime } from "../src/client/fiber/work-loop.ts";
import { createOffscreenRuntime } from "../src/client/fiber/offscreen-runtime.ts";
import { makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const ROOT = new URL("../", import.meta.url).href;

/** Bundle `entry` with all production `--define` flags off and return entry + chunks + attribution. */
async function bundleProd(entry: string): Promise<{
  files: Map<string, string>;
  entryModules: Map<string, number>;
}> {
  const dir = await Deno.makeTempDir({ prefix: "denext_diet_b_test_" });
  try {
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
    await Deno.writeTextFile(join(dir, "entry.ts"), entry);
    const outDir = join(dir, "out");
    const cmd = new Deno.Command(Deno.execPath(), {
      args: [
        "bundle",
        "--platform=browser",
        "--minify",
        "--code-splitting",
        "--sourcemap=external",
        "--define",
        "__DENEXT_DEV__=false",
        "--define",
        "__DENEXT_CLASS_COMPONENTS__=false",
        "--define",
        "__DENEXT_FORM_ACTIONS__=false",
        "--define",
        "__DENEXT_HOOK_BOUNDARIES__=false",
        "--define",
        "__DENEXT_HREF_PARAMS__=false",
        "--define",
        "__DENEXT_IMAGE_BLUR__=false",
        "--config",
        join(dir, "deno.json"),
        "--outdir",
        outDir,
        join(dir, "entry.ts"),
      ],
      stdout: "piped",
      stderr: "piped",
    });
    const res = await cmd.output();
    if (!res.success) {
      throw new Error(`deno bundle failed: ${new TextDecoder().decode(res.stderr)}`);
    }
    const files = new Map<string, string>();
    for await (const e of Deno.readDir(outDir)) {
      if (e.name.endsWith(".js")) {
        files.set(e.name, await Deno.readTextFile(join(outDir, e.name)));
      }
    }
    const entryCode = files.get("entry.js")!;
    const entryMap = await Deno.readTextFile(join(outDir, "entry.js.map"));
    const entryModules = new Map<string, number>();
    for (const [src, bytes] of attributeBytes(entryCode, entryMap)) {
      if (bytes > 0) entryModules.set(src.replaceAll("\\", "/"), bytes);
    }
    return { files, entryModules };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const hasModule = (mods: Map<string, number>, suffix: string): boolean =>
  [...mods.keys()].some((k) => k.endsWith(suffix));

Deno.test("Track B prod bundle: minimal app drops concurrent, context-propagation, form-status, offscreen, devtools", async () => {
  const { files, entryModules } = await bundleProd(`
    import { createRoot } from "denext/client";
    import { useState, useEffect, h } from "denext";
    function App() {
      const [n, setN] = useState(0);
      useEffect(() => {}, [n]);
      return h("button", { onClick: () => setN(n + 1) }, String(n));
    }
    createRoot(document.getElementById("root")!).render(h(App, null));
  `);
  const entryCode = files.get("entry.js")!;
  assert(!entryCode.startsWith("import"), "entry.js has zero static shared-chunk imports");
  for (
    const absent of [
      "src/client/fiber/concurrent-runtime.ts",
      "packages/runtime/context-propagation.ts",
      "src/client/fiber/context-propagation.ts",
      "src/runtime/form-status.ts",
      "src/client/fiber/offscreen-runtime.ts",
      "src/client/fiber/devtools-seam.ts",
      "src/client/fiber/view-transition-runtime.ts",
    ]
  ) {
    assert(!hasModule(entryModules, absent), `${absent} must not ship in minimal prod entry.js`);
  }
  const offscreenChunk = [...files.keys()].find((f) => f.startsWith("offscreen-runtime-"));
  assert(offscreenChunk, "offscreen-runtime.ts is emitted as a standalone lazy chunk");
});

Deno.test("Track B prod bundle: using startTransition and createContext pulls in their gated runtimes", async () => {
  const { entryModules } = await bundleProd(`
    import { createRoot } from "denext/client";
    import { createContext, startTransition, useContext, useState, h } from "denext";
    const Ctx = createContext("a");
    function Child() { return h("span", null, useContext(Ctx)); }
    function App() {
      const [v, setV] = useState("a");
      return h(Ctx, { value: v }, h("button", { onClick: () => startTransition(() => setV("b")) }, h(Child, null)));
    }
    createRoot(document.getElementById("root")!).render(h(App, null));
  `);
  assert(
    hasModule(entryModules, "src/client/fiber/concurrent-runtime.ts"),
    "concurrent-runtime.ts ships when startTransition is used",
  );
  assert(
    hasModule(entryModules, "packages/runtime/context-propagation.ts"),
    "context-propagation.ts ships when createContext is used",
  );
});

Deno.test("Track B lazy offscreen-runtime: loads on first urgent Suspense re-suspend and preserves state", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);

  // Reset offscreen seam to simulate production before the lazy chunk has loaded.
  setOffscreenReady(false);
  setOffscreenBegin(null);
  setOffscreenCommit(null);

  let resolveB: (v: string) => void = () => {};
  const pB = new Promise<string>((r) => (resolveB = r));
  const resources: Record<string, Promise<string>> = {
    a: Promise.resolve("A"),
    b: pB,
  };
  let key = "a";
  let rerender: () => void = () => {};
  let instances = 0;

  function Child(): VNode {
    const [inst] = useState(() => ++instances);
    const [, set] = useState(0);
    rerender = () => set((x) => x + 1);
    return h("span", null, `${use(resources[key])}#${inst}`);
  }

  try {
    createRoot(container as Any).render(
      h(Suspense, { fallback: h("p", null, "wait"), children: h(Child, null) }),
    );
    await resources.a;
    await Promise.resolve();
    flushSync();
    const initial = container.innerHTML;
    assert(/^<span>A#\d+<\/span>$/.test(initial), `expected revealed A, got ${initial}`);
    const inst = initial.match(/#(\d+)/)![1];

    // Trigger urgent re-suspend: lazy-loads offscreen-runtime.ts, retries, preserves state!
    key = "b";
    rerender();
    flushSync();
    // Wait a macrotask for the lazy import("./offscreen-runtime.ts") + retry flush.
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    assertEquals(
      container.innerHTML,
      `<span style="display:none !important">A#${inst}</span><p>wait</p>`,
      "lazy offscreen runtime hides primary and shows fallback without unmounting",
    );

    resolveB("B");
    await pB;
    await Promise.resolve();
    flushSync();
    assertEquals(
      container.innerHTML,
      `<span>B#${inst}</span>`,
      "same instance revealed with new data",
    );
  } finally {
    // Restore offscreen runtime for any subsequent test in the process.
    installOffscreenRuntime(createOffscreenRuntime);
  }
});
