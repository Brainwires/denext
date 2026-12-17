// Coverage-tightening tests for Wave 1A core modules:
// legend-list (DOM build), runtime/timing, runtime/image-blur, server/absolute-url,
// deploy/presets/docker, jsx/jsx-runtime-lib, lustre/view-island, build/css-url,
// build/prod-server/startup-compile, profile/browser, and profile/core.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { h } from "../src/jsx/jsx-runtime.ts";
import {
  Fragment,
  jsx as libJsx,
  jsxDEV as libJsxDev,
  jsxs as libJsxs,
} from "../src/jsx/jsx-runtime-lib.ts";
import { isLibraryElement } from "../src/runtime/library-elements.ts";
import { act, render } from "../src/testing/mod.ts";
import { LegendList } from "../src/lists/legend-list.ts";
import { BLUR_ATTR, blurBackground, clearBlur } from "../src/runtime/image-blur.ts";
import { timed } from "../src/runtime/timing.ts";
import { stableBaseUrl, warnNoStableOrigin } from "../src/server/absolute-url.ts";
import { docker } from "../src/deploy/presets/docker.ts";
import type { DeployContext } from "../src/deploy/adapter.ts";
import { lustreViewIsland } from "../src/lustre/view-island.ts";
import { compileCssAsset, isTailwindInput } from "../src/build/css-url.ts";
import { startupCompile } from "../src/build/prod-server/startup-compile.ts";
import type { ProjectPaths } from "../src/build/paths.ts";
import { closePages, listeningPidCommand } from "../src/profile/browser.ts";
import { profilePage } from "../src/profile/core.ts";
import { compileBackgroundRunner } from "../src/build/background-runner.ts";
import { useFileSystemObserver } from "../src/utils/use-file-system-observer.ts";

Deno.test("jsx-runtime-lib: jsx, jsxs, jsxDEV mark library elements and re-export Fragment", () => {
  const Comp = () => h("span", null, "ok");
  const a = libJsx(Comp, { id: "a" }, "k1");
  const b = libJsxs(Comp, { id: "b" }, "k2");
  const c = libJsxDev(Comp, { id: "c" }, "k3");
  assert(isLibraryElement(a));
  assert(isLibraryElement(b));
  assert(isLibraryElement(c));
  assertEquals(a.key, "k1");
  assertEquals(c.key, "k3");
  assert(Fragment !== undefined);
});

Deno.test("runtime/image-blur: blurBackground produces SVG data URI and clearBlur clears style/attr", () => {
  const bg = blurBackground("data:image/png;base64,AAAA");
  assertStringIncludes(bg, "data:image/svg+xml");
  assertStringIncludes(bg, "feGaussianBlur");

  let removed = "";
  const img = {
    style: { backgroundImage: bg },
    removeAttribute(name: string) {
      removed = name;
    },
  };
  clearBlur(img);
  assertEquals(img.style.backgroundImage, "");
  assertEquals(removed, BLUR_ATTR);

  // Missing style / removeAttribute is a safe no-op.
  clearBlur({});
});

Deno.test("runtime/timing: timed logs duration when DENEXT_TIMING=1", async () => {
  const prev = Deno.env.get("DENEXT_TIMING");
  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => errs.push(args.map(String).join(" "));
  try {
    Deno.env.set("DENEXT_TIMING", "1");
    assertEquals(await timed("step", () => Promise.resolve("done")), "done");
    assert(errs.some((l) => l.includes("[timing] step")));
  } finally {
    console.error = origErr;
    if (prev === undefined) Deno.env.delete("DENEXT_TIMING");
    else Deno.env.set("DENEXT_TIMING", prev);
  }
});

Deno.test("server/absolute-url: stableBaseUrl and warnNoStableOrigin in production", () => {
  assertEquals(
    stableBaseUrl("/og.png", "https://example.com/", undefined),
    "https://example.com/og.png",
  );
  assertEquals(
    stableBaseUrl("/og.png", undefined, "https://meta.example/"),
    "https://meta.example/og.png",
  );
  assertEquals(stableBaseUrl("/og.png", undefined, undefined), null);
  assertEquals(stableBaseUrl("/og.png", "://bad", undefined), null);

  const prev = Deno.env.get("NODE_ENV");
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
  try {
    Deno.env.set("NODE_ENV", "production");
    warnNoStableOrigin("metadata");
    // Second call is suppressed once warned.
    warnNoStableOrigin("sitemap");
    assertEquals(warns.length, 1);
    assertStringIncludes(warns[0], "canonicalOrigin");
  } finally {
    console.warn = origWarn;
    if (prev === undefined) Deno.env.delete("NODE_ENV");
    else Deno.env.set("NODE_ENV", prev);
  }
});

Deno.test("deploy/presets/docker: deploy builds, logs, pushes, and surfaces CLI errors", async () => {
  function makeCtx(overrides: Partial<DeployContext> = {}): {
    ctx: DeployContext;
    runs: string[][];
    logs: string[];
  } {
    const runs: string[][] = [];
    const logs: string[] = [];
    const ctx: DeployContext = {
      projectDir: "/tmp/my-app",
      outDir: "/tmp/my-app/.denext",
      dryRun: false,
      env: () => undefined,
      exportStatic: () => Promise.resolve("/tmp/my-app/out"),
      manifest: { mode: "app" } as unknown as DeployContext["manifest"],
      writeFile: () => Promise.resolve(true),
      warn: () => {},
      log: (m) => logs.push(m),
      which: () => Promise.resolve("/usr/bin/docker"),
      run: (cmd) => {
        runs.push([...cmd]);
        return Promise.resolve(0);
      },
      ...overrides,
    };
    return { ctx, runs, logs };
  }

  // Missing docker binary.
  const noBin = makeCtx({ which: () => Promise.resolve(null) });
  await assertRejects(
    async () => await docker().deploy!(noBin.ctx),
    Error,
    "needs the docker CLI on PATH",
  );

  // Build fails.
  const failBuild = makeCtx({ run: () => Promise.resolve(1) });
  await assertRejects(
    async () => await docker({ image: "reg/app:1" }).deploy!(failBuild.ctx),
    Error,
    "docker build failed (image reg/app:1)",
  );

  // Build succeeds without push -> logs docker run hint.
  const okBuild = makeCtx();
  await docker().deploy!(okBuild.ctx);
  assertEquals(okBuild.runs.length, 1);
  assertEquals(okBuild.runs[0][1], "build");
  assert(okBuild.logs.some((l) => l.includes("docker run -p 3000:3000")));

  // Build + push succeeds.
  const okPush = makeCtx();
  await docker({ image: "reg/app:2", push: true }).deploy!(okPush.ctx);
  assertEquals(okPush.runs.map((r) => r[1]), ["build", "push"]);

  // Push fails.
  let call = 0;
  const failPush = makeCtx({
    run: () => Promise.resolve(++call === 1 ? 0 : 1),
  });
  await assertRejects(
    async () => await docker({ image: "reg/app:3", push: true }).deploy!(failPush.ctx),
    Error,
    "docker push failed (image reg/app:3)",
  );
});

Deno.test("lists/legend-list: DomView flattens nested styles and observes header/footer layout", async () => {
  let observed = 0;
  let disconnected = 0;
  const origRO = (globalThis as Record<string, unknown>).ResizeObserver;
  class FakeResizeObserver {
    #cb: (entries: unknown[]) => void;
    constructor(cb: (entries: unknown[]) => void) {
      this.#cb = cb;
    }
    observe(target: unknown) {
      observed++;
      this.#cb([{ target, contentRect: { width: 320, height: 48 } }]);
    }
    unobserve() {
      disconnected++;
    }
    disconnect() {
      disconnected++;
    }
  }
  (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
  try {
    const view = await render(
      h(LegendList as unknown as (p: Record<string, unknown>) => ReturnType<typeof h>, {
        data: ["a", "b", "c", "d"],
        keyExtractor: (item: string) => item,
        estimatedItemSize: 40,
        numColumns: 2,
        ListHeaderComponent: () => h("header", null, "Top"),
        ListHeaderComponentStyle: [{ padding: 4 }, [{ margin: 2 }, null]],
        ListFooterComponent: () => h("footer", null, "Bottom"),
        ListFooterComponentStyle: { paddingBottom: 8 },
        renderItem: ({ item }: { item: string }) => h("div", null, item),
      }),
    );
    await act(() => {});
    assert(observed >= 1);
    view.unmount();
    assert(disconnected >= 1);
  } finally {
    if (origRO === undefined) delete (globalThis as Record<string, unknown>).ResizeObserver;
    else (globalThis as Record<string, unknown>).ResizeObserver = origRO;
  }
});

Deno.test("lustre/view-island: mounts and unmounts LustreView island on DOM element", async () => {
  const origWS = globalThis.WebSocket;
  const sockets: FakeSocket[] = [];
  class FakeSocket extends EventTarget {
    readyState = 1;
    sent: string[] = [];
    closed = false;
    constructor(public url: string) {
      super();
      sockets.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }
  (globalThis as unknown as Record<string, unknown>).WebSocket = FakeSocket;
  try {
    class FakeReconciler {
      mount() {}
      patch() {}
      constructor(_root: Element, _dispatch: (event: Event, data: unknown) => void) {}
    }
    const Island = lustreViewIsland(FakeReconciler as never);
    const view = await render(
      h(Island, {
        view: "counter",
        props: "{}",
        token: "tok-1",
        html: "<button>0</button>",
      }),
    );
    await act(() => {});
    const host = view.container.querySelector("[data-dnx-lustre-view='counter']");
    assert(host !== null);
    view.unmount();
    for (const s of sockets) s.close();
  } finally {
    globalThis.WebSocket = origWS;
  }
});

Deno.test("build/css-url: isTailwindInput detects v3/v4 and compileCssAsset passes plain CSS through", async () => {
  assertEquals(isTailwindInput("@tailwind base;\nbody {}"), true);
  assertEquals(isTailwindInput('@import "tailwindcss";\n'), true);
  assertEquals(isTailwindInput("body { color: red; }"), false);

  const dir = await Deno.makeTempDir({ prefix: "denext-css-url-" });
  try {
    const plain = join(dir, "plain.css");
    await Deno.writeTextFile(plain, "body { margin: 0; }\n");
    const bytes = await compileCssAsset(dir, plain);
    assertEquals(new TextDecoder().decode(bytes), "body { margin: 0; }\n");

    // Tailwind input path invokes compileTailwind in a tempdir and cleans up on failure.
    const tw = join(dir, "tw.css");
    await Deno.writeTextFile(tw, '@import "tailwindcss";\n');
    await compileCssAsset(dir, tw, false).catch(() => {
      // Expected if tailwindcss binary is absent in test env; tempdir cleanup still runs.
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("build/prod-server/startup-compile: loader returns base when inert or wraps with use-cache", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-startup-compile-" });
  try {
    const outDir = join(dir, ".denext");
    const base = (url: string) => Promise.resolve({ url });
    const pathsPlain = {
      projectDir: dir,
      appDir: join(dir, "app"),
      outDir,
      config: {},
    } as unknown as ProjectPaths;
    assertEquals(await startupCompile.loader(pathsPlain, base), base);

    const stale = join(outDir, "server-cache");
    await Deno.mkdir(stale, { recursive: true });
    await Deno.writeTextFile(join(stale, "old.js"), "// stale");
    const pathsCache = {
      projectDir: dir,
      appDir: join(dir, "app"),
      outDir,
      config: { cacheComponents: true },
    } as unknown as ProjectPaths;
    const wrapped = await startupCompile.loader(pathsCache, base);
    assert(wrapped !== base);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("profile/browser & profile/core: listeningPidCommand, closePages, and profilePage modes", async () => {
  const [posixCmd, posixArgs] = listeningPidCommand("9222", false);
  assertEquals(posixCmd, "lsof");
  assert(posixArgs.includes("-iTCP:9222"));

  const [winCmd, winArgs] = listeningPidCommand("9222", true);
  assertEquals(winCmd, "powershell");
  assert(winArgs.some((a) => a.includes("9222")));

  let closedOk = 0;
  await closePages({
    pages: [
      {
        close: () => {
          closedOk++;
          return Promise.resolve();
        },
      },
      { close: () => Promise.reject(new Error("already gone")) },
    ] as never,
  });
  assertEquals(closedOk, 1);

  // Exercise profilePage startup + interaction (2 iterations + filter + evaluate heap fallback).
  const rawProfile = {
    nodes: [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: 0,
          columnNumber: 0,
        },
        hitCount: 0,
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "renderApp",
          scriptId: "1",
          url: "http://127.0.0.1:3000/_denext/app.js",
          lineNumber: 1,
          columnNumber: 0,
        },
        hitCount: 10,
      },
    ],
    startTime: 0,
    endTime: 10000,
    samples: [2, 2, 2],
    timeDeltas: [1000, 1000, 1000],
  };
  let heapVal = 1_000_000;
  const fakePage = {
    goto: () => Promise.resolve(),
    evaluate: (src: string) => {
      if (src.includes("usedJSHeapSize")) {
        heapVal += 1000;
        return Promise.resolve(heapVal);
      }
      return Promise.resolve(undefined);
    },
  };
  const fakeCdp = {
    HeapProfiler: {
      enable: () => Promise.resolve(),
      collectGarbage: () => Promise.resolve(),
    },
    Profiler: {
      enable: () => Promise.resolve(),
      setSamplingInterval: () => Promise.resolve(),
      start: () => Promise.resolve(),
      stop: () => Promise.resolve({ profile: rawProfile }),
    },
  };

  const res = await profilePage(fakePage, fakeCdp, "http://127.0.0.1:3000", {
    route: "/demo",
    interact: "window.__tick?.()",
    iterations: 2,
    filter: "app",
    budget: { maxHeapGrowthBytes: 50_000_000 },
  });
  assertEquals(res.route, "/demo");
  assertEquals(res.filter, "app");
  assert(res.heap.warmBytes !== undefined);
  assert(res.budget !== undefined);
});

Deno.test("build/background-runner: default denoBundle compiles background task and reports syntax errors", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-bg-runner-" });
  try {
    await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
    await Deno.mkdir(join(dir, "background"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "background", "ping.ts"),
      `export default { name: "ping", interval: 15, handler: () => Promise.resolve() };\n`,
    );
    const outDir = join(dir, "out");
    const built = await compileBackgroundRunner({ projectDir: dir, outDir });
    assert(built !== null);
    assertEquals(built.tasks, 1);
    const js = await Deno.readTextFile(built.file);
    assertStringIncludes(js, "denextBackground");

    // Broken task surfaces deno bundle error cleanly.
    await Deno.writeTextFile(join(dir, "background", "ping.ts"), "export default {{{;\n");
    await assertRejects(
      () => compileBackgroundRunner({ projectDir: dir, outDir }),
      Error,
      "bundling background/ for the Background Runner failed",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("utils/use-file-system-observer: handles observe error, non-Error throw, and manual disconnect", async () => {
  const orig = (globalThis as Record<string, unknown>).FileSystemObserver;
  let disconnected = 0;
  class RejectingObserver {
    constructor(_cb: unknown) {}
    observe() {
      return Promise.reject("permission denied");
    }
    unobserve() {}
    disconnect() {
      disconnected++;
    }
  }
  (globalThis as Record<string, unknown>).FileSystemObserver = RejectingObserver;
  try {
    let latest: ReturnType<typeof useFileSystemObserver> | null = null;
    const handles = [{ kind: "file", name: "a.txt" } as unknown as FileSystemHandle];
    const Harness = () => {
      latest = useFileSystemObserver(handles, () => {}, { recursive: true });
      return h("div", null, latest.error?.message ?? "none");
    };
    const view = await render(h(Harness, null));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assertEquals(latest!.isSupported, true);
    assertEquals(latest!.error?.message, "permission denied");
    latest!.disconnect();
    assert(disconnected >= 1);
    view.unmount();
  } finally {
    if (orig === undefined) delete (globalThis as Record<string, unknown>).FileSystemObserver;
    else (globalThis as Record<string, unknown>).FileSystemObserver = orig;
  }
});
