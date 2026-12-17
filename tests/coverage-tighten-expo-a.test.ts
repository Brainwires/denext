// Coverage tightening tests for Wave 3A (`src/expo` — first 15 largest files <85%).
// Exercises web, Capacitor native shell, error, hook, and edge-case paths cleanly with
// full global and timer/listener restoration.

import { assert, assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { otaManifestVersion } from "../src/mobile/ota-manifest.ts";
import * as Font from "../src/expo/font.ts";
import { getWorkletContext, GLLoggingOption, GLView, type GLViewHandle } from "../src/expo/gl.ts";
import * as Linking from "../src/expo/linking.ts";
import * as Updates from "../src/expo/updates.ts";
import { makeDom } from "./helpers/dom.ts";
import {
  type Any,
  fakePlugin,
  inShell,
  mount,
  nativeIn,
  passiveSettled,
  settle,
  Target,
  until,
  withGlobals,
} from "./helpers/mobile-fakes.ts";

function mountInDoc(doc: Any, container: Any, render: () => unknown) {
  setDocument(doc);
  function Probe(_props: { n: number }) {
    return render();
  }
  const root = createRoot(container);
  let n = 0;
  const rerender = () => {
    root.render(h(Probe as Any, { n: ++n }));
    flushSync();
  };
  rerender();
  return { root, rerender, container, doc };
}

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
  await passiveSettled();
}

// ============================================================================
// 1. src/expo/updates.ts
// ============================================================================

Deno.test("expo-updates: disabled paths, no-op logs/params, reload fallback, and native OTA states", async () => {
  // Static exports & constructor
  assertEquals(Updates.isEnabled, false);
  assertEquals(Updates.updateId, null);
  assertEquals(Updates.channel, null);
  assertEquals(Updates.runtimeVersion, null);
  assertEquals(Updates.checkAutomatically, Updates.UpdatesCheckAutomaticallyValue.NEVER);
  assertEquals(Updates.isEmergencyLaunch, false);
  assertEquals(Updates.emergencyLaunchReason, null);
  assertEquals(Updates.launchDuration, null);
  assertEquals(Updates.isEmbeddedLaunch, true);
  assertEquals(Updates.isUsingEmbeddedAssets, true);
  assertEquals(Updates.manifest, {});
  assertEquals(Updates.createdAt, null);
  assertEquals(Updates.localAssets, {});

  assertThrows(() => new Updates.ExpoUpdatesModule(), Error);

  // No-op log and extra-param APIs
  assertEquals(await Updates.readLogEntriesAsync(1000), []);
  await Updates.clearLogEntriesAsync();
  assertEquals(await Updates.getExtraParamsAsync(), {});
  await Updates.setExtraParamAsync("env", "staging");

  // Initial hook snapshot before any update is staged
  const snap0 = Updates.useUpdates();
  assertEquals(snap0.isUpdateAvailable, false);
  assertEquals(snap0.isUpdatePending, false);
  assertEquals(snap0.currentlyRunning.isEmbeddedLaunch, true);

  // Disabled checks (on web, or enabled: false)
  await assertRejects(() => Updates.checkForUpdateAsync(), Error, "not enabled");
  await withGlobals({
    __DENEXT_EXPO_CONFIG__: { updates: { enabled: false, url: "https://u.test" } },
  }, async () => {
    await assertRejects(() => Updates.checkForUpdateAsync(), Error, "not enabled");
  });

  // fetchUpdateAsync when nothing is staged and check fails
  assertEquals(await Updates.fetchUpdateAsync(), {
    isNew: false,
    manifest: undefined,
    isRollBackToEmbedded: false,
  });

  // reloadAsync when nothing staged: calls location.reload() if present
  let reloaded = 0;
  await withGlobals({ location: { reload: () => reloaded++ } }, async () => {
    await Updates.reloadAsync();
  });
  assertEquals(reloaded, 1);
  await withGlobals({ location: undefined }, async () => {
    await Updates.reloadAsync();
  });

  // Native shell OTA paths
  const files = [{ path: "index.html", sha256: "a".repeat(64), size: 12 }];
  const version = await otaManifestVersion(files);
  const manifestJson = JSON.stringify({
    version,
    files,
    required: true,
    notes: "Bug fixes",
  });
  const expoConfig = { updates: { url: "https://ota.example.com" } };
  const fakeFetch = () => Promise.resolve(new Response(manifestJson, { status: 200 }));

  // unsupported (no DenextOta plugin)
  await inShell("ios", {}, async () => {
    const res = await Updates.checkForUpdateAsync();
    assertEquals(res.isAvailable, false);
    assertEquals(
      res.reason,
      Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    );
  }, { __DENEXT_EXPO_CONFIG__: expoConfig, fetch: fakeFetch });

  const makeOta = (overrides: Record<string, unknown> = {}) =>
    fakePlugin(["status", "apply", "booted", "reset", "download", "activate"], {
      status: {
        current: null,
        bundled: null,
        pending: null,
        rejected: null,
        staged: null,
        tampered: null,
      },
      download: { staged: true },
      activate: new Error("activation refused"),
      ...overrides,
    });

  // current
  await inShell("ios", {
    DenextOta: makeOta({
      status: {
        current: version,
        bundled: null,
        pending: null,
        rejected: null,
        staged: null,
        tampered: null,
      },
    }).plugin,
  }, async () => {
    const res = await Updates.checkForUpdateAsync();
    assertEquals(res.isAvailable, false);
    assertEquals(
      res.reason,
      Updates.UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    );
  }, { __DENEXT_EXPO_CONFIG__: expoConfig, fetch: fakeFetch });

  // skipped: rejected -> UPDATE_PREVIOUSLY_FAILED
  const rejectedErr = Object.assign(new Error("rolled back"), { code: "rejected" });
  await inShell("ios", { DenextOta: makeOta({ download: rejectedErr }).plugin }, async () => {
    const res = await Updates.checkForUpdateAsync();
    assertEquals(res.isAvailable, false);
    assertEquals(res.reason, Updates.UpdateCheckResultNotAvailableReason.UPDATE_PREVIOUSLY_FAILED);
  }, { __DENEXT_EXPO_CONFIG__: expoConfig, fetch: fakeFetch });

  // skipped: busy -> UPDATE_REJECTED_BY_SELECTION_POLICY
  const busyErr = Object.assign(new Error("busy"), { code: "busy" });
  await inShell("ios", { DenextOta: makeOta({ download: busyErr }).plugin }, async () => {
    const res = await Updates.checkForUpdateAsync();
    assertEquals(res.isAvailable, false);
    assertEquals(
      res.reason,
      Updates.UpdateCheckResultNotAvailableReason.UPDATE_REJECTED_BY_SELECTION_POLICY,
    );
  }, { __DENEXT_EXPO_CONFIG__: expoConfig, fetch: fakeFetch });

  // error -> rejects
  await inShell("ios", { DenextOta: makeOta().plugin }, async () => {
    await assertRejects(() => Updates.checkForUpdateAsync(), Error, "expo-updates:");
  }, {
    __DENEXT_EXPO_CONFIG__: expoConfig,
    fetch: () => Promise.resolve(new Response("boom", { status: 500 })),
  });

  // ready -> stages update, fetchUpdateAsync returns isNew: true, useUpdates updates, reloadAsync calls applyUiUpdate
  await inShell("ios", { DenextOta: makeOta().plugin }, async () => {
    const res = await Updates.checkForUpdateAsync();
    assertEquals(res.isAvailable, true);
    assertEquals(res.manifest, { id: version, required: true, notes: "Bug fixes" });

    const snap1 = Updates.useUpdates();
    assertEquals(snap1.isUpdateAvailable, true);
    assertEquals(snap1.isUpdatePending, true);

    const fetched = await Updates.fetchUpdateAsync();
    assertEquals(fetched.isNew, true);
    assertEquals(fetched.manifest?.id, version);

    await assertRejects(() => Updates.reloadAsync(), Error, "could not apply");
  }, { __DENEXT_EXPO_CONFIG__: expoConfig, fetch: fakeFetch });
});

// ============================================================================
// 2. src/expo/linking.ts
// ============================================================================

Deno.test("expo-linking: schemes, createURL, parse, unwrapDevLaunchURL, native launch/events/intents, hooks", async () => {
  // Manifest schemes
  await withGlobals({ __DENEXT_EXPO_CONFIG__: undefined }, () => {
    assertEquals(Linking.collectManifestSchemes(), []);
    assertEquals(Linking.hasCustomScheme(), false);
    assertEquals(Linking.hasConstantsManifest(), false);
    assertThrows(() => Linking.resolveScheme({}), Error, "no scheme");
  });
  await withGlobals({ __DENEXT_EXPO_CONFIG__: { scheme: "myapp" } }, () => {
    assertEquals(Linking.collectManifestSchemes(), ["myapp"]);
    assertEquals(Linking.hasCustomScheme(), true);
    assertEquals(Linking.hasConstantsManifest(), true);
    assertEquals(Linking.resolveScheme({}), "myapp");
    assertEquals(Linking.resolveScheme({ scheme: "override" }), "override");
  });
  await withGlobals({ __DENEXT_EXPO_CONFIG__: { scheme: ["s1", 42, "s2"] } }, () => {
    assertEquals(Linking.collectManifestSchemes(), ["s1", "s2"]);
  });

  // createURL on web and in native shell
  await withGlobals({
    location: { origin: "https://app.example.com", href: "https://app.example.com/start" },
  }, () => {
    assertEquals(
      Linking.createURL("/profile", { queryParams: { tag: ["a", "b"], skip: undefined, p: "1" } }),
      "https://app.example.com/profile?tag=a&tag=b&p=1",
    );
    assertEquals(Linking.createURL(""), "https://app.example.com/");
  });
  await inShell("ios", {}, () => {
    assertEquals(Linking.createURL("/auth", { isTripleSlashed: true }), "demo:///auth");
    assertEquals(Linking.createURL("auth"), "demo://auth");
  }, { __DENEXT_EXPO_CONFIG__: { scheme: "demo" } });
  await inShell("ios", {}, () => {
    assertEquals(Linking.createURL("fallback"), "/fallback");
  }, { __DENEXT_EXPO_CONFIG__: {}, location: undefined });

  // parse
  assertEquals(Linking.parse("not a url"), {
    scheme: null,
    hostname: null,
    path: "not a url",
    queryParams: null,
  });
  assertEquals(Linking.parse(""), {
    scheme: null,
    hostname: null,
    path: null,
    queryParams: null,
  });
  assertEquals(Linking.parse("myapp://host/a%20b?x=1&y=a&y=b"), {
    scheme: "myapp",
    hostname: "host",
    path: "a b",
    queryParams: { x: "1", y: ["a", "b"] },
  });

  // unwrapDevLaunchURL
  assertEquals(Linking.unwrapDevLaunchURL("not-a-url"), "not-a-url");
  assertEquals(
    Linking.unwrapDevLaunchURL("myapp://home?__expo_url=https%3A%2F%2Ftarget.test%2Fx"),
    "https://target.test/x",
  );
  assertEquals(
    Linking.unwrapDevLaunchURL("myapp://expo-development-client/?url=https%3A%2F%2Fdev.test"),
    "https://dev.test",
  );
  assertEquals(Linking.unwrapDevLaunchURL("myapp://expo-development-client/"), "");
  assertEquals(
    Linking.unwrapDevLaunchURL("myapp://home?__expo_foo=1&keep=2"),
    "myapp://home?keep=2",
  );
  assertEquals(Linking.unwrapDevLaunchURL("myapp://home?keep=2"), "myapp://home?keep=2");

  // canOpenURL / openURL / openSettings / sendIntent
  assertEquals(await Linking.canOpenURL("https://example.com"), true);
  assertEquals(await Linking.canOpenURL("mailto:a@b.co"), true);
  assertEquals(await Linking.canOpenURL("tel:+1234"), true);
  assertEquals(await Linking.canOpenURL("javascript:alert(1)"), false);

  const opened: string[] = [];
  await withGlobals({ open: (u: string) => (opened.push(u), {}) }, async () => {
    assertEquals(await Linking.openURL("https://example.com/hi"), true);
  });
  assertEquals(opened, ["https://example.com/hi"]);

  await assertRejects(
    () => Linking.sendIntent("android.settings.WIFI_SETTINGS"),
    Error,
    "sendIntent",
  );
  const settingsPlugin = fakePlugin(["open", "sendIntent"], {
    open: undefined,
    sendIntent: undefined,
  });
  await inShell("android", { DenextSettings: settingsPlugin.plugin }, async () => {
    await Linking.openSettings();
    await Linking.sendIntent("android.settings.WIFI_SETTINGS", [{ key: "k", value: "v" }]);
  });
  assertEquals(settingsPlugin.calls.map(([m]) => m), ["open", "sendIntent"]);

  // Web getInitialURL / getLinkingURL / parseInitialURLAsync
  await withGlobals({ location: { href: "https://web.test/home?a=1" } }, async () => {
    assertEquals(Linking.getLinkingURL(), "https://web.test/home?a=1");
    assertEquals(await Linking.getInitialURL(), "https://web.test/home?a=1");
    assertEquals((await Linking.parseInitialURLAsync()).path, "home");
  });
  await withGlobals({ location: undefined }, async () => {
    assertEquals(Linking.getLinkingURL(), null);
    assertEquals(await Linking.parseInitialURLAsync(), {
      scheme: null,
      hostname: null,
      path: null,
      queryParams: null,
    });
  });

  // Native launch URL + clearInitialURL + addEventListener + useURL / useLinkingURL
  const appPlugin = fakePlugin(["getLaunchUrl"], { getLaunchUrl: { url: "myapp://launch/42" } });
  await inShell("ios", { App: appPlugin.plugin }, async () => {
    assertEquals(Linking.getLinkingURL(), null);
    assertEquals(await Linking.getInitialURL(), "myapp://launch/42");
    assertEquals(Linking.getLinkingURL(), "myapp://launch/42");
    // Cached second call
    assertEquals(await Linking.getInitialURL(), "myapp://launch/42");

    const received: string[] = [];
    const sub = Linking.addEventListener("url", (e) => received.push(e.url));
    await settle();
    appPlugin.fire("appUrlOpen", { url: "myapp://deep/1" });
    await settle();
    assertEquals(received, ["myapp://deep/1"]);
    sub.remove();

    let hookUrl: string | null = null;
    const { root } = mount(() => {
      hookUrl = Linking.useLinkingURL();
      return h("div", null, hookUrl ?? "none");
    });
    await tick();
    assertEquals(hookUrl, "myapp://launch/42");
    appPlugin.fire("appUrlOpen", { url: "myapp://deep/2" });
    await tick();
    assertEquals(hookUrl, "myapp://deep/2");
    root.unmount();
    await passiveSettled();

    Linking.clearInitialURL();
    assertEquals(Linking.getLinkingURL(), null);
    assertEquals(await Linking.getInitialURL(), null);
  });
});

// ============================================================================
// 3. src/expo/gl.ts
// ============================================================================

Deno.test("expo-gl: GLView mount, WebGL2/WebGL1 fallback, texImage2D Asset, snapshot, resize, context lost/restored, offscreen", async () => {
  assertEquals(getWorkletContext(1), undefined);
  assertEquals(GLView.getWorkletContext(1), undefined);
  assertEquals(GLView.defaultProps.msaaSamples, 4);

  // Offscreen without document -> null
  await withGlobals({ document: undefined }, async () => {
    assertEquals(await GLView.createContextAsync(), null);
  });

  let lostExtCalled = 0;
  let flushed = 0;
  const texCalls: unknown[][] = [];
  const makeFakeGl = (canvas: Any) => ({
    canvas,
    flush: () => flushed++,
    texImage2D: (...args: unknown[]) => texCalls.push(["texImage2D", ...args]),
    texSubImage2D: (...args: unknown[]) => texCalls.push(["texSubImage2D", ...args]),
    getExtension: (name: string) =>
      name === "WEBGL_lose_context" ? { loseContext: () => lostExtCalled++ } : null,
  });

  let resizeCb: (() => void) | null = null;
  let disconnected = 0;
  class FakeResizeObserver {
    constructor(cb: () => void) {
      resizeCb = cb;
    }
    observe(_el: unknown) {}
    disconnect() {
      disconnected++;
    }
  }
  class FakeImage {
    src = "";
  }

  const revoked: string[] = [];
  let blobNull = false;
  let webgl2Disabled = false;
  let allWebglDisabled = false;

  const { container, doc } = makeDom();
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const el = origCreateElement(tag) as Any;
    if (tag.toLowerCase() === "canvas") {
      el.clientWidth = 200;
      el.clientHeight = 100;
      el.width = 0;
      el.height = 0;
      el.getContext = (type: string) => {
        if (allWebglDisabled) return null;
        if (type === "webgl2" && webgl2Disabled) return null;
        return makeFakeGl(el);
      };
      el.toBlob = (cb: (b: Blob | null) => void, mime: string) => {
        cb(blobNull ? null : new Blob(["img"], { type: mime }));
      };
    }
    return el;
  };

  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:gl-${++urlSeq}`;
  URL.revokeObjectURL = (u: string) => void revoked.push(u);

  try {
    await withGlobals({
      document: doc,
      devicePixelRatio: 2,
      innerWidth: 400,
      innerHeight: 200,
      ResizeObserver: FakeResizeObserver,
      Image: FakeImage,
    }, async () => {
      // Mount GLView with ref, nativeRef_EXPERIMENTAL, onContextCreate, onContextLost
      const ref: { current: GLViewHandle | null } = { current: null };
      const created: Any[] = [];
      const nativeRefs: unknown[] = [];
      let lostCount = 0;

      const viewRoot = mountInDoc(doc, container, () =>
        h(GLView as Any, {
          ref,
          msaaSamples: 2,
          nativeRef_EXPERIMENTAL: (el: unknown) => nativeRefs.push(el),
          onContextCreate: (gl: Any) => created.push(gl),
          onContextLost: () => lostCount++,
          style: { width: 200, height: 100 },
        }));
      await tick();

      assertEquals(created.length, 1);
      const gl = created[0];
      assert(ref.current?.canvas !== undefined);
      assertEquals(ref.current?.gl, gl);
      assertEquals(ref.current?.exglCtxId, gl.contextId);
      assertEquals(nativeRefs.length, 1);

      // Expo context methods + texImage2D / texSubImage2D with Asset and non-Asset
      gl.endFrameEXP();
      gl.flushEXP();
      gl.__expoSetLogging(GLLoggingOption.ALL);
      assertEquals(flushed, 1);

      gl.texImage2D(0, 0, { raw: true });
      gl.texSubImage2D(0, 0, {
        downloadAsync: () => {},
        localUri: "file:///a.png",
        uri: "https://a.png",
      });
      gl.texImage2D(0, 0, { downloadAsync: () => {}, uri: "https://b.png" });
      gl.texImage2D(0, 0, { downloadAsync: () => {} });
      assertEquals(texCalls.length, 4);
      assert((texCalls[1][3] as FakeImage).src === "file:///a.png");
      assert((texCalls[2][3] as FakeImage).src === "https://b.png");
      assert((texCalls[3][3] as FakeImage).src === "");

      // When Image constructor is absent, asset passes through unchanged
      await withGlobals({ Image: undefined }, () => {
        const asset = { downloadAsync: () => {}, uri: "https://c.png" };
        gl.texImage2D(0, 0, asset);
        assertEquals(texCalls[4][3], asset);
      });

      // Snapshot success & null blob error
      const snap = await ref.current!.takeSnapshotAsync({ format: "png", compress: 0.8 });
      assertMatch(String(snap.uri), /^blob:gl-/);
      assertEquals(snap.width, 400);
      assertEquals(snap.height, 200);

      blobNull = true;
      await assertRejects(() => ref.current!.takeSnapshotAsync(), Error, "Failed to save");
      blobNull = false;

      // Unavailable ref methods
      await assertRejects(
        () => ref.current!.createCameraTextureAsync(null),
        Error,
        "createCameraTextureAsync",
      );
      await assertRejects(
        () => ref.current!.destroyObjectAsync({ id: 1 }),
        Error,
        "destroyObjectAsync",
      );

      // Resize observer triggers fitCanvas
      (ref.current!.canvas as Any).clientWidth = 250;
      resizeCb?.();
      assertEquals((ref.current!.canvas as Any).width, 500);

      // Context lost and restored (also exercises webgl1 fallback)
      const canvasEl = ref.current!.canvas as Any;
      canvasEl.dispatch("webglcontextlost");
      assertEquals(lostCount, 1);
      assertEquals(ref.current?.gl, undefined);

      webgl2Disabled = true;
      canvasEl.dispatch("webglcontextrestored");
      assertEquals(created.length, 2);
      webgl2Disabled = false;

      // Unmount cleans up observer, listeners, and calls loseContext
      viewRoot.root.unmount();
      await passiveSettled();
      assertEquals(disconnected, 1);
      assertEquals(lostExtCalled, 1);

      // Offscreen context create, snapshot by ctx and by id, destroy by ctx / id / undefined
      const offGl = (await GLView.createContextAsync())!;
      assert(offGl !== null);
      const snapByCtx = await GLView.takeSnapshotAsync(offGl);
      assertMatch(String(snapByCtx.uri), /^blob:gl-/);
      const snapById = await GLView.takeSnapshotAsync(offGl.contextId);
      assertMatch(String(snapById.uri), /^blob:gl-/);
      await assertRejects(
        () => GLView.takeSnapshotAsync(999999),
        Error,
        "before it has been created",
      );
      assertEquals(await GLView.destroyContextAsync(offGl), true);
      assertEquals(await GLView.destroyContextAsync(999999), true);
      assertEquals(await GLView.destroyContextAsync(undefined), true);

      // No WebGL at all -> ERR_GL_INVALID
      allWebglDisabled = true;
      assertThrows(
        () => {
          void GLView.createContextAsync();
        },
        Error,
        "no WebGL",
      );
      allWebglDisabled = false;
    });
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    void container;
  }
});

// ============================================================================
// 4. src/expo/font.ts
// ============================================================================

Deno.test("expo-font: loadAsync variants, validation errors, concurrent load, unloadAsync filters, useFonts", async () => {
  const addedFaces = new Set<Any>();
  let failUrl = "";
  class FakeFontFace {
    family: string;
    source: string;
    display: string;
    weight: string;
    style: string;
    constructor(family: string, source: string, desc: FontFaceDescriptors = {}) {
      this.family = family;
      this.source = source;
      this.display = desc.display ?? "auto";
      this.weight = desc.weight ?? "normal";
      this.style = desc.style ?? "normal";
    }
    load(): Promise<this> {
      if (failUrl && this.source.includes(failUrl)) {
        return Promise.reject(new Error("font failed"));
      }
      return Promise.resolve(this);
    }
  }

  await withGlobals({
    FontFace: FakeFontFace,
    document: {
      fonts: {
        add: (f: Any) => addedFaces.add(f),
        delete: (f: Any) => addedFaces.delete(f),
      },
    },
  }, async () => {
    await Font.unloadAllAsync();

    // Error paths
    await assertRejects(() => Font.loadAsync("MissingSrc"), TypeError, "pass the font's source");
    await assertRejects(() => Font.loadAsync("Num", 123 as Any), TypeError, "numeric Metro");
    await assertRejects(() => Font.loadAsync("EmptyObj", {} as Any), TypeError, "no URL");
    await assertRejects(
      () => Font.loadAsync([{ fontFamily: "A", fontDefinitions: [] }], "/a.woff2"),
      Error,
      "second argument",
    );
    await assertRejects(() => Font.loadAsync([null as Any]), Error, "Expected an object");
    await assertRejects(
      () =>
        Font.loadAsync([
          { fontFamily: "Dup", fontDefinitions: [{ path: "/1.woff2" }] },
          { fontFamily: "Dup", fontDefinitions: [{ path: "/2.woff2" }] },
        ]),
      Error,
      "more than once",
    );
    await assertRejects(
      () => Font.loadAsync([{ fontFamily: "", fontDefinitions: [{ path: "/1.woff2" }] }]),
      Error,
      "non-empty string",
    );
    await assertRejects(
      () => Font.loadAsync([{ fontFamily: "NoFaces", fontDefinitions: [] }]),
      Error,
      "No font faces",
    );
    await assertRejects(
      () => Font.loadAsync([{ fontFamily: "NoPath", fontDefinitions: [{} as Any] }]),
      Error,
      "no `path`",
    );
    await assertRejects(
      () =>
        Font.loadAsync([{
          fontFamily: "Clash",
          fontDefinitions: [
            { path: "/a.woff2", weight: "bold", style: "italic" },
            { path: "/b.woff2", weight: 700, style: "oblique" },
          ],
        }]),
      Error,
      "two faces",
    );

    // Concurrent load + isLoading + source shapes (localUri, default, display/weight/style)
    const p1 = Font.loadAsync("Solo", { localUri: "/solo.woff2", display: Font.FontDisplay.BLOCK });
    assertEquals(Font.isLoading("Solo"), true);
    const p2 = Font.loadAsync("Solo", "/solo.woff2");
    await Promise.all([p1, p2]);
    assertEquals(Font.isLoaded("Solo"), true);
    assertEquals(Font.isLoading("Solo"), false);
    // Already loaded fast path
    await Font.loadAsync("Solo", "/solo.woff2");

    // Map & multi-face family definitions (normal/400, bold/700, variable range "100 900", NaN weight)
    await Font.loadAsync({ DefMod: { default: "/def.woff2" } });
    await Font.loadAsync([{
      fontFamily: "Inter",
      fontDefinitions: [
        {
          path: "/inter-reg.woff2",
          weight: "normal",
          style: "normal",
          display: Font.FontDisplay.SWAP,
        },
        {
          path: "/inter-bold.woff2",
          weight: 700,
          style: "normal",
          display: Font.FontDisplay.FALLBACK,
        },
        { path: "/inter-ital.woff2", weight: "100 900", style: "italic" },
        { path: "/inter-nan.woff2", weight: Number.NaN },
      ],
    }]);
    assert(Font.getLoadedFonts().includes("Inter"));

    // Filtered unloadAsync (display mismatch, weight mismatch, style match, missing family)
    await Font.unloadAsync("MissingFamily");
    await Font.unloadAsync("Inter", {
      display: Font.FontDisplay.FALLBACK,
      weight: "bold",
      style: "normal",
    });
    assertEquals(Font.isLoaded("Inter"), true);
    await Font.unloadAsync({ Inter: { style: "oblique" }, DefMod: {} });
    assertEquals(Font.isLoaded("DefMod"), false);
    assertEquals(Font.isLoaded("Inter"), true);
    await Font.unloadAllAsync();
    assertEquals(Font.getLoadedFonts(), []);

    // useFonts hook: string, map success, array success, map error
    let hookState: [boolean, Error | null] = [false, null];
    const r1 = mount(() => {
      hookState = Font.useFonts("UnloadedStr");
      return h("div", null);
    });
    await tick();
    assertEquals(hookState, [false, null]);
    r1.root.unmount();

    const r2 = mount(() => {
      hookState = Font.useFonts([{
        fontFamily: "HookFam",
        fontDefinitions: [{ path: "/h.woff2" }],
      }]);
      return h("div", null);
    });
    await tick();
    assertEquals(hookState, [true, null]);
    r2.root.unmount();

    failUrl = "bad.woff2";
    const r3 = mount(() => {
      hookState = Font.useFonts({ BadFont: "/bad.woff2" });
      return h("div", null);
    });
    await tick();
    assertEquals(hookState[0], false);
    assertMatch(hookState[1]?.message ?? "", /font failed/);
    r3.root.unmount();

    await Font.unloadAllAsync();
    await passiveSettled();
  });
});

// ============================================================================
// 5. src/expo/expo.ts
// ============================================================================

import * as ExpoCore from "../src/expo/expo.ts";

Deno.test("expo-core: registerRootComponent, native modules/views, EventEmitter, Platform, hooks, releasing shared objects", async () => {
  // Missing native module proxy
  const missing = ExpoCore.requireNativeModule<Any>("NoSuchNativeMod");
  assertEquals(missing.then, undefined);
  assertEquals(missing.$$typeof, undefined);
  assertEquals(missing["@@test"], undefined);
  assertEquals(missing[Symbol.iterator], undefined);
  assertEquals(missing.toString(), "[missing native module NoSuchNativeMod]");
  const inertSub = missing.addListener("evt", () => {});
  inertSub.remove();
  missing.removeListeners(1);
  missing.removeAllListeners("evt");
  assertThrows(() => missing.doThing(), Error, "Cannot find native module 'NoSuchNativeMod'");

  assertEquals(ExpoCore.requireOptionalNativeModule(""), null);
  assertEquals(ExpoCore.requireOptionalNativeModule(123 as Any), null);

  // Native module present + EventEmitter wrapping native module
  const modPlugin = fakePlugin(["ping"], { ping: "pong" });
  await inShell("ios", { MyNative: modPlugin.plugin }, async () => {
    const mod = ExpoCore.requireNativeModule<Any>("MyNative");
    assertEquals(await mod.ping(), "pong");

    const nativeEmitter = new ExpoCore.EventEmitter(mod);
    const seen: unknown[] = [];
    const fn = (v: unknown) => seen.push(v);
    const sub1 = nativeEmitter.addListener("tick", fn);
    // Adding same listener twice does not duplicate native sub
    nativeEmitter.addListener("tick", fn);
    assertEquals(nativeEmitter.listenerCount("tick"), 1);
    await settle();
    modPlugin.fire("tick", 7);
    assertEquals(seen, [7]);
    nativeEmitter.emit("tick", 8 as never);
    assertEquals(seen, [7, 8]);
    sub1.remove();
    assertEquals(nativeEmitter.listenerCount("tick"), 0);
    nativeEmitter.addListener("tick", fn);
    nativeEmitter.removeAllListeners("tick");
    assertEquals(nativeEmitter.listenerCount("tick"), 0);
  });

  // requireNativeView variants
  assertEquals(typeof ExpoCore.requireNativeView("MapMod"), "function");
  assertEquals(typeof ExpoCore.requireNativeView("MapMod", "MapMod"), "function");
  assertEquals(typeof ExpoCore.requireNativeView("MapMod", "Pin"), "function");

  // SharedObject, SharedRef, NativeModule, registerWebModule
  class MyWebMod extends ExpoCore.NativeModule<{ hi: (v: string) => void }> {
    value = 42;
  }
  const inst = ExpoCore.registerWebModule(MyWebMod, "MyWebMod");
  assertEquals(inst.value, 42);
  const plainObj = { ok: true };
  assertEquals(ExpoCore.registerWebModule(plainObj), plainObj);

  const shared = new ExpoCore.SharedRef<"img">();
  assertEquals(shared.nativeRefType, "unknown");
  shared.release();

  // No-ops, reloadAppAsync, fetch, createSnapshotFriendlyRef
  ExpoCore.installOnUIRuntime({});
  ExpoCore.disableErrorHandling();
  assertEquals(ExpoCore.isRunningInExpoGo(), false);
  assertEquals(ExpoCore.getExpoGoProjectConfig(), null);
  assertEquals(ExpoCore.createSnapshotFriendlyRef<number>(), { current: null });

  let reloaded = 0;
  await withGlobals({ location: { reload: () => reloaded++ } }, async () => {
    await ExpoCore.reloadAppAsync("test");
  });
  assertEquals(reloaded, 1);

  await withGlobals({
    fetch: () => Promise.resolve(new Response("ok", { status: 200 })),
  }, async () => {
    const res = await ExpoCore.fetch("https://example.test/x");
    assertEquals(await res.text(), "ok");
  });

  // Platform checks with and without DOM window
  assertEquals(ExpoCore.Platform.OS, "web");
  assertEquals(ExpoCore.Platform.select({ web: "W", default: "D" }), "W");
  assertEquals(ExpoCore.Platform.select({ default: "D" }), "D");
  assertEquals(ExpoCore.Platform.select({ ios: "I" }), undefined);
  assertEquals(ExpoCore.Platform.isAsyncDebugging, false);
  assertEquals(ExpoCore.Platform.isQuest, false);

  await withGlobals({ window: undefined }, () => {
    assertEquals(ExpoCore.Platform.isDOMAvailable, false);
    assertEquals(ExpoCore.Platform.canUseEventListeners, false);
    assertEquals(ExpoCore.Platform.canUseViewport, false);
  });
  await withGlobals({
    window: {
      document: { createElement: () => ({}) },
      addEventListener: () => {},
      screen: {},
    },
  }, () => {
    assertEquals(ExpoCore.Platform.isDOMAvailable, true);
    assertEquals(ExpoCore.Platform.canUseEventListeners, true);
    assertEquals(ExpoCore.Platform.canUseViewport, true);
  });

  // registerRootComponent (creates #root when missing, reuses when present)
  const { doc } = makeDom();
  setDocument(doc as Any);
  await withGlobals({ document: doc }, async () => {
    ExpoCore.registerRootComponent(() => h("span", null, "boot1"));
    flushSync();
    const createdRoot = doc.body.childNodes.find((n: Any) => n.id === "root") as Any;
    assert(createdRoot !== undefined);
    doc.register("root", createdRoot);
    ExpoCore.registerRootComponent(() => h("span", null, "boot2"));
    flushSync();
    await passiveSettled();
  });

  // useEvent and useEventListener
  const emitter = new ExpoCore.EventEmitter<{ msg: (x: string) => void }>();
  let latestVal: string | null = null;
  const heard: string[] = [];
  const evMount = mount(() => {
    latestVal = ExpoCore.useEvent(emitter, "msg", "init");
    ExpoCore.useEventListener(emitter, "msg", ((v: string) => heard.push(v)) as Any);
    return h("div", null, latestVal);
  });
  await tick();
  assertEquals(latestVal, "init");
  emitter.emit("msg", "hello");
  await tick();
  assertEquals(latestVal, "hello");
  assertEquals(heard, ["hello"]);
  evMount.root.unmount();
  await passiveSettled();

  // useReleasingSharedObject & useReleasingSharedObjectWithLifecycle
  const released: string[] = [];
  const updated: string[] = [];
  let dep = 1;
  let shouldRecreateFlag = false;
  let currentObj: Any = null;
  let seq = 0;

  const relMount = mount(() => {
    const simple = ExpoCore.useReleasingSharedObject(
      () => ({ id: `s-${++seq}`, release: () => released.push(`s-${seq}`) }),
      [dep],
    );
    const managed = ExpoCore.useReleasingSharedObjectWithLifecycle(
      {
        factory: () => ({ id: `m-${++seq}`, release: () => released.push(`m-default`) }),
        shouldRecreate: () => shouldRecreateFlag,
        update: async (obj, ctx) => {
          await Promise.resolve();
          updated.push(`${obj.id}:${ctx.previousDependencies[0]}->${ctx.dependencies[0]}`);
        },
        release: (obj) => released.push(`custom:${obj.id}`),
      },
      [dep],
    );
    currentObj = { simple, managed };
    return h("div", null, `${simple.id}/${managed.id}`);
  });
  await tick();
  const firstManaged = currentObj.managed;

  // Same dep rerender hits candidate/committed fast path
  relMount.rerender();
  await tick();
  assertEquals(currentObj.managed, firstManaged);

  // Changed dep with shouldRecreate = false keeps managed object and runs async update()
  dep = 2;
  relMount.rerender();
  await tick();
  assertEquals(currentObj.managed, firstManaged);
  assertEquals(updated.length, 1);

  // Changed dep with shouldRecreate = true replaces managed object and releases old one
  shouldRecreateFlag = true;
  dep = 3;
  relMount.rerender();
  await tick();
  assert(currentObj.managed !== firstManaged);
  assert(released.includes(`custom:${firstManaged.id}`));

  relMount.root.unmount();
  await tick();
  assert(released.some((r) => r.startsWith("custom:m-")));
});

// ============================================================================
// 6. src/expo/sensors.ts
// ============================================================================

import * as Sensors from "../src/expo/sensors.ts";

Deno.test("expo-sensors: motion/orientation events, permissions, throttling, generic sensors, barometer & pedometer", async () => {
  // Barometer & Pedometer (no web API)
  assertEquals(await Sensors.Barometer.isAvailableAsync(), false);
  assertEquals((await Sensors.Barometer.getPermissionsAsync()).granted, true);
  assertEquals((await Sensors.Barometer.requestPermissionsAsync()).granted, true);
  const baroSub = Sensors.Barometer.addListener(() => {});
  assertEquals(Sensors.Barometer.hasListeners(), true);
  assertEquals(Sensors.Barometer.getListenerCount(), 1);
  Sensors.Barometer.removeSubscription(baroSub);
  assertEquals(Sensors.Barometer.hasListeners(), false);

  assertEquals(await Sensors.Pedometer.isAvailableAsync(), false);
  assertEquals((await Sensors.Pedometer.getPermissionsAsync()).granted, true);
  assertEquals((await Sensors.Pedometer.requestPermissionsAsync()).granted, true);
  Sensors.Pedometer.watchStepCount(() => {}).remove();
  await assertRejects(
    () => Sensors.Pedometer.getStepCountAsync(new Date(0), new Date()),
    Error,
    "Pedometer.getStepCountAsync",
  );

  // Event-based sensors (Accelerometer, Gyroscope, DeviceMotion)
  const target = new Target();
  const addEv = target.addEventListener.bind(target);
  const remEv = target.removeEventListener.bind(target);

  // Unavailable when DeviceMotionEvent missing
  await withGlobals({
    addEventListener: addEv,
    removeEventListener: remEv,
    DeviceMotionEvent: undefined,
    DeviceOrientationEvent: undefined,
  }, async () => {
    // delete so `ctor in globalThis` is false if configurable, else test permission path
    assertEquals((await Sensors.Accelerometer.requestPermissionsAsync()).granted, true);
  });

  // WebKit requestPermission flows: undetermined -> denied -> throws -> granted
  let reqMode: "deny" | "throw" | "grant" = "deny";
  const reqPerm = () => {
    if (reqMode === "throw") return Promise.reject(new Error("gesture needed"));
    return Promise.resolve(reqMode === "grant" ? "granted" : "denied");
  };

  await withGlobals({
    addEventListener: addEv,
    removeEventListener: remEv,
    DeviceMotionEvent: { requestPermission: reqPerm },
    DeviceOrientationEvent: { requestPermission: reqPerm },
    orientation: 90,
  }, async () => {
    assertEquals(await Sensors.Accelerometer.isAvailableAsync(), true);
    assertEquals(
      (await Sensors.Accelerometer.getPermissionsAsync()).status,
      Sensors.PermissionStatus.UNDETERMINED,
    );

    reqMode = "deny";
    const denied = await Sensors.Accelerometer.requestPermissionsAsync();
    assertEquals(denied.status, Sensors.PermissionStatus.DENIED);
    assertEquals(denied.canAskAgain, false);

    reqMode = "throw";
    const errored = await Sensors.Accelerometer.requestPermissionsAsync();
    assertEquals(errored.status, Sensors.PermissionStatus.DENIED);

    reqMode = "grant";
    const granted = await Sensors.Accelerometer.requestPermissionsAsync();
    assertEquals(granted.status, Sensors.PermissionStatus.GRANTED);

    // Now granted: isAvailableAsync waits for an event
    const availPromise = Sensors.Accelerometer.isAvailableAsync();
    target.fire("devicemotion", { accelerationIncludingGravity: { x: 0, y: 0, z: 9.80665 } });
    assertEquals(await availPromise, true);

    // Accelerometer, Gyroscope, DeviceMotion readings & null skipping & throttling
    const accReadings: Sensors.AccelerometerMeasurement[] = [];
    const gyroReadings: Sensors.GyroscopeMeasurement[] = [];
    const dmReadings: Sensors.DeviceMotionMeasurement[] = [];

    Sensors.Accelerometer.setUpdateInterval(0);
    Sensors.Gyroscope.setUpdateInterval(0);
    Sensors.DeviceMotion.setUpdateInterval(0);

    const s1 = Sensors.Accelerometer.addListener((r) => accReadings.push(r));
    const s2 = Sensors.Gyroscope.addListener((r) => gyroReadings.push(r));
    const s3 = Sensors.DeviceMotion.addListener((r) => dmReadings.push(r));

    // Null fields skipped by Accel & Gyro; DeviceMotion emits nulls cleanly
    target.fire("deviceorientation", { alpha: null, beta: null, gamma: null });
    target.fire("deviceorientation", { alpha: 90, beta: 180, gamma: 0, timeStamp: 1000 });
    target.fire("devicemotion", {
      accelerationIncludingGravity: { x: null, y: null, z: null },
      acceleration: null,
      rotationRate: { alpha: null, beta: null, gamma: null },
      timeStamp: 2000,
    });
    assertEquals(accReadings.length, 0);
    assertEquals(gyroReadings.length, 0);
    assertEquals(dmReadings.length, 1);
    assertEquals(dmReadings[0].orientation, Sensors.DeviceMotionOrientation.RightLandscape);
    assertEquals(dmReadings[0].acceleration, null);
    assertEquals(dmReadings[0].rotationRate, null);

    // Full readings + screen orientations (180, -90, 270, 0 via screen.orientation.angle)
    target.fire("devicemotion", {
      accelerationIncludingGravity: { x: 0, y: 0, z: 9.80665 },
      acceleration: { x: 1, y: 2, z: 3 },
      rotationRate: { alpha: 90, beta: 180, gamma: 45 },
      interval: 16,
      timeStamp: 3000,
    });
    assertEquals(accReadings.length, 1);
    assertEquals(Math.round(accReadings[0].z), -1);
    assertEquals(gyroReadings.length, 1);
    assertEquals(dmReadings.length, 2);
    assertEquals(dmReadings[1].acceleration?.x, 1);
    assertEquals(dmReadings[1].rotationRate?.alpha, 90);

    // Throttling skips second rapid event
    Sensors.Accelerometer.setUpdateInterval(60_000);
    target.fire("devicemotion", { accelerationIncludingGravity: { x: 1, y: 1, z: 1 } });
    assertEquals(accReadings.length, 1);
    Sensors.Accelerometer.setUpdateInterval(0);

    // Other orientations
    await withGlobals({ orientation: 180 }, () => {
      target.fire("devicemotion", { accelerationIncludingGravity: { x: 0, y: 0, z: 0 } });
    });
    assertEquals(dmReadings.at(-1)?.orientation, Sensors.DeviceMotionOrientation.UpsideDown);

    await withGlobals({ orientation: -90 }, () => {
      target.fire("devicemotion", { accelerationIncludingGravity: { x: 0, y: 0, z: 0 } });
    });
    assertEquals(dmReadings.at(-1)?.orientation, Sensors.DeviceMotionOrientation.LeftLandscape);

    await withGlobals({ orientation: undefined, screen: { orientation: { angle: 270 } } }, () => {
      target.fire("devicemotion", { accelerationIncludingGravity: { x: 0, y: 0, z: 0 } });
    });
    assertEquals(dmReadings.at(-1)?.orientation, Sensors.DeviceMotionOrientation.LeftLandscape);

    await withGlobals({ orientation: undefined, screen: { orientation: { angle: 0 } } }, () => {
      target.fire("devicemotion", { accelerationIncludingGravity: { x: 0, y: 0, z: 0 } });
    });
    assertEquals(dmReadings.at(-1)?.orientation, Sensors.DeviceMotionOrientation.Portrait);

    s1.remove();
    s2.remove();
    s3.remove();
    Sensors.Accelerometer.removeAllListeners();
    Sensors.Gyroscope.removeAllListeners();
    Sensors.DeviceMotion.removeAllListeners();
  });

  // eventArrives when addEventListener is missing -> false
  await withGlobals({
    addEventListener: undefined,
    DeviceMotionEvent: {},
  }, async () => {
    assertEquals(await Sensors.Accelerometer.isAvailableAsync(), false);
  });

  // Generic sensors: Magnetometer, MagnetometerUncalibrated, LightSensor
  await withGlobals({
    Magnetometer: undefined,
    UncalibratedMagnetometer: undefined,
    AmbientLightSensor: undefined,
  }, async () => {
    assertEquals(await Sensors.Magnetometer.isAvailableAsync(), false);
    const noopSub = Sensors.Magnetometer.addListener(() => {});
    noopSub.remove();
    assertEquals((await Sensors.Magnetometer.getPermissionsAsync()).granted, true);
    assertEquals((await Sensors.Magnetometer.requestPermissionsAsync()).granted, true);
  });

  // Generic sensor constructor throwing
  class ThrowingSensor {
    constructor() {
      throw new Error("blocked");
    }
  }
  await withGlobals({ Magnetometer: ThrowingSensor }, () => {
    const sub = Sensors.Magnetometer.addListener(() => {});
    sub.remove();
  });

  // Working Generic Sensors
  const instances: Any[] = [];
  class FakeGenericSensor extends Target {
    x = 1;
    y = 2;
    z = 3;
    illuminance = 250;
    timestamp = 4000;
    started = false;
    stopped = false;
    constructor() {
      super();
      instances.push(this);
    }
    start() {
      this.started = true;
    }
    stop() {
      this.stopped = true;
    }
  }

  await withGlobals({
    Magnetometer: FakeGenericSensor,
    UncalibratedMagnetometer: FakeGenericSensor,
    AmbientLightSensor: FakeGenericSensor,
  }, async () => {
    assertEquals(await Sensors.Magnetometer.isAvailableAsync(), true);
    assertEquals(await Sensors.MagnetometerUncalibrated.isAvailableAsync(), true);
    assertEquals(await Sensors.LightSensor.isAvailableAsync(), true);

    Sensors.Magnetometer.setUpdateInterval(0);
    Sensors.MagnetometerUncalibrated.setUpdateInterval(0);
    Sensors.LightSensor.setUpdateInterval(0);

    const magOut: Sensors.MagnetometerMeasurement[] = [];
    const uncalOut: Sensors.MagnetometerUncalibratedMeasurement[] = [];
    const lightOut: Sensors.LightSensorMeasurement[] = [];

    const sm = Sensors.Magnetometer.addListener((r) => magOut.push(r));
    const su = Sensors.MagnetometerUncalibrated.addListener((r) => uncalOut.push(r));
    const sl = Sensors.LightSensor.addListener((r) => lightOut.push(r));

    for (const inst of instances) inst.fire("reading");
    assertEquals(magOut[0], { x: 1, y: 2, z: 3, timestamp: 4 });
    assertEquals(uncalOut[0], { x: 1, y: 2, z: 3, timestamp: 4 });
    assertEquals(lightOut[0], { illuminance: 250, timestamp: 4 });

    sm.remove();
    su.remove();
    sl.remove();
    assert(instances.every((i) => i.stopped));
  });
});

// ============================================================================
// 7. src/expo/notifications.ts
// ============================================================================

import * as Notifications from "../src/expo/notifications.ts";

Deno.test("expo-notifications: permissions, tokens, handler, taps/hook, badges, channels, local scheduling, categories", async () => {
  // getExpoPushTokenAsync always rejects with guidance
  await assertRejects(
    () => Notifications.getExpoPushTokenAsync(),
    Error,
    "getDevicePushTokenAsync",
  );

  // Web permissions & badge API
  await withGlobals({
    Notification: { permission: "granted", requestPermission: () => Promise.resolve("denied") },
    navigator: undefined,
  }, async () => {
    assertEquals(
      (await Notifications.getPermissionsAsync()).status,
      Notifications.PermissionStatus.GRANTED,
    );
    assertEquals(
      (await Notifications.requestPermissionsAsync()).status,
      Notifications.PermissionStatus.DENIED,
    );
    assertEquals(await Notifications.setBadgeCountAsync(5), false);
    assertEquals(await Notifications.getBadgeCountAsync(), 5);
  });

  await withGlobals({
    Notification: undefined,
    navigator: {
      setAppBadge: (
        n: number,
      ) => (n === 99 ? Promise.reject(new Error("fail")) : Promise.resolve()),
      clearAppBadge: () => Promise.resolve(),
    },
  }, async () => {
    assertEquals(
      (await Notifications.getPermissionsAsync()).status,
      Notifications.PermissionStatus.UNDETERMINED,
    );
    assertEquals(
      (await Notifications.requestPermissionsAsync()).status,
      Notifications.PermissionStatus.DENIED,
    );
    assertEquals(await Notifications.setBadgeCountAsync(3), true);
    assertEquals(await Notifications.setBadgeCountAsync(0), true);
    assertEquals(await Notifications.setBadgeCountAsync(99), false);
  });

  // Web fallbacks when no native plugin exists
  assertEquals(await Notifications.getPresentedNotificationsAsync(), []);
  await Notifications.dismissNotificationAsync("id-1");
  await Notifications.dismissAllNotificationsAsync();
  await Notifications.unregisterForNotificationsAsync();
  assertEquals(
    await Notifications.setNotificationChannelAsync("ch", {
      name: "Ch",
      importance: Notifications.AndroidImportance.DEFAULT,
    }),
    null,
  );
  assertEquals(await Notifications.getNotificationChannelsAsync(), []);
  assertEquals(await Notifications.getNotificationChannelAsync("ch"), null);
  await Notifications.deleteNotificationChannelAsync("ch");
  Notifications.addNotificationsDroppedListener(() => {}).remove();

  // Native shell: push + local notifications + channels + delivered + categories
  const scheduled: Any[] = [];
  const pushPlugin = fakePlugin([
    "checkPermissions",
    "requestPermissions",
    "register",
    "unregister",
    "getDeliveredNotifications",
    "removeDeliveredNotifications",
    "removeAllDeliveredNotifications",
    "createChannel",
    "listChannels",
    "deleteChannel",
  ], {
    checkPermissions: { receive: "granted" },
    requestPermissions: { receive: "granted" },
    register: undefined,
    unregister: undefined,
    getDeliveredNotifications: {
      notifications: [{ id: "d1", title: "Delivered", body: "Hi", data: { k: 1 } }],
    },
    removeDeliveredNotifications: undefined,
    removeAllDeliveredNotifications: undefined,
    createChannel: undefined,
    listChannels: { channels: [{ id: "alerts", name: "Alerts", importance: 4 }] },
    deleteChannel: undefined,
  });

  const localPluginFake = fakePlugin([
    "checkPermissions",
    "requestPermissions",
    "schedule",
    "cancel",
    "getPending",
    "registerActionTypes",
  ], {
    checkPermissions: { display: "granted" },
    requestPermissions: { display: "granted" },
    schedule: undefined,
    cancel: undefined,
    getPending: {
      notifications: [{
        id: 42,
        title: "Pending",
        body: "Soon",
        extra: { __expoIdentifier: "my-note", __expoTrigger: null, foo: "bar" },
      }],
    },
    registerActionTypes: undefined,
  });
  const origSched = localPluginFake.plugin.schedule;
  localPluginFake.plugin.schedule = (arg?: unknown) => {
    scheduled.push(arg);
    return origSched(arg);
  };

  // Fake localStorage for categories
  const lsMap = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => void lsMap.set(k, v),
    removeItem: (k: string) => void lsMap.delete(k),
    clear: () => lsMap.clear(),
  };

  await inShell("android", {
    PushNotifications: pushPlugin.plugin,
    LocalNotifications: localPluginFake.plugin,
  }, async () => {
    assertEquals(
      (await Notifications.getPermissionsAsync()).ios?.status,
      Notifications.IosAuthorizationStatus.AUTHORIZED,
    );
    assertEquals((await Notifications.requestPermissionsAsync()).granted, true);

    // Token listener + getDevicePushTokenAsync
    const tokens: Notifications.DevicePushToken[] = [];
    const tokSub = Notifications.addPushTokenListener((t) => tokens.push(t));
    const tokPromise = Notifications.getDevicePushTokenAsync();
    await settle();
    pushPlugin.fire("registration", { value: "fcm-tok-123" });
    const tok = await tokPromise;
    assertEquals(tok, { type: "android", data: "fcm-tok-123" });
    assertEquals(tokens, [tok]);
    tokSub.remove();

    await Notifications.unregisterForNotificationsAsync();

    // Handler success & error + received listener
    const handled: string[] = [];
    const receivedList: Notifications.Notification[] = [];
    let shouldFailHandler = false;
    Notifications.setNotificationHandler({
      handleNotification: () =>
        shouldFailHandler
          ? Promise.reject(new Error("handler err"))
          : Promise.resolve({ shouldPlaySound: true, shouldSetBadge: false }),
      handleSuccess: (id) => handled.push(`ok:${id}`),
      handleError: (id, err) => handled.push(`err:${id}:${err.message}`),
    });
    const recSub = Notifications.addNotificationReceivedListener((n) => receivedList.push(n));
    await settle();
    pushPlugin.fire("pushNotificationReceived", {
      id: "p1",
      title: "T",
      body: "B",
      data: { a: 1 },
    });
    await settle();
    shouldFailHandler = true;
    localPluginFake.fire("localNotificationReceived", {
      id: 7,
      title: "L",
      body: "LB",
      extra: { __expoIdentifier: "loc-7" },
    });
    await settle();
    assertEquals(receivedList.length, 2);
    assert(handled.includes("ok:p1"));
    assert(handled.includes("err:loc-7:handler err"));
    Notifications.setNotificationHandler(null);
    recSub.remove();

    // Taps, last response, clear, useLastNotificationResponse hook
    const hookResp: { current: Notifications.MaybeNotificationResponse } = { current: undefined };
    let clearCount = 0;
    const clearSub = Notifications.addNotificationResponseClearedListener(() => clearCount++);
    const hookMount = mount(() => {
      hookResp.current = Notifications.useLastNotificationResponse();
      return h("div", null, hookResp.current?.actionIdentifier ?? "none");
    });
    await tick();
    pushPlugin.fire("pushNotificationActionPerformed", {
      actionId: "tap",
      notification: { id: "tap-1", title: "Tap", body: "Body", data: {} },
    });
    await tick();
    assertEquals(hookResp.current?.actionIdentifier, Notifications.DEFAULT_ACTION_IDENTIFIER);
    assertEquals(
      Notifications.getLastNotificationResponse()?.notification.request.identifier,
      "tap-1",
    );
    assertEquals(
      (await Notifications.getLastNotificationResponseAsync())?.notification.request.identifier,
      "tap-1",
    );

    localPluginFake.fire("localNotificationActionPerformed", {
      actionId: "reply",
      inputValue: "hello!",
      notification: { id: 9, title: "Chat", body: "Msg", extra: {} },
    });
    await tick();
    assertEquals(hookResp.current?.actionIdentifier, "reply");
    assertEquals(hookResp.current?.userText, "hello!");

    await Notifications.clearLastNotificationResponseAsync();
    await tick();
    assertEquals(clearCount, 1);
    assertEquals(hookResp.current, null);
    clearSub.remove();
    hookMount.root.unmount();
    await passiveSettled();

    // Presented notifications & channels
    const presented = await Notifications.getPresentedNotificationsAsync();
    assertEquals(presented.length, 1);
    assertEquals(presented[0].request.identifier, "d1");
    await Notifications.dismissNotificationAsync("d1");
    await Notifications.dismissAllNotificationsAsync();

    const ch = await Notifications.setNotificationChannelAsync("alerts", {
      name: "Alerts",
      importance: Notifications.AndroidImportance.HIGH,
      description: "Important",
      sound: "ping.wav",
      enableVibrate: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      lightColor: "#FF0000",
    });
    assertEquals(ch?.id, "alerts");
    const chans = await Notifications.getNotificationChannelsAsync();
    assertEquals(chans[0].id, "alerts");
    assertEquals((await Notifications.getNotificationChannelAsync("alerts"))?.name, "Alerts");
    assertEquals(await Notifications.getNotificationChannelAsync("missing"), null);
    await Notifications.deleteNotificationChannelAsync("alerts");

    // Local scheduling with all trigger types
    const future = new Date(Date.now() + 60_000);
    assertEquals(
      await Notifications.scheduleNotificationAsync({
        identifier: "123",
        content: { title: "Now", body: "B", sound: "chime.wav", threadIdentifier: "grp" },
        trigger: null,
      }),
      "123",
    );
    await Notifications.scheduleNotificationAsync({
      content: { title: "Chan", sound: "default" },
      trigger: { channelId: "alerts" },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Date" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: future,
        delivery: "alarmClock",
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Int" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: 120,
        repeats: true,
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Daily" },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DAILY, hour: 9, minute: 30 },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Weekly" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.WEEKLY,
        weekday: 2,
        hour: 9,
        minute: 0,
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Monthly" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.MONTHLY,
        day: 15,
        hour: 8,
        minute: 0,
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Yearly" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.YEARLY,
        month: 0,
        day: 1,
        hour: 0,
        minute: 0,
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "Cal" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.CALENDAR,
        hour: 10,
        minute: 15,
        repeats: true,
      },
    });
    await Notifications.scheduleNotificationAsync({
      content: { title: "RawDate" },
      trigger: future as Any,
    });
    await assertRejects(
      () =>
        Notifications.scheduleNotificationAsync({
          content: { title: "Bad" },
          trigger: { type: "unknown-kind" } as Any,
        }),
      TypeError,
      "unsupported trigger type",
    );

    // Pending & cancel & getNextTriggerDateAsync
    const pending = await Notifications.getAllScheduledNotificationsAsync();
    assertEquals(pending[0].identifier, "my-note");
    await Notifications.cancelScheduledNotificationAsync("my-note");
    await Notifications.cancelAllScheduledNotificationsAsync();

    const nextDate = await Notifications.getNextTriggerDateAsync({
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: future,
    });
    assertEquals(nextDate, future.getTime());
    assertEquals(await Notifications.getNextTriggerDateAsync(null as Any), null);
    await assertRejects(
      () => Notifications.getNextTriggerDateAsync({ type: "nope" } as Any),
      TypeError,
    );

    // Categories (with localStorage)
    const cat = await Notifications.setNotificationCategoryAsync(
      "msg",
      [{
        identifier: "reply",
        buttonTitle: "Reply",
        textInput: { submitButtonTitle: "Send", placeholder: "Type..." },
        options: {
          isDestructive: true,
          isAuthenticationRequired: true,
          opensAppToForeground: false,
        },
      }],
      { previewPlaceholder: "Hidden", customDismissAction: true },
    );
    assertEquals(cat.identifier, "msg");
    assertEquals((await Notifications.getNotificationCategoriesAsync()).length, 1);
    assertEquals(await Notifications.deleteNotificationCategoryAsync("missing"), false);
    assertEquals(await Notifications.deleteNotificationCategoryAsync("msg"), true);
    assertEquals(await Notifications.getNotificationCategoriesAsync(), []);

    // Categories when localStorage throws
    await withGlobals({
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      },
    }, async () => {
      assertEquals(await Notifications.getNotificationCategoriesAsync(), []);
      await Notifications.setNotificationCategoryAsync("c2", []);
    });
  }, { localStorage: fakeStorage });
});

// ============================================================================
// 8. src/expo/auth-session.ts
// ============================================================================

import * as AuthSession from "../src/expo/auth-session.ts";

Deno.test("expo-auth-session: errors, TokenResponse, AuthRequest, redirect URIs, discovery, hooks, token requests, userinfo", async () => {
  // Error classes with default fallbacks
  const eAuth = new AuthSession.AuthError({});
  assertEquals(eAuth.message, "Authorization failed");
  assertEquals(eAuth.code, "unknown");
  const eTok = new AuthSession.TokenError({});
  assertEquals(eTok.message, "The token request failed");
  const eDesc = new AuthSession.ResponseError(
    { error: "access_denied", error_description: "Nope" },
    "auth",
  );
  assertEquals(eDesc.message, "Nope");

  // TokenResponse
  const freshTok = new AuthSession.TokenResponse({
    accessToken: "a1",
    expiresIn: 3600,
    refreshToken: "r1",
    issuedAt: AuthSession.getCurrentTimeInSeconds(),
  });
  assertEquals(AuthSession.TokenResponse.isTokenFresh(freshTok), true);
  assertEquals(AuthSession.TokenResponse.isTokenFresh(null as Any), false);
  assertEquals(AuthSession.TokenResponse.isTokenFresh({ issuedAt: 0 }), true);
  assertEquals(freshTok.shouldRefresh(), false);
  assertEquals(freshTok.getRequestConfig().accessToken, "a1");

  const expiredTok = AuthSession.TokenResponse.fromQueryParams({
    access_token: "old",
    expires_in: "10",
    issued_at: "100",
    refresh_token: "r-keep",
  });
  assertEquals(expiredTok.shouldRefresh(), true);

  // Redirect URIs & dismiss
  await withGlobals({ location: { origin: "https://myapp.test" } }, () => {
    assertEquals(AuthSession.getRedirectUrl("cb"), "https://myapp.test/cb");
    assertEquals(AuthSession.getDefaultReturnUrl("cb"), "https://myapp.test/cb");
    assertEquals(
      AuthSession.makeRedirectUri({ path: "cb", preferLocalhost: true }),
      "https://localhost/cb",
    );
  });
  await inShell("ios", {}, () => {
    assertEquals(AuthSession.makeRedirectUri({ native: "custom://auth" }), "custom://auth");
    assertEquals(
      AuthSession.makeRedirectUri({ scheme: "demo", path: "cb", preferLocalhost: true }),
      "demo://cb",
    );
  });
  AuthSession.dismiss();

  // AuthRequest: Plain PKCE, no PKCE, missing authorizationEndpoint, parseReturnUrl cases
  const plainReq = new AuthSession.AuthRequest({
    clientId: "cid",
    redirectUri: "myapp://cb",
    codeChallengeMethod: AuthSession.CodeChallengeMethod.Plain,
    prompt: [AuthSession.Prompt.Login, AuthSession.Prompt.Consent],
    scopes: ["openid", "email"],
    extraParams: { aud: "api" },
    state: "st1",
  });
  await assertRejects(() => plainReq.makeAuthUrlAsync({}), Error, "No authorizationEndpoint");
  const authUrl = await plainReq.makeAuthUrlAsync({
    authorizationEndpoint: "https://idp.test/auth",
  });
  assertMatch(authUrl, /code_challenge_method=plain/);
  assertEquals(plainReq.codeChallenge, plainReq.codeVerifier);
  // Second call reuses existing verifier
  await plainReq.getAuthRequestConfigAsync();

  const noPkce = new AuthSession.AuthRequest({
    clientId: "cid",
    redirectUri: "myapp://cb",
    usePKCE: false,
    state: "st2",
  });
  const noPkceUrl = await noPkce.makeAuthUrlAsync({
    authorizationEndpoint: "https://idp.test/auth",
  });
  assert(!noPkceUrl.includes("code_challenge"));

  // parseReturnUrl: state_mismatch, oauth error, implicit token in hash
  const badState = plainReq.parseReturnUrl("myapp://cb?state=wrong&code=123");
  assertEquals(badState.type, "error");
  if (badState.type === "error") assertEquals(badState.errorCode, "state_mismatch");

  const oauthErr = plainReq.parseReturnUrl(
    "myapp://cb?state=st1&error=access_denied&error_description=Denied",
  );
  assertEquals(oauthErr.type, "error");
  if (oauthErr.type === "error") assertEquals(oauthErr.errorCode, "access_denied");

  const implicit = plainReq.parseReturnUrl(
    "myapp://cb#state=st1&access_token=tok99&expires_in=120",
  );
  assertEquals(implicit.type, "success");
  if (implicit.type === "success") assertEquals(implicit.authentication?.accessToken, "tok99");

  // Base Request class throws/rejects
  const baseReq = new AuthSession.Request({ a: 1 });
  await assertRejects(() => baseReq.performAsync({}), Error, "must be extended");
  assertThrows(() => baseReq.getRequestConfig(), Error, "must be extended");
  assertThrows(() => baseReq.getQueryBody(), Error, "must be extended");

  // Validation errors on token requests
  assertThrows(
    () => new AuthSession.AccessTokenRequest({ clientId: "c", code: "x", redirectUri: "" }),
    Error,
  );
  assertThrows(
    () => new AuthSession.AccessTokenRequest({ clientId: "c", code: "", redirectUri: "r" }),
    Error,
  );
  assertThrows(() => new AuthSession.RefreshTokenRequest({ clientId: "c" }), Error);
  assertThrows(() => new AuthSession.RevokeTokenRequest({ token: "" }), Error);

  const accReq = new AuthSession.AccessTokenRequest({
    clientId: "c",
    code: "k",
    redirectUri: "r",
    scopes: ["s1"],
    extraParams: { foo: "bar" },
    extraHeaders: { "Content-Type": "text/plain", "X-Custom": "1" },
  });
  assertEquals(accReq.getRequestConfig().code, "k");
  await assertRejects(() => accReq.performAsync({}), Error, "tokenEndpoint");

  const refReq = new AuthSession.RefreshTokenRequest({
    clientId: "c",
    clientSecret: "sec",
    refreshToken: "rt",
    extraHeaders: { Authorization: "override", "X-A": "2" },
  });
  assertEquals(refReq.getRequestConfig().refreshToken, "rt");
  assertEquals(refReq.extraHeaders?.Authorization, undefined);

  const revReq = new AuthSession.RevokeTokenRequest({
    clientId: "c",
    token: "t",
    tokenTypeHint: AuthSession.TokenTypeHint.RefreshToken,
  });
  assertEquals(revReq.getRequestConfig().token, "t");
  assertEquals(revReq.getQueryBody(), {
    token: "t",
    token_type_hint: "refresh_token",
    client_id: "c",
  });
  await assertRejects(() => revReq.performAsync({}), Error, "revocationEndpoint");

  // Fake fetch for discovery, requestAsync, token refresh/exchange/revoke, userInfo
  const fakeFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    if (u.includes("fail-disc")) return Promise.resolve(new Response("no", { status: 404 }));
    if (u.includes(".well-known/openid-configuration")) {
      return Promise.resolve(Response.json({
        authorization_endpoint: "https://idp.test/auth",
        token_endpoint: "https://idp.test/token",
        revocation_endpoint: "https://idp.test/revoke",
        userinfo_endpoint: "https://idp.test/userinfo",
      }));
    }
    if (u.includes("/text")) {
      return Promise.resolve(
        new Response("plain-text", { headers: { "content-type": "text/plain" } }),
      );
    }
    if (u.includes("/null-token")) {
      return Promise.resolve(
        new Response("null", { headers: { "content-type": "application/json" } }),
      );
    }
    if (u.includes("/token")) {
      return Promise.resolve(Response.json({ access_token: "new-acc", token_type: "bearer" }));
    }
    if (u.includes("/revoke")) {
      return Promise.resolve(new Response("", { status: 200 }));
    }
    if (u.includes("/userinfo-bad")) {
      return Promise.resolve(new Response("unauth", { status: 401 }));
    }
    if (u.includes("/userinfo")) {
      assertEquals((init?.headers as Record<string, string>)?.Authorization, "Bearer new-acc");
      return Promise.resolve(Response.json({ sub: "user-1" }));
    }
    return Promise.resolve(Response.json({ ok: true }));
  };

  await withGlobals({ fetch: fakeFetch }, async () => {
    assertEquals(
      AuthSession.issuerWithWellKnownUrl("https://idp.test///"),
      "https://idp.test/.well-known/openid-configuration",
    );
    const disc = await AuthSession.fetchDiscoveryAsync("https://idp.test");
    assertEquals(disc.tokenEndpoint, "https://idp.test/token");
    await assertRejects(
      () => AuthSession.fetchDiscoveryAsync("https://fail-disc.test"),
      Error,
      "404",
    );

    assertEquals(await AuthSession.resolveDiscoveryAsync(disc), disc);
    const loaded = await AuthSession.loadAsync(
      { clientId: "c", redirectUri: "myapp://cb" },
      "https://idp.test",
    );
    assert(loaded.url?.startsWith("https://idp.test/auth"));

    // requestAsync GET query & text response
    assertEquals(
      await AuthSession.requestAsync<string>("https://idp.test/text", {
        method: "GET",
        body: { q: "1" },
        headers: { "X-Test": "yes" },
      }),
      "plain-text",
    );

    // TokenResponse.refreshAsync preserves refreshToken when response omits one
    const refreshed = await expiredTok.refreshAsync({ clientId: "c" }, disc);
    assertEquals(refreshed.accessToken, "new-acc");
    assertEquals(refreshed.refreshToken, "r-keep");

    // exchangeCodeAsync / revokeAsync / null response TokenError
    const exchanged = await AuthSession.exchangeCodeAsync(
      { clientId: "c", code: "abc", redirectUri: "myapp://cb" },
      disc,
    );
    assertEquals(exchanged.accessToken, "new-acc");
    await assertRejects(
      () =>
        AuthSession.exchangeCodeAsync(
          { clientId: "c", code: "abc", redirectUri: "myapp://cb" },
          { tokenEndpoint: "https://idp.test/null-token" },
        ),
      AuthSession.TokenError,
    );
    assertEquals(await AuthSession.revokeAsync({ token: "new-acc" }, disc), true);

    // fetchUserInfoAsync
    await assertRejects(
      () => AuthSession.fetchUserInfoAsync({ accessToken: "x" }, {}),
      Error,
      "userInfoEndpoint",
    );
    await assertRejects(
      () =>
        AuthSession.fetchUserInfoAsync({ accessToken: "x" }, {
          userInfoEndpoint: "https://idp.test/userinfo-bad",
        }),
      Error,
      "401",
    );
    assertEquals(await AuthSession.fetchUserInfoAsync({ accessToken: "new-acc" }, disc), {
      sub: "user-1",
    });

    // Hooks: useAutoDiscovery, useAuthRequest, useAuthRequestResult (unloaded throws + loaded prompts)
    const autoDisc: { current: AuthSession.DiscoveryDocument | null } = { current: null };
    let authTuple: Any = null;
    let resPrompt: AuthSession.PromptMethod | null = null;
    let passDisc: AuthSession.DiscoveryDocument | null = null;

    const hookM = mount(() => {
      autoDisc.current = AuthSession.useAutoDiscovery("https://idp.test");
      authTuple = AuthSession.useAuthRequest(
        { clientId: "c", redirectUri: "myapp://cb", state: "st-hook" },
        passDisc,
      );
      const [, p] = AuthSession.useAuthRequestResult(null, null);
      resPrompt = p;
      return h("div", null);
    });
    await tick();
    assertEquals(autoDisc.current?.authorizationEndpoint, "https://idp.test/auth");
    assertEquals(authTuple[0], null);
    await assertRejects(() => authTuple[2](), Error, "not loaded");
    await assertRejects(() => resPrompt!(), Error, "finished loading");

    // Now provide discovery and prompt in shell with canceled auth session
    passDisc = disc;
    hookM.rerender();
    await tick();
    assert(authTuple[0] !== null);

    const cancelErr = Object.assign(new Error("cancelled"), { code: "cancelled" });
    const authPluginCancel = fakePlugin(["start"], { start: cancelErr });
    await inShell("ios", { DenextAuthSession: authPluginCancel.plugin }, async () => {
      const r = await authTuple[2]();
      assertEquals(r.type, "cancel");
    });
    const authPluginOk = fakePlugin(["start"], {
      start: { url: "myapp://cb?state=st-hook&code=authcode" },
    });
    await inShell("ios", { DenextAuthSession: authPluginOk.plugin }, async () => {
      const r = await authTuple[2]();
      assertEquals(r.type, "success");
    });

    hookM.root.unmount();
    await passiveSettled();
  });
});

// ============================================================================
// 9. src/expo/file-system.ts
// ============================================================================

import * as FS from "../src/expo/file-system.ts";
import { bytesToBase64 } from "../src/mobile/base64.ts";

Deno.test("expo-file-system: File, Directory, Paths, downloads, digest, sync/async IO, and legacy stubs", async () => {
  const store = new Map<string, string>();
  const fsPlugin = {
    writeFile: ({ path, data }: { path: string; data: string }) => {
      store.set(path, data);
      return Promise.resolve({ uri: path });
    },
    readFile: ({ path }: { path: string }) => {
      const data = store.get(path);
      if (data === undefined) return Promise.reject(new Error("not found"));
      return Promise.resolve({ data });
    },
    deleteFile: ({ path }: { path: string }) => {
      store.delete(path);
      return Promise.resolve();
    },
    mkdir: () => Promise.resolve(),
    rmdir: () => Promise.resolve(),
    copy: ({ from, to }: { from: string; to: string }) => {
      const d = store.get(from);
      if (d !== undefined) store.set(to, d);
      return Promise.resolve({ uri: to });
    },
  };

  const ls = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => void ls.set(k, v),
    removeItem: (k: string) => void ls.delete(k),
  };

  await inShell("ios", { Filesystem: fsPlugin }, async () => {
    // Paths helpers
    assertEquals(FS.Paths.cache.uri, "file:///cache/");
    assertEquals(FS.Paths.document.uri, "file:///documents/");
    assertEquals(FS.Paths.appleSharedContainers, {});
    assertEquals(FS.Paths.totalDiskSpace, 0);
    assertEquals(FS.Paths.availableDiskSpace, 0);
    await withGlobals({ location: { href: "https://app.test/a/b.html" } }, () => {
      assertEquals(FS.Paths.bundle.uri, "https://app.test/a/");
    });
    await withGlobals({ location: undefined }, () => {
      assertEquals(FS.Paths.bundle.uri, "file:///bundle/");
    });
    assertEquals(FS.Paths.join("sub", "a.txt"), "file:///documents/sub/a.txt");
    assertEquals(FS.Paths.dirname("file:///documents/sub/a.txt"), "file:///documents/sub");
    assertEquals(FS.Paths.basename("file:///documents/sub/a.txt"), "a.txt");
    assertEquals(FS.Paths.basename("file:///documents/sub/a.txt", ".txt"), "a");
    assertEquals(FS.Paths.extname("file:///documents/sub/a.txt"), ".txt");
    assertEquals(FS.Paths.extname("file:///documents/sub/noext"), "");
    assertEquals(FS.Paths.isAbsolute("file:///documents/a"), true);
    assertEquals(FS.Paths.isAbsolute("/a"), true);
    assertEquals(FS.Paths.isAbsolute("rel/a"), false);

    // Directory operations
    const base = new FS.Directory(FS.Paths.document, "w3a_test");
    if (base.exists) base.delete();
    assertEquals(base.exists, false);
    assertEquals(base.info(), { exists: false, uri: base.uri });
    assertThrows(() => base.delete(), Error, "does not exist");
    base.validatePath();
    assertEquals(base.name, "w3a_test");
    assertEquals(base.parentDirectory.uri, "file:///documents/");

    base.create({ intermediates: true });
    assertEquals(base.exists, true);
    base.create({ idempotent: true });
    assertThrows(() => base.create(), Error, "already exists");
    base.create({ overwrite: true });

    const sub = base.createDirectory("sub");
    assertEquals(sub.exists, true);
    const createdF = base.createFile("empty.txt", "text/plain");
    assertEquals(createdF.exists, true);

    assertEquals(FS.Paths.info(base.uri), { exists: true, isDirectory: true });
    assertEquals(FS.Paths.info(createdF.uri), { exists: true, isDirectory: false });
    assertEquals(FS.Paths.info("file:///documents/w3a_missing"), {
      exists: false,
      isDirectory: null,
    });

    // File create/write/read/sync/digest/preview/copy/move/rename/delete
    const nested = new FS.File(base, "no_parent", "x.json");
    assertThrows(() => nested.create(), Error, "parent folder");
    nested.create({ intermediates: true });
    assertThrows(() => nested.create(), Error, "already exists");
    nested.create({ overwrite: true });

    const f = new FS.File(base, "data.json");
    f.validatePath();
    assertEquals(f.md5, null);
    assertEquals(f.name, "data.json");
    assertEquals(f.extension, ".json");
    assertEquals(new FS.File(base, "README").extension, "");
    assertEquals(f.type, "application/json");
    assertEquals(f.parentDirectory.uri, base.uri);
    assertEquals(f.info(), { exists: false, uri: f.uri });
    assertEquals(f.modificationTime, null);
    assertEquals(f.lastModified, null);
    assertEquals(f.creationTime, null);
    assertThrows(() => f.delete(), Error, "does not exist");
    assertThrows(() => f.bytesSync(), Error, "not loaded in this session");

    await f.write(JSON.stringify({ hi: 1 }));
    assertEquals(f.exists, true);
    assert(f.size > 0);
    assert(f.modificationTime !== null);
    assertEquals(f.lastModified, f.modificationTime);
    assertEquals(f.creationTime, f.modificationTime);
    assertEquals(f.info().exists, true);
    assertEquals(await f.json(), { hi: 1 });
    assertEquals((await f.arrayBuffer()).byteLength, f.size);
    assertEquals(await f.base64(), f.base64Sync());
    assertEquals(f.textSync(), '{"hi":1}');

    // ArrayBuffer write + append + writeSync + invalid write rejection
    const ab = new TextEncoder().encode("AB").buffer;
    await f.write(ab);
    await f.write("CD", { append: true });
    assertEquals(await f.text(), "ABCD");
    f.writeSync(bytesToBase64(new TextEncoder().encode("XY")), {
      encoding: FS.EncodingType.Base64,
    });
    assertEquals(f.textSync(), "XY");

    // Digest & preview
    const sha = await f.digest("SHA-256");
    assertEquals(sha.length, 64);
    await assertRejects(() => f.digest("MD5"), Error, "MD5");
    assertEquals(await f.canPreview(), false);
    await assertRejects(() => f.preview({ title: "x" }), Error, "File.preview");

    // Copy, move, rename on File and Directory
    const destFile = new FS.File(base, "copy.json");
    await f.copy(destFile);
    assertEquals(await destFile.text(), "XY");
    await assertRejects(() => f.copy(destFile), Error, "already exists");
    await f.copy(destFile, { overwrite: true });
    await destFile.move(sub);
    assertEquals(destFile.uri, sub.uri + "copy.json");
    destFile.rename("renamed.json");
    assertEquals(destFile.name, "renamed.json");

    // Non-backing URI (blob:) reads as exists and delete is a no-op
    const blobFile = new FS.File("blob:https://example.test/1");
    assertEquals(blobFile.exists, true);
    blobFile.delete();

    // Directory list, listAsRecords, size, info, rename, copy, move
    assert(base.list().length >= 2);
    assert(base.listAsRecords().some((r) => r.isDirectory));
    assert((base.size ?? 0) > 0);
    assertEquals(base.info().exists, true);

    sub.rename("sub2");
    assertEquals(sub.name, "sub2");
    const subCopy = new FS.Directory(base, "sub_copy");
    await sub.copy(subCopy);
    assertEquals(subCopy.exists, true);
    const movedTarget = new FS.Directory(base, "sub_moved");
    movedTarget.create();
    await subCopy.move(movedTarget);
    assertEquals(subCopy.name, "sub_copy");
    assertEquals(subCopy.parentDirectory.name, "sub_moved");

    // File.downloadFileAsync
    await withGlobals({
      fetch: (u: string) =>
        String(u).includes("404")
          ? Promise.resolve(new Response("no", { status: 404 }))
          : Promise.resolve(new Response("hello-dl", { status: 200 })),
    }, async () => {
      const dl1 = await FS.File.downloadFileAsync("https://dl.test/pic.txt", base);
      assertEquals(dl1.name, "pic.txt");
      assertEquals(await dl1.text(), "hello-dl");
      await assertRejects(
        () => FS.File.downloadFileAsync("https://dl.test/pic.txt", base),
        Error,
        "already exists",
      );
      const dl2 = await FS.File.downloadFileAsync("https://dl.test/", base, { idempotent: true });
      assertEquals(dl2.name, "download");
      const dl3 = await FS.File.downloadFileAsync(
        "https://dl.test/pic.txt",
        new FS.File(base, "explicit.txt"),
      );
      assertEquals(dl3.name, "explicit.txt");
      await assertRejects(
        () => FS.File.downloadFileAsync("https://dl.test/404", base),
        Error,
        "HTTP 404",
      );
    });

    // Cleanup and flush queued FS writes while Filesystem plugin is still installed
    f.delete();
    base.delete();
    await tick();
  }, { localStorage: fakeStorage });

  // Deprecated legacy top-level functions (silence console.warn while testing)
  const origWarn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    await assertRejects(() => FS.getInfoAsync("u"), Error, "getInfoAsync");
    await assertRejects(() => FS.readAsStringAsync("u"), Error, "readAsStringAsync");
    await assertRejects(() => FS.getContentUriAsync("u"), Error, "getContentUriAsync");
    await assertRejects(() => FS.writeAsStringAsync("u", "c"), Error, "writeAsStringAsync");
    await assertRejects(() => FS.deleteAsync("u"), Error, "deleteAsync");
    await assertRejects(
      () => FS.deleteLegacyDocumentDirectoryAndroid(),
      Error,
      "deleteLegacyDocumentDirectoryAndroid",
    );
    await assertRejects(() => FS.moveAsync({ from: "a", to: "b" }), Error, "moveAsync");
    await assertRejects(() => FS.copyAsync({ from: "a", to: "b" }), Error, "copyAsync");
    await assertRejects(() => FS.makeDirectoryAsync("u"), Error, "makeDirectoryAsync");
    await assertRejects(() => FS.readDirectoryAsync("u"), Error, "readDirectoryAsync");
    await assertRejects(() => FS.getFreeDiskStorageAsync(), Error, "getFreeDiskStorageAsync");
    await assertRejects(() => FS.getTotalDiskCapacityAsync(), Error, "getTotalDiskCapacityAsync");
    await assertRejects(() => FS.downloadAsync("a", "b"), Error, "downloadAsync");
    await assertRejects(() => FS.uploadAsync("a", "b"), Error, "uploadAsync");
    assertThrows(() => FS.createDownloadResumable("a", "b"), Error, "createDownloadResumable");
    assertThrows(() => FS.createUploadTask("a", "b"), Error, "createUploadTask");
    assertEquals(warnings.length, 16);
  } finally {
    console.warn = origWarn;
  }
});

// ============================================================================
// 10 & 11. src/expo/media-library.ts & src/expo/media-library-legacy.ts
// ============================================================================

import * as ML from "../src/expo/media-library.ts";
import * as MLLegacy from "../src/expo/media-library-legacy.ts";

Deno.test("expo-media-library & legacy: Asset, Album, Query, permissions, listing, saving, unavailable rejections", async () => {
  assertEquals(await MLLegacy.isAvailableAsync(), false);

  const albumList: Array<{ identifier: string; name: string; type?: string }> = [
    { identifier: "alb-1", name: "Trips", type: "user" },
    { identifier: "alb-smart", name: "Favorites", type: "smart" },
    { identifier: "alb-android", name: "Downloads" },
  ];
  const mediaPlugin = fakePlugin([
    "savePhoto",
    "saveVideo",
    "getAlbums",
    "createAlbum",
    "getMedias",
  ], {
    savePhoto: { identifier: "photo-id-1", filePath: "/photos/p1.jpg" },
    saveVideo: { identifier: "video-id-1", filePath: "/videos/v1.mp4" },
    getAlbums: { albums: albumList },
    getMedias: {
      medias: [
        {
          identifier: "m-img",
          data: "data:image/jpeg;base64,AA==",
          creationDate: "2026-01-01T00:00:00Z",
          fullWidth: 100,
          fullHeight: 200,
        },
        {
          identifier: "m-vid",
          data: "data:image/jpeg;base64,BB==",
          creationDate: "not-a-date",
          duration: 12.5,
          fullWidth: 1280,
          fullHeight: 720,
        },
      ],
    },
  });
  mediaPlugin.plugin.createAlbum = (arg: unknown) => {
    const { name } = arg as { name: string };
    albumList.push({ identifier: `alb-${name}`, name, type: "user" });
    return Promise.resolve();
  };

  let permState = "granted";
  const cameraPermPlugin = fakePlugin(["checkPermissions", "requestPermissions"], {});
  cameraPermPlugin.plugin.checkPermissions = () => {
    if (permState === "throw") return Promise.reject(new Error("err"));
    return Promise.resolve({ photos: permState });
  };
  cameraPermPlugin.plugin.requestPermissions = () => Promise.resolve({ photos: permState });

  await inShell("ios", { Media: mediaPlugin.plugin, Camera: cameraPermPlugin.plugin }, async () => {
    assertEquals(await MLLegacy.isAvailableAsync(), true);

    // Permissions states: granted, limited, denied, prompt, throw
    permState = "granted";
    assertEquals((await MLLegacy.getPermissionsAsync()).accessPrivileges, "all");
    permState = "limited";
    assertEquals((await MLLegacy.requestPermissionsAsync()).accessPrivileges, "limited");
    permState = "denied";
    assertEquals((await MLLegacy.getPermissionsAsync()).status, MLLegacy.PermissionStatus.DENIED);
    permState = "prompt";
    assertEquals(
      (await MLLegacy.getPermissionsAsync()).status,
      MLLegacy.PermissionStatus.UNDETERMINED,
    );
    permState = "throw";
    assertEquals(
      (await MLLegacy.getPermissionsAsync()).status,
      MLLegacy.PermissionStatus.UNDETERMINED,
    );
    permState = "granted";

    // usePermissions hook
    let permHook: Any = null;
    const pm = mount(() => {
      permHook = MLLegacy.usePermissions({ get: true });
      return h("div", null);
    });
    await tick();
    assertEquals(permHook[0]?.granted, true);
    pm.root.unmount();
    await passiveSettled();

    // --- Class API (media-library.ts) ---
    const trips = (await ML.Album.get("Trips"))!;
    assertEquals(trips.id, "alb-1");
    assertEquals(await trips.getTitle(), "Trips");
    assertEquals(await ML.Album.get("Nonexistent"), null);

    const allAlbums = await ML.Album.getAll();
    assertEquals(allAlbums.length, 3);
    const meta = await ML.Album.getAlbumsMetadata();
    assertEquals(meta.map((m) => m.type), [ML.AlbumType.ALBUM, ML.AlbumType.SMART_ALBUM, null]);
    const smart = await ML.Album.getSmartAlbums();
    assertEquals(smart.map((a) => a.id), ["alb-smart"]);

    // Album constructed by id directly (uncached title/type + missing album throws)
    const byIdSmart = new ML.Album("alb-smart");
    assertEquals(await byIdSmart.getTitle(), "Favorites");
    assertEquals(await byIdSmart.getType(), ML.AlbumType.SMART_ALBUM);
    assertEquals(await new ML.Album("alb-android").getType(), ML.AlbumType.ALBUM);
    await assertRejects(() => new ML.Album("missing").getTitle(), Error, "not found");
    await assertRejects(() => new ML.Album("missing").getType(), Error, "not found");

    const createdAlb = await ML.Album.create("Receipts", ["file:///a.jpg", "file:///b.mp4"]);
    assertEquals(await createdAlb.getTitle(), "Receipts");
    const albAssets = await trips.getAssets();
    assertEquals(albAssets.length, 2);

    // Asset.create (photo & video) & getters
    const savedPhoto = await ML.Asset.create("file:///pic.jpg", trips);
    assertEquals(savedPhoto.id, "photo-id-1");
    assertEquals(await savedPhoto.getMediaType(), ML.MediaType.IMAGE);
    assertEquals(await savedPhoto.getFilename(), "p1.jpg");
    assertEquals(await savedPhoto.getUri(), "/photos/p1.jpg");
    assertEquals(await savedPhoto.getMediaSubtypes(), []);
    assert(await savedPhoto.getCreationTime() !== null);
    assertEquals(await savedPhoto.getModificationTime(), await savedPhoto.getCreationTime());
    assertEquals(await savedPhoto.getDuration(), null);

    const savedVideo = await ML.Asset.create("file:///clip.mp4");
    assertEquals(await savedVideo.getMediaType(), ML.MediaType.VIDEO);

    // Listed assets getters (width/height/duration)
    assertEquals(await albAssets[0].getWidth(), 100);
    assertEquals(await albAssets[0].getHeight(), 200);
    assertEquals(await albAssets[1].getDuration(), 12.5);
    assertEquals(await albAssets[1].getMediaType(), ML.MediaType.VIDEO);

    // Bare Asset without facts
    const bare = new ML.Asset("bare-1");
    assertEquals(await bare.getCreationTime(), null);
    assertEquals(await bare.getDuration(), null);
    assertEquals(await bare.getFilename(), "bare-1");
    assertEquals(await bare.getMediaType(), ML.MediaType.UNKNOWN);
    await assertRejects(() => bare.getWidth(), Error, "Asset.getWidth");
    await assertRejects(() => bare.getHeight(), Error, "Asset.getHeight");
    await assertRejects(() => bare.getUri(), Error, "Asset.getUri");

    // Unavailable Asset & Album & top-level calls
    await assertRejects(() => bare.getLivePhotoVideoUri(), Error);
    await assertRejects(() => bare.getIsInCloud(), Error);
    await assertRejects(() => bare.getOrientation(), Error);
    await assertRejects(() => bare.getShape(), Error);
    await assertRejects(() => bare.getInfo(), Error);
    await assertRejects(() => bare.getAlbums(), Error);
    await assertRejects(() => bare.getLocation(), Error);
    await assertRejects(() => bare.getExif(), Error);
    await assertRejects(() => bare.delete(), Error);
    await assertRejects(() => bare.getFavorite(), Error);
    await assertRejects(() => bare.setFavorite(true), Error);
    await assertRejects(() => ML.Asset.delete([bare]), Error);
    await assertRejects(() => trips.delete(), Error);
    await assertRejects(() => trips.add(bare), Error);
    await assertRejects(() => trips.removeAssets([bare]), Error);
    await assertRejects(() => ML.Album.delete([trips]), Error);
    await assertRejects(() => ML.presentPermissionsPicker(), Error);

    // Query builder
    const q = new ML.Query()
      .eq(ML.AssetField.MEDIA_TYPE, ML.MediaType.IMAGE)
      .eq(ML.AssetField.WIDTH, 100)
      .within(ML.AssetField.MEDIA_TYPE, [ML.MediaType.VIDEO])
      .within(ML.AssetField.HEIGHT, [200])
      .gt(ML.AssetField.WIDTH, 10)
      .gte(ML.AssetField.WIDTH, 10)
      .lt(ML.AssetField.WIDTH, 9999)
      .lte(ML.AssetField.WIDTH, 9999)
      .orderBy([])
      .limit(10)
      .offset(1)
      .album(trips);
    const qRes = await q.exe();
    assertEquals(qRes.length, 1);
    assertEquals(qRes[0].id, "m-vid");
    await new ML.Query().eq(ML.AssetField.MEDIA_TYPE, ML.MediaType.IMAGE).exe();
    await new ML.Query().within(ML.AssetField.MEDIA_TYPE, [ML.MediaType.IMAGE, ML.MediaType.VIDEO])
      .exe();
    await assertRejects(() => q.exeForMetadata(), Error, "Query.exeForMetadata");

    // --- Legacy API (media-library-legacy.ts) ---
    await MLLegacy.saveToLibraryAsync("file:///a.png");
    await MLLegacy.saveToLibraryAsync("file:///a.mov");

    const legAsset1 = await MLLegacy.createAssetAsync("file:///p.jpg");
    assertEquals(legAsset1.mediaType, "photo");
    const legAsset2 = await MLLegacy.createAssetAsync("file:///v.mp4", "alb-1");
    assertEquals(legAsset2.mediaType, "video");
    const legAlb = (await MLLegacy.getAlbumAsync("Trips"))!;
    assertEquals(legAlb.title, "Trips");
    assertEquals(await MLLegacy.getAlbumAsync("NoSuch"), null);
    await MLLegacy.createAssetAsync("file:///p2.jpg", legAlb);

    const noSmart = await MLLegacy.getAlbumsAsync();
    assert(noSmart.every((a) => a.type !== "smartAlbum"));
    const withSmart = await MLLegacy.getAlbumsAsync({ includeSmartAlbums: true });
    assert(withSmart.some((a) => a.type === "smartAlbum"));

    const madeLegAlb = await MLLegacy.createAlbumAsync("Vacay", undefined, false, "file:///v.jpg");
    assertEquals(madeLegAlb.title, "Vacay");

    const page1 = await MLLegacy.getAssetsAsync({ album: legAlb, mediaType: "video", first: 5 });
    assertEquals(page1.assets[0].albumId, "alb-1");
    assertEquals(page1.hasNextPage, false);
    assertEquals(page1.endCursor, "m-vid");
    await MLLegacy.getAssetsAsync({ album: "alb-1", mediaType: ["photo", "video"] });
    await MLLegacy.getAssetsAsync();

    // Legacy unavailable + no-ops
    await assertRejects(() => MLLegacy.presentPermissionsPickerAsync(), Error);
    await assertRejects(() => MLLegacy.addAssetsToAlbumAsync("a", "b"), Error);
    await assertRejects(() => MLLegacy.removeAssetsFromAlbumAsync("a", "b"), Error);
    await assertRejects(() => MLLegacy.deleteAssetsAsync("a"), Error);
    await assertRejects(() => MLLegacy.getAssetInfoAsync("a"), Error);
    await assertRejects(() => MLLegacy.getAssetContentUriAsync("a"), Error);
    await assertRejects(() => MLLegacy.deleteAlbumsAsync("b"), Error);
    await assertRejects(() => MLLegacy.getMomentsAsync(), Error);
    await assertRejects(() => MLLegacy.setAssetFavoriteAsync("a", true), Error);
    assertEquals(await MLLegacy.albumNeedsMigrationAsync("alb-1"), false);
    await MLLegacy.migrateAlbumIfNeededAsync("alb-1");
    const sub = MLLegacy.addListener(() => {});
    MLLegacy.removeSubscription(sub);
    MLLegacy.removeAllListeners();
  });
});

// ============================================================================
// 12. src/expo/video.ts
// ============================================================================

import * as Video from "../src/expo/video.ts";

Deno.test("expo-video: VideoPlayer element & events, useVideoPlayer, WebVideoView, NativeViewSlot video handoff", async () => {
  // Statics
  assertEquals(Video.isPictureInPictureSupported(), false);
  await Video.clearVideoCacheAsync();
  await Video.setVideoCacheSizeAsync(1024);
  assertEquals(Video.getCurrentVideoCacheSize(), 0);

  // Build fake DOM where <video> has full media element behavior
  const { doc, container } = makeDom();
  const origCreate = doc.createElement.bind(doc);
  const videos: Any[] = [];
  doc.createElement = (tag: string) => {
    const el = origCreate(tag) as Any;
    if (tag.toLowerCase() === "video") {
      el.paused = true;
      el.ended = false;
      el.loop = false;
      el.muted = false;
      el.volume = 1;
      el.playbackRate = 1;
      el.currentTime = 0;
      el.duration = Number.NaN;
      el.buffered = { length: 1, end: () => 5 };
      el.play = () => {
        el.paused = false;
        return Promise.resolve();
      };
      el.pause = () => {
        el.paused = true;
      };
      videos.push(el);
    }
    return el;
  };

  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:vid-1";
  URL.revokeObjectURL = () => {};

  try {
    await withGlobals({ document: doc }, async () => {
      const p = Video.createVideoPlayer("https://cdn.test/clip.mp4");
      assertEquals(p.status, "idle");
      assertEquals(p.playing, false);
      assertEquals(p.duration, 0);
      assertEquals(p.currentTime, 0);

      const events: string[] = [];
      const s1 = p.addListener("statusChange", (e) => events.push(`status:${e.status}`));
      const s2 = p.addListener("playingChange", (e) => events.push(`playing:${e.isPlaying}`));
      const s3 = p.addListener(
        "timeUpdate",
        (e) => events.push(`time:${e.currentTime}/${e.bufferedPosition}`),
      );
      const s4 = p.addListener("playToEnd", () => events.push("end"));
      const s5 = p.addListener("sourceChange", () => events.push("src"));

      const v = p.element as Any;
      assertEquals(v.src, "https://cdn.test/clip.mp4");
      p.muted = true;
      p.loop = false;
      p.volume = 0.5;
      p.playbackRate = 1.5;
      assertEquals(p.muted, true);
      assertEquals(p.loop, false);
      assertEquals(p.volume, 0.5);
      assertEquals(p.playbackRate, 1.5);

      v.duration = 30;
      assertEquals(p.duration, 30);
      p.play();
      assertEquals(p.playing, true);
      p.seekBy(10);
      assertEquals(p.currentTime, 10);
      p.replay();
      assertEquals(p.currentTime, 0);
      p.pause();

      v.dispatch("loadstart");
      v.dispatch("loadeddata");
      v.dispatch("play");
      v.currentTime = 3;
      v.dispatch("timeupdate");
      v.buffered = { length: 0, end: () => 0 };
      v.dispatch("timeupdate");
      v.dispatch("pause");
      v.dispatch("ended");
      v.dispatch("error");
      assert(events.includes("status:loading"));
      assert(events.includes("status:readyToPlay"));
      assert(events.includes("status:error"));
      assert(events.includes("playing:true"));
      assert(events.includes("playing:false"));
      assert(events.includes("time:3/5"));
      assert(events.includes("end"));

      // replaceAsync with null -> idle, then with object source
      await p.replaceAsync(null);
      assertEquals(p.status, "idle");
      await p.replaceAsync({ uri: "https://cdn.test/other.mp4" });
      assert(events.includes("src"));

      s1.remove();
      s2.remove();
      s3.remove();
      s4.remove();
      s5.remove();
      p.release();

      // useVideoPlayer + WebVideoView on web (no native video plugin)
      let srcUrl: Video.VideoSource = "https://cdn.test/v1.mp4";
      let hookPlayer: Video.VideoPlayer | null = null;
      let setupCalled = 0;
      const webView = mountInDoc(doc, container, () => {
        hookPlayer = Video.useVideoPlayer(srcUrl, (pl) => {
          setupCalled++;
          pl.muted = true;
        });
        return h(Video.VideoView as Any, {
          player: hookPlayer,
          nativeControls: true,
          contentFit: "cover",
          allowsFullscreen: false,
          style: { width: 320, height: 180 },
        });
      });
      await tick();
      assertEquals(setupCalled, 1);
      // Changing source calls player.replace
      srcUrl = "https://cdn.test/v2.mp4";
      webView.rerender();
      await tick();
      // Mutating loop/muted refreshes VideoView
      hookPlayer!.loop = true;
      await tick();
      webView.root.unmount();
      await passiveSettled();

      // Backing file source renders WebVideoView directly & loads via displayUrl
      const fsStore = new Map<string, string>();
      const vidFsPlugin = {
        writeFile: ({ path, data }: { path: string; data: string }) => {
          fsStore.set(path, data);
          return Promise.resolve({ uri: path });
        },
        readFile: ({ path }: { path: string }) =>
          Promise.resolve({ data: fsStore.get(path) ?? "" }),
        deleteFile: ({ path }: { path: string }) => {
          fsStore.delete(path);
          return Promise.resolve();
        },
        mkdir: () => Promise.resolve(),
        rmdir: () => Promise.resolve(),
      };
      await inShell("ios", { Filesystem: vidFsPlugin }, async () => {
        const localFile = new FS.File("file:///documents/local.mp4");
        await localFile.write(new Uint8Array([0, 1, 2]));
        const localP = Video.createVideoPlayer(localFile.uri);
        const localView = mountInDoc(
          doc,
          container,
          () => h(Video.VideoView as Any, { player: localP }),
        );
        await tick();
        localView.root.unmount();
        localP.release();
        localFile.delete();
        await tick();
      });

      // Native video view handoff via DenextNativeViews
      let createdId = "";
      const nvPlugin = fakePlugin(["types", "create", "update", "setProps", "command", "destroy"], {
        types: { types: ["video"] },
        create: { placement: "under" },
        update: undefined,
        setProps: undefined,
        command: undefined,
        destroy: undefined,
      });
      const origCreateNv = nvPlugin.plugin.create;
      nvPlugin.plugin.create = (arg: unknown) => {
        createdId = (arg as { id: string }).id;
        return origCreateNv(arg);
      };

      const { doc: nvDoc, container: nvContainer } = makeDom();
      nvDoc.createElement = doc.createElement;
      const winTarget = new Target();
      await inShell("ios", { DenextNativeViews: nvPlugin.plugin }, async () => {
        const np = Video.createVideoPlayer("https://cdn.test/native.mp4");
        np.currentTime = 4;
        np.play();
        const nvEvents: string[] = [];
        np.addListener("statusChange", (e) => nvEvents.push(`s:${e.status}`));
        np.addListener("playingChange", (e) => nvEvents.push(`p:${e.isPlaying}`));
        np.addListener("playToEnd", () => nvEvents.push("end"));

        const nvMount = mountInDoc(nvDoc, nvContainer, () =>
          h(Video.VideoView as Any, {
            player: np,
            nativeControls: true,
            contentFit: "contain",
            style: { width: 300, height: 200 },
          }));
        await nativeIn(nvContainer);
        await tick();

        // Commands go through native link
        np.currentTime = 12;
        np.pause();
        np.play();
        assertEquals(np.currentTime, 12);

        // Native events update player state
        nvPlugin.fire("nativeViewEvent", { id: createdId, name: "ready", data: { duration: 45 } });
        assertEquals(np.duration, 45);
        assertEquals(np.status, "readyToPlay");
        nvPlugin.fire("nativeViewEvent", { id: createdId, name: "play", data: {} });
        assertEquals(np.playing, true);
        nvPlugin.fire("nativeViewEvent", { id: createdId, name: "pause", data: {} });
        assertEquals(np.playing, false);
        nvPlugin.fire("nativeViewEvent", { id: createdId, name: "ended", data: {} });
        nvPlugin.fire("nativeViewEvent", {
          id: createdId,
          name: "error",
          data: { message: "bad" },
        });
        assert(nvEvents.includes("s:readyToPlay"));
        assert(nvEvents.includes("p:true"));
        assert(nvEvents.includes("p:false"));
        assert(nvEvents.includes("end"));
        assert(nvEvents.includes("s:error"));

        nvMount.root.unmount();
        np.release();
        await passiveSettled();
        await until(
          () => nvPlugin.calls.some(([m]) => m === "destroy"),
          "parked video view destroy",
        );
      }, {
        document: nvDoc,
        window: Object.assign(winTarget, {
          innerWidth: 400,
          innerHeight: 800,
          devicePixelRatio: 2,
          getComputedStyle: () => ({
            overflow: "visible",
            overflowX: "visible",
            overflowY: "visible",
            position: "static",
          }),
          requestAnimationFrame: () => 1,
          cancelAnimationFrame: () => {},
        }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      });
    });
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

// ============================================================================
// 13. src/expo/audio.ts
// ============================================================================

import * as Audio from "../src/expo/audio.ts";
import { resetNowPlayingForTesting } from "../src/mobile/now-playing.ts";

Deno.test("expo-audio: AudioPlayer, lock screen controls, hooks, AudioRecorder metering/lifecycle, mode, native-only stubs", async () => {
  // Native-only stand-ins and AudioModule rejections
  assertThrows(() => new Audio.AudioPlaylist([], 500, "none"), Error);
  assertThrows(
    () => new Audio.AudioStream({ sampleRate: 44100, channels: 1, encoding: "pcm" }),
    Error,
  );
  assertThrows(() => new Audio.NativeAudioModule(), Error);
  await assertRejects(() => Audio.AudioModule.requestNotificationPermissionsAsync(), Error);
  await assertRejects(() => Audio.AudioModule.preload("a", 1), Error);
  await assertRejects(() => Audio.AudioModule.clearPreloadedSource("a"), Error);
  await assertRejects(() => Audio.AudioModule.clearAllPreloadedSources(), Error);
  await assertRejects(() => Audio.AudioModule.getPreloadedSources(), Error);

  // Audio mode & permissions
  await Audio.setIsAudioActiveAsync(true);
  await Audio.setAudioModeAsync({});
  await Audio.setAudioModeAsync({ shouldPlayInBackground: true, interruptionMode: "duckOthers" });
  await Audio.setAudioModeAsync({ interruptionModeAndroid: "doNotMix" });
  await Audio.setAudioModeAsync({
    shouldPlayInBackground: false,
    interruptionMode: "mixWithOthers",
  });

  // Fake Audio element & MediaSession for player + lock screen
  const audioEls: Any[] = [];
  class FakeAudio extends Target {
    preload = "";
    src = "";
    paused = true;
    ended = false;
    muted = false;
    loop = false;
    volume = 1;
    playbackRate = 1;
    currentTime = 0;
    duration = 120;
    readyState = 4;
    constructor() {
      super();
      audioEls.push(this);
    }
    play() {
      this.paused = false;
      this.fire("play");
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.fire("pause");
    }
    removeAttribute(name: string) {
      if (name === "src") this.src = "";
    }
  }

  const sessionHandlers = new Map<string, Any>();
  const fakeMediaSession = {
    metadata: null as unknown,
    playbackState: "none",
    setActionHandler: (action: string, fn: Any) => {
      if (fn) sessionHandlers.set(action, fn);
      else sessionHandlers.delete(action);
    },
    setPositionState: () => {},
  };

  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const revokedUrls: string[] = [];
  let urlN = 0;
  URL.createObjectURL = () => `blob:aud-${++urlN}`;
  URL.revokeObjectURL = (u: string) => void revokedUrls.push(u);

  try {
    resetNowPlayingForTesting();
    await withGlobals({
      Audio: FakeAudio,
      navigator: {
        mediaSession: fakeMediaSession,
        permissions: { query: () => Promise.resolve({ state: "granted" }) },
        mediaDevices: {
          getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => {} }] }),
        },
      },
      MediaMetadata: class {
        constructor(public init: unknown) {}
      },
    }, async () => {
      assertEquals((await Audio.getRecordingPermissionsAsync()).granted, true);
      assertEquals((await Audio.requestRecordingPermissionsAsync()).granted, true);

      // Player getters/setters, replace, ended, buffering, lock screen controls
      const p1 = Audio.createAudioPlayer("https://cdn.test/song.mp3");
      const p2 = Audio.createAudioPlayer(null);
      p1.muted = true;
      p1.loop = true;
      p1.volume = 0.7;
      p1.playbackRate = 1.25;
      assertEquals(p1.muted, true);
      assertEquals(p1.loop, true);
      assertEquals(p1.volume, 0.7);
      assertEquals(p1.playbackRate, 1.25);

      const el = audioEls[0];
      el.readyState = 2;
      p1.play();
      assertEquals(p1.isBuffering, true);
      assertEquals(p1.currentStatus.playbackState, "playing");
      el.fire("ended");
      assertEquals(p1.currentStatus.didJustFinish, true);
      assertEquals(p1.currentStatus.playbackState, "ended");

      // Lock screen activation, metadata updates, controls (play/pause/seek/seekForward/seekBackward)
      p1.setActiveForLockScreen(
        true,
        { title: "Track 1", artist: "Artist" },
        { showSeekForward: true, showSeekBackward: true },
      );
      p1.updateLockScreenMetadata({ title: "Track 1 Updated" });
      p2.updateLockScreenMetadata({ title: "Ignored" }); // not active
      await settle();

      sessionHandlers.get("play")?.();
      sessionHandlers.get("seekto")?.({ seekTime: 25 });
      assertEquals(p1.currentTime, 25);
      sessionHandlers.get("seekforward")?.({ seekOffset: 15 });
      assertEquals(p1.currentTime, 40);
      sessionHandlers.get("seekbackward")?.({ seekOffset: 10 });
      assertEquals(p1.currentTime, 30);
      sessionHandlers.get("pause")?.();
      assertEquals(p1.playing, false);

      // Live stream option & turning off lock screen
      p1.setActiveForLockScreen(true, { title: "Live" }, { isLiveStream: true });
      p1.setActiveForLockScreen(false);
      p1.clearLockScreenControls();

      // Replace with null and backing file (exercises displayUrl + revokeObjectURL)
      p1.replace(null);
      assertEquals(el.src, "");

      const fsStore = new Map<string, string>();
      const fsPlugin = {
        writeFile: ({ path, data }: { path: string; data: string }) => {
          fsStore.set(path, data);
          return Promise.resolve({ uri: path });
        },
        readFile: ({ path }: { path: string }) =>
          Promise.resolve({ data: fsStore.get(path) ?? "" }),
        deleteFile: ({ path }: { path: string }) => {
          fsStore.delete(path);
          return Promise.resolve();
        },
        mkdir: () => Promise.resolve(),
        rmdir: () => Promise.resolve(),
      };
      await inShell("ios", { Filesystem: fsPlugin }, async () => {
        const af = new FS.File("file:///documents/clip.mp3");
        await af.write(new Uint8Array([1, 2, 3]));
        p1.replace(af.uri);
        await tick();
        assertMatch(el.src, /^blob:aud-/);
        p1.remove();
        assert(revokedUrls.some((u) => u.startsWith("blob:aud-")));
        af.delete();
        await tick();
      });
      p2.remove();

      // Hooks: useAudioPlayer & useAudioPlayerStatus
      let src: Audio.AudioSource = "https://cdn.test/a.mp3";
      const hookStatus: { current: Audio.AudioStatus | null } = { current: null };
      let hookP: Audio.AudioPlayer | null = null;
      const hm = mount(() => {
        hookP = Audio.useAudioPlayer(src);
        hookStatus.current = Audio.useAudioPlayerStatus(hookP);
        return h("div", null);
      });
      await tick();
      assertEquals(hookStatus.current?.playing, false);
      src = { uri: "https://cdn.test/b.mp3" };
      hm.rerender();
      await tick();
      hookP!.play();
      await tick();
      assertEquals(hookStatus.current?.playing, true);
      hm.root.unmount();
      await passiveSettled();
    });

    // AudioRecorder: metering, pause/resume, stop, error, release, hooks
    let lastRec: Any = null;
    class FakeMediaRecorder {
      static isTypeSupported = (m: string) => m === "audio/webm";
      state: "inactive" | "recording" | "paused" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public stream: unknown, public options?: unknown) {
        lastRec = this;
      }
      start() {
        this.state = "recording";
      }
      pause() {
        this.state = "paused";
      }
      resume() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }

    let sampleValue = 0.5;
    class FakeAudioContext {
      closed = false;
      createAnalyser() {
        return {
          fftSize: 8,
          getFloatTimeDomainData: (arr: Float32Array) => arr.fill(sampleValue),
        };
      }
      createMediaStreamSource() {
        return { connect: () => {} };
      }
      close() {
        this.closed = true;
        return Promise.resolve();
      }
    }

    await withGlobals({
      MediaRecorder: FakeMediaRecorder,
      AudioContext: FakeAudioContext,
      navigator: {
        mediaDevices: {
          getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => {} }] }),
        },
      },
    }, async () => {
      const outcomes: Audio.RecordingStatus[] = [];
      const rec = new Audio.AudioRecorder(
        Audio.RecordingPresets.HIGH_QUALITY,
        (s) => outcomes.push(s),
      );
      assertThrows(() => rec.record(), Error, "prepareToRecordAsync");
      rec.pause(); // no-op when not recording
      await rec.stop(); // no-op when inactive

      await rec.prepareToRecordAsync({
        ...Audio.RecordingPresets.HIGH_QUALITY,
        isMeteringEnabled: true,
      });
      rec.record();
      assertEquals(rec.isRecording, true);
      assert(rec.currentTime >= 0);

      // Metering with nonzero signal & silent signal
      sampleValue = 0.5;
      const st1 = rec.getStatus();
      assert(st1.metering !== undefined && st1.metering > -160);
      sampleValue = 0;
      assertEquals(rec.getStatus().metering, -160);

      // Pause & resume
      rec.pause();
      assertEquals(rec.isRecording, false);
      rec.record();
      assertEquals(rec.isRecording, true);

      // Chunk + error callback + stop
      lastRec.ondataavailable?.({ data: new Blob(["abc"]) });
      lastRec.onerror?.();
      assertEquals(outcomes.at(-1)?.hasError, true);

      await rec.stop();
      assertMatch(rec.uri ?? "", /^blob:aud-/);
      assertEquals(outcomes.at(-1)?.isFinished, true);

      // Prepare without AudioContext + release while recording
      await withGlobals({ AudioContext: undefined }, async () => {
        await rec.prepareToRecordAsync({ isMeteringEnabled: true });
        rec.record();
        rec.release();
      });

      // Hooks: useAudioRecorder + useAudioRecorderState
      const recState: { current: Audio.RecorderState | null } = { current: null };
      const rm = mount(() => {
        const r = Audio.useAudioRecorder(Audio.RecordingPresets.LOW_QUALITY);
        recState.current = Audio.useAudioRecorderState(r, 10);
        return h("div", null);
      });
      await new Promise((r) => setTimeout(r, 25));
      flushSync();
      assertEquals(recState.current?.isRecording, false);
      rm.root.unmount();
      await passiveSettled();
    });
  } finally {
    resetNowPlayingForTesting();
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

// ============================================================================
// 14. src/expo/image.ts
// ============================================================================

import * as ExpoImage from "../src/expo/image.ts";

Deno.test("expo-image: ImageBackground, ref handle, cache policies, error paths, blobSize/canvas fallbacks, useImage retry", async () => {
  assertThrows(() => new ExpoImage.ImageNativeModule(), Error);

  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const revoked: string[] = [];
  let seq = 0;
  URL.createObjectURL = () => `blob:img-${++seq}`;
  URL.revokeObjectURL = (u: string) => void revoked.push(u);

  const store = new Map<string, Response>();
  let failCachesOpen = false;
  const fakeCaches = {
    open: () =>
      failCachesOpen ? Promise.reject(new Error("cache err")) : Promise.resolve({
        put: (k: string, r: Response) => Promise.resolve(void store.set(k, r)),
        match: (k: string) => Promise.resolve(store.get(k)?.clone()),
      }),
    delete: () => Promise.resolve(void store.clear()),
  };

  try {
    // Without Cache API
    await withGlobals({ caches: undefined, Image: undefined }, async () => {
      assertEquals(await ExpoImage.Image.clearDiskCache(), false);
      assertEquals(await ExpoImage.Image.getCachePathAsync("k"), null);
      assertEquals(await ExpoImage.Image.readFromCacheAsync("k"), null);
      await assertRejects(
        () => ExpoImage.Image.writeToCacheAsync("https://x/a.png", "k"),
        Error,
        "Cache API",
      );
      assertEquals(await ExpoImage.Image.prefetch("https://x/a.png", "memory"), false);
    });

    // blobSize fallback without createImageBitmap: no Image -> 0x0; Image onload -> dims; Image onerror -> rejects
    await withGlobals({
      createImageBitmap: undefined,
      Image: undefined,
      fetch: () =>
        Promise.resolve(
          new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "image/gif" } }),
        ),
    }, async () => {
      const ref0 = await ExpoImage.Image.loadAsync("https://x/noimg.gif");
      assertEquals([ref0.width, ref0.height, ref0.isAnimated], [0, 0, true]);
      ref0.release();
      assertEquals(ref0.uri, null);
    });

    let imgOutcome: "ok" | "err" = "ok";
    class FakeHtmlImg {
      naturalWidth = 50;
      naturalHeight = 25;
      width = 50;
      height = 25;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => imgOutcome === "ok" ? this.onload?.() : this.onerror?.());
      }
    }

    await withGlobals({
      createImageBitmap: undefined,
      Image: FakeHtmlImg,
      caches: fakeCaches,
      fetch: (u: string) => {
        if (String(u).includes("throw")) return Promise.reject(new Error("net"));
        if (String(u).includes("500")) return Promise.resolve(new Response("err", { status: 500 }));
        return Promise.resolve(
          new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "image/png" } }),
        );
      },
    }, async () => {
      await ExpoImage.Image.clearMemoryCache();
      await ExpoImage.Image.clearDiskCache();

      // loadAsync errors & success via FakeHtmlImg
      await assertRejects(() => ExpoImage.Image.loadAsync({}), Error, '"uri"');
      await assertRejects(() => ExpoImage.Image.loadAsync("https://x/500.png"), Error, "500");
      const loaded = await ExpoImage.Image.loadAsync("https://x/good.png");
      assertEquals([loaded.width, loaded.height], [50, 25]);
      imgOutcome = "err";
      await assertRejects(
        () => ExpoImage.Image.loadAsync("https://x/badimg.png"),
        Error,
        "Unable to load",
      );
      imgOutcome = "ok";

      // prefetch memory & disk failure branches
      assertEquals(await ExpoImage.Image.prefetch("https://x/mem.png", "memory"), true);
      imgOutcome = "err";
      assertEquals(await ExpoImage.Image.prefetch("https://x/500.png", "disk"), false);
      assertEquals(await ExpoImage.Image.prefetch("https://x/throw.png", "disk"), false);
      imgOutcome = "ok";

      // writeToCacheAsync errors
      await assertRejects(
        () => ExpoImage.Image.writeToCacheAsync(new ExpoImage.ImageRef(), "k"),
        Error,
        "no uri",
      );
      await assertRejects(
        () => ExpoImage.Image.writeToCacheAsync("https://x/500.png", "k"),
        Error,
        "500",
      );

      // Store in disk cache & test Image component with skipOnCacheHit ("memory" and "all"),
      // ImageHandle ref, contentPosition edge offsets, bare blurhash placeholder, thumbhash source,
      // onError, ImageBackground, and local backing file
      await ExpoImage.Image.writeToCacheAsync("https://x/cached.png", "https://x/cached.png");

      const ref: { current: ExpoImage.ImageHandle | null } = { current: null };
      const errs: string[] = [];
      const m1 = mount(() =>
        h(ExpoImage.ImageBackground as Any, {
          ref,
          source: [{ uri: "https://x/cached.png" }],
          placeholder: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
          contentPosition: { right: 4, bottom: "10%" },
          transition: { duration: 200, skipOnCacheHit: "all" },
          cachePolicy: "memory-disk",
          accessibilityElementsHidden: true,
          style: { width: 100, height: 100 },
          imageStyle: { opacity: 0.9 },
          onError: (e: { error: string }) => errs.push(e.error),
        }, h("span", null, "overlay"))
      );
      await tick();
      await ref.current!.startAnimating();
      await ref.current!.stopAnimating();
      await ref.current!.lockResourceAsync();
      await ref.current!.unlockResourceAsync();
      assertEquals(ref.current!.getAnimatableRef(), null);
      await ref.current!.reloadAsync();
      await tick();

      // Trigger error on inner img
      const bgDiv = m1.container.firstChild;
      const imgHost = bgDiv.firstChild;
      const imgEl = imgHost.childNodes.find((c: Any) => c.getAttribute("src")?.startsWith("blob:"));
      imgEl?.dispatch("error");
      flushSync();
      assertEquals(errs.length, 1);
      m1.root.unmount();

      // Memory cache hit with skipOnCacheHit: "memory" + string contentPosition + null effect transition
      const m2 = mount(() =>
        h(ExpoImage.Image as Any, {
          source: "https://x/cached.png",
          cachePolicy: "memory",
          contentPosition: "left top",
          transition: { duration: 200, skipOnCacheHit: "memory" },
        })
      );
      await tick();
      m2.root.unmount();

      // Thumbhash object source + number transition + failed cache open fallback
      failCachesOpen = true;
      const m3 = mount(() =>
        h(ExpoImage.Image as Any, {
          source: { thumbhash: btoa("\x01\x02\x03\x04\x05\x06\x07") },
          transition: { duration: 100, effect: null },
        })
      );
      const m4 = mount(() =>
        h(ExpoImage.Image as Any, {
          source: "https://x/fallback.png",
          cachePolicy: "disk",
          transition: 150,
        })
      );
      await tick();
      failCachesOpen = false;
      m3.root.unmount();
      m4.root.unmount();

      // Local backing file in Image
      const fsStore = new Map<string, string>();
      const fsPlugin = {
        writeFile: ({ path, data }: { path: string; data: string }) => {
          fsStore.set(path, data);
          return Promise.resolve({ uri: path });
        },
        readFile: ({ path }: { path: string }) =>
          Promise.resolve({ data: fsStore.get(path) ?? "" }),
        deleteFile: ({ path }: { path: string }) => {
          fsStore.delete(path);
          return Promise.resolve();
        },
        mkdir: () => Promise.resolve(),
        rmdir: () => Promise.resolve(),
      };
      await inShell("ios", { Filesystem: fsPlugin }, async () => {
        const f = new FS.File("file:///documents/pic.png");
        await f.write(new Uint8Array([1, 2, 3]));
        const ml = mount(() => h(ExpoImage.Image as Any, { source: f.uri }));
        await tick();
        ml.root.unmount();
        f.delete();
        await tick();
      });

      // useImage error + retry
      let failOnce = true;
      let retries = 0;
      const loadedRef: { current: ExpoImage.ImageRef | null } = { current: null };
      await withGlobals({
        fetch: () => {
          if (failOnce) {
            failOnce = false;
            return Promise.resolve(new Response("no", { status: 500 }));
          }
          return Promise.resolve(
            new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/png" } }),
          );
        },
      }, async () => {
        const mu = mount(() => {
          loadedRef.current = ExpoImage.useImage("https://x/retry.png", {
            onError: (_err, retry) => {
              retries++;
              retry();
            },
          });
          return h("div", null);
        });
        await tick(5);
        assertEquals(retries, 1);
        assert(loadedRef.current !== null);
        mu.root.unmount();
      });

      // generateBlurhashAsync / generateThumbhashAsync error & success paths (OffscreenCanvas + document canvas)
      ExpoImage.Image.configureCache({ maxMemoryCount: 10 });
      assertEquals(ExpoImage.imageCacheConfig(), { maxMemoryCount: 10 });
      assertEquals(
        await ExpoImage.Image.getCachePathAsync("https://x/cached.png"),
        "https://x/cached.png",
      );
      assertEquals(await ExpoImage.Image.getCachePathAsync("https://x/miss.png"), null);
      const fromCache = await ExpoImage.Image.readFromCacheAsync("https://x/cached.png");
      assert(fromCache !== null);
      fromCache!.release();

      await assertRejects(
        () =>
          ExpoImage.Image.generateBlurhashAsync(new ExpoImage.ImageRef(), { width: 4, height: 3 }),
        Error,
        "no uri",
      );
      await withGlobals({
        createImageBitmap: () => Promise.resolve({ width: 8, height: 8, close: () => {} }),
        OffscreenCanvas: undefined,
        document: undefined,
      }, async () => {
        await assertRejects(
          () =>
            ExpoImage.Image.generateBlurhashAsync("https://x/good.png", { width: 4, height: 3 }),
          Error,
          "canvas",
        );
      });
      class FakeOffscreen {
        constructor(public width: number, public height: number) {}
        getContext() {
          return {
            drawImage: () => {},
            getImageData: (_x: number, _y: number, w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4).fill(180),
            }),
          };
        }
      }
      await withGlobals({
        createImageBitmap: () => Promise.resolve({ width: 8, height: 8, close: () => {} }),
        OffscreenCanvas: FakeOffscreen,
      }, async () => {
        const bh = await ExpoImage.Image.generateBlurhashAsync("https://x/good.png", [4, 3]);
        assert(typeof bh === "string" && bh.length > 0);
        const th = await ExpoImage.Image.generateThumbhashAsync("https://x/good.png");
        assert(typeof th === "string" && th.length > 0);
      });

      await ExpoImage.Image.clearMemoryCache();
      await ExpoImage.Image.clearDiskCache();
      await passiveSettled();
    });
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

// ============================================================================
// 15. src/expo/camera.ts
// ============================================================================

import * as ExpoCamera from "../src/expo/camera.ts";

Deno.test("expo-camera: permissions, scanFromURLAsync, ScannerView, CameraView preview/capture/recording/progress/errors", async () => {
  assertThrows(() => new ExpoCamera.CameraNativeModule(), Error);
  assertEquals(ExpoCamera.CameraView.isDocumentScannerAvailable, false);
  assertEquals(await ExpoCamera.CameraView.scanDocumentAsync(), null);
  await ExpoCamera.CameraView.dismissScanner();

  // scanFromURLAsync without BarcodeDetector rejects; with BarcodeDetector succeeds
  await withGlobals({ BarcodeDetector: undefined }, async () => {
    await assertRejects(
      () => ExpoCamera.scanFromURLAsync("https://x/qr.png"),
      Error,
      "BarcodeDetector",
    );
  });
  class FakeBarcodeDetector {
    detect() {
      return Promise.resolve([
        { rawValue: "hello", format: "qr_code" },
        { rawValue: "custom", format: "unknown_fmt" },
      ]);
    }
  }
  await withGlobals({
    BarcodeDetector: FakeBarcodeDetector,
    createImageBitmap: () => Promise.resolve({}),
    fetch: () => Promise.resolve(new Response(new Uint8Array([1]))),
  }, async () => {
    const codes = await ExpoCamera.scanFromURLAsync("https://x/qr.png", ["qr"]);
    assertEquals(codes.map((c) => [c.type, c.data]), [["qr", "hello"], ["unknown_fmt", "custom"]]);
  });

  // Permissions: with scanner plugin vs browser
  const scannerPlugin = fakePlugin(["scanBarcode"], { scanBarcode: { ScanResult: "BAR-1" } });
  await inShell("ios", { CapacitorBarcodeScanner: scannerPlugin.plugin }, async () => {
    assertEquals((await ExpoCamera.Camera.getCameraPermissionsAsync()).granted, true);
    assertEquals((await ExpoCamera.Camera.requestCameraPermissionsAsync()).granted, true);
    assertEquals(ExpoCamera.CameraView.isModernBarcodeScannerAvailable, true);
    assertEquals(await ExpoCamera.CameraView.isAvailableAsync(), true);

    // launchScanner + onModernBarcodeScanned
    const scanned: ExpoCamera.ScanningResult[] = [];
    const sub = ExpoCamera.CameraView.onModernBarcodeScanned((r) => scanned.push(r));
    await ExpoCamera.CameraView.launchScanner({ barcodeTypes: ["qr"] });
    assertEquals(scanned[0]?.data, "BAR-1");
    sub.remove();

    // ScannerView: scan success, cancel -> "Scan" button -> click retry -> error
    const viewScans: ExpoCamera.BarcodeScanningResult[] = [];
    const mScanOk = mount(() =>
      h(ExpoCamera.CameraView as Any, {
        barcodeScannerSettings: { barcodeTypes: ["qr"] },
        onBarcodeScanned: (r: ExpoCamera.BarcodeScanningResult) => viewScans.push(r),
      })
    );
    await tick();
    assertEquals(viewScans[0]?.data, "BAR-1");
    mScanOk.root.unmount();

    let scanAttempt = 0;
    scannerPlugin.plugin.scanBarcode = () => {
      scanAttempt++;
      if (scanAttempt === 1) return Promise.reject(new Error("User cancelled"));
      return Promise.reject(new Error("hardware broken"));
    };
    const mountErrs: string[] = [];
    const mScanBtn = mount(() =>
      h(ExpoCamera.CameraView as Any, {
        onBarcodeScanned: () => {},
        onMountError: (e: { message: string }) => mountErrs.push(e.message),
      })
    );
    await tick();
    const btn = mScanBtn.container.firstChild.firstChild;
    assertEquals(btn?.tagName, "BUTTON");
    btn.dispatch("click");
    await tick();
    assert(mountErrs.some((m) => m.includes("hardware broken")));
    mScanBtn.root.unmount();
    await passiveSettled();
  });

  // Browser permissions + useCameraPermissions / useMicrophonePermissions
  await withGlobals({
    navigator: {
      permissions: { query: () => Promise.resolve({ state: "granted" }) },
      mediaDevices: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => {} }] }),
        enumerateDevices: () => Promise.resolve([{ kind: "videoinput", label: "Front Cam" }]),
      },
    },
  }, async () => {
    assertEquals((await ExpoCamera.Camera.getCameraPermissionsAsync()).granted, true);
    assertEquals((await ExpoCamera.Camera.requestCameraPermissionsAsync()).granted, true);
    assertEquals((await ExpoCamera.Camera.getMicrophonePermissionsAsync()).granted, true);
    assertEquals((await ExpoCamera.Camera.requestMicrophonePermissionsAsync()).granted, true);
    assertEquals(await ExpoCamera.CameraView.isAvailableAsync(), true);

    const mp = mount(() => {
      ExpoCamera.useCameraPermissions({ get: true });
      ExpoCamera.useMicrophonePermissions({ get: true });
      return h("div", null);
    });
    await tick();
    mp.root.unmount();
    await passiveSettled();
  });

  // CameraView preview error paths: no mediaDevices, getUserMedia rejects, active: false
  const noDevErrs: string[] = [];
  await withGlobals({ navigator: {} }, async () => {
    const mNoDev = mount(() =>
      h(ExpoCamera.CameraView as Any, {
        onMountError: (e: { message: string }) => noDevErrs.push(e.message),
      })
    );
    await tick();
    assert(noDevErrs[0]?.includes("No camera"));
    mNoDev.root.unmount();
  });

  const rejErrs: string[] = [];
  await withGlobals({
    navigator: {
      mediaDevices: {
        getUserMedia: () => Promise.reject(new Error("perm denied")),
      },
    },
  }, async () => {
    const mRej = mount(() =>
      h(ExpoCamera.CameraView as Any, {
        onMountError: (e: { message: string }) => rejErrs.push(e.message),
      })
    );
    await tick();
    assertEquals(rejErrs, ["perm denied"]);
    mRej.root.unmount();
  });

  // CameraView preview: capture, mirror, exif, PictureRef, plugin fallback, recordAsync + progress + toggle + errors
  const { doc, container } = makeDom();
  const origCreateEl = doc.createElement.bind(doc);
  let transformCalled = 0;
  let canvasDisabled = false;
  doc.createElement = (tag: string) => {
    const el = origCreateEl(tag) as Any;
    if (tag.toLowerCase() === "video") {
      el.videoWidth = 640;
      el.videoHeight = 480;
      el.play = () => Promise.resolve();
      el.pause = () => {};
    }
    if (tag.toLowerCase() === "canvas") {
      el.width = 0;
      el.height = 0;
      el.getContext = () =>
        canvasDisabled ? null : {
          setTransform: () => transformCalled++,
          drawImage: () => {},
        };
      el.toDataURL = (mime: string) => `data:${mime};base64,QUFB`;
    }
    return el;
  };

  let lastCamRec: Any = null;
  class FakeCamRecorder {
    static isTypeSupported = (m: string) => m.includes("avc1") || m.includes("hvc1");
    state: "inactive" | "recording" | "paused" = "inactive";
    mimeType = "video/mp4";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((e: { error?: Error }) => void) | null = null;
    onpause: (() => void) | null = null;
    onresume: (() => void) | null = null;
    constructor(public stream: unknown) {
      lastCamRec = this;
    }
    start(_timeslice?: number) {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
      this.onpause?.();
    }
    resume() {
      this.state = "recording";
      this.onresume?.();
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
  }

  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:cam-vid-1";
  URL.revokeObjectURL = () => {};

  try {
    const constraintsApplied: unknown[] = [];
    const fakeTrack = {
      stop: () => {},
      getCapabilities: () => ({
        torch: true,
        zoom: { min: 1, max: 5 },
        width: { max: 1920 },
        height: { max: 1080 },
      }),
      getSettings: () => ({ width: 640, height: 480 }),
      applyConstraints: (c: unknown) => {
        constraintsApplied.push(c);
        return Promise.resolve();
      },
    };
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
    };

    await withGlobals({
      document: doc,
      MediaRecorder: FakeCamRecorder,
      navigator: {
        mediaDevices: {
          getUserMedia: () => Promise.resolve(fakeStream),
          enumerateDevices: () => Promise.resolve([{ kind: "videoinput", label: "Wide" }]),
        },
      },
    }, async () => {
      assertEquals(await ExpoCamera.CameraView.getAvailableVideoCodecsAsync(), ["avc1", "hvc1"]);

      const ref: { current: ExpoCamera.CameraViewHandle | null } = { current: null };
      let readyCount = 0;
      const progressEvents: ExpoCamera.RecordingProgress[] = [];
      let zoomVal = 0.5;
      let torchOn = true;

      const cm = mountInDoc(doc, container, () =>
        h(ExpoCamera.CameraView as Any, {
          ref,
          facing: "front",
          mode: "video",
          mute: false,
          enableTorch: torchOn,
          zoom: zoomVal,
          onCameraReady: () => readyCount++,
          onRecordingProgress: (ev: ExpoCamera.RecordingProgress) => progressEvents.push(ev),
        }));
      await tick();
      assertEquals(readyCount, 1);
      assert(constraintsApplied.length >= 1);

      // Update torch/zoom prop triggers constraint re-application
      zoomVal = 1;
      torchOn = false;
      cm.rerender();
      await tick();

      // Handle introspection + preview pause/resume
      assertEquals(await ref.current!.getAvailablePictureSizesAsync(), ["1920x1080"]);
      assertEquals(await ref.current!.getAvailableLensesAsync(), [{
        deviceType: "videoinput",
        localizedName: "Wide",
      }]);
      assertEquals(ref.current!.getSupportedFeatures().toggleRecordingAsyncAvailable, true);
      await ref.current!.pausePreview();
      await ref.current!.resumePreview();

      // takePictureAsync: png, scale, mirror, base64, exif, onPictureSaved, pictureRef
      let savedCbPic: ExpoCamera.CameraCapturedPicture | null = null;
      const pic = await ref.current!.takePictureAsync({
        imageType: "png",
        scale: 0.5,
        mirror: true,
        base64: true,
        exif: true,
        onPictureSaved: (p) => (savedCbPic = p),
      }) as ExpoCamera.CameraCapturedPicture;
      assertEquals([pic.width, pic.height, pic.format], [320, 240, "png"]);
      assertEquals(pic.base64, "QUFB");
      assertEquals(pic.exif?.width, 640);
      assertEquals(savedCbPic, pic);
      assertEquals(transformCalled, 1);

      const picRef = await ref.current!.takePictureAsync({
        pictureRef: true,
      }) as ExpoCamera.PictureRef;
      const savedFromRef = await picRef.savePictureAsync({ base64: true });
      assertEquals(savedFromRef.base64, "QUFB");

      // Missing canvas context error
      canvasDisabled = true;
      await assertRejects(() => ref.current!.takePictureAsync(), Error, "needs a canvas");
      canvasDisabled = false;

      // recordAsync: progress interval, toggleRecordingAsync pause/resume, double record error, maxFileSize stop
      const recPromise = ref.current!.recordAsync({
        progressUpdateInterval: 0.1,
        maxDuration: 5,
        maxFileSize: 5,
      });
      await assertRejects(() => ref.current!.recordAsync(), Error, "already running");
      await new Promise((r) => setTimeout(r, 120));
      assert(progressEvents.length >= 1);
      await ref.current!.toggleRecordingAsync(); // pause
      await ref.current!.toggleRecordingAsync(); // resume
      lastCamRec.ondataavailable?.({ data: new Blob(["123456"]) }); // hits maxFileSize and stops
      const recRes = await recPromise;
      assertEquals(recRes, { uri: "blob:cam-vid-1" });

      // recordAsync empty chunks -> undefined
      const recEmpty = ref.current!.recordAsync();
      ref.current!.stopRecording();
      assertEquals(await recEmpty, undefined);

      // recordAsync error rejects
      const recErr = ref.current!.recordAsync();
      lastCamRec.onerror?.({ error: new Error("encoder boom") });
      await assertRejects(() => recErr, Error, "encoder boom");

      // Missing MediaRecorder rejects
      await withGlobals({ MediaRecorder: undefined }, async () => {
        await assertRejects(() => ref.current!.recordAsync(), Error, "needs MediaRecorder");
      });

      cm.root.unmount();
      await passiveSettled();

      // Inactive CameraView -> takePictureAsync with no plugin rejects; with Camera plugin returns null/photo
      const inactiveRef: { current: ExpoCamera.CameraViewHandle | null } = { current: null };
      const mInactive = mountInDoc(
        doc,
        container,
        () => h(ExpoCamera.CameraView as Any, { ref: inactiveRef, active: false }),
      );
      await tick();
      await assertRejects(() => inactiveRef.current!.takePictureAsync(), Error, "not running");
      await assertRejects(() => inactiveRef.current!.recordAsync(), Error, "not running");

      const camPlugin = fakePlugin(["getPhoto"], {
        getPhoto: new Error("User cancelled photos app"),
      });
      await inShell("ios", { Camera: camPlugin.plugin }, async () => {
        assertEquals(await inactiveRef.current!.takePictureAsync(), undefined);
      });
      mInactive.root.unmount();
      await passiveSettled();
    });
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});
