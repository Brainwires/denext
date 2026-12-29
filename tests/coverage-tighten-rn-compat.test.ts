// Wave 2 coverage tightening for src/react-native-compat/*:
// exercises every uncovered branch, hook, component, error path and edge case across all 17
// stand-ins below 85% line coverage while restoring every global and draining every timer.

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { Fragment, h } from "../src/jsx/jsx-runtime.ts";
import { act, render } from "../src/testing/mod.ts";

// 1. bootsplash
import BootSplash, {
  resetBootSplashForTesting,
  type UseHideAnimation,
  useHideAnimation,
} from "../packages/react-native/compat/bootsplash.ts";

// 2. share
import RNShare, {
  Button as ShareButton,
  open as shareOpen,
  Overlay as ShareOverlay,
  ShareAsset,
  ShareSheet,
  shareSingle,
  Sheet as ShareSheetPanel,
  Social,
} from "../packages/react-native/compat/share.ts";

// 3. fast-image
import FastImage from "../packages/react-native/compat/fast-image.ts";

// 4. haptic-feedback
import HapticFeedback, {
  getSystemHapticStatus,
  HapticFeedbackTypes,
  impact,
  isEnabled as isHapticsEnabled,
  isRingerSilent,
  isSupported as isHapticsSupported,
  playAHAP,
  playHaptic,
  setEnabled as setHapticsEnabled,
  stop as stopHaptics,
  TouchableHaptic,
  trigger as triggerHaptic,
  triggerPattern,
  useHaptics,
} from "../packages/react-native/compat/haptic-feedback.ts";

// 5. pager-view
import PagerView, {
  type PagerViewHandle,
  usePagerView,
  type UsePagerViewResult,
} from "@denext/react-native/compat/pager-view";

// 6. video
import Video, { ResizeMode, type VideoRef } from "../packages/react-native/compat/video.ts";

// 7. keyboard-controller
import {
  AndroidSoftInputModes,
  ClippingScrollView,
  DefaultKeyboardToolbarTheme,
  FocusedInputEvents,
  KEYBOARD_BORDER_RADIUS,
  KEYBOARD_HAS_ROUNDED_CORNERS,
  KeyboardAvoidingView,
  KeyboardBackgroundView,
  KeyboardChatScrollView,
  KeyboardController,
  KeyboardControllerNative,
  KeyboardControllerView,
  KeyboardControllerViewCommands,
  KeyboardEffects,
  KeyboardEvents,
  KeyboardExtender,
  KeyboardGestureArea,
  KeyboardProvider,
  KeyboardState,
  KeyboardStickyView,
  KeyboardToolbar,
  OverKeyboardView,
  RCTKeyboardExtender,
  RCTKeyboardToolbarGroupView,
  RCTOverKeyboardView,
  resetKeyboardControllerForTesting,
  useAnimatedKeyboard,
  useFocusedInputHandler,
  useGenericKeyboardHandler,
  useKeyboardContext,
  useKeyboardController,
  useKeyboardState,
  useReanimatedFocusedInput,
  useResizeMode,
  useWindowDimensions,
  WindowDimensionsEvents,
} from "../packages/react-native/compat/keyboard-controller.ts";
import { KeyboardAwareScrollView } from "../packages/react-native/compat/keyboard-controller.ts";

// 8. device-info
import DeviceInfo, {
  getAndroidIdSync,
  getAvailableLocationProviders,
  getAvailableLocationProvidersSync,
  getBaseOs,
  getBaseOsSync,
  getHostNames,
  getHostNamesSync,
  getInstallReferrer,
  getInstallReferrerSync,
  getMacAddress,
  getMaxMemory,
  getMaxMemorySync,
  getPowerStateSync,
  getTotalMemory,
  getUsedMemory,
  getUsedMemorySync,
  getUserAgent,
  getUserAgentSync,
  hasDynamicIsland,
  hasNotch,
  hasSystemFeature,
  hasSystemFeatureSync,
  isBatteryCharging,
  isCameraPresent,
  isLandscape,
  isLandscapeSync,
  isLocationEnabled,
  isLowBatteryLevel,
  resetDeviceInfoForTesting,
  supportedAbis,
  supportedAbisSync,
  syncUniqueId,
  useBatteryLevel,
  useBatteryLevelIsLow,
  useBrightness,
  useDeviceName,
  useFirstInstallTime,
  useHasSystemFeature,
  useIsBluetoothHeadphonesConnected,
  useIsEmulator,
  useIsHeadphonesConnected,
  useIsWiredHeadphonesConnected,
  useManufacturer,
  usePowerState,
} from "../packages/react-native/compat/device-info.ts";
import { reloadApplicationInfoForTesting } from "../src/expo/application.ts";

// 9. google-signin
import {
  GoogleSignin,
  GoogleSigninButton,
  isErrorWithCode,
  isSuccessResponse,
  resetGoogleSigninForTesting,
  statusCodes,
} from "../packages/react-native/compat/google-signin.ts";
import { resetSocialLoginForTesting } from "@denext/mobile/social-login";

// 10. mmkv
import {
  createMMKV,
  mmkvReady,
  Mode,
  resetMMKVForTesting,
  useMMKV,
  useMMKVBoolean,
  useMMKVBuffer,
  useMMKVKeys,
  useMMKVNumber,
  useMMKVObject,
  useMMKVString,
} from "../packages/react-native/compat/mmkv.ts";

// 11. purchases
import Purchases, {
  BILLING_FEATURE,
  LOG_LEVEL,
  PRODUCT_CATEGORY,
  PURCHASES_ERROR_CODE,
  resetPurchasesCompatForTesting,
  UninitializedPurchasesError,
  UnsupportedPlatformError,
} from "../packages/react-native/compat/purchases.ts";
import { resetPurchasesForTesting } from "@denext/mobile/purchases";

// 12. netinfo
import NetInfo, {
  type NetInfoState,
  NetInfoStateType,
  useNetInfo,
  useNetInfoInstance,
} from "../packages/react-native/compat/netinfo.ts";

// 13. blur
import { BlurView, VibrancyView } from "../packages/react-native/compat/blur.ts";

// 14. notifee
import notifee, {
  AndroidImportance,
  AuthorizationStatus,
  type Event as NotifeeEvent,
  EventType,
  RepeatFrequency,
  resetNotifeeForTesting,
  TimeUnit,
  TriggerType,
} from "../packages/react-native/compat/notifee.ts";
import { resetLocalNotificationsForTesting } from "@denext/mobile/local-notifications";

// 15. webview
import { WebView, type WebViewHandle } from "../packages/react-native/compat/webview.ts";

// 16. maps
import MapView, {
  Callout,
  CalloutSubview,
  Circle,
  Geojson,
  Heatmap,
  LocalTile,
  MAP_TYPES,
  type MapViewRef,
  Marker,
  Overlay as MapOverlay,
  Polygon,
  Polyline,
  PROVIDER_DEFAULT,
  PROVIDER_GOOGLE,
  UrlTile,
  WMSTile,
} from "../packages/react-native/compat/maps.ts";
import { pageTracker, type TrackerEnv } from "../packages/mobile/native-view-tracker.ts";

// 17. async-storage
import AsyncStorage, {
  AsyncStorageError,
  AsyncStorageErrorType,
  createAsyncStorage,
  resetAsyncStorageForTesting,
} from "../packages/react-native/compat/async-storage.ts";
import { resetKeyValueStoreForTesting } from "@denext/mobile/kv-store";

import { type FakeElement, makeDom } from "./helpers/dom.ts";
import { fakeIndexedDB, fakeIndexedDBIdle } from "./helpers/fake-indexeddb.ts";
import {
  type Any,
  fakePlugin,
  fakeTimers,
  fakeViewport,
  inShell,
  mount,
  nativeIn,
  passiveSettled,
  settle,
  Target,
  withGlobals,
} from "./helpers/mobile-fakes.ts";

// ---- shared test utilities ---------------------------------------------------------------------

function elements(node: Any): Any[] {
  const out: Any[] = [];
  const walk = (n: Any) => {
    for (const c of n?.childNodes ?? []) {
      if (c.nodeType === 1) {
        out.push(c);
        walk(c);
      }
    }
  };
  walk(node);
  return out;
}

function findTag(node: Any, tag: string): Any {
  return elements(node).find((e) => e.tagName === tag.toUpperCase());
}

function findAttr(node: Any, attr: string): Any[] {
  return elements(node).filter((e) => e.getAttribute(attr) !== null);
}

function quietEnv(): TrackerEnv {
  return {
    now: () => 0,
    raf: () => 0,
    caf: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    visualViewport: () => undefined,
    styleOf: () => ({}),
    hitTest: () => [null],
    dpr: () => 3,
    pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
    nativeFollows: () => false,
    listen: () => () => {},
    observeResize: () => () => {},
  } as TrackerEnv;
}

function viewsPlugin(types: string[]) {
  return fakePlugin(["types", "create", "update", "setProps", "command", "destroy"], {
    types: { types },
    create: {},
    command: { currentTime: 7, duration: 20, playing: true },
  });
}

function fakeLocalStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  } as Storage;
}

async function suppressConsole(
  kind: "warn" | "error",
  fn: (calls: unknown[][]) => unknown | Promise<unknown>,
): Promise<void> {
  const orig = console[kind];
  const calls: unknown[][] = [];
  console[kind] = (...args: unknown[]) => void calls.push(args);
  try {
    await fn(calls);
  } finally {
    console[kind] = orig;
  }
}

// ---- 1. bootsplash.ts --------------------------------------------------------------------------

Deno.test("bootsplash: useHideAnimation handles light/dark themes, ready gating, and omitted images", async () => {
  resetBootSplashForTesting();
  const manifest = {
    background: "#ffffff",
    darkBackground: "#111111",
    logo: { width: 100, height: 80 },
    brand: { bottom: 40, width: 120, height: 30 },
  };

  // Light mode with logo + brand + ready gating.
  await withGlobals({ matchMedia: () => ({ matches: false }), document: undefined }, async () => {
    let animated = 0;
    let ready = false;
    let hook!: UseHideAnimation;
    const { root, rerender } = mount(function Probe() {
      hook = useHideAnimation({
        manifest,
        ready,
        logo: { uri: "logo-light.png" },
        darkLogo: { uri: "logo-dark.png" },
        brand: { uri: "brand-light.png" },
        darkBrand: { uri: "brand-dark.png" },
        animate: () => animated++,
      });
      return null;
    });
    assertEquals(hook.container.style.backgroundColor, "#ffffff");
    assertEquals(hook.logo.source, { uri: "logo-light.png" });
    assertEquals(hook.logo.resizeMode, "contain");
    assertEquals(hook.logo.fadeDuration, 0);
    assertEquals(hook.logo.style, { width: 100, height: 80 });
    assertEquals(hook.brand.source, { uri: "brand-light.png" });
    assertEquals(hook.brand.style, { position: "absolute", bottom: 60, width: 120, height: 30 });

    hook.container.onLayout();
    hook.logo.onLoadEnd?.();
    hook.brand.onLoadEnd?.();
    await settle();
    assertEquals(animated, 0, "waits for ready=true");

    ready = true;
    rerender();
    await passiveSettled();
    await settle();
    assertEquals(animated, 1);

    // Calling onLayout again does not re-trigger animate.
    hook.container.onLayout();
    await settle();
    assertEquals(animated, 1);
    root.unmount();
  });

  // Dark mode with fallback when darkBackground is omitted.
  await withGlobals({ matchMedia: () => ({ matches: true }), document: undefined }, async () => {
    let hook!: UseHideAnimation;
    let animated = 0;
    const { root } = mount(function Probe() {
      hook = useHideAnimation({
        manifest: { background: "#fafafa", logo: { width: 64, height: 64 } },
        logo: "light.png",
        darkLogo: "dark.png",
        animate: () => animated++,
      });
      return null;
    });
    assertEquals(hook.container.style.backgroundColor, "#fafafa");
    assertEquals(hook.logo.source, "dark.png");
    assertEquals(hook.brand, { source: -1 });
    hook.container.onLayout();
    hook.logo.onLoadEnd?.();
    await settle();
    assertEquals(animated, 1);
    root.unmount();
  });

  // No logo and no brand (manifest.brand present without config.brand -> { source: -1 }).
  await withGlobals({ matchMedia: undefined, document: undefined }, async () => {
    let hook!: UseHideAnimation;
    let animated = 0;
    const { root } = mount(function Probe() {
      hook = useHideAnimation({
        manifest,
        animate: () => animated++,
      });
      return null;
    });
    assertEquals(hook.logo, { source: -1 });
    assertEquals(hook.brand, { source: -1 });
    hook.container.onLayout();
    await settle();
    assertEquals(animated, 1);
    assertEquals(BootSplash.isVisible(), false);
    root.unmount();
  });

  // Fade with fake timers covers hideWebSplash transition without waiting 250ms.
  const timers = fakeTimers();
  try {
    const nodes: Map<string, Any> = new Map();
    nodes.set("bootsplash", { style: {}, remove: () => nodes.delete("bootsplash") });
    nodes.set("bootsplash-style", { style: {}, remove: () => nodes.delete("bootsplash-style") });
    await withGlobals(
      { document: { getElementById: (id: string) => nodes.get(id) ?? null } },
      async () => {
        const p = BootSplash.hide({ fade: true });
        timers.tick(250);
        await p;
        assertEquals(nodes.size, 0);
      },
    );
  } finally {
    timers.restore();
    resetBootSplashForTesting();
  }
});

// ---- 2. share.ts -------------------------------------------------------------------------------

Deno.test("share: Overlay, Sheet, Button, ShareSheet and fallback options", async () => {
  assertEquals(ShareOverlay({ visible: false }), null);
  assertEquals(ShareSheetPanel({ visible: false }), null);
  assertEquals(ShareSheet({ visible: false, onCancel: () => {} }), null);
  assertEquals(ShareAsset.BackgroundImage, "shareBackgroundImage");

  let pressed = 0;
  let cancelled = 0;
  const { root, container } = mount(() =>
    h(
      ShareSheet as Any,
      {
        visible: true,
        onCancel: () => cancelled++,
        style: { padding: 12 },
        overlayStyle: { opacity: 0.5 },
      },
      h(ShareButton, {
        onPress: () => pressed++,
        iconSrc: "https://x.dev/a.png",
        buttonStyle: { margin: 4 },
        textStyle: { fontSize: 18 },
      }, "String Icon"),
      h(ShareButton, {
        onPress: () => pressed++,
        iconSrc: { uri: "https://x.dev/b.png" },
      }, "Uri Icon"),
      h(ShareButton, {
        onPress: () => pressed++,
        iconSrc: { uri: 123 },
      }, "No Icon"),
    )
  );
  const imgs = elements(container).filter((e) => e.tagName === "IMG");
  assertEquals(imgs.map((i) => i.getAttribute("src")), [
    "https://x.dev/a.png",
    "https://x.dev/b.png",
  ]);
  const buttons = elements(container).filter((e) => e.tagName === "BUTTON");
  assertEquals(buttons.length, 3);
  buttons[0].dispatch("click");
  assertEquals(pressed, 1);

  // Backdrop click triggers onCancel (first child of the fixed overlay div).
  const backdrop = container.firstChild.firstChild;
  assert(backdrop);
  backdrop.dispatch("click");
  assertEquals(cancelled, 1);
  root.unmount();

  // open with subject + urls fallback, empty options (throws TypeError), and shareSingle cancellation.
  const plugin = fakePlugin(["share"]);
  await inShell("ios", { Share: plugin.plugin }, async () => {
    await shareOpen({ subject: "Subj", urls: ["https://u1.dev", "https://u2.dev"] });
    await assertRejects(() => shareOpen({}), TypeError);
  });
  assertEquals(plugin.calls[0], ["share", { title: "Subj", url: "https://u1.dev" }]);

  const cancelling = fakePlugin(["share"], { share: new Error("Share canceled") });
  await inShell("ios", { Share: cancelling.plugin }, async () => {
    assertEquals(await shareSingle({ social: Social.Email, message: "hi" }), {
      success: false,
      message: "dismissed",
    });
  });
  assertEquals(RNShare.Overlay, ShareOverlay);
  assertEquals(RNShare.Sheet, ShareSheetPanel);
  assertEquals(RNShare.Button, ShareButton);
  assertEquals(RNShare.ShareSheet, ShareSheet);
});

// ---- 3. fast-image.ts --------------------------------------------------------------------------

Deno.test("fast-image: DOM onLoad/onError/onLoadEnd, source types, resize modes, and preload without Image", async () => {
  const loads: unknown[] = [];
  let errors = 0;
  let loadEnds = 0;
  const { root, container } = mount(() =>
    h(FastImage as Any, {
      source: { uri: "https://x.dev/pic.png", headers: { Authorization: "Bearer x" } },
      resizeMode: FastImage.resizeMode.stretch,
      onLoad: (e: unknown) => loads.push(e),
      onError: () => errors++,
      onLoadEnd: () => loadEnds++,
    })
  );
  const img = container.firstChild;
  assertEquals(img.tagName, "IMG");
  assertEquals(img.style.getPropertyValue("object-fit"), "fill");
  Object.assign(img, { naturalWidth: 640, naturalHeight: 480 });
  img.dispatch("load", { currentTarget: img });
  assertEquals(loads, [{ nativeEvent: { width: 640, height: 480 } }]);
  assertEquals(loadEnds, 1);
  img.dispatch("error", { currentTarget: img });
  assertEquals(errors, 1);
  assertEquals(loadEnds, 2);
  root.unmount();

  // Numeric source, default resizeMode, unknown resizeMode fallback, and cacheControl statics.
  const numImg = mount(() => h(FastImage as Any, { source: 42, resizeMode: "unknown" as Any }));
  assertEquals(numImg.container.firstChild.getAttribute("src"), null);
  assertEquals(numImg.container.firstChild.style.getPropertyValue("object-fit"), "cover");
  numImg.root.unmount();

  const defImg = mount(() => h(FastImage as Any, { source: undefined }));
  assertEquals(defImg.container.firstChild.style.getPropertyValue("object-fit"), "cover");
  defImg.root.unmount();

  assertEquals(FastImage.cacheControl.immutable, "immutable");
  await withGlobals({ Image: undefined }, () => {
    FastImage.preload([{ uri: "https://x.dev/skip.png" }]);
  });
});

// ---- 4. haptic-feedback.ts ---------------------------------------------------------------------

const HAPTIC_METHODS = [
  "impact",
  "notification",
  "selectionStart",
  "selectionChanged",
  "selectionEnd",
  "vibrate",
];

Deno.test("haptic-feedback: impact weights, stop, status, playHaptic, useHaptics and TouchableHaptic", async () => {
  const haptics = fakePlugin(HAPTIC_METHODS);
  try {
    await inShell("ios", { Haptics: haptics.plugin }, async () => {
      assertEquals(isHapticsSupported(), true);
      assertEquals(isHapticsEnabled(), true);
      assertEquals(await getSystemHapticStatus(), { vibrationEnabled: true, ringerMode: null });
      assertEquals(isRingerSilent({ vibrationEnabled: true, ringerMode: "silent" }), true);
      assertEquals(isRingerSilent({ vibrationEnabled: true, ringerMode: null }), false);
      assertEquals(await playAHAP("tap.ahap"), undefined);

      // Default trigger + impact across light/medium/heavy + non-impact type.
      triggerHaptic();
      impact();
      impact(HapticFeedbackTypes.impactLight, 0.5);
      impact(HapticFeedbackTypes.notificationSuccess, 0.1);
      impact(HapticFeedbackTypes.noHaptics, 0.9);
      await settle();

      // Disabled triggerPattern does nothing; stop cancels scheduled timers.
      setHapticsEnabled(false);
      assertEquals(isHapticsEnabled(), false);
      triggerPattern([{ time: 10 }]);
      setHapticsEnabled(true);
      const timers = fakeTimers();
      try {
        await playHaptic("x.ahap", [{ time: -5 }, { time: 50, intensity: 0.2 }]);
        timers.tick(10);
        stopHaptics();
        timers.tick(100);
      } finally {
        timers.restore();
      }
      await settle();
    });

    assert(haptics.calls.some(([m]) => m === "selectionChanged"));
    assert(haptics.calls.some(([m, a]) => m === "impact" && (a as Any)?.style === "MEDIUM"));
    assert(haptics.calls.some(([m, a]) => m === "impact" && (a as Any)?.style === "HEAVY"));
    assert(haptics.calls.some(([m, a]) => m === "notification" && (a as Any)?.type === "SUCCESS"));

    // Web isSupported with and without navigator.vibrate.
    await withGlobals({ navigator: { vibrate: () => true } }, () => {
      assertEquals(isHapticsSupported(), true);
    });
    await withGlobals({ navigator: {} }, () => {
      assertEquals(isHapticsSupported(), false);
    });

    // useHaptics and TouchableHaptic.
    const webHaptics = fakePlugin(HAPTIC_METHODS);
    await inShell("android", { Haptics: webHaptics.plugin }, async () => {
      let api: ReturnType<typeof useHaptics> | undefined;
      const events: string[] = [];
      const { root, container } = mount(function Probe() {
        api = useHaptics({ enableVibrateFallback: true });
        return h(
          "div",
          null,
          h(TouchableHaptic, {
            onPressIn: () => events.push("in"),
            onPress: () => events.push("press"),
            onLongPress: () => events.push("long"),
          }, "Default"),
          h(TouchableHaptic, {
            hapticTrigger: "onPress",
            hapticType: HapticFeedbackTypes.impactLight,
            onPress: () => events.push("press2"),
          }, "Press"),
          h(TouchableHaptic, {
            hapticTrigger: "onLongPress",
            hapticType: HapticFeedbackTypes.impactHeavy,
            onLongPress: () => events.push("long2"),
          }, "Long"),
        );
      });
      assertEquals(api?.trigger, HapticFeedback.trigger);
      assertEquals(api?.playHaptic, playHaptic);
      const buttons = elements(container).filter((e) => e.tagName === "BUTTON");
      buttons[0].dispatch("pointerdown");
      buttons[0].dispatch("click");
      buttons[0].dispatch("contextmenu");
      buttons[1].dispatch("click");
      buttons[2].dispatch("contextmenu");
      assertEquals(events, ["in", "press", "long", "press2", "long2"]);
      await settle();
      assertEquals(webHaptics.calls.map(([, a]) => (a as Any)?.style), [
        "MEDIUM",
        "LIGHT",
        "HEAVY",
      ]);
      root.unmount();
    });
  } finally {
    stopHaptics();
    setHapticsEnabled(true);
  }
});

// ---- 5. pager-view.ts --------------------------------------------------------------------------

Deno.test("pager-view: initialPage, RTL, keyboardDismissMode, scrollAlong fallbacks, and usePagerView", async () => {
  const { doc } = makeDom();
  let blurred = 0;
  (doc as Any).activeElement = { blur: () => blurred++ };

  await withGlobals({ document: doc, matchMedia: () => ({ matches: false }) }, async () => {
    const ref: { current: PagerViewHandle | null } = { current: null };
    const states: string[] = [];
    const selected: number[] = [];
    const { root, container } = mount(() =>
      h(
        PagerView,
        {
          ref,
          initialPage: 1,
          layoutDirection: "rtl",
          keyboardDismissMode: "on-drag",
          onPageSelected: (e: Any) => selected.push(e.nativeEvent.position),
          onPageScrollStateChanged: (e: Any) => states.push(e.nativeEvent.pageScrollState),
        },
        h("div", { key: "k0" }, "A"),
        [null, false, h("div", { key: "k1" }, "B")],
      )
    );
    await passiveSettled();
    const [scroller] = findAttr(container, "data-denext-pager");
    assertEquals(scroller.getAttribute("dir"), "rtl");
    Object.assign(scroller, { clientWidth: 200, clientHeight: 100, scrollLeft: 0, scrollTop: 0 });

    // No scrollTo method -> falls back to scrollLeft (negative in RTL).
    ref.current!.setPage(1);
    assertEquals(scroller.scrollLeft, -200);

    // Drag start blurs active element; repeated drag start is idempotent on state.
    scroller.dispatch("pointerdown");
    scroller.dispatch("pointerdown");
    assertEquals(blurred, 2);
    assertEquals(states, ["dragging"]);

    // scrollend settles immediately; selecting the same page does not re-emit onPageSelected.
    scroller.scrollLeft = -200;
    scroller.dispatch("scrollend");
    assertEquals(states, ["dragging", "idle"]);
    assertEquals(selected, []);

    // Pointerup when already idle does not switch to settling.
    scroller.dispatch("pointerup");
    assertEquals(states, ["dragging", "idle"]);

    // With scrollTo + reduced motion -> auto behavior.
    const calls: unknown[] = [];
    scroller.scrollTo = (opts: unknown) => calls.push(opts);
    await withGlobals({ matchMedia: () => ({ matches: true }) }, () => {
      ref.current!.setPage(0);
    });
    assertEquals(calls, [{ left: -0, behavior: "auto" }]);
    root.unmount();

    // Vertical fallback without scrollTo sets scrollTop.
    const vRef: { current: PagerViewHandle | null } = { current: null };
    const vert = mount(() =>
      h(
        PagerView,
        { ref: vRef, orientation: "vertical", initialPage: 1 },
        h("div", null, "Top"),
        h("div", null, "Bottom"),
      )
    );
    await passiveSettled();
    const [vScroller] = findAttr(vert.container, "data-denext-pager");
    Object.assign(vScroller, { clientHeight: 150, scrollTop: 0 });
    vRef.current!.setPageWithoutAnimation(1);
    assertEquals(vScroller.scrollTop, 150);
    vert.root.unmount();
  });

  // usePagerView hook: pages, toggles, events, setPage (animated & non-animated), AnimatedPagerView cache.
  let pv!: UsePagerViewResult;
  const pageCalls: string[] = [];
  const screen = await render(h(function Probe() {
    pv = usePagerView({ pagesAmount: 2 });
    return h("span", null, `${pv.pages.length}|${pv.activePage}|${pv.scrollState}`);
  }, null));
  assertEquals(pv.pages, [0, 1]);
  assertEquals(pv.AnimatedPagerView, PagerView);
  assertEquals(pv.PagerView, PagerView);

  pv.ref.current = {
    setPage: (p) => pageCalls.push(`anim:${p}`),
    setPageWithoutAnimation: (p) => pageCalls.push(`jump:${p}`),
    setScrollEnabled: () => {},
  };
  pv.setPage(1);
  await act(() => pv.toggleAnimation());
  pv.setPage(0);
  assertEquals(pageCalls, ["anim:1", "jump:0"]);

  await act(() => {
    pv.addPage();
    pv.toggleScroll();
    pv.toggleOverdrag();
    pv.onPageScroll({ nativeEvent: { position: 1, offset: 0.25 } });
    pv.onPageSelected({ nativeEvent: { position: 1 } });
    pv.onPageScrollStateChanged({ nativeEvent: { pageScrollState: "dragging" } });
  });
  assertEquals(pv.pages, [0, 1, 2]);
  assertEquals(pv.scrollEnabled, false);
  assertEquals(pv.overdrag, true);
  assertEquals(pv.progress, { position: 1, offset: 0.25 });
  assertEquals(pv.activePage, 1);
  assertEquals(pv.scrollState, "dragging");

  await act(() => pv.removePage());
  await act(() => pv.removePage());
  await act(() => pv.removePage()); // stays at 1 page
  assertEquals(pv.pages, [0]);
  screen.unmount();

  // Default options call + cached getAnimatedPagerView.
  let pvDefault!: UsePagerViewResult;
  const screen2 = await render(h(function Probe2() {
    pvDefault = usePagerView();
    return h("span", null);
  }, null));
  assertEquals(pvDefault.pages, []);
  assertEquals(pvDefault.AnimatedPagerView, PagerView);
  screen2.unmount();
});

// ---- 6. video.ts -------------------------------------------------------------------------------

Deno.test("video: web <video> handlers, playback props, fullscreen & ref + native events/commands", async () => {
  // Web <video> path with all ref methods and DOM events.
  const { doc, container } = makeDom();
  const calls: string[] = [];
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag: string) =>
    Object.assign(origCreate(tag), {
      currentTime: 0,
      duration: 60,
      videoWidth: 1080,
      videoHeight: 1920,
      volume: 1,
      playbackRate: 1,
      buffered: { length: 1, end: () => 30 },
      pause() {
        calls.push("pause");
      },
      play() {
        calls.push("play");
        return Promise.resolve();
      },
      requestFullscreen() {
        calls.push("enterFS");
        return Promise.resolve();
      },
    });
  (doc as Any).fullscreenElement = null;
  (doc as Any).exitFullscreen = () => {
    calls.push("exitFS");
    return Promise.resolve();
  };

  await withGlobals({ document: doc }, async () => {
    setDocument(doc as Any);
    const ref: { current: VideoRef | null } = { current: null };
    const loads: Any[] = [];
    const progress: Any[] = [];
    const states: Any[] = [];
    let ended = 0;
    const errors: Any[] = [];
    let paused = true;
    let source: Any = { uri: "https://x.dev/v.mp4" };
    let poster: Any = { source: { uri: "https://x.dev/poster.jpg" } };

    const root = createRoot(container as Any);
    const draw = () => {
      root.render(h(Video as Any, {
        ref,
        source,
        poster,
        paused,
        volume: 0.4,
        rate: 1.5,
        resizeMode: ResizeMode.CONTAIN,
        onLoad: (d: Any) => loads.push(d),
        onProgress: (d: Any) => progress.push(d),
        onEnd: () => ended++,
        onError: (e: Any) => errors.push(e),
        onPlaybackStateChanged: (s: Any) => states.push(s),
      }));
      flushSync();
    };
    draw();
    await passiveSettled();

    const vid = findTag(container, "video");
    assertEquals(vid.getAttribute("poster"), "https://x.dev/poster.jpg");
    assertEquals(vid.volume, 0.4);
    assertEquals(vid.playbackRate, 1.5);
    assert(calls.includes("pause"));

    // Ref methods on web <video>.
    ref.current!.seek(12);
    assertEquals(vid.currentTime, 12);
    assertEquals(await ref.current!.getCurrentPosition(), 12);
    ref.current!.pause();
    ref.current!.resume();
    ref.current!.setVolume(0.75);
    assertEquals(vid.volume, 0.75);
    ref.current!.presentFullscreenPlayer();
    (doc as Any).fullscreenElement = vid;
    ref.current!.dismissFullscreenPlayer();
    assert(calls.includes("enterFS") && calls.includes("exitFS"));

    // Web video DOM events (portrait + landscape/infinite + buffered empty).
    vid.dispatch("loadedmetadata", { currentTarget: vid });
    vid.duration = Infinity;
    vid.videoWidth = 1920;
    vid.videoHeight = 1080;
    vid.dispatch("loadedmetadata", { currentTarget: vid });
    assertEquals(loads[0].naturalSize.orientation, "portrait");
    assertEquals(loads[1].duration, 0);
    assertEquals(loads[1].naturalSize.orientation, "landscape");

    vid.duration = 60;
    vid.dispatch("timeupdate", { currentTarget: vid });
    vid.buffered = { length: 0, end: () => 0 };
    vid.duration = NaN;
    vid.dispatch("timeupdate", { currentTarget: vid });
    assertEquals(progress[0], { currentTime: 12, playableDuration: 30, seekableDuration: 60 });
    assertEquals(progress[1], { currentTime: 12, playableDuration: 0, seekableDuration: 0 });

    vid.dispatch("play", { currentTarget: vid });
    vid.dispatch("pause", { currentTarget: vid });
    vid.dispatch("ended", { currentTarget: vid });
    vid.dispatch("error", { currentTarget: vid });
    assertEquals(states, [
      { isPlaying: true, isSeeking: false },
      { isPlaying: false, isSeeking: false },
    ]);
    assertEquals(ended, 1);
    assertEquals(errors.length, 1);

    // Rerender unpaused with string poster & numeric source.
    paused = false;
    poster = "https://x.dev/p2.jpg";
    source = 7;
    draw();
    await passiveSettled();
    assertEquals(vid.getAttribute("poster"), "https://x.dev/p2.jpg");
    root.unmount();
  });

  // Native shell path: play/pause/ended/error native events + pause/resume commands.
  const views = viewsPlugin(["video"]);
  await inShell("ios", { DenextNativeViews: views.plugin }, async () => {
    pageTracker(views.plugin as Any, quietEnv());
    const ref: { current: VideoRef | null } = { current: null };
    const states: Any[] = [];
    const errors: string[] = [];
    let ended = 0;
    const { doc: mDoc, container: mContainer } = makeDom();
    const origMk = mDoc.createElement.bind(mDoc);
    mDoc.createElement = (tag: string) =>
      Object.assign(origMk(tag), {
        currentTime: 0,
        pause() {},
        play: () => Promise.resolve(),
      });
    setDocument(mDoc as Any);
    const root = createRoot(mContainer as Any);
    root.render(h(Video as Any, {
      ref,
      source: "https://x.dev/native.mp4",
      onPlaybackStateChanged: (s: Any) => states.push(s),
      onEnd: () => ended++,
      onError: (e: Any) => errors.push(e.error.errorString),
    }));
    flushSync();
    await nativeIn(mContainer);
    const id = (views.calls.find(([m]) => m === "create")![1] as Any).id;
    views.fire("nativeViewEvent", { id, name: "play" });
    views.fire("nativeViewEvent", { id, name: "pause" });
    views.fire("nativeViewEvent", { id, name: "ended" });
    views.fire("nativeViewEvent", { id, name: "error", data: { message: "bad codec" } });
    views.fire("nativeViewEvent", { id, name: "error", data: {} });
    assertEquals(states, [
      { isPlaying: true, isSeeking: false },
      { isPlaying: false, isSeeking: false },
    ]);
    assertEquals(ended, 1);
    assertEquals(errors, ["bad codec", "playback failed"]);

    ref.current!.pause();
    ref.current!.resume();
    await settle();
    const cmdNames = views.calls.filter(([m]) => m === "command").map(([, a]) => (a as Any).name);
    assert(cmdNames.includes("pause") && cmdNames.includes("play"));
  });
});

// ---- 7. keyboard-controller.ts -----------------------------------------------------------------

const KB_METHODS = ["hide", "setResizeMode", "getResizeMode"];

Deno.test("keyboard-controller: imperative APIs, focus tracking, iOS timers, RAF cancellation", async () => {
  resetKeyboardControllerForTesting();

  // Stubs & constants.
  KeyboardController.setDefaultMode();
  KeyboardController.setInputMode(AndroidSoftInputModes.SOFT_INPUT_ADJUST_RESIZE);
  KeyboardController.preload();
  KeyboardController.setTranslucent(true);
  KeyboardControllerViewCommands.synchronizeFocusedInputLayout(null);
  assertEquals(await (KeyboardControllerNative.viewPositionInWindow as Any)(), {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  });
  assertEquals((KeyboardControllerNative.getConstants as Any)(), { keyboardBorderRadius: 0 });
  assertEquals(KEYBOARD_BORDER_RADIUS, 0);
  assertEquals(KEYBOARD_HAS_ROUNDED_CORNERS, false);
  FocusedInputEvents.addListener("x", () => {}).remove();
  WindowDimensionsEvents.addListener("x", () => {}).remove();

  // focusin tracking + setFocusTo("current") + missing querySelectorAll + activeElement not found.
  let focusedA = 0;
  const inputA = { focus: () => focusedA++ };
  const docTarget = new Target();
  const fakeDoc: Any = Object.assign(docTarget, { activeElement: null });
  await withGlobals({ document: fakeDoc }, () => {
    KeyboardController.setFocusTo("next"); // no querySelectorAll -> []
    fakeDoc.querySelectorAll = () => [inputA];
    KeyboardController.setFocusTo("next"); // activeElement not in list -> no-op
    docTarget.fire("focusin", { target: inputA });
    KeyboardController.setFocusTo("current");
    assertEquals(focusedA, 1);
  });

  // dismiss while hidden + iOS duration > 0 + duplicate hide ignored.
  resetKeyboardControllerForTesting();
  const kb = fakePlugin(KB_METHODS);
  const timers = fakeTimers();
  try {
    await inShell("ios", { Keyboard: kb.plugin }, async () => {
      const seen: string[] = [];
      const sub1 = KeyboardEvents.addListener("keyboardWillShow", () => seen.push("willShow"));
      const sub2 = KeyboardEvents.addListener("keyboardDidShow", () => seen.push("didShow"));
      const sub3 = KeyboardEvents.addListener("keyboardWillHide", () => seen.push("willHide"));
      const sub4 = KeyboardEvents.addListener("keyboardDidHide", () => seen.push("didHide"));
      await settle();

      // Dismiss while already hidden resolves right away via hideKeyboard().
      await KeyboardController.dismiss();
      // Duplicate hide while already hidden is ignored.
      kb.fire("keyboardWillHide");
      assertEquals(seen, []);

      // Show on iOS schedules didShow after animationDuration (250ms).
      kb.fire("keyboardWillShow", { keyboardHeight: 300 });
      assertEquals(seen, ["willShow"]);
      timers.tick(250);
      assertEquals(seen, ["willShow", "didShow"]);

      // Dismiss while visible with timeout fallback (1000ms).
      const d = KeyboardController.dismiss({ keepFocus: true });
      timers.tick(1000);
      await d;
      sub1.remove();
      sub2.remove();
      sub3.remove();
      sub4.remove();
    });
  } finally {
    timers.restore();
    resetKeyboardControllerForTesting();
  }

  // RAF cancellation on second event and on unmount.
  const kb2 = fakePlugin(KB_METHODS);
  const cancelled: number[] = [];
  let nextId = 0;
  await inShell("ios", { Keyboard: kb2.plugin }, async () => {
    const { root } = mount(function Probe() {
      useGenericKeyboardHandler({ onStart: () => {}, onMove: () => {}, onEnd: () => {} });
      return null;
    });
    await settle();
    kb2.fire("keyboardWillShow", { keyboardHeight: 200 });
    kb2.fire("keyboardWillShow", { keyboardHeight: 300 }); // cancels frame 1
    root.unmount(); // cancels frame 2
    assertEquals(cancelled, [1, 2]);
  }, {
    requestAnimationFrame: () => ++nextId,
    cancelAnimationFrame: (id: number) => cancelled.push(id),
  });
  resetKeyboardControllerForTesting();
});

Deno.test("keyboard-controller: hooks, provider, views, scroll views, and toolbar", async () => {
  resetKeyboardControllerForTesting();
  const kb = fakePlugin(KB_METHODS);

  // Outside KeyboardProvider: default context, local controller state, window resize, focused input.
  const docTarget = new Target();
  const activeInput: Any = {
    value: "hello",
    selectionStart: 1,
    selectionEnd: 4,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
  };
  const fakeDoc: Any = Object.assign(docTarget, { activeElement: activeInput });
  const winListeners = new Map<string, Set<() => void>>();

  await inShell("android", { Keyboard: kb.plugin }, async () => {
    let ctx: Any;
    let ctrl: Any;
    let dims: Any;
    let animKb: Any;
    let kbState: Any;
    let focused: Any;
    const textEvents: string[] = [];
    const selEvents: Any[] = [];

    const { root } = mount(function Probe() {
      useResizeMode();
      ctx = useKeyboardContext();
      ctrl = useKeyboardController();
      dims = useWindowDimensions();
      animKb = useAnimatedKeyboard();
      kbState = useKeyboardState(); // default selector
      focused = useReanimatedFocusedInput();
      useFocusedInputHandler({
        onChangeText: (e) => textEvents.push(e.text),
        onSelectionChange: (e) => selEvents.push(e.selection),
      });
      return null;
    });
    await settle();

    // Default context methods work safely.
    assertEquals(ctx.enabled, true);
    await ctx.update();
    ctx.setKeyboardHandlers({})?.();
    ctx.setInputHandlers({})?.();
    ctx.setEnabled(false);

    // Local controller state toggles.
    flushSync(() => ctrl.setEnabled(false));
    assertEquals(ctrl.enabled, false);

    // Window resize updates useWindowDimensions.
    assertEquals(dims, { width: 400, height: 800 });
    (globalThis as Any).innerWidth = 500;
    (globalThis as Any).innerHeight = 900;
    for (const fn of [...(winListeners.get("resize") ?? [])]) flushSync(fn);
    assertEquals(dims, { width: 500, height: 900 });

    // Focused input handler: input (value, textContent, null target) & selectionchange.
    docTarget.fire("input", { target: activeInput });
    docTarget.fire("input", { target: { textContent: "editable" } });
    docTarget.fire("input", {});
    docTarget.fire("selectionchange");
    assertEquals(textEvents, ["hello", "editable"]);
    assertEquals(selEvents[0], {
      start: { x: 0, y: 0, position: 1 },
      end: { x: 0, y: 0, position: 4 },
    });

    // Focused input layout via focusin + update with missing rect.
    docTarget.fire("focusin");
    assertEquals(focused.input.value?.layout.width, 100);
    fakeDoc.activeElement = {};
    docTarget.fire("selectionchange"); // no selectionStart -> ignored
    await focused.update();
    assertEquals(focused.input.value, null);

    // useAnimatedKeyboard + default useKeyboardState follow show / hide.
    flushSync(() => kb.fire("keyboardWillShow", { keyboardHeight: 260 }));
    assertEquals(animKb.state.value, KeyboardState.OPEN);
    assertEquals(animKb.height.value, 260);
    assertEquals(kbState.isVisible, true);
    flushSync(() => kb.fire("keyboardWillHide"));
    assertEquals(animKb.state.value, KeyboardState.CLOSED);
    assertEquals(kbState.isVisible, false);
    root.unmount();
  }, {
    document: fakeDoc,
    innerWidth: 400,
    innerHeight: 800,
    addEventListener: (t: string, f: () => void) => {
      const set = winListeners.get(t) ?? new Set();
      winListeners.set(t, set);
      set.add(f);
    },
    removeEventListener: (t: string, f: () => void) => winListeners.get(t)?.delete(f),
  });

  // Inside KeyboardProvider + all views + KeyboardAwareScrollView + KeyboardChatScrollView + Toolbar.
  resetKeyboardControllerForTesting();
  const kb2 = fakePlugin(KB_METHODS);
  const vv = fakeViewport(500, 0);
  const { doc: domDoc } = makeDom();
  const scrollTarget = domDoc.createElement("input");
  scrollTarget.getBoundingClientRect =
    () => ({ top: 550, left: 0, width: 100, height: 40, bottom: 590 } as Any);
  (domDoc as Any).activeElement = scrollTarget;

  await inShell("android", { Keyboard: kb2.plugin }, async () => {
    let provCtx: Any;
    let provCtrl: Any;
    const awareRef: { current: Any } = { current: null };
    let fnRefNode: Any = null;
    const customScroll = (p: Any) => h("section", { ref: p.ref }, p.children);
    const prevNextCalls: string[] = [];
    let prevented = 0;

    function Child() {
      provCtx = useKeyboardContext();
      provCtrl = useKeyboardController();
      return h(
        Fragment,
        null,
        h(KeyboardAvoidingView, {
          behavior: "position",
          style: {
            paddingHorizontal: 8,
            paddingVertical: 4,
            marginHorizontal: 2,
            marginVertical: 1,
            ignored: undefined,
          },
          contentContainerStyle: { flex: 1 },
        }, "pos"),
        h(KeyboardAvoidingView, { behavior: "translate-with-padding" }, "twp"),
        h(KeyboardStickyView, { offset: { opened: 10 }, style: { height: 40 } }, "sticky"),
        h(KeyboardAwareScrollView, { ref: awareRef, bottomOffset: 20 }, "aware"),
        h(KeyboardAwareScrollView, {
          ref: (n: Any) => (fnRefNode = n),
          ScrollViewComponent: customScroll,
        }, "custom"),
        h(KeyboardChatScrollView, { ScrollViewComponent: customScroll, inverted: true }, "chat"),
        h(KeyboardToolbar, {
          theme: {
            light: { ...DefaultKeyboardToolbarTheme.light, background: "rgb(10,10,10)" },
            dark: { ...DefaultKeyboardToolbarTheme.dark, background: "#222222" },
          },
          insets: { left: 4, right: 6 },
          onPrevCallback: () => prevNextCalls.push("prev"),
          onNextCallback: () => prevNextCalls.push("next"),
        }),
        h(KeyboardToolbar, { enabled: false }),
        h(
          KeyboardToolbar,
          { showArrows: false },
          h(KeyboardToolbar.Background, null, "bg"),
          h(KeyboardToolbar.Group, null, "grp"),
        ),
        h(OverKeyboardView, { visible: false }, "hidden"),
        h(OverKeyboardView, { visible: true }, "shown"),
        h(KeyboardExtender, { enabled: false }, "off"),
        h(KeyboardExtender, null, "ext"),
        h(KeyboardEffects, null, "fx"),
        h(KeyboardControllerView, null, "kcv"),
        h(KeyboardGestureArea, null, "kga"),
        h(RCTOverKeyboardView, null, "rov"),
        h(KeyboardBackgroundView, null, "kbv"),
        h(RCTKeyboardExtender, null, "rke"),
        h(ClippingScrollView, null, "csv"),
        h(RCTKeyboardToolbarGroupView, null, "rtg"),
      );
    }

    const { root, container } = mount(() => h(KeyboardProvider, { enabled: true }, h(Child, null)));
    await settle();

    assertEquals(provCtx.enabled, true);
    provCtx.setKeyboardHandlers({})?.();
    provCtx.setInputHandlers({})?.();
    flushSync(() => provCtrl.setEnabled(false));
    assertEquals(provCtrl.enabled, false);
    assert(fnRefNode !== null);

    // assureFocusedInputVisible scrolls host when focused element overflows visible bottom.
    Object.assign(awareRef.current, {
      scrollTop: 0,
      contains: (n: unknown) => n === scrollTarget,
    });
    awareRef.current.assureFocusedInputVisible();
    assertEquals(awareRef.current.scrollTop, 110); // 590 + 20 - 500

    // Show keyboard so KeyboardToolbar & KeyboardExtender render.
    flushSync(() => kb2.fire("keyboardWillShow", { keyboardHeight: 300 }));
    const prevBtn = elements(container).find((e) => e.getAttribute("data-action") === "previous");
    const nextBtn = elements(container).find((e) => e.getAttribute("data-action") === "next");
    assert(prevBtn && nextBtn);
    prevBtn.dispatch("mousedown", { preventDefault: () => prevented++ });
    prevBtn.dispatch("click");
    nextBtn.dispatch("click");
    assertEquals(prevented, 1);
    assertEquals(prevNextCalls, ["prev", "next"]);
    assertStringIncludes(container.textContent, "ext");
    assertStringIncludes(container.textContent, "shown");
    assertStringIncludes(container.textContent, "bg");
    assertStringIncludes(container.textContent, "grp");

    // Flush the 0ms reveal timer from KeyboardAwareScrollView before unmount.
    await new Promise((r) => setTimeout(r, 5));
    root.unmount();
  }, {
    document: domDoc,
    innerHeight: 800,
    visualViewport: vv,
    matchMedia: () => ({ matches: true }),
  });
  resetKeyboardControllerForTesting();
});

// ---- 8. device-info.ts -------------------------------------------------------------------------

Deno.test("device-info: Android shell, notch/island heuristics, web getters, and all hooks", async () => {
  resetDeviceInfoForTesting();

  // Android shell with getAndroidId, tablet detection, isLowBatteryLevel threshold.
  const androidDev = fakePlugin(["getInfo", "getId"], {
    getInfo: { model: "Pixel Tablet", osVersion: "14", isVirtual: false },
    getId: { identifier: "AND-ID-1" },
  });
  const androidApp = fakePlugin(["getInfo"], {
    getInfo: { name: "App", id: "com.app", version: "2.0", build: "9" },
  });
  await inShell("android", { Device: androidDev.plugin, App: androidApp.plugin }, async () => {
    await reloadApplicationInfoForTesting();
    assertEquals(DeviceInfo.getSystemName(), "Android");
    assertEquals(DeviceInfo.getDeviceType(), "Tablet");
    assertEquals(DeviceInfo.isTablet(), true);
    assertEquals(await syncUniqueId(), "AND-ID-1");
    assertEquals(await DeviceInfo.getAndroidId(), "AND-ID-1");
    assertEquals(getAndroidIdSync(), "AND-ID-1");
    assertEquals(await getMacAddress(), "unknown");
    assertEquals(hasDynamicIsland(), false);
    assertEquals(getInstallReferrerSync(), "unknown");
    assertEquals(isLowBatteryLevel(0.14), true);
    assertEquals(isLowBatteryLevel(0.16), false);
  }, {
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36" },
  });
  resetDeviceInfoForTesting();

  // Android Handset + empty getInfo response + missing screen dimensions on iOS.
  const emptyDev = fakePlugin(["getInfo", "getId"], { getInfo: {}, getId: {} });
  await inShell("android", { Device: emptyDev.plugin }, async () => {
    await reloadApplicationInfoForTesting();
    assertEquals(DeviceInfo.getDeviceType(), "Handset");
    assertEquals(await DeviceInfo.getUniqueId(), "unknown");
    assertEquals(DeviceInfo.getDeviceId(), "Mobile");
    assertEquals(DeviceInfo.getSystemVersion(), "14");
    assertEquals(DeviceInfo.isEmulatorSync(), false);
  }, {
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Mobile)" },
  });
  resetDeviceInfoForTesting();

  await inShell("ios", { Device: emptyDev.plugin }, () => {
    assertEquals(hasNotch(), false);
    assertEquals(hasDynamicIsland(), false);
  }, { navigator: { userAgent: "" }, screen: {} });
  resetDeviceInfoForTesting();

  // iOS iPad + iPhone17,5 (16e has no Dynamic Island) + notch heuristic + error in readUniqueId.
  const iosDev = fakePlugin(["getInfo", "getId"], {
    getInfo: { model: "iPhone17,5", osVersion: "18.0", isVirtual: false },
    getId: new Error("no id"),
  });
  await inShell("ios", { Device: iosDev.plugin }, async () => {
    assertEquals(DeviceInfo.getSystemName(), "iPadOS");
    assertEquals(hasNotch(), false);
    await DeviceInfo.getUniqueId();
    assertEquals(hasDynamicIsland(), false);
  }, {
    navigator: { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" },
    screen: { width: 820, height: 1180 },
  });
  resetDeviceInfoForTesting();

  await inShell("ios", {
    Device: fakePlugin(["getInfo"], { getInfo: { model: "iPhone13,2" } }).plugin,
  }, () => {
    assertEquals(hasNotch(), true);
    assertEquals(hasDynamicIsland(), false);
  }, {
    navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
    screen: { width: 390, height: 844 },
  });
  resetDeviceInfoForTesting();

  // Web getters: baseOs branches, referrer, memory, camera, landscape, stubs, battery hooks.
  for (
    const [platform, ua, expected] of [
      ["iPhone", "", "iOS"],
      ["Win32", "", "Windows"],
      ["", "Mozilla/5.0 (Linux; Android 14)", "Android"],
      ["Linux x86_64", "", "Linux x86_64"],
      ["", "", "unknown"],
    ] as const
  ) {
    await withGlobals({ navigator: { platform, userAgent: ua } }, async () => {
      assertEquals(getBaseOsSync(), expected);
      assertEquals(await getBaseOs(), expected);
    });
  }

  let batLevel = 0.4;
  let batCharging = false;
  const batTarget = new Target();
  const battery = Object.defineProperties(batTarget, {
    level: { get: () => batLevel, enumerable: true },
    charging: { get: () => batCharging, enumerable: true },
    chargingTime: { value: 100, enumerable: true },
    dischargingTime: { value: 200, enumerable: true },
  });

  const realNow = performance.now.bind(performance);
  await withGlobals({
    document: { referrer: "https://ref.example/" },
    innerWidth: 1024,
    innerHeight: 768,
    performance: { now: realNow, memory: { jsHeapSizeLimit: 100, usedJSHeapSize: 40 } },
    navigator: {
      userAgent: "TestUA/1.0",
      deviceMemory: 4,
      geolocation: {},
      getBattery: () => Promise.resolve(battery),
      mediaDevices: {
        enumerateDevices: () => Promise.resolve([{ kind: "audioinput" }, { kind: "videoinput" }]),
      },
      storage: { estimate: () => Promise.resolve({ quota: 500 }) },
    },
  }, async () => {
    assertEquals(getUserAgentSync(), "TestUA/1.0");
    assertEquals(await getUserAgent(), "TestUA/1.0");
    assertEquals(getInstallReferrerSync(), "https://ref.example/");
    assertEquals(await getInstallReferrer(), "https://ref.example/");
    assertEquals(getMaxMemorySync(), 100);
    assertEquals(await getMaxMemory(), 100);
    assertEquals(getUsedMemorySync(), 40);
    assertEquals(await getUsedMemory(), 40);
    assertEquals(await getTotalMemory(), 4_000_000_000);
    assertEquals(await DeviceInfo.getFreeDiskStorage(), 500);
    assertEquals(await isCameraPresent(), true);
    assertEquals(await isLocationEnabled(), true);
    assertEquals(isLandscapeSync(), true);
    assertEquals(await isLandscape(), true);
    assertEquals(await isBatteryCharging(), false);
    assertEquals((await DeviceInfo.getPowerState()).batteryState, "unplugged");
    assertEquals(getPowerStateSync().batteryLevel, 0.4);

    // Static / stub helpers.
    assertEquals(await getHostNames(), []);
    assertEquals(getHostNamesSync(), []);
    assertEquals(await supportedAbis(), []);
    assertEquals(supportedAbisSync(), []);
    assertEquals(await hasSystemFeature("nfc"), false);
    assertEquals(hasSystemFeatureSync("nfc"), false);
    assertEquals(await getAvailableLocationProviders(), {});
    assertEquals(getAvailableLocationProvidersSync(), {});

    // Every hook in a mounted component + live battery updates.
    const hookOut: Any = {};
    const { root } = mount(function Probe() {
      hookOut.bat = useBatteryLevel();
      hookOut.low = useBatteryLevelIsLow();
      hookOut.power = usePowerState();
      hookOut.hp = useIsHeadphonesConnected();
      hookOut.wired = useIsWiredHeadphonesConnected();
      hookOut.bt = useIsBluetoothHeadphonesConnected();
      hookOut.install = useFirstInstallTime();
      hookOut.name = useDeviceName();
      hookOut.feat = useHasSystemFeature("nfc");
      hookOut.emu = useIsEmulator();
      hookOut.mfg = useManufacturer();
      hookOut.bright = useBrightness();
      return null;
    });
    await passiveSettled();
    await settle();
    await settle();
    flushSync();
    assertEquals(hookOut.bat, 0.4);
    assertEquals(hookOut.low, null);
    assertEquals(hookOut.power.batteryState, "unplugged");
    assertEquals(hookOut.hp, { loading: false, result: false });
    assertEquals(hookOut.wired, { loading: false, result: false });
    assertEquals(hookOut.bt, { loading: false, result: false });
    assertEquals(hookOut.install, { loading: false, result: -1 });
    assertEquals(hookOut.name, { loading: false, result: "unknown" });
    assertEquals(hookOut.feat, { loading: false, result: false });
    assertEquals(hookOut.emu, { loading: false, result: false });
    assertEquals(hookOut.mfg, { loading: false, result: "unknown" });
    assertEquals(hookOut.bright, -1);
    assert(batTarget.count() > 0, "battery listeners attached");

    batLevel = 0.1;
    batCharging = true;
    flushSync(() => batTarget.fire("levelchange"));
    assertEquals(hookOut.bat, 0.1);
    assertEquals(hookOut.low, 0.1);
    assertEquals(hookOut.power.batteryState, "charging");
    root.unmount();
    await passiveSettled();
    assertEquals(batTarget.count(), 0);
  });

  // Missing APIs / failing battery & camera & storage.
  await withGlobals({
    performance: {},
    navigator: {
      mediaDevices: { enumerateDevices: () => Promise.reject(new Error("denied")) },
      getBattery: () => Promise.reject(new Error("blocked")),
      storage: { estimate: () => Promise.reject(new Error("err")) },
    },
  }, async () => {
    assertEquals(getMaxMemorySync(), -1);
    assertEquals(getUsedMemorySync(), -1);
    assertEquals(await isCameraPresent(), false);
    assertEquals(await isBatteryCharging(), false);
    assertEquals(await DeviceInfo.getPowerState(), {});
    assertEquals(await DeviceInfo.getTotalDiskCapacity(), -1);
    assertEquals(await DeviceInfo.getFreeDiskStorage(), -1);
  });
  await withGlobals({
    navigator: undefined,
    document: undefined,
    innerWidth: undefined,
    innerHeight: undefined,
  }, async () => {
    assertEquals(getUserAgentSync(), "unknown");
    assertEquals(getBaseOsSync(), "unknown");
    assertEquals(getInstallReferrerSync(), "unknown");
    assertEquals(DeviceInfo.getTotalMemorySync(), -1);
    assertEquals(DeviceInfo.getUniqueIdSync(), "unknown");
    assertEquals(getAndroidIdSync(), "unknown");
    assertEquals(DeviceInfo.getSystemVersion(), "unknown");
    assertEquals(DeviceInfo.isEmulatorSync(), false);
    assertEquals(DeviceInfo.getBundleId(), "unknown");
    assertEquals(DeviceInfo.getApplicationName(), "unknown");
    assertEquals(DeviceInfo.getBuildNumber(), "unknown");
    assertEquals(isLandscapeSync(), true);
    assertEquals(await isCameraPresent(), false);
    assertEquals(await DeviceInfo.getBatteryLevel(), -1);
    assertEquals(await DeviceInfo.getTotalDiskCapacity(), -1);
  });

  // Initial low battery level + unmount before getBattery resolves (watchBattery active=false).
  let resolveBat!: (b: unknown) => void;
  await withGlobals({
    navigator: {
      getBattery: () =>
        new Promise((r) => {
          resolveBat = r;
        }),
    },
  }, async () => {
    const { root } = mount(function Probe() {
      useBatteryLevelIsLow();
      return null;
    });
    await passiveSettled();
    root.unmount(); // calls initial noop stop() and sets active=false
    await passiveSettled();
    resolveBat(battery);
    await settle();
  });

  batLevel = 0.08;
  await withGlobals({ navigator: { getBattery: () => Promise.resolve(battery) } }, async () => {
    let lowVal: number | null = null;
    const { root } = mount(function Probe() {
      lowVal = useBatteryLevelIsLow();
      return null;
    });
    await passiveSettled();
    await settle();
    await settle();
    flushSync();
    assertEquals(lowVal, 0.08);
    root.unmount();
    await passiveSettled();
  });
  resetDeviceInfoForTesting();
});

// ---- 9. google-signin.ts -----------------------------------------------------------------------

Deno.test("google-signin: addScopes, revokeAccess, clearCachedAccessToken, IN_PROGRESS, and Button", async () => {
  resetGoogleSigninForTesting();
  resetSocialLoginForTesting();

  // Signed-out edge cases.
  assertEquals(await GoogleSignin.addScopes({ scopes: ["drive"] }), null);
  const tokenErr = await assertRejects(() => GoogleSignin.getTokens());
  assert(isErrorWithCode(tokenErr) && tokenErr.code === statusCodes.SIGN_IN_REQUIRED);
  await assertRejects(() => GoogleSignin.clearCachedAccessToken(""), Error, "token string");
  assertEquals(await GoogleSignin.clearCachedAccessToken("tok"), null);

  // Concurrent signIn -> IN_PROGRESS; addScopes -> merges scopes; revokeAccess clears user.
  let releaseLogin!: (v: unknown) => void;
  const loginPlugin = fakePlugin(["initialize", "login"]);
  loginPlugin.plugin.login = (arg: unknown) => {
    loginPlugin.calls.push(["login", arg]);
    return new Promise((resolve) => {
      releaseLogin = resolve;
    });
  };
  await inShell("ios", { SocialLogin: loginPlugin.plugin }, async () => {
    GoogleSignin.configure({ webClientId: "web-id", iosClientId: "ios-id" });
    const first = GoogleSignin.signIn();
    const busyErr = await assertRejects(() => GoogleSignin.signIn());
    assert(isErrorWithCode(busyErr) && busyErr.code === statusCodes.IN_PROGRESS);
    releaseLogin({ result: { idToken: "t1", profile: { id: "u1", email: "u@x.dev", name: "U" } } });
    const res1 = await first;
    assert(isSuccessResponse(res1));
    assertEquals(res1.data.scopes, ["email", "profile", "openid"]);

    // addScopes re-runs signIn with deduplicated scopes.
    loginPlugin.plugin.login = (arg: unknown) => {
      loginPlugin.calls.push(["login", arg]);
      return Promise.resolve({
        result: { idToken: "t2", profile: { id: "u1", email: "u@x.dev", name: null } },
      });
    };
    const res2 = await GoogleSignin.addScopes({ scopes: ["email", "drive"] });
    assert(res2 && isSuccessResponse(res2));
    assertEquals(res2.data.scopes, ["email", "profile", "openid", "drive"]);

    assertEquals(await GoogleSignin.revokeAccess(), null);
    assertEquals(GoogleSignin.getCurrentUser(), null);
  });

  // Unexpected non-mapped error is rethrown as-is.
  resetSocialLoginForTesting();
  const failing = fakePlugin(["initialize", "login"], { login: new Error("network down") });
  await inShell("android", { SocialLogin: failing.plugin }, async () => {
    await assertRejects(() => GoogleSignin.signIn(), Error, "network down");
  });

  // GoogleSigninButton across sizes, colors, disabled and onPress.
  let clicks = 0;
  const { root, container } = mount(() =>
    h(
      "div",
      null,
      h(GoogleSigninButton, {
        size: GoogleSigninButton.Size.Standard,
        color: GoogleSigninButton.Color.Light,
        onPress: () => clicks++,
      }),
      h(GoogleSigninButton, {
        size: GoogleSigninButton.Size.Icon,
        color: GoogleSigninButton.Color.Dark,
        disabled: true,
        style: { margin: 8 },
      }),
      h(GoogleSigninButton, { size: 99 }),
    )
  );
  const btns = elements(container).filter((e) => e.tagName === "BUTTON");
  assertEquals(btns[0].textContent, "Sign in with Google");
  assertEquals(btns[1].textContent, "G");
  assertStringIncludes(btns[1].style.cssText, "#4285f4");
  btns[0].dispatch("click");
  assertEquals(clicks, 1);
  root.unmount();

  resetGoogleSigninForTesting();
  resetSocialLoginForTesting();
});

// ---- 10. mmkv.ts -------------------------------------------------------------------------------

Deno.test("mmkv: size/readOnly/compareBeforeSet/importAllFrom/error paths/eviction/all hooks", async () => {
  resetKeyValueStoreForTesting();
  resetMMKVForTesting();

  const idb = fakeIndexedDB();
  const local = fakeLocalStorage();
  await withGlobals({ ...idb, localStorage: local }, async () => {
    // Backslash id & encryptionType errors.
    assertThrows(() => createMMKV({ id: "a\\b" }), Error, "backslash");
    assertThrows(() => createMMKV({ encryptionType: "AES-256" }), Error, "encryption");
    assertEquals(Mode.SINGLE_PROCESS, 1);

    const store = createMMKV({ id: "main", compareBeforeSet: true });
    await mmkvReady(store);

    assertThrows(() => store.set("bad\\key", "1"), Error, "backslash");
    assertThrows(() => store.recrypt("k"), Error, "encryption");
    assertThrows(() => store.encrypt("k"), Error, "encryption");
    store.decrypt();
    store.trim();
    store.checkContentChanged();

    // compareBeforeSet skips unchanged writes.
    const changes: string[] = [];
    store.addOnValueChangedListener((k) => changes.push(k));
    store.set("s", "abc");
    store.set("s", "abc");
    assertEquals(changes, ["s"]);

    // TypedArray view with byteOffset + getBuffer on plain string + missing key.
    const rawBuf = new Uint8Array([9, 10, 11, 12]).buffer;
    store.set("view", new Uint8Array(rawBuf, 1, 2) as unknown as ArrayBuffer);
    assertEquals([...new Uint8Array(store.getBuffer("view")!)], [10, 11]);
    assertEquals(new TextDecoder().decode(store.getBuffer("s")!), "abc");
    assertEquals(store.getBuffer("missing"), undefined);

    // length, size, byteSize.
    assertEquals(store.length, 2);
    assert(store.size > 0 && store.size === store.byteSize);

    // readOnly refuses writes.
    const ro = createMMKV({ id: "main", readOnly: true });
    assertEquals(ro.isReadOnly, true);
    assertThrows(() => ro.set("x", "1"), Error, "read-only");
    assertThrows(() => ro.remove("s"), Error, "read-only");
    assertThrows(() => ro.clearAll(), Error, "read-only");

    // importAllFrom copies keys from another instance.
    const dst = createMMKV({ id: "dst" });
    await mmkvReady(dst);
    assertEquals(dst.importAllFrom(store), 2);
    assertEquals(dst.getString("s"), "abc");

    // All hooks: useMMKV (default + custom + changing config), useMMKVNumber, Boolean, Buffer, Object, Keys.
    let numSet!: Any;
    let boolSet!: Any;
    let bufSet!: Any;
    let objSet!: Any;
    let strSet!: Any;
    let cfgId = "h1";
    const seen: Any = {};
    const screen = await render(h(function Probe() {
      const def = useMMKV();
      const custom = useMMKV({ id: cfgId });
      seen.def = def;
      seen.custom = custom;
      const [s, setS] = useMMKVString("str");
      const [n, setN] = useMMKVNumber("num", custom);
      const [b, setB] = useMMKVBoolean("bool", custom);
      const [buf, setBuf] = useMMKVBuffer("buf", custom);
      const [obj, setObj] = useMMKVObject<{ n: number }>("obj", custom);
      const keys = useMMKVKeys(custom);
      strSet = setS;
      numSet = setN;
      boolSet = setB;
      bufSet = setBuf;
      objSet = setObj;
      seen.s = s;
      seen.n = n;
      seen.b = b;
      seen.buf = buf;
      seen.obj = obj;
      seen.keys = keys;
      return h("div", null, `${s ?? ""}|${n ?? ""}|${b ?? ""}|${obj?.n ?? ""}|${keys.length}`);
    }, null));

    await act(() => {
      strSet((prev: string | undefined) => (prev ?? "") + "hi");
      numSet(42);
      boolSet(true);
      bufSet(new Uint8Array([1, 2]).buffer);
      objSet({ n: 1 });
    });
    assertEquals([seen.s, seen.n, seen.b, seen.obj], ["hi", 42, true, { n: 1 }]);
    assertEquals([...new Uint8Array(seen.buf)], [1, 2]);
    // Updater function on useMMKVObject + updating existing key keeps keys list stable + removal.
    await act(() => {
      objSet((prev: { n: number } | undefined) => ({ n: (prev?.n ?? 0) + 1 }));
      numSet(43);
    });
    assertEquals(seen.obj, { n: 2 });
    await act(() => {
      objSet(() => undefined);
      objSet(undefined);
    });
    assertEquals(seen.obj, undefined);

    // Changing config creates a new instance in useMMKV.
    cfgId = "h2";
    await act(() => {
      screen.rerender(h(function Probe2() {
        seen.custom2 = useMMKV({ id: cfgId });
        return h("span", null);
      }, null));
    });
    assertEquals(seen.custom2.id, "h2");
    screen.unmount();

    await fakeIndexedDBIdle();
  });

  // Post-migration hydration removes stale localStorage keys absent from durable store.
  resetKeyValueStoreForTesting();
  resetMMKVForTesting();
  local.setItem("main\\stale", "old");
  await withGlobals({ ...idb, localStorage: local }, async () => {
    const store = createMMKV({ id: "main" });
    assertEquals(store.getString("stale"), "old");
    await mmkvReady(store);
    assertEquals(store.getString("stale"), undefined);
    assertEquals(local.getItem("main\\stale"), null);
    await fakeIndexedDBIdle();
  });

  // Unreachable / throwing localStorage + failing durable store warn safely.
  resetKeyValueStoreForTesting();
  resetMMKVForTesting();
  await suppressConsole("warn", async (warns) => {
    await withGlobals({ localStorage: undefined }, async () => {
      const m = createMMKV({ id: "nolocal" });
      await mmkvReady(m);
      assertEquals(m.getAllKeys(), []);
    });

    resetKeyValueStoreForTesting();
    resetMMKVForTesting();
    const brokenLocal = {
      get length() {
        return 1;
      },
      key() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
      removeItem() {
        throw new Error("quota");
      },
    };
    const brokenStorage = fakePlugin(["getMany", "setMany", "removeMany", "clear", "keys"], {
      keys: new Error("read fail"),
      setMany: new Error("write fail"),
    });
    await inShell("ios", { DenextStorage: brokenStorage.plugin }, async () => {
      const m = createMMKV({ id: "broken" });
      await mmkvReady(m);
      m.set("k", "v");
      await settle();
      await new Promise((r) => setTimeout(r, 10));
    }, { localStorage: brokenLocal });
    assert(warns.length >= 2);
  });

  // Throwing localStorage getter.
  resetKeyValueStoreForTesting();
  resetMMKVForTesting();
  const savedLs = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("security");
    },
  });
  try {
    const m = createMMKV({ id: "sec" });
    await mmkvReady(m);
    assertEquals(m.length, 0);
  } finally {
    if (savedLs) Object.defineProperty(globalThis, "localStorage", savedLs);
    else delete (globalThis as Any).localStorage;
    resetKeyValueStoreForTesting();
    resetMMKVForTesting();
  }
});

// ---- 11. purchases.ts --------------------------------------------------------------------------

Deno.test("purchases: every API method, subscriber attributes, and error translations", async () => {
  resetPurchasesCompatForTesting();
  resetPurchasesForTesting();

  const INFO = {
    entitlements: { all: {}, active: {} },
    activeSubscriptions: [],
    originalAppUserId: "u1",
  };
  const OFFERING = {
    identifier: "default",
    serverDescription: "",
    metadata: {},
    availablePackages: [],
  };
  const METHODS = [
    "configure",
    "getOfferings",
    "purchasePackage",
    "purchaseStoreProduct",
    "restorePurchases",
    "getCustomerInfo",
    "getProducts",
    "logIn",
    "logOut",
    "getAppUserID",
    "isAnonymous",
    "syncPurchases",
    "invalidateCustomerInfoCache",
    "canMakePayments",
    "showManageSubscriptions",
    "setLogLevel",
    "setAttributes",
    "setEmail",
    "setPhoneNumber",
    "setDisplayName",
    "setPushToken",
  ];
  const rc = fakePlugin(METHODS, {
    getOfferings: { current: OFFERING, all: { default: OFFERING } },
    purchaseStoreProduct: { productIdentifier: "p1", customerInfo: INFO, transaction: {} },
    restorePurchases: { customerInfo: INFO },
    getCustomerInfo: { customerInfo: INFO },
    getProducts: { products: [{ identifier: "p1" }] },
    logOut: { customerInfo: INFO },
    isAnonymous: { isAnonymous: false },
    canMakePayments: { canMakePayments: true },
  });

  await inShell("ios", { Purchases: rc.plugin }, async () => {
    Purchases.configure({ apiKey: "appl_123" });
    assertEquals(await Purchases.getCurrentOfferingForPlacement("home"), OFFERING as Any);

    const seen: unknown[] = [];
    const listener = (i: unknown) => seen.push(i);
    Purchases.addCustomerInfoUpdateListener(listener);

    assertEquals(
      (await Purchases.purchaseStoreProduct({ identifier: "p1" })).productIdentifier,
      "p1",
    );
    assertEquals(await Purchases.restorePurchases(), INFO as Any);
    assertEquals(await Purchases.getProducts(["p1"], PRODUCT_CATEGORY.NON_SUBSCRIPTION), [{
      identifier: "p1",
    }]);
    assertEquals(await Purchases.logOut(), INFO as Any);
    assertEquals(await Purchases.isAnonymous(), false);
    await Purchases.syncPurchases();
    await Purchases.invalidateCustomerInfoCache();
    assertEquals(await Purchases.canMakePayments([BILLING_FEATURE.SUBSCRIPTIONS]), true);
    assertEquals(await Purchases.canMakePayments(), true);
    await Purchases.showManageSubscriptions();
    await Purchases.setDebugLogsEnabled(true);
    await Purchases.setDebugLogsEnabled(false);
    Purchases.setLogHandler(() => {});
    await Purchases.setAttributes({ tier: "pro" });
    await Purchases.setEmail("a@b.dev");
    await Purchases.setPhoneNumber("+12345");
    await Purchases.setDisplayName("Ada");
    await Purchases.setPushToken("tok");
    assertEquals(seen.length, 3);
    Purchases.removeCustomerInfoUpdateListener(listener);

    // getProducts when plugin returns empty object -> [].
    rc.plugin.getProducts = () => Promise.resolve({});
    assertEquals(await Purchases.getProducts(["p2"]), []);

    // Store error translation (with storeCode and without).
    rc.plugin.getOfferings = () =>
      Promise.reject(Object.assign(new Error("store fail"), { code: "10" }));
    const storeErr = await assertRejects(() => Purchases.getOfferings()) as Any;
    assertEquals(storeErr.code, "10");

    rc.plugin.getOfferings = () => Promise.reject(new Error("generic store fail"));
    const genericErr = await assertRejects(() => Purchases.getOfferings()) as Any;
    assertEquals(genericErr.code, PURCHASES_ERROR_CODE.UNKNOWN_ERROR);
  });

  // isConfigured returns false when configure fails.
  resetPurchasesCompatForTesting();
  resetPurchasesForTesting();
  Purchases.configure({ apiKey: "web_key" }); // outside shell -> rejects unsupported
  assertEquals(await Purchases.isConfigured(), false);
  await assertRejects(() => Purchases.syncPurchases(), UnsupportedPlatformError);

  // not_configured translation when mobile layer wasn't configured directly.
  resetPurchasesCompatForTesting();
  resetPurchasesForTesting();
  const brokenCfg = fakePlugin(METHODS);
  await inShell("ios", { Purchases: brokenCfg.plugin }, async () => {
    Purchases.configure({ apiKey: "k" });
    await Purchases.isConfigured();
    resetPurchasesForTesting(); // mobile layer now unconfigured while compat ready is resolved
    await assertRejects(() => Purchases.getOfferings(), UninitializedPurchasesError);
  });

  assertEquals(LOG_LEVEL.INFO, "INFO");
  resetPurchasesCompatForTesting();
  resetPurchasesForTesting();
});

// ---- 12. netinfo.ts ----------------------------------------------------------------------------

Deno.test("netinfo: configure, unknown connected type, useNetInfo, and useNetInfoInstance(isPaused)", async () => {
  NetInfo.configure({ reachabilityUrl: "https://example.com" });

  const network = fakePlugin(["getStatus"], {
    getStatus: { connected: true, connectionType: "unknown" },
  });
  await inShell("ios", { Network: network.plugin }, async () => {
    const st = await NetInfo.fetch();
    assertEquals(st, {
      type: NetInfoStateType.unknown,
      isConnected: true,
      isInternetReachable: true,
      details: null,
    });

    // useNetInfo subscribes and updates live.
    let info!: NetInfoState;
    const screen = await render(h(function Probe() {
      info = useNetInfo();
      return h("span", null, info.type);
    }, null));
    await settle();
    assertEquals(info.isConnected, true);
    await act(() => {
      network.fire("networkStatusChange", { connected: true, connectionType: "wifi" });
    });
    assertEquals(info.type, NetInfoStateType.wifi);
    screen.unmount();

    // useNetInfoInstance with isPaused=true does not subscribe, refresh() fetches once.
    let inst!: { netInfo: NetInfoState; refresh: () => void };
    let paused = true;
    const screen2 = await render(h(function Probe2() {
      inst = useNetInfoInstance(paused);
      return h("span", null, inst.netInfo.type);
    }, null));
    await settle();
    assertEquals(inst.netInfo.isConnected, null);
    assertEquals(network.listening(), 0);
    await act(async () => {
      inst.refresh();
      await settle();
    });
    assertEquals(inst.netInfo.isConnected, true);

    paused = false;
    await act(() => {
      screen2.rerender(h(function Probe2() {
        inst = useNetInfoInstance(); // default arg
        return h("span", null, inst.netInfo.type);
      }, null));
    });
    await settle();
    assertEquals(network.listening(), 1);
    screen2.unmount();
    assertEquals(network.listening(), 0);
  });
});

// ---- 13. blur.ts -------------------------------------------------------------------------------

Deno.test("blur: light/default tints and reducedTransparencyFallbackColor with CSS.supports", async () => {
  const light = findTag(
    mount(() => h(BlurView, { blurType: "light", blurAmount: 30 })).container,
    "div",
  );
  assertStringIncludes(light.style.cssText, "blur(");
  const material = findTag(
    mount(() => h(BlurView, { blurType: "chromeMaterial" })).container,
    "div",
  );
  assertStringIncludes(material.style.cssText, "blur(");

  // CSS undefined -> canBlur() is true (uses blur, not fallback).
  await withGlobals({ CSS: undefined }, () => {
    const el = findTag(
      mount(() => h(BlurView, { reducedTransparencyFallbackColor: "#ccc" })).container,
      "div",
    );
    assertStringIncludes(el.style.cssText, "blur(");
  });

  // CSS.supports returns false -> fallback color used.
  await withGlobals({ CSS: { supports: () => false } }, () => {
    const el = findTag(
      mount(() => h(VibrancyView, { reducedTransparencyFallbackColor: "#abcdef" })).container,
      "div",
    );
    assertEquals(el.style.getPropertyValue("background-color"), "#abcdef");
    assert(!el.style.cssText.includes("blur("));
  });

  // CSS.supports true for -webkit-backdrop-filter only -> canBlur() is true.
  await withGlobals({
    CSS: { supports: (p: string) => p === "-webkit-backdrop-filter" },
  }, () => {
    const el = findTag(
      mount(() => h(BlurView, { reducedTransparencyFallbackColor: "#123456" })).container,
      "div",
    );
    assertStringIncludes(el.style.cssText, "blur(");
  });
});

// ---- 14. notifee.ts ----------------------------------------------------------------------------

const LOCAL_METHODS = [
  "schedule",
  "getPending",
  "cancel",
  "registerActionTypes",
  "createChannel",
  "listChannels",
  "deleteChannel",
  "checkPermissions",
  "requestPermissions",
];

Deno.test("notifee: display, all trigger types, cancellations, channels, permissions, settings, badge", async () => {
  resetNotifeeForTesting();
  resetLocalNotificationsForTesting();

  const at = new Date(2030, 3, 10, 14, 15).getTime();
  const local = fakePlugin(LOCAL_METHODS, {
    getPending: {
      notifications: [
        { id: 12345, title: "Num", body: "B", extra: { __notifeeTrigger: "{bad json" } },
      ],
    },
    listChannels: { channels: [{ id: "c1", name: "C1", importance: 3 }] },
    checkPermissions: { display: "denied" },
  });
  const appSettings = fakePlugin(["open"]);
  const badgingCalls: unknown[] = [];

  await inShell(
    "android",
    { LocalNotifications: local.plugin, DenextSettings: appSettings.plugin },
    async () => {
      // displayNotification with auto-generated id & numeric string id.
      const autoId = await notifee.displayNotification({
        title: "Now",
        body: "Body",
        ios: { sound: "ding.wav", badgeCount: 2, threadId: "t1", categoryId: "cat1" },
      });
      assert(autoId.length > 0);
      assertEquals(await notifee.displayNotification({ id: "12345" }), "12345");

      // HOURLY, DAILY, INTERVAL (HOURS / DAYS / default SECONDS), alarmManager.allowWhileIdle, invalid trigger.
      await notifee.createTriggerNotification({ id: "h", title: "H" }, {
        type: TriggerType.TIMESTAMP,
        timestamp: at,
        repeatFrequency: RepeatFrequency.HOURLY,
        alarmManager: { allowWhileIdle: true },
      });
      await notifee.createTriggerNotification({ id: "d", title: "D" }, {
        type: TriggerType.TIMESTAMP,
        timestamp: at,
        repeatFrequency: RepeatFrequency.DAILY,
      });
      await notifee.createTriggerNotification({ id: "i1" }, {
        type: TriggerType.INTERVAL,
        interval: 2,
        timeUnit: TimeUnit.HOURS,
      });
      await notifee.createTriggerNotification({ id: "i2" }, {
        type: TriggerType.INTERVAL,
        interval: 1,
        timeUnit: TimeUnit.DAYS,
      });
      await notifee.createTriggerNotification({ id: "i3" }, {
        type: TriggerType.INTERVAL,
        interval: 60,
      });
      await assertRejects(
        () => notifee.createTriggerNotification({}, { type: 99 as Any } as Any),
        TypeError,
      );

      // Pending with malformed __notifeeTrigger falls back to timestamp: 0.
      const pend = await notifee.getTriggerNotifications();
      assertEquals(pend[0].notification.id, "12345");
      assertEquals(pend[0].trigger, { type: TriggerType.TIMESTAMP, timestamp: 0 });

      // Foreground DELIVERED event.
      const events: NotifeeEvent[] = [];
      const stop = notifee.onForegroundEvent((e) => events.push(e));
      await settle();
      local.fire("localNotificationReceived", { id: 9, title: "In", body: "FG", extra: {} });
      assertEquals(events[0].type, EventType.DELIVERED);
      stop();

      // Cancellations.
      await notifee.cancelTriggerNotification("h");
      await notifee.cancelTriggerNotifications(["d", "i1"]);
      await notifee.cancelAllNotifications();
      await notifee.cancelDisplayedNotification("h");
      await notifee.cancelDisplayedNotifications(["h"]);

      // Channels & channel groups.
      await notifee.createChannels([{
        id: "c1",
        name: "C1",
        importance: AndroidImportance.DEFAULT,
      }]);
      assertEquals(await notifee.isChannelCreated("c1"), true);
      assertEquals(await notifee.isChannelBlocked("c1"), false);
      await notifee.deleteChannel("c1");
      assertEquals(await notifee.createChannelGroup({ id: "g1", name: "G1" }), "g1");
      await notifee.createChannelGroups([{ id: "g2", name: "G2" }]);
      await notifee.deleteChannelGroup("g1");
      assertEquals(await notifee.getChannelGroup("g1"), null);
      assertEquals(await notifee.getChannelGroups(), []);

      // Categories with input: true and missing actions.
      await notifee.setNotificationCategories([
        { id: "cA", actions: [{ id: "a1", title: "Go", input: true }] },
        { id: "cB" },
      ]);

      // Permissions: denied, limited (PROVISIONAL), and error -> DENIED.
      assertEquals(
        (await notifee.getNotificationSettings()).authorizationStatus,
        AuthorizationStatus.DENIED,
      );
      local.plugin.checkPermissions = () => Promise.resolve({ display: "limited" });
      assertEquals(
        (await notifee.getNotificationSettings()).authorizationStatus,
        AuthorizationStatus.PROVISIONAL,
      );
      local.plugin.checkPermissions = () => Promise.reject(new Error("boom"));
      assertEquals(
        (await notifee.getNotificationSettings()).authorizationStatus,
        AuthorizationStatus.DENIED,
      );

      // Settings & power manager & foreground service stubs.
      await notifee.openNotificationSettings();
      await notifee.openAlarmPermissionSettings();
      await notifee.openBatteryOptimizationSettings();
      assertEquals(await notifee.isBatteryOptimizationEnabled(), false);
      assertEquals(await notifee.getPowerManagerInfo(), {});
      await notifee.openPowerManagerSettings();
      notifee.registerForegroundService(() => Promise.resolve());
      await notifee.stopForegroundService();
      notifee.hideNotificationDrawer();

      // Badging API setAppBadge & clearAppBadge.
      await notifee.setBadgeCount(4);
      await notifee.setBadgeCount(0);
      assertEquals(badgingCalls, [["set", 4], ["clear"]]);
    },
    {
      navigator: {
        setAppBadge: (n: number) => {
          badgingCalls.push(["set", n]);
          return Promise.resolve();
        },
        clearAppBadge: () => {
          badgingCalls.push(["clear"]);
          return Promise.resolve();
        },
      },
    },
  );
  resetNotifeeForTesting();
  resetLocalNotificationsForTesting();
});

// ---- 15. webview.ts ----------------------------------------------------------------------------

Deno.test("webview: same-origin & cross-origin injection, reload, history, error, and object message", async () => {
  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);

  await suppressConsole("warn", async (warns) => {
    await suppressConsole("error", async (errs) => {
      const ref: { current: WebViewHandle | null } = { current: null };
      const errors: Any[] = [];
      const ends: Any[] = [];
      const msgs: string[] = [];
      const loads: Any[] = [];

      // 1. Same-origin URL frame: injectOnLoad, eval (success + throw), history, stop, reload, focus, error.
      const ops: string[] = [];
      let evalThrow = false;
      const sameOriginWin: Any = {
        document: { title: "Same Origin" },
        location: { href: "https://same.test/a", reload: () => ops.push("reload") },
        history: { back: () => ops.push("back"), forward: () => ops.push("forward") },
        stop: () => ops.push("stop"),
        eval: (code: string) => {
          ops.push(`eval:${code.length > 0}`);
          if (evalThrow) throw new Error("eval boom");
        },
      };

      root.render(h(WebView, {
        ref,
        source: { uri: "https://same.test/a" },
        injectedJavaScriptBeforeContentLoaded: "window.a = 1;",
        injectedJavaScript: "window.b = 2;",
        onLoad: (e: Any) => loads.push(e.nativeEvent),
        onError: (e: Any) => errors.push(e.nativeEvent),
        onLoadEnd: (e: Any) => ends.push(e.nativeEvent),
        onMessage: (e: Any) => msgs.push(e.nativeEvent.data),
      }));
      flushSync();
      await passiveSettled();

      const frame = findTag(container, "iframe") as FakeElement & Any;
      frame.contentWindow = sameOriginWin;
      frame.focus = () => ops.push("focus");

      frame.dispatch("load");
      assertEquals(loads[0].title, "Same Origin");
      assertEquals(loads[0].url, "https://same.test/a");

      ref.current!.goBack();
      ref.current!.goForward();
      ref.current!.stopLoading();
      ref.current!.reload();
      ref.current!.requestFocus();
      ref.current!.clearCache(true);
      ref.current!.clearFormData();
      ref.current!.clearHistory();
      evalThrow = true;
      ref.current!.injectJavaScript("bad()");
      assertEquals(errs.length, 1);
      assertEquals(ops, ["eval:true", "back", "forward", "stop", "reload", "focus", "eval:true"]);

      // Non-string message payload is JSON-stringified.
      const msgEv = new Event("message");
      Object.defineProperty(msgEv, "data", { value: { a: 1 } });
      Object.defineProperty(msgEv, "source", { value: sameOriginWin });
      globalThis.dispatchEvent(msgEv);
      assertEquals(msgs, ['{"a":1}']);

      // Error event fires onError + onLoadEnd.
      frame.dispatch("error");
      assertEquals(errors[0].code, -1);
      assertEquals(errors[0].domain, "denext");
      assertEquals(ends.length, 2);

      // 2. Cross-origin URL frame: throws on win.document -> warns once, reload resets src, javaScriptEnabled=false.
      const crossOriginWin = {
        get document() {
          throw new Error("cross-origin");
        },
      };
      root.render(h(WebView, {
        ref,
        source: { uri: "https://cross.test/page" },
        injectedJavaScript: "1+1",
      }));
      flushSync();
      await passiveSettled();
      const crossFrame = findTag(container, "iframe") as FakeElement & Any;
      crossFrame.src = "https://cross.test/page";
      crossFrame.contentWindow = crossOriginWin;
      crossFrame.dispatch("load");
      ref.current!.injectJavaScript("2+2"); // same key -> warned once
      assertEquals(warns.length, 1);
      ref.current!.reload();
      assertEquals(crossFrame.src, "https://cross.test/page");

      // URL with javaScriptEnabled: false sets restricted sandbox.
      root.render(h(WebView, {
        ref,
        source: { uri: "https://cross.test/nojs" },
        javaScriptEnabled: false,
      }));
      flushSync();
      await passiveSettled();
      assertEquals(
        findTag(container, "iframe").getAttribute("sandbox"),
        "allow-same-origin allow-forms allow-popups",
      );

      // 3. Inline HTML reload resets srcdoc; unmounted ref handles null frame safely.
      root.render(h(WebView, { ref, source: { html: "<p>x</p>" } }));
      flushSync();
      await passiveSettled();
      const inlineFrame = findTag(container, "iframe") as FakeElement & Any;
      ref.current!.reload();
      assertStringIncludes(String(inlineFrame.srcdoc), "<p>x</p>");

      const savedHandle = ref.current!;
      root.unmount();
      savedHandle.reload();
      savedHandle.injectJavaScript("noop()");
    });
  });
});

// ---- 16. maps.ts -------------------------------------------------------------------------------

Deno.test("maps: markers in fragments, overlays, controlled region, camera/bounds ref, and edge cases", async () => {
  // Inert overlay components and Marker return null directly.
  assertEquals(Marker({ coordinate: { latitude: 0, longitude: 0 } }), null);
  for (
    const Comp of [
      Callout,
      CalloutSubview,
      Polyline,
      Polygon,
      Circle,
      MapOverlay,
      Heatmap,
      Geojson,
      UrlTile,
      LocalTile,
      WMSTile,
    ]
  ) {
    assertEquals(Comp({}), null);
  }
  assertEquals(PROVIDER_GOOGLE, "google");
  assertEquals(PROVIDER_DEFAULT, undefined);
  assertEquals(MAP_TYPES.HYBRID, "hybrid");

  const views = viewsPlugin(["map"]);
  await inShell("ios", { DenextNativeViews: views.plugin }, async () => {
    pageTracker(views.plugin as Any, quietEnv());
    const ref: { current: MapViewRef | null } = { current: null };
    const mapPresses: unknown[] = [];

    // Start without region -> getCamera defaults, getMapBoundaries rejects, animateCamera({}) is no-op.
    let region: Any = undefined;
    const { rerender, container } = mount(() =>
      h(
        MapView as Any,
        {
          ref,
          region,
          mapType: "terrain",
          scrollEnabled: false,
          zoomEnabled: false,
          onMarkerPress: (e: unknown) => mapPresses.push(e),
        },
        null,
        h(
          Fragment,
          null,
          h(Marker as Any, {
            identifier: "m1",
            coordinate: { latitude: 1, longitude: 2 },
          }),
        ),
        h(Marker as Any, { coordinate: {} as Any }), // skipped invalid marker
      )
    );
    await nativeIn(container);
    const create = views.calls.find(([m]) => m === "create")![1] as Any;
    assertEquals(create.props.mapType, "standard");
    assertEquals(create.props.interactive, false);
    assertEquals(create.props.markers, [{ latitude: 1, longitude: 2 }]);

    assertEquals(await ref.current!.getCamera(), {
      center: { latitude: 0, longitude: 0 },
      zoom: 0,
      heading: 0,
      pitch: 0,
    });
    await assertRejects(() => ref.current!.getMapBoundaries(), Error, "not known yet");
    ref.current!.animateCamera({});
    ref.current!.fitToCoordinates([]); // empty -> no-op

    // Out-of-bounds marker press ignored; valid marker press calls onMarkerPress.
    views.fire("nativeViewEvent", { id: create.id, name: "markerPress", data: { index: 99 } });
    views.fire("nativeViewEvent", { id: create.id, name: "markerPress", data: { index: 0 } });
    assertEquals(mapPresses, [{
      nativeEvent: { coordinate: { latitude: 1, longitude: 2 }, id: "m1" },
    }]);

    // Controlled region + animateCamera, setCamera, fitToCoordinates, getMapBoundaries.
    region = { latitude: 10, longitude: 20, latitudeDelta: 2, longitudeDelta: 4 };
    rerender();
    await passiveSettled();
    assertEquals(await ref.current!.getMapBoundaries(), {
      northEast: { latitude: 11, longitude: 22 },
      southWest: { latitude: 9, longitude: 18 },
    });
    ref.current!.animateCamera({ center: { latitude: 3, longitude: 4 }, zoom: 10 });
    ref.current!.setCamera({ center: { latitude: 5, longitude: 6 } });
    ref.current!.fitToCoordinates(
      [{ latitude: 1, longitude: 1 }, { latitude: 2, longitude: 3 }],
      { animated: true },
    );
    await settle();
    const cmds = views.calls.filter(([m]) => m === "command");
    assertEquals(cmds.length, 3);
  });
});

// ---- 17. async-storage.ts ----------------------------------------------------------------------

Deno.test("async-storage: nativeError, memory backend, warnings, multiCallback errors, createAsyncStorage", async () => {
  resetKeyValueStoreForTesting();
  resetAsyncStorageForTesting();

  // AsyncStorageError.nativeError branches.
  const existing = new AsyncStorageError("already", AsyncStorageErrorType.SqliteStorageError);
  assertEquals(AsyncStorageError.nativeError(existing), existing);
  assertEquals(AsyncStorageError.nativeError(new Error("boom")).errorMessage, "boom");
  assertEquals(
    AsyncStorageError.nativeError("raw").errorMessage,
    "Unknown error raw",
  );

  // Memory backend (no indexedDB, no shell) skips localStorage migration cleanly.
  await withGlobals({ indexedDB: undefined, localStorage: undefined }, async () => {
    await AsyncStorage.setItem("m", "1");
    assertEquals(await AsyncStorage.getItem("m"), "1");
    let cleared = false;
    await AsyncStorage.clear(() => {
      cleared = true;
    });
    assertEquals(cleared, true);
  });

  // Non-string key/value warnings, multiCallback error path, createAsyncStorage full surface.
  resetKeyValueStoreForTesting();
  resetAsyncStorageForTesting();
  const idb = fakeIndexedDB();
  await suppressConsole("warn", async (warns) => {
    await withGlobals({ ...idb, localStorage: undefined }, async () => {
      await AsyncStorage.setItem(123 as unknown as string, 456 as unknown as string);
      assertEquals(await AsyncStorage.getItem("123"), "456");
      assertEquals(warns.length, 2);

      let multiErrs: unknown;
      await assertRejects(
        () => AsyncStorage.multiMerge([["bad", "{invalid"]], (errs) => (multiErrs = errs)),
        AsyncStorageError,
      );
      assert(Array.isArray(multiErrs) && multiErrs[0] instanceof AsyncStorageError);

      // createAsyncStorage full API.
      const db = createAsyncStorage("extra");
      await db.setMany({ a: "1", b: "2" });
      assertEquals(await db.getMany(["a", "b", "c"]), { a: "1", b: "2", c: null });
      await db.removeItem("a");
      await db.removeMany(["b"]);
      assertEquals(await db.getAllKeys(), []);
      await fakeIndexedDBIdle();
    });
  });

  // Throwing localStorage in legacyEntries is caught; failing native store exercises migration catch & guarded catch.
  resetKeyValueStoreForTesting();
  resetAsyncStorageForTesting();
  const throwingLocal = {
    get length() {
      return 1;
    },
    key() {
      throw new Error("denied");
    },
  };
  await withGlobals({ ...fakeIndexedDB(), localStorage: throwingLocal }, async () => {
    await AsyncStorage.setItem("ok", "yes");
    assertEquals(await AsyncStorage.getItem("ok"), "yes");
    await fakeIndexedDBIdle();
  });

  resetKeyValueStoreForTesting();
  resetAsyncStorageForTesting();
  const failingStore = fakePlugin(["getMany", "setMany", "removeMany", "clear", "keys"], {
    getMany: new Error("sqlite boom"),
    setMany: new Error("sqlite boom"),
  });
  await inShell("ios", { DenextStorage: failingStore.plugin }, async () => {
    await assertRejects(() => AsyncStorage.getItem("x"), AsyncStorageError);
    const db = createAsyncStorage("broken");
    const err = await assertRejects(() => db.setItem("k", "v"), AsyncStorageError);
    assertInstanceOf(err, AsyncStorageError);
  });

  resetKeyValueStoreForTesting();
  resetAsyncStorageForTesting();
});
