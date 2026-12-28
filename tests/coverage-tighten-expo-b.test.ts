// Coverage tightening tests for Wave 3B: 16 src/expo/* shims.
// Covers remaining branches, error paths, edge cases, hooks and components for:
// battery, speech, device, image-picker, web-browser, navigation-bar, keep-awake,
// screen-capture, asset, constants, video-thumbnails, sharing, network,
// glass-effect, clipboard, blur.

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import { flushSync } from "../src/client/reconciler.ts";
import { ANDROID_EMBEDDED_URL_BASE_RESOURCE, Asset, useAssets } from "../src/expo/asset.ts";
import * as Battery from "../src/expo/battery.ts";
import { BlurTargetView, BlurView } from "../src/expo/blur.ts";
import * as Clipboard from "../src/expo/clipboard.ts";
import Constants, {
  AppOwnership,
  ExecutionEnvironment,
  UserInterfaceIdiom,
} from "../src/expo/constants.ts";
import * as Device from "../src/expo/device.ts";
import {
  GlassContainer,
  GlassView,
  isGlassEffectAPIAvailable,
  isLiquidGlassAvailable,
} from "../src/expo/glass-effect.ts";
import * as ImagePicker from "../src/expo/image-picker.ts";
import * as KeepAwake from "../src/expo/keep-awake.ts";
import * as NavigationBar from "../src/expo/navigation-bar.ts";
import * as Network from "../src/expo/network.ts";
import * as ScreenCapture from "../src/expo/screen-capture.ts";
import * as Sharing from "../src/expo/sharing.ts";
import * as Speech from "../src/expo/speech.ts";
import * as VideoThumbnails from "../src/expo/video-thumbnails.ts";
import * as WebBrowser from "../src/expo/web-browser.ts";
import { AUTH_SESSION_WINDOW } from "@denext/mobile/auth-session";
import { CodedError } from "../packages/expo/internal/common.ts";
import {
  type Any,
  fakePlugin,
  fakeTimers,
  inShell,
  mount,
  passiveSettled,
  settle,
  Target,
  withGlobals,
} from "./helpers/mobile-fakes.ts";

// ---- 1. expo-battery -----------------------------------------------------------------------

Deno.test("expo-battery: native plugin, web BatteryManager, polling, errors, and hooks", async () => {
  // Unavailable when no plugin and no navigator.getBattery (or when getBattery rejects).
  await withGlobals({ Capacitor: undefined, navigator: {} }, async () => {
    assertEquals(await Battery.isAvailableAsync(), false);
    assertEquals(await Battery.getBatteryLevelAsync(), -1);
    assertEquals(await Battery.getBatteryStateAsync(), Battery.BatteryState.UNKNOWN);
    assertEquals(await Battery.getPowerStateAsync(), {
      batteryLevel: -1,
      batteryState: Battery.BatteryState.UNKNOWN,
      lowPowerMode: false,
    });
    assertEquals(await Battery.isLowPowerModeEnabledAsync(), false);
    assertEquals(await Battery.isBatteryOptimizationEnabledAsync(), false);
    const lowSub = Battery.addLowPowerModeListener(() => {});
    lowSub.remove();
  });

  // getBattery rejects -> gracefully treated as unavailable.
  await withGlobals({
    Capacitor: undefined,
    navigator: { getBattery: () => Promise.reject(new Error("blocked")) },
  }, async () => {
    assertEquals(await Battery.isAvailableAsync(), false);
    assertEquals(await Battery.getBatteryLevelAsync(), -1);
  });

  // Native Device plugin: missing fields, charging, full, unplugged, polling + deduplication + error.
  let batteryReply: { batteryLevel?: number; isCharging?: boolean } | Error = {};
  const device = {
    getBatteryInfo: () =>
      batteryReply instanceof Error ? Promise.reject(batteryReply) : Promise.resolve(batteryReply),
  };
  let intervalFn: (() => void) | undefined;
  let clearedId: unknown;
  await inShell("ios", { Device: device }, async () => {
    assertEquals(await Battery.isAvailableAsync(), true);
    // Missing fields -> -1 / UNKNOWN.
    assertEquals(await Battery.getPowerStateAsync(), {
      batteryLevel: -1,
      batteryState: Battery.BatteryState.UNKNOWN,
      lowPowerMode: false,
    });
    // Charging (< 1) -> CHARGING.
    batteryReply = { batteryLevel: 0.5, isCharging: true };
    assertEquals(await Battery.getBatteryStateAsync(), Battery.BatteryState.CHARGING);
    // Charging (>= 1) -> FULL.
    batteryReply = { batteryLevel: 1, isCharging: true };
    assertEquals(await Battery.getBatteryStateAsync(), Battery.BatteryState.FULL);
    // Not charging -> UNPLUGGED.
    batteryReply = { batteryLevel: 0.8, isCharging: false };
    assertEquals(await Battery.getBatteryStateAsync(), Battery.BatteryState.UNPLUGGED);

    // Polling watch with two listeners sharing one watch.
    const levels: number[] = [];
    const states: Battery.BatteryState[] = [];
    const s1 = Battery.addBatteryLevelListener((e) => levels.push(e.batteryLevel));
    const s2 = Battery.addBatteryStateListener((e) => states.push(e.batteryState));
    try {
      await settle(); // baseline: 0.8, UNPLUGGED -> no emit
      assertEquals([levels, states], [[], []]);
      // Identical reading -> ignored.
      intervalFn?.();
      await settle();
      assertEquals([levels, states], [[], []]);
      // Level changes only (still unplugged).
      batteryReply = { batteryLevel: 0.6, isCharging: false };
      intervalFn?.();
      await settle();
      assertEquals(levels, [0.6]);
      assertEquals(states, []);
      // State changes to CHARGING, level unchanged.
      batteryReply = { batteryLevel: 0.6, isCharging: true };
      intervalFn?.();
      await settle();
      assertEquals(levels, [0.6]);
      assertEquals(states, [Battery.BatteryState.CHARGING]);
      // Plugin rejection during poll is swallowed.
      batteryReply = new Error("transient");
      intervalFn?.();
      await settle();
      assertEquals(levels, [0.6]);
    } finally {
      s1.remove();
      assertEquals(clearedId, undefined, "watch stays active until last listener leaves");
      s2.remove();
      assertEquals(clearedId, 42);
    }
  }, {
    setInterval: (fn: () => void, ms: number) => {
      assertEquals(ms, Battery.BATTERY_POLL_MS);
      intervalFn = fn;
      return 42;
    },
    clearInterval: (id: unknown) => {
      clearedId = id;
    },
  });

  // Web BatteryManager: early stop before getBattery resolves, plus live events & React hooks.
  const manager = Object.assign(new Target(), { level: 0.5, charging: false });
  let resolveMgr!: (m: Any) => void;
  const deferredMgr = new Promise<Any>((r) => (resolveMgr = r));
  await withGlobals({
    Capacitor: undefined,
    navigator: { getBattery: () => deferredMgr },
  }, async () => {
    const early = Battery.addBatteryLevelListener(() => {});
    early.remove(); // stopped before getBattery resolves
    resolveMgr(manager);
    await settle();
    assertEquals(manager.count(), 0);
  });

  // Hooks: usePowerState (which calls useBatteryLevel + useBatteryState) & useLowPowerMode.
  await withGlobals({
    Capacitor: undefined,
    navigator: { getBattery: () => Promise.resolve(manager) },
  }, async () => {
    assertEquals(await Battery.isAvailableAsync(), true);
    let latest: Battery.PowerState | undefined;
    let low: boolean | undefined;
    const { root } = mount(() => {
      latest = Battery.usePowerState();
      low = Battery.useLowPowerMode();
      return null;
    });
    try {
      await passiveSettled();
      await settle();
      flushSync();
      assertEquals(low, false);
      assertEquals(latest, {
        batteryLevel: 0.5,
        batteryState: Battery.BatteryState.UNPLUGGED,
        lowPowerMode: false,
      });
      manager.level = 1;
      manager.charging = true;
      manager.fire("levelchange");
      manager.fire("chargingchange");
      await settle();
      flushSync();
      assertEquals(latest, {
        batteryLevel: 1,
        batteryState: Battery.BatteryState.FULL,
        lowPowerMode: false,
      });
    } finally {
      root.unmount();
      await passiveSettled();
    }
    assertEquals(manager.count(), 0);
  });
});

// ---- 2. expo-speech ------------------------------------------------------------------------

Deno.test("expo-speech: native plugin queueing, boundary, errors, stop, pause/resume", async () => {
  // Input length limit throws CodedError.
  const tooLong = assertThrows(
    () => Speech.speak("a".repeat(Speech.maxSpeechInputLength + 1)),
    CodedError,
  );
  assertEquals(tooLong.code, "ERR_SPEECH_INPUT_LENGTH");

  // No engine at all: onError receives ERR_UNAVAILABLE via microtask.
  await withGlobals({ Capacitor: undefined, speechSynthesis: undefined }, async () => {
    assertEquals(await Speech.getAvailableVoicesAsync(), []);
    assertEquals(await Speech.isSpeakingAsync(), false);
    await Speech.stop();
    await Speech.pause();
    await Speech.resume();
    let gotErr: Error | undefined;
    Speech.speak("hi", { onError: (e) => void (gotErr = e) });
    Speech.speak("hi no cb");
    await settle();
    assert(gotErr instanceof CodedError);
    assertEquals(gotErr.code, "ERR_UNAVAILABLE");
  });

  // Native TextToSpeech plugin: voices, voice selection, boundary, error (Error & string), stop.
  const voices = [
    { voiceURI: "v0", name: "Alex", lang: "en-US", default: true, localService: true },
    { voiceURI: "v1", name: "Siri", lang: "fr-FR" },
  ];
  let speakGate: (() => void) | undefined;
  let nextReject: unknown;
  const tts = fakePlugin(["speak", "stop", "getSupportedVoices"], {
    getSupportedVoices: { voices },
  });
  tts.plugin.speak = (arg?: unknown) => {
    tts.calls.push(["speak", arg]);
    if (nextReject !== undefined) {
      const err = nextReject;
      nextReject = undefined;
      return Promise.reject(err);
    }
    return new Promise<void>((r) => (speakGate = r));
  };

  await inShell("ios", { TextToSpeech: tts.plugin }, async () => {
    const list = await Speech.getAvailableVoicesAsync();
    assertEquals(list.length, 2);
    assertEquals(list[0].identifier, "v0");
    assertEquals(list[0].quality, Speech.VoiceQuality.Default);
    assertEquals(list[1].language, "fr-FR");

    // pause / resume reject with ERR_UNAVAILABLE natively.
    const pErr = await assertRejects(() => Speech.pause(), CodedError);
    assertEquals(pErr.code, "ERR_UNAVAILABLE");
    const rErr = await assertRejects(() => Speech.resume(), CodedError);
    assertEquals(rErr.code, "ERR_UNAVAILABLE");

    // Speak with voiceURI, boundary listener, onStart, onDone.
    const events: unknown[] = [];
    Speech.speak("hello world", {
      language: "en-US",
      rate: 1.2,
      pitch: 0.9,
      volume: 0.8,
      voice: "v1",
      onStart: () => void events.push("start"),
      onDone: () => void events.push("done"),
      onBoundary: (b: Speech.NativeBoundaryEvent) => void events.push(["boundary", b]),
    });
    await settle();
    assertEquals(await Speech.isSpeakingAsync(), true);
    const speakCalls = () => tts.calls.filter(([m]) => m === "speak");
    assertEquals((speakCalls()[0][1] as Any).voice, 1);
    tts.fire("onRangeStart", { start: 6, end: 11, spokenWord: "world" });
    speakGate?.();
    await settle();
    assertEquals(events, ["start", ["boundary", { charIndex: 6, charLength: 5 }], "done"]);
    assertEquals(tts.listening(), 0);

    // Non-matching voice falls back to clamped _voiceIndex; rejection with Error and with non-Error.
    const errs: string[] = [];
    nextReject = new Error("native boom");
    Speech.speak("err1", {
      voice: "missing",
      _voiceIndex: 99,
      onError: (e) => void errs.push(e.message),
    });
    await settle();
    nextReject = "string boom";
    Speech.speak("err2", {
      _voiceIndex: -5,
      onError: (e) => void errs.push(e.message),
    });
    await settle();
    assertEquals(errs, ["native boom", "string boom"]);
    assertEquals((speakCalls()[1][1] as Any).voice, 1);
    assertEquals((speakCalls()[2][1] as Any).voice, 0);

    // Queue 2 utterances, call stop(): both get onStopped, second never calls plugin.speak.
    const stopEvents: string[] = [];
    Speech.speak("first", {
      onDone: () => void stopEvents.push("done1"),
      onStopped: () => void stopEvents.push("stopped1"),
    });
    Speech.speak("second", {
      onStart: () => void stopEvents.push("start2"),
      onStopped: () => void stopEvents.push("stopped2"),
    });
    await settle();
    const speaksBeforeStop = speakCalls().length;
    await Speech.stop();
    speakGate?.();
    await settle();
    assertEquals(stopEvents, ["stopped1", "stopped2"]);
    assertEquals(speakCalls().length, speaksBeforeStop);
    assertEquals(await Speech.isSpeakingAsync(), false);
  });
});

Deno.test("expo-speech: Web Speech API voiceschanged, timeout, callbacks, pause/resume/stop", async () => {
  const clock = fakeTimers();
  try {
    let webVoiceList: Any[] = [];
    const actions: string[] = [];
    const spoken: Any[] = [];
    const fakeSynth = Object.assign(new Target(), {
      speaking: false,
      getVoices: () => webVoiceList,
      speak: (u: Any) => {
        spoken.push(u);
        fakeSynth.speaking = true;
      },
      cancel: () => {
        actions.push("cancel");
        fakeSynth.speaking = false;
      },
      pause: () => actions.push("pause"),
      resume: () => actions.push("resume"),
    });
    class FakeUtterance {
      text: string;
      rate = 1;
      pitch = 1;
      volume = 1;
      lang = "";
      voice: Any = null;
      onboundary: Any;
      onmark: Any;
      onpause: Any;
      onresume: Any;
      onstart: Any;
      onend: Any;
      onerror: Any;
      constructor(t = "") {
        this.text = t;
      }
    }

    await withGlobals({
      Capacitor: undefined,
      speechSynthesis: fakeSynth,
      SpeechSynthesisUtterance: FakeUtterance,
    }, async () => {
      // Empty voices -> resolves on timeout when voiceschanged never fires.
      const timedOut = Speech.getAvailableVoicesAsync();
      clock.tick(1000);
      assertEquals(await timedOut, []);

      // Empty voices -> resolves when voiceschanged fires.
      const waited = Speech.getAvailableVoicesAsync();
      webVoiceList = [
        { voiceURI: "web-0", name: "Web Zero", lang: "en-US", default: true, localService: true },
      ];
      fakeSynth.fire("voiceschanged");
      const gotVoices = await waited;
      assertEquals(gotVoices.length, 1);
      assertEquals(gotVoices[0].identifier, "web-0");
      clock.tick(1000); // drain the fallback timer cleanly

      // Immediate voices + all options and callbacks.
      const log: string[] = [];
      Speech.speak("hello", {
        rate: 1.5,
        pitch: 0.8,
        volume: 0.5,
        language: "en-US",
        voice: "web-0",
        onBoundary: () => void log.push("boundary"),
        onMark: () => void log.push("mark"),
        onPause: () => void log.push("pause"),
        onResume: () => void log.push("resume"),
        onStart: () => void log.push("start"),
        onDone: () => void log.push("done"),
        onStopped: () => void log.push("stopped"),
        onError: (e) => void log.push(`error:${e.message}`),
      });
      await settle();
      assertEquals(await Speech.isSpeakingAsync(), true);
      const u = spoken[0];
      assertEquals([u.rate, u.pitch, u.volume, u.lang, u.voice.voiceURI], [
        1.5,
        0.8,
        0.5,
        "en-US",
        "web-0",
      ]);
      u.onboundary();
      u.onmark();
      u.onpause();
      u.onresume();
      u.onstart();
      u.onend();
      u.onerror({ error: "canceled" });
      u.onerror({ error: "interrupted" });
      u.onerror({ error: "network" });
      u.onerror({});
      assertEquals(log, [
        "boundary",
        "mark",
        "pause",
        "resume",
        "start",
        "done",
        "stopped",
        "stopped",
        "error:network",
        "error:speech failed",
      ]);

      await Speech.pause();
      await Speech.resume();
      await Speech.stop();
      assertEquals(actions, ["pause", "resume", "cancel"]);
      assertEquals(await Speech.isSpeakingAsync(), false);

      // Missing voice match leaves message.voice untouched.
      Speech.speak("default voice", { voice: "unknown" });
      await settle();
      assertEquals(spoken[1].voice, null);
    });

    // speakWeb throwing (e.g. SpeechSynthesisUtterance missing) routes error to options.onError.
    await withGlobals({
      Capacitor: undefined,
      speechSynthesis: fakeSynth,
      SpeechSynthesisUtterance: undefined,
    }, async () => {
      let caught: Error | undefined;
      Speech.speak("boom", { onError: (e) => void (caught = e) });
      await settle();
      assert(caught instanceof Error);
    });
  } finally {
    clock.restore();
  }
});

// ---- 3. expo-device ------------------------------------------------------------------------

Deno.test("expo-device: constants, getDeviceTypeAsync across UAs and native shell, uptime/memory/stubs", async () => {
  // Static constants are accessible.
  assertEquals(Device.isDevice, true);
  assertEquals(Device.brand, null);
  assertEquals(Device.manufacturer, null);
  assertEquals(Device.modelId, null);
  assertEquals(Device.designName, null);
  assertEquals(Device.productName, null);
  assertEquals(Device.deviceYearClass, null);
  assertEquals(Device.totalMemory, null);
  assertEquals(Device.supportedCpuArchitectures, null);
  assertEquals(Device.osBuildId, null);
  assertEquals(Device.osInternalBuildId, null);
  assertEquals(Device.osBuildFingerprint, null);
  assertEquals(Device.platformApiLevel, null);
  assertEquals(Device.deviceName, null);
  assert(Device.deviceType !== undefined);
  assert(Device.modelName === null || typeof Device.modelName === "string");
  assert(Device.osName === null || typeof Device.osName === "string");
  assert(Device.osVersion === null || typeof Device.osVersion === "string");

  // Web UA detection branches in getDeviceTypeAsync.
  const uaCases: Array<[string | undefined, Device.DeviceType]> = [
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", Device.DeviceType.TABLET],
    ["Mozilla/5.0 (Linux; Android 13; Pixel Tablet)", Device.DeviceType.TABLET],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", Device.DeviceType.PHONE],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8 Mobile)", Device.DeviceType.PHONE],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", Device.DeviceType.DESKTOP],
    ["", Device.DeviceType.UNKNOWN],
    [undefined, Device.DeviceType.UNKNOWN],
  ];
  for (const [userAgent, expected] of uaCases) {
    await withGlobals({
      Capacitor: undefined,
      navigator: userAgent === undefined ? {} : { userAgent },
    }, async () => {
      assertEquals(await Device.getDeviceTypeAsync(), expected);
    });
  }

  // Native shell: tablet model vs phone model vs missing model.
  for (
    const [model, expected] of [
      ["iPad Pro", Device.DeviceType.TABLET],
      ["Galaxy Tablet", Device.DeviceType.TABLET],
      ["iPhone 15", Device.DeviceType.PHONE],
      [undefined, Device.DeviceType.PHONE],
    ] as const
  ) {
    const devPlugin = fakePlugin(["getInfo"], { getInfo: { model, platform: "ios" } });
    await inShell("ios", { Device: devPlugin.plugin }, async () => {
      assertEquals(await Device.getDeviceTypeAsync(), expected);
    });
  }

  // getUptimeAsync with and without performance.
  assert(typeof (await Device.getUptimeAsync()) === "number");
  await withGlobals({ performance: undefined }, async () => {
    assertEquals(await Device.getUptimeAsync(), 0);
    assertEquals(await Device.getMaxMemoryAsync(), Number.MAX_SAFE_INTEGER);
  });

  // getMaxMemoryAsync with performance.memory.jsHeapSizeLimit.
  await withGlobals(
    { performance: { memory: { jsHeapSizeLimit: 123_456 }, now: () => 42.6 } },
    async () => {
      assertEquals(await Device.getMaxMemoryAsync(), 123_456);
      assertEquals(await Device.getUptimeAsync(), 43);
    },
  );

  // Stubs.
  assertEquals(await Device.isRootedExperimentalAsync(), false);
  assertEquals(await Device.isSideLoadingEnabledAsync(), false);
  assertEquals(await Device.getPlatformFeaturesAsync(), []);
  assertEquals(await Device.hasPlatformFeatureAsync("android.hardware.camera"), false);
});

// ---- 4. expo-image-picker ------------------------------------------------------------------

Deno.test("expo-image-picker: single/multiple images & videos, measureVideo, base64, permissions & hooks", async () => {
  assertEquals(await ImagePicker.getPendingResultAsync(), null);
  assertEquals((await ImagePicker.getCameraPermissionsAsync()).granted, true);
  assertEquals((await ImagePicker.requestCameraPermissionsAsync()).granted, true);
  assertEquals(await ImagePicker.getMediaLibraryPermissionsAsync(true), {
    status: ImagePicker.PermissionStatus.GRANTED,
    expires: "never",
    granted: true,
    canAskAgain: true,
    accessPrivileges: "all",
  });
  assertEquals(
    (await ImagePicker.requestMediaLibraryPermissionsAsync(false)).accessPrivileges,
    "all",
  );

  // Single camera image: format "jpg" -> "image/jpeg", dataUrl fallback, base64 fetch, cancel.
  const camPhoto = fakePlugin(["getPhoto"], {
    getPhoto: { dataUrl: "data:image/jpeg;base64,AQID", format: "jpg" },
  });
  await inShell("ios", { Camera: camPhoto.plugin }, async () => {
    const res = await ImagePicker.launchCameraAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      base64: true,
    });
    assertEquals(res.canceled, false);
    if (!res.canceled) {
      assertEquals(res.assets[0].mimeType, "image/jpeg");
      assertEquals(res.assets[0].base64, "AQID");
      assertEquals(res.assets[0].fileSize, 3);
    }
  }, {
    fetch: () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  });

  // Single pick canceled.
  const camCancel = fakePlugin(["getPhoto"], {
    getPhoto: new Error("User cancelled photos app"),
  });
  await inShell("ios", { Camera: camCancel.plugin }, async () => {
    assertEquals(await ImagePicker.launchImageLibraryAsync({ mediaTypes: "livePhotos" }), {
      canceled: true,
      assets: null,
    });
  });

  // Multiple / video / all via FilePicker plugin: exercise mediaKinds + mediaToAsset + measureVideo.
  const filePicker = fakePlugin(["pickMedia", "pickVideos", "pickImages"], {
    pickMedia: {
      files: [
        { name: "clip.mp4", mimeType: "video/mp4", size: 100, path: "/v.mp4" },
        { name: "shot.png", mimeType: "image/png", path: "/p.png" },
      ],
    },
    pickVideos: {
      files: [{ mimeType: "video/mp4", path: "/v2.mp4", duration: 0 }],
    },
    pickImages: {
      files: [{
        name: "a.png",
        mimeType: "image/png",
        size: 5,
        path: "/a.png",
        width: 10,
        height: 20,
      }],
    },
  });

  // Fake <video> element for measureVideo: success, Infinity duration, error, timeout, no document.
  let videoBehavior: "ok" | "infinity" | "error" | "hang" = "ok";
  const fakeDoc = {
    createElement: (_tag: string) => {
      const el: Any = {
        videoWidth: 1920,
        videoHeight: 1080,
        duration: 12.345,
        preload: "",
        onloadedmetadata: null,
        onerror: null,
        removeAttribute: () => {},
        set src(_v: string) {
          queueMicrotask(() => {
            if (videoBehavior === "ok") el.onloadedmetadata?.();
            else if (videoBehavior === "infinity") {
              el.duration = Number.POSITIVE_INFINITY;
              el.onloadedmetadata?.();
            } else if (videoBehavior === "error") el.onerror?.();
          });
        },
      };
      return el;
    },
  };

  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      convertFileSrc: (p: string) => `capacitor://localhost${p}`,
      Plugins: { FilePicker: filePicker.plugin },
    },
    document: fakeDoc,
    fetch: () => Promise.resolve(new Response(new Uint8Array([9, 8]))),
  }, async () => {
    // MediaTypeOptions.All + multiple + selectionLimit + orderedSelection + base64.
    videoBehavior = "ok";
    const all = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.All,
      allowsMultipleSelection: true,
      selectionLimit: 5,
      orderedSelection: true,
      base64: true,
    });
    assertEquals(all.canceled, false);
    if (!all.canceled) {
      assertEquals(all.assets[0].type, "video");
      assertEquals(all.assets[0].width, 1920);
      assertEquals(all.assets[0].height, 1080);
      assertEquals(all.assets[0].duration, 12345);
      assertEquals(all.assets[1].type, "image");
      assertEquals(all.assets[1].base64, "CQg=");
      assertEquals(all.assets[1].fileSize, 2);
    }

    // Videos with Infinity duration -> duration 0.
    videoBehavior = "infinity";
    const vids = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Videos,
    });
    assertEquals(vids.canceled, false);
    if (!vids.canceled) {
      assertEquals(vids.assets[0].duration, 0);
      assertEquals(vids.assets[0].fileName, "video.mp4");
    }

    // Video error -> zeroed dimensions.
    videoBehavior = "error";
    const errVids = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["videos"] });
    assertEquals(errVids.canceled, false);
    if (!errVids.canceled) assertEquals(errVids.assets[0].width, 0);

    // Array ["images", "videos"] -> "all" + empty array [] -> "images".
    videoBehavior = "ok";
    await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
    });
    const imgs = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: [],
      allowsMultipleSelection: true,
    });
    assertEquals(imgs.canceled, false);
    if (!imgs.canceled) assertEquals([imgs.assets[0].width, imgs.assets[0].height], [10, 20]);

    // Timeout branch of measureVideo using fakeTimers.
    const clock = fakeTimers();
    try {
      videoBehavior = "hang";
      const pending = ImagePicker.launchImageLibraryAsync({ mediaTypes: "videos" });
      await settle();
      clock.tick(5000);
      const timed = await pending;
      assertEquals(timed.canceled, false);
      if (!timed.canceled) assertEquals(timed.assets[0].width, 0);
    } finally {
      clock.restore();
    }
  });

  // measureVideo without document + default mediaTypes (undefined) + pickMedia canceled + camera video.
  const camDefault = fakePlugin(["getPhoto"], {
    getPhoto: { format: "png" },
  });
  await inShell("ios", { Camera: camDefault.plugin }, async () => {
    const res = await ImagePicker.launchImageLibraryAsync();
    assertEquals(res.canceled, false);
    if (!res.canceled) assertEquals(res.assets[0].uri, "");
  });
  await withGlobals({
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      convertFileSrc: (p: string) => `capacitor://localhost${p}`,
      Plugins: { FilePicker: filePicker.plugin },
    },
    document: undefined,
  }, async () => {
    const vids = await ImagePicker.launchImageLibraryAsync({ mediaTypes: "videos" });
    assertEquals(vids.canceled, false);
    if (!vids.canceled) assertEquals([vids.assets[0].width, vids.assets[0].duration], [0, 0]);
  });
  const camRecord = fakePlugin(["recordVideo"], {
    recordVideo: new Error("User cancelled"),
  });
  await inShell("ios", { Camera: camRecord.plugin }, async () => {
    assertEquals(await ImagePicker.launchCameraAsync({ mediaTypes: "videos" }), {
      canceled: true,
      assets: null,
    });
  }, { document: undefined });

  // Permission hooks: useCameraPermissions and useMediaLibraryPermissions.
  let camHook: Any;
  let libHook: Any;
  const { root } = mount(() => {
    camHook = ImagePicker.useCameraPermissions();
    libHook = ImagePicker.useMediaLibraryPermissions({ writeOnly: true });
    return null;
  });
  try {
    await passiveSettled();
    await settle();
    flushSync();
    assertEquals(camHook[0]?.granted, true);
    assertEquals(libHook[0]?.accessPrivileges, "all");
    assertEquals((await camHook[1]()).granted, true);
    assertEquals((await libHook[1]()).accessPrivileges, "all");
  } finally {
    root.unmount();
    await passiveSettled();
  }
});

// ---- 5. expo-web-browser -------------------------------------------------------------------

Deno.test("expo-web-browser: dismiss, warmup stubs, busy/timeout/rethrow, storage failures", async () => {
  assertEquals(await WebBrowser.dismissBrowser(), {
    type: WebBrowser.WebBrowserResultType.DISMISS,
  });
  WebBrowser.dismissAuthSession();
  assertEquals(await WebBrowser.warmUpAsync("com.android.chrome"), {});
  assertEquals(await WebBrowser.mayInitWithUrlAsync("https://x.dev"), {});
  assertEquals(await WebBrowser.coolDownAsync(), {});
  assertEquals(await WebBrowser.getCustomTabsSupportingBrowsersAsync(), {
    browserPackages: [],
    servicePackages: [],
  });

  // openBrowserAsync + openAuthSessionAsync success & native https refusal.
  const browser = fakePlugin(["open"]);
  const authOk = fakePlugin(["start"], { start: { url: "myapp://cb?code=ok" } });
  await inShell("ios", { Browser: browser.plugin, DenextAuthSession: authOk.plugin }, async () => {
    assertEquals(await WebBrowser.openBrowserAsync("https://denext.dev/"), {
      type: WebBrowser.WebBrowserResultType.OPENED,
    });
    assertEquals(
      await WebBrowser.openAuthSessionAsync(
        `https://auth.test/a?code_challenge=${"A".repeat(43)}&code_challenge_method=S256`,
        "myapp://cb",
      ),
      { type: "success", url: "myapp://cb?code=ok" },
    );
    await assertRejects(
      () => WebBrowser.openAuthSessionAsync("https://auth.test/a", "https://app.test/cb"),
      TypeError,
      "custom scheme",
    );
  });

  // Error code mappings: cancelled -> CANCEL, busy -> LOCKED, timeout -> DISMISS, unknown -> rethrown.
  for (
    const [code, expected] of [
      ["cancelled", WebBrowser.WebBrowserResultType.CANCEL],
      ["busy", WebBrowser.WebBrowserResultType.LOCKED],
      ["timeout", WebBrowser.WebBrowserResultType.DISMISS],
    ] as const
  ) {
    const auth = fakePlugin(["start"], {
      start: Object.assign(new Error(code), { code }),
    });
    await inShell("ios", { DenextAuthSession: auth.plugin }, async () => {
      assertEquals(
        await WebBrowser.openAuthSessionAsync("https://auth.test/a", "myapp://cb", {
          preferEphemeralSession: true,
        }),
        { type: expected },
      );
    });
  }

  // Non-mapped error is rethrown.
  const unsupported = fakePlugin(["start"], {
    start: Object.assign(new Error("no sheet"), { code: "unsupported" }),
  });
  await inShell("ios", { DenextAuthSession: unsupported.plugin }, async () => {
    await assertRejects(
      () => WebBrowser.openAuthSessionAsync("https://auth.test/a", null),
      Error,
      "no sheet",
    );
  });

  // Blocked localStorage getter & throwing methods in rememberRedirect / maybeCompleteAuthSession.
  const throwingStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  await withGlobals({
    Capacitor: undefined,
    localStorage: throwingStorage,
    open: () => null,
  }, async () => {
    await assertRejects(() =>
      WebBrowser.openAuthSessionAsync("https://auth.test/a", "https://app.test/cb")
    );
  });

  // maybeCompleteAuthSession: wrong window name, URL mismatch, getItem throws, no opener.
  await withGlobals({ name: "other-window" }, () => {
    assertStringIncludes(WebBrowser.maybeCompleteAuthSession().message, "No auth session");
  });
  await withGlobals({
    name: AUTH_SESSION_WINDOW,
    localStorage: {
      getItem: () => "https://app.test/cb",
      setItem: () => {},
      removeItem: () => {},
    },
    location: { origin: "https://app.test", href: "https://app.test/wrong" },
  }, () => {
    assertStringIncludes(WebBrowser.maybeCompleteAuthSession().message, "do not match");
  });
  await withGlobals({
    name: AUTH_SESSION_WINDOW,
    localStorage: throwingStorage,
    location: { origin: "https://app.test", href: "https://app.test/cb?code=1" },
    opener: null,
  }, () => {
    assertStringIncludes(WebBrowser.maybeCompleteAuthSession().message, "redirect URL");
    assertStringIncludes(
      WebBrowser.maybeCompleteAuthSession({ skipRedirectCheck: true }).message,
      "no opener",
    );
  });

  // removeItem throwing after completeAuthSession succeeds still returns success.
  const posted: unknown[] = [];
  await withGlobals({
    name: AUTH_SESSION_WINDOW,
    localStorage: {
      getItem: () => "https://app.test/cb",
      setItem: () => {},
      removeItem: () => {
        throw new Error("quota");
      },
    },
    location: { origin: "https://app.test", href: "https://app.test/cb?code=9" },
    opener: { postMessage: (m: unknown) => posted.push(m) },
    close: () => {},
  }, () => {
    assertEquals(WebBrowser.maybeCompleteAuthSession(), { type: "success", message: "" });
    assertEquals(posted.length, 1);
  });

  // localStorage property getter itself throws (security error in sandboxed iframe).
  const g = globalThis as Any;
  const origDesc = Object.getOwnPropertyDescriptor(g, "localStorage");
  Object.defineProperty(g, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  try {
    await withGlobals({ name: AUTH_SESSION_WINDOW, location: undefined }, () => {
      assertEquals(WebBrowser.maybeCompleteAuthSession().type, "failed");
    });
  } finally {
    if (origDesc) Object.defineProperty(g, "localStorage", origDesc);
    else delete g.localStorage;
  }
});

// ---- 6. expo-navigation-bar ----------------------------------------------------------------

Deno.test("expo-navigation-bar: web no-ops, Android styles/visibility, listener, hook & component", async () => {
  // Outside Android (web / iOS): no-op and reads "hidden".
  await withGlobals({ Capacitor: undefined }, async () => {
    NavigationBar.setStyle("dark");
    await NavigationBar.setVisibilityAsync("visible");
    assertEquals(await NavigationBar.getVisibilityAsync(), "hidden");
  });

  // Android shell with SystemBars plugin.
  const bars = fakePlugin(["setStyle", "show", "hide"]);
  await inShell("android", { SystemBars: bars.plugin }, async () => {
    assertEquals(await NavigationBar.getVisibilityAsync(), "visible");

    // Styles without document (currentScheme -> "light").
    await withGlobals({ document: undefined }, () => {
      NavigationBar.setStyle("light"); // buttons light -> barTheme dark -> DARK
      NavigationBar.setStyle("dark"); // buttons dark -> barTheme light -> LIGHT
      NavigationBar.setStyle("auto"); // scheme light -> buttons dark -> LIGHT
      NavigationBar.setStyle("inverted"); // scheme light -> buttons light -> DARK
    });
    // Styles with dark document scheme.
    const darkDoc = {
      documentElement: { style: { colorScheme: "dark" } },
    };
    await withGlobals(
      { document: darkDoc, getComputedStyle: undefined, matchMedia: undefined },
      () => {
        NavigationBar.setStyle("auto"); // scheme dark -> buttons light -> DARK
        NavigationBar.setStyle("inverted"); // scheme dark -> buttons dark -> LIGHT
      },
    );
    await settle();
    assertEquals(
      bars.calls.filter(([m]) => m === "setStyle").map(([, a]) => (a as Any).style),
      ["DARK", "LIGHT", "LIGHT", "DARK", "DARK", "LIGHT"],
    );

    // Visibility changes + deduplication + listener.
    const events: NavigationBar.NavigationBarVisibilityEvent[] = [];
    const sub = NavigationBar.addVisibilityListener((e) => events.push(e));
    try {
      await NavigationBar.setVisibilityAsync("hidden");
      await NavigationBar.setVisibilityAsync("hidden"); // duplicate -> no second emit
      await NavigationBar.setVisibilityAsync("visible");
      assertEquals(events, [
        { visibility: "hidden", rawVisibility: 0 },
        { visibility: "visible", rawVisibility: 0 },
      ]);
      assertEquals(await NavigationBar.getVisibilityAsync(), "visible");
    } finally {
      sub.remove();
    }

    // useVisibility hook + NavigationBar component + static setHidden.
    let hookVis: NavigationBar.NavigationBarVisibility | null = null;
    let showComp = true;
    let compProps: NavigationBar.NavigationBarProps = { style: "dark", hidden: true };
    const { root, rerender } = mount(() => {
      hookVis = NavigationBar.useVisibility();
      return showComp ? h(NavigationBar.NavigationBar as Any, compProps) : null;
    });
    try {
      await passiveSettled();
      await settle();
      flushSync();
      assertEquals(hookVis, "hidden");
      NavigationBar.NavigationBar.setHidden(false);
      await settle();
      flushSync();
      assertEquals(hookVis, "visible");
      // Undefined props path in NavigationBarView.
      compProps = {};
      rerender();
      await passiveSettled();
      showComp = false;
      rerender();
      await passiveSettled();
    } finally {
      root.unmount();
      await passiveSettled();
    }
  });

  // Plugin rejections in setStyle / setHidden are swallowed.
  const failing = fakePlugin(["setStyle", "show", "hide"], {
    setStyle: new Error("style fail"),
    hide: new Error("hide fail"),
  });
  await inShell("android", { SystemBars: failing.plugin }, async () => {
    NavigationBar.NavigationBar.setStyle("light");
    NavigationBar.NavigationBar.setHidden(true);
    await settle();
  });
});

// ---- 7. expo-keep-awake --------------------------------------------------------------------

Deno.test("expo-keep-awake: availability, tagged holds, deprecated alias, addListener, useKeepAwake", async () => {
  assertEquals(KeepAwake.KeepAwakeEventState.RELEASE, "release");

  // Availability on web (with and without wakeLock) and in native shell.
  await withGlobals({ Capacitor: undefined, navigator: {} }, async () => {
    assertEquals(await KeepAwake.isAvailableAsync(), false);
  });
  await withGlobals({ Capacitor: undefined, navigator: { wakeLock: {} } }, async () => {
    assertEquals(await KeepAwake.isAvailableAsync(), true);
  });

  // Native KeepAwake plugin: multiple tags share native hold, duplicate activate is idempotent.
  const ka = fakePlugin(["keepAwake", "allowSleep"]);
  await inShell("ios", { KeepAwake: ka.plugin }, async () => {
    assertEquals(await KeepAwake.isAvailableAsync(), true);
    await KeepAwake.activateKeepAwakeAsync();
    await KeepAwake.activateKeepAwake(); // same default tag -> idempotent
    await KeepAwake.activateKeepAwake("video");
    assertEquals(ka.calls.filter(([m]) => m === "keepAwake").length, 1);

    await KeepAwake.deactivateKeepAwake("nonexistent");
    await KeepAwake.deactivateKeepAwake();
    assertEquals(ka.calls.filter(([m]) => m === "allowSleep").length, 0);
    await KeepAwake.deactivateKeepAwake("video");
    assertEquals(ka.calls.filter(([m]) => m === "allowSleep").length, 1);

    // addListener returns a removable no-op subscription.
    const sub1 = KeepAwake.addListener(() => {});
    const sub2 = KeepAwake.addListener("tag", () => {});
    sub1.remove();
    sub2.remove();

    // useKeepAwake with default generated id and with explicit tag.
    const { root } = mount(() => {
      KeepAwake.useKeepAwake();
      KeepAwake.useKeepAwake("explicit");
      return null;
    });
    try {
      await passiveSettled();
      assertEquals(ka.calls.filter(([m]) => m === "keepAwake").length, 2);
    } finally {
      root.unmount();
      await passiveSettled();
    }
    assertEquals(ka.calls.filter(([m]) => m === "allowSleep").length, 2);
  });
});

// ---- 8. expo-screen-capture ----------------------------------------------------------------

Deno.test("expo-screen-capture: keys, switcher blur, hooks, listeners and permissions", async () => {
  await withGlobals({ Capacitor: undefined }, async () => {
    assertEquals(await ScreenCapture.isAvailableAsync(), false);
  });

  const privacy = fakePlugin(["enable", "disable"]);
  await inShell("ios", { PrivacyScreen: privacy.plugin }, async () => {
    assertEquals(await ScreenCapture.isAvailableAsync(), true);

    // Keys prevent capture; releasing unknown key is a no-op; releasing last disables.
    await ScreenCapture.allowScreenCaptureAsync("unknown");
    assertEquals(privacy.calls.length, 0);
    await ScreenCapture.preventScreenCaptureAsync();
    await ScreenCapture.preventScreenCaptureAsync("pay");
    assertEquals(privacy.calls.at(-1), [
      "enable",
      { android: { dimBackground: false, preventScreenshots: true }, ios: { blurEffect: "dark" } },
    ]);
    await ScreenCapture.allowScreenCaptureAsync();
    assertEquals(privacy.calls.at(-1)?.[0], "enable"); // "pay" still active
    await ScreenCapture.allowScreenCaptureAsync("pay");
    assertEquals(privacy.calls.at(-1)?.[0], "disable");

    // App switcher blur intensities: <=0 -> "none", <0.5 -> "light", >=0.5 -> "dark".
    await ScreenCapture.enableAppSwitcherProtectionAsync(0);
    assertEquals((privacy.calls.at(-1)?.[1] as Any).ios.blurEffect, "none");
    await ScreenCapture.enableAppSwitcherProtectionAsync(0.25);
    assertEquals((privacy.calls.at(-1)?.[1] as Any).ios.blurEffect, "light");
    await ScreenCapture.enableAppSwitcherProtectionAsync();
    assertEquals((privacy.calls.at(-1)?.[1] as Any).ios.blurEffect, "dark");
    await ScreenCapture.disableAppSwitcherProtectionAsync();
    assertEquals(privacy.calls.at(-1)?.[0], "disable");

    // Listeners & permissions.
    const sub = ScreenCapture.addScreenshotListener(() => {});
    ScreenCapture.removeScreenshotListener(sub);
    assertEquals((await ScreenCapture.getPermissionsAsync()).granted, true);
    assertEquals((await ScreenCapture.requestPermissionsAsync()).granted, true);

    // Hooks: usePreventScreenCapture, useScreenshotListener, usePermissions.
    let permHook: Any;
    const { root } = mount(() => {
      ScreenCapture.usePreventScreenCapture();
      ScreenCapture.useScreenshotListener(() => {});
      permHook = ScreenCapture.usePermissions();
      return null;
    });
    try {
      await passiveSettled();
      await settle();
      flushSync();
      assertEquals(permHook[0]?.granted, true);
      assertEquals((await permHook[1]()).granted, true);
    } finally {
      root.unmount();
      await passiveSettled();
      await settle();
    }
    assertEquals(privacy.calls.at(-1)?.[0], "disable");
  });
});

// ---- 9. expo-asset -------------------------------------------------------------------------

Deno.test("expo-asset: URI parsing edge cases, fromModule, loadAsync and useAssets hook", async () => {
  assertEquals(ANDROID_EMBEDDED_URL_BASE_RESOURCE, "file:///android_res/");

  // URI edge cases: percent-encoding, query/hash, no extension, leading dot, empty.
  const encoded = Asset.fromURI("/assets/my%20logo.png?v=2#top");
  assertEquals([encoded.name, encoded.type], ["my logo", "png"]);
  const noExt = Asset.fromURI("/files/README");
  assertEquals([noExt.name, noExt.type], ["README", ""]);
  const dotFile = Asset.fromURI("/.env");
  assertEquals([dotFile.name, dotFile.type], [".env", ""]);
  const empty = Asset.fromURI("");
  assertEquals([empty.name, empty.type], ["", ""]);

  // fromModule object without width/height and with width/height, plus numeric rejection.
  const objMin = Asset.fromModule({ uri: "/a.jpg" });
  assertEquals([objMin.width, objMin.height], [null, null]);
  const objSized = Asset.fromModule({ uri: "/b.jpg", width: 100, height: 50 });
  assertEquals([objSized.width, objSized.height], [100, 50]);
  assertThrows(() => Asset.fromModule(42), TypeError, "Metro");

  // loadAsync single and array.
  const single = await Asset.loadAsync("/one.svg");
  assertEquals(single.length, 1);
  assertEquals(single[0].downloaded, true);
  assertEquals(single[0].localUri, "/one.svg");

  // useAssets hook: success path.
  let result: [Asset[] | undefined, Error | undefined] = [undefined, undefined];
  function OkAssets(): null {
    result = useAssets(["/a.png", { uri: "/b.png", width: 8, height: 8 }]);
    return null;
  }
  const { root } = mount(() => h(OkAssets as Any, null));
  try {
    await passiveSettled();
    await settle();
    flushSync();
    assertEquals(result[1], undefined);
    assertEquals(result[0]?.length, 2);
    assertEquals(result[0]?.[1].width, 8);
  } finally {
    root.unmount();
    await passiveSettled();
  }

  // useAssets hook: rejection path.
  const origLoad = Asset.loadAsync;
  Asset.loadAsync = () => Promise.reject(new Error("asset fail"));
  try {
    let errResult: [Asset[] | undefined, Error | undefined] = [undefined, undefined];
    const FailAssets = (): null => {
      errResult = useAssets("/fail.png");
      return null;
    };
    const mounted = mount(() => h(FailAssets as Any, null));
    try {
      await passiveSettled();
      await settle();
      flushSync();
      assertEquals(errResult[0], undefined);
      assertEquals(errResult[1]?.message, "asset fail");
    } finally {
      mounted.root.unmount();
      await passiveSettled();
    }
  } finally {
    Asset.loadAsync = origLoad;
  }
});

// ---- 10. expo-constants --------------------------------------------------------------------

Deno.test("expo-constants: enums, getters, debugMode, pageRoot, easConfig, platform, UA", async () => {
  assertEquals(AppOwnership.Expo, "expo");
  assertEquals(ExecutionEnvironment.Standalone, "standalone");
  assertEquals(UserInterfaceIdiom.Handset, "handset");
  assertEquals(Constants.appOwnership, null);
  assertEquals(Constants.deviceYearClass, null);
  assertEquals(Constants.executionEnvironment, ExecutionEnvironment.Standalone);
  assertEquals(Constants.expoRuntimeVersion, null);
  assertEquals(Constants.expoVersion, null);
  assertEquals(Constants.isHeadless, false);
  assertEquals(Constants.manifest, null);
  assertEquals(Constants.manifest2, null);
  assertEquals(Constants.expoGoConfig, null);
  assertEquals(Constants.statusBarHeight, 0);
  assertEquals(Constants.systemFonts, []);

  // Stable sessionId UUID.
  const sid = Constants.sessionId;
  assertMatch(sid, /^[0-9a-f-]{36}$/);
  assertEquals(Constants.sessionId, sid);

  // Web with __DEV__, location, navigator, __DENEXT_EXPO_CONFIG__ (with scheme & eas).
  await withGlobals({
    Capacitor: undefined,
    __DEV__: true,
    location: { origin: "https://example.test" },
    navigator: { userAgent: "TestUA/1.0" },
    __DENEXT_EXPO_CONFIG__: {
      name: "demo",
      scheme: "demoapp",
      extra: { eas: { projectId: "proj-1" } },
    },
  }, async () => {
    assertEquals(Constants.debugMode, true);
    assertEquals(Constants.experienceUrl, "https://example.test/");
    assertEquals(Constants.linkingUri, "https://example.test/");
    assertEquals(Constants.expoConfig?.name, "demo");
    assertEquals(Constants.easConfig, { projectId: "proj-1" });
    assertEquals(Constants.platform, { scheme: "demoapp", web: { ua: "TestUA/1.0" } });
    assertEquals(await Constants.getWebViewUserAgentAsync(), "TestUA/1.0");
  });

  // SSR / missing globals.
  await withGlobals({
    Capacitor: undefined,
    __DEV__: false,
    location: undefined,
    navigator: undefined,
    __DENEXT_EXPO_CONFIG__: undefined,
  }, async () => {
    assertEquals(Constants.debugMode, false);
    assertEquals(Constants.experienceUrl, "");
    assertEquals(Constants.linkingUri, "");
    assertEquals(Constants.expoConfig, null);
    assertEquals(Constants.easConfig, null);
    assertEquals(Constants.platform, { web: { ua: null } });
    assertEquals(await Constants.getWebViewUserAgentAsync(), null);
  });

  // Native iOS shell platform facts.
  await inShell("ios", {}, () => {
    assertEquals(Constants.platform, { ios: {} });
  }, { __DENEXT_EXPO_CONFIG__: undefined });
});

// ---- 11. expo-video-thumbnails -------------------------------------------------------------

Deno.test("expo-video-thumbnails: SSR error, headers fetch failure, seek/error/canvas/CORS branches", async () => {
  // No DOM -> ERR_UNAVAILABLE.
  await withGlobals({ document: undefined }, async () => {
    const err = await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("https://x/v.mp4"),
      CodedError,
    );
    assertEquals(err.code, "ERR_UNAVAILABLE");
  });

  // Fetch with headers failing HTTP status.
  await withGlobals({
    document: { createElement: () => ({}) },
    fetch: () => Promise.resolve(new Response("no", { status: 403 })),
  }, async () => {
    const err = await assertRejects(
      () =>
        VideoThumbnails.getThumbnailAsync("https://x/v.mp4", {
          headers: { Authorization: "Bearer x" },
        }),
      CodedError,
      "HTTP 403",
    );
    assertEquals(err.code, "ERR_VIDEO_THUMBNAILS");
  });

  // Helper to build a fake document with controllable video + canvas.
  const makeDoc = (opts: {
    loadError?: { message?: string } | null;
    width?: number;
    height?: number;
    duration?: number;
    initialTime?: number;
    noCtx?: boolean;
    toBlobMode?: "ok" | "null" | "security";
  }) => {
    let seekCount = 0;
    const doc = {
      createElement: (tag: string) => {
        if (tag === "video") {
          const target = new Target();
          let currentTime = opts.initialTime ?? 0;
          const v: Any = Object.assign(target, {
            crossOrigin: "",
            muted: false,
            preload: "",
            videoWidth: opts.width ?? 640,
            videoHeight: opts.height ?? 360,
            duration: opts.duration ?? 10,
            error: opts.loadError ?? null,
            setAttribute: () => {},
            removeAttribute: () => {},
            load: () => {},
          });
          Object.defineProperties(v, {
            currentTime: {
              configurable: true,
              get() {
                return currentTime;
              },
              set(t: number) {
                currentTime = t;
                seekCount++;
                queueMicrotask(() => target.fire("seeked"));
              },
            },
            src: {
              configurable: true,
              set(_s: string) {
                queueMicrotask(() => {
                  if (opts.loadError !== undefined) target.fire("error");
                  else target.fire("loadeddata");
                });
              },
            },
          });
          return v;
        }
        return {
          width: 0,
          height: 0,
          getContext: () => opts.noCtx ? null : { drawImage: () => {} },
          toBlob: (cb: (b: Blob | null) => void) => {
            if (opts.toBlobMode === "security") throw new Error("SecurityError: tainted");
            if (opts.toBlobMode === "null") cb(null);
            else cb(new Blob([new Uint8Array([1, 2])], { type: "image/jpeg" }));
          },
        };
      },
    };
    return { doc, seeks: () => seekCount };
  };

  // Load error with message & without message.
  await withGlobals(
    { document: makeDoc({ loadError: { message: "bad codec" } }).doc },
    async () => {
      await assertRejects(
        () => VideoThumbnails.getThumbnailAsync("blob:v"),
        CodedError,
        "bad codec",
      );
    },
  );
  await withGlobals({ document: makeDoc({ loadError: {} }).doc }, async () => {
    await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("blob:v"),
      CodedError,
      "(error)",
    );
  });

  // Zero dimensions -> no picture to draw.
  await withGlobals({ document: makeDoc({ width: 0, height: 0 }).doc }, async () => {
    await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("blob:v"),
      CodedError,
      "no picture",
    );
  });

  // No 2D context.
  await withGlobals({ document: makeDoc({ noCtx: true }).doc }, async () => {
    await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("blob:v"),
      CodedError,
      "no 2D canvas",
    );
  });

  // toBlob returns null.
  await withGlobals({ document: makeDoc({ toBlobMode: "null" }).doc }, async () => {
    await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("blob:v"),
      CodedError,
      "could not be encoded",
    );
  });

  // toBlob throws SecurityError -> wrapped with CORS message.
  await withGlobals({ document: makeDoc({ toBlobMode: "security" }).doc }, async () => {
    await assertRejects(
      () => VideoThumbnails.getThumbnailAsync("blob:v"),
      CodedError,
      "CORS",
    );
  });

  // Infinite duration + headers fetch success + seek + URL cleanup.
  const revoked: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  let blobN = 0;
  const { doc, seeks } = makeDoc({ duration: Number.POSITIVE_INFINITY, initialTime: 0 });
  await withGlobals({
    document: doc,
    fetch: () => Promise.resolve(new Response(new Uint8Array([0xff, 0xd8]), { status: 200 })),
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:mock-${++blobN}`,
      revokeObjectURL: (u: string) => void revoked.push(u),
    }),
  }, async () => {
    try {
      const thumb = await VideoThumbnails.getThumbnailAsync("https://x/v.mp4", {
        time: 2500,
        quality: 0.7,
        headers: { "x-token": "1" },
      });
      assertEquals(thumb, { uri: "blob:mock-2", width: 640, height: 360 });
      assertEquals(seeks(), 1);
      assertEquals(revoked, ["blob:mock-1"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

// ---- 12. expo-sharing ----------------------------------------------------------------------

Deno.test("expo-sharing: availability, web links, file sharing, AbortError, errors & incoming stubs", async () => {
  // Availability: native plugin, web share, unavailable.
  const sharePlugin = fakePlugin(["share"]);
  await inShell("ios", { Share: sharePlugin.plugin }, async () => {
    assertEquals(await Sharing.isAvailableAsync(), true);
    await Sharing.shareAsync("https://example.test/doc", { dialogTitle: "Share doc" });
    await Sharing.shareAsync("https://example.test/plain");
  });
  assertEquals(sharePlugin.calls.length, 2);

  await withGlobals({ Capacitor: undefined, navigator: {} }, async () => {
    assertEquals(await Sharing.isAvailableAsync(), false);
  });

  // File sharing via Web Share API: unsupported, canShare false, success, AbortError, other error.
  const fakeFetch = () => Promise.resolve(new Response(new Uint8Array([65, 66])));

  await withGlobals({ Capacitor: undefined, navigator: {}, fetch: fakeFetch }, async () => {
    await assertRejects(
      () => Sharing.shareAsync("blob:https://x/report.pdf"),
      Error,
      "cannot share files",
    );
  });

  await withGlobals({
    Capacitor: undefined,
    fetch: fakeFetch,
    navigator: { share: () => Promise.resolve(), canShare: () => false },
  }, async () => {
    await assertRejects(
      () => Sharing.shareAsync("blob:https://x/report.pdf"),
      Error,
      "cannot share files",
    );
  });

  const sharedCalls: Any[] = [];
  await withGlobals({
    Capacitor: undefined,
    fetch: fakeFetch,
    navigator: {
      canShare: () => true,
      share: (data: Any) => {
        sharedCalls.push(data);
        return Promise.resolve();
      },
    },
  }, async () => {
    assertEquals(await Sharing.isAvailableAsync(), true);
    await Sharing.shareAsync("blob:https://x/my%20file.txt", {
      mimeType: "text/plain",
      dialogTitle: "Send",
    });
    await Sharing.shareAsync("blob:///");
    assertEquals(sharedCalls.length, 2);
    assertEquals(sharedCalls[0].title, "Send");
    assertEquals(sharedCalls[0].files[0].name, "my file.txt");
    assertEquals(sharedCalls[1].title, undefined);
  });

  // AbortError resolves silently; other errors rethrow.
  await withGlobals({
    Capacitor: undefined,
    fetch: fakeFetch,
    navigator: {
      share: () => Promise.reject(Object.assign(new Error("cancelled"), { name: "AbortError" })),
    },
  }, async () => {
    await Sharing.shareAsync("blob:https://x/a.bin");
  });
  await withGlobals({
    Capacitor: undefined,
    fetch: fakeFetch,
    navigator: { share: () => Promise.reject(new Error("io fail")) },
  }, async () => {
    await assertRejects(() => Sharing.shareAsync("blob:https://x/a.bin"), Error, "io fail");
  });

  // Incoming share stubs.
  assertEquals(Sharing.getSharedPayloads(), []);
  assertEquals(await Sharing.getResolvedSharedPayloadsAsync(), []);
  Sharing.clearSharedPayloads();
  const incoming = Sharing.useIncomingShare();
  assertEquals(incoming.sharedPayloads, []);
  assertEquals(incoming.resolvedSharedPayloads, []);
  assertEquals(incoming.isResolving, false);
  assertEquals(incoming.error, null);
  incoming.clearSharedPayloads();
  incoming.refreshSharePayloads();
});

// ---- 13. expo-network ----------------------------------------------------------------------

Deno.test("expo-network: state mapping, stubs, listener and useNetworkState hook", async () => {
  assertEquals(await Network.getIpAddressAsync(), "0.0.0.0");
  assertEquals(await Network.isAirplaneModeEnabledAsync(), false);

  const net = fakePlugin(["getStatus"], {
    getStatus: { connected: true, connectionType: "weird-type" },
  });
  await inShell("ios", { Network: net.plugin }, async () => {
    // Unknown connection type falls back to UNKNOWN.
    assertEquals(await Network.getNetworkStateAsync(), {
      type: Network.NetworkStateType.UNKNOWN,
      isConnected: true,
      isInternetReachable: true,
    });

    // Listener receives initial + change events.
    const seen: Network.NetworkState[] = [];
    const sub = Network.addNetworkStateListener((s) => seen.push(s));
    try {
      await settle();
      net.fire("networkStatusChange", { connected: true, connectionType: "wifi" });
      net.fire("networkStatusChange", { connected: false, connectionType: "none" });
      assertEquals(seen.at(-2), {
        type: Network.NetworkStateType.WIFI,
        isConnected: true,
        isInternetReachable: true,
      });
      assertEquals(seen.at(-1), {
        type: Network.NetworkStateType.NONE,
        isConnected: false,
        isInternetReachable: false,
      });
    } finally {
      sub.remove();
    }

    // Hook useNetworkState.
    let hookState: Network.NetworkState | undefined;
    const { root } = mount(() => {
      hookState = Network.useNetworkState();
      return null;
    });
    try {
      await passiveSettled();
      await settle();
      net.fire("networkStatusChange", { connected: true, connectionType: "cellular" });
      flushSync();
      assertEquals(hookState, {
        type: Network.NetworkStateType.CELLULAR,
        isConnected: true,
        isInternetReachable: true,
      });
    } finally {
      root.unmount();
      await passiveSettled();
    }
    assertEquals(net.listening(), 0);
  });
});

// ---- 14. expo-glass-effect -----------------------------------------------------------------

Deno.test("expo-glass-effect: availability, GlassView styles/tints/none, GlassContainer", () => {
  assertEquals(isGlassEffectAPIAvailable(), false);
  assertEquals(isLiquidGlassAvailable(), false);

  // Default ("regular", light).
  const def = GlassView({ children: "a" });
  assert((def.props as Any).style.backdropFilter.startsWith("blur("));

  // Clear + dark + tintColor.
  const darkClear = GlassView({
    glassEffectStyle: { style: "clear", animate: true, animationDuration: 150 },
    colorScheme: "dark",
    tintColor: "rgba(10,20,30,0.4)",
    isInteractive: true,
    style: { borderRadius: 12 },
    children: "b",
  });
  assertEquals((darkClear.props as Any).style.backgroundColor, "rgba(10,20,30,0.4)");
  assertEquals((darkClear.props as Any).style.borderRadius, 12);

  // "none" draws no glass blur.
  const none = GlassView({ glassEffectStyle: "none", style: { padding: 4 } });
  assertEquals((none.props as Any).style.backdropFilter, undefined);
  assertEquals((none.props as Any).style.padding, 4);

  // GlassContainer renders a plain view with style and children.
  const container = GlassContainer({ spacing: 8, style: { gap: 8 }, children: "c" });
  assertEquals((container.props as Any).style.gap, 8);
  assertEquals((container.props as Any).children, "c");
});

// ---- 15. expo-clipboard --------------------------------------------------------------------

Deno.test("expo-clipboard: read/write/URL/error fallbacks, hasImageAsync, listeners", async () => {
  assertEquals(Clipboard.ContentType.PLAIN_TEXT, "plain-text");
  assertEquals(Clipboard.StringFormat.HTML, "html");
  assertEquals(Clipboard.isPasteButtonAvailable, false);
  assertEquals(await Clipboard.hasImageAsync(), false);

  // Working clipboard via native plugin.
  let stored = "";
  const clip = {
    read: () => Promise.resolve({ value: stored, type: "text/plain" }),
    write: ({ string }: { string: string }) => {
      stored = string;
      return Promise.resolve();
    },
  };
  await inShell("ios", { Clipboard: clip }, async () => {
    assertEquals(await Clipboard.hasStringAsync(), false);
    assertEquals(await Clipboard.setStringAsync("hello"), true);
    assertEquals(await Clipboard.getStringAsync(), "hello");
    assertEquals(await Clipboard.hasStringAsync(), true);
    assertEquals(await Clipboard.getUrlAsync(), null);
    assertEquals(await Clipboard.hasUrlAsync(), false);

    await Clipboard.setUrlAsync("  https://denext.dev/docs  ");
    assertEquals(await Clipboard.getUrlAsync(), "https://denext.dev/docs");
    assertEquals(await Clipboard.hasUrlAsync(), true);
  });

  // Failing clipboard: getStringAsync -> "", setStringAsync -> false.
  const brokenClip = {
    read: () => Promise.reject(new Error("refused")),
    write: () => Promise.reject(new Error("refused")),
  };
  await inShell("ios", { Clipboard: brokenClip }, async () => {
    assertEquals(await Clipboard.getStringAsync(), "");
    assertEquals(await Clipboard.setStringAsync("x"), false);
  });

  const sub = Clipboard.addClipboardListener(() => {});
  Clipboard.removeClipboardListener(sub);
});

// ---- 16. expo-blur -------------------------------------------------------------------------

Deno.test("expo-blur: BlurView defaults & options, BlurTargetView", () => {
  const def = BlurView({});
  assert((def.props as Any).style.backdropFilter.startsWith("blur("));

  const custom = BlurView({
    tint: "dark",
    intensity: 80,
    blurReductionFactor: 4,
    experimentalBlurMethod: "dimezisBlurView",
    blurMethod: "none",
    blurTarget: null,
    style: { padding: 10 },
    children: "hi",
  });
  assertEquals((custom.props as Any).style.padding, 10);
  assertEquals((custom.props as Any).children, "hi");

  const target = BlurTargetView({ style: { flex: 1 }, children: "body" });
  assertEquals((target.props as Any).style.flex, 1);
  assertEquals((target.props as Any).children, "body");
});
