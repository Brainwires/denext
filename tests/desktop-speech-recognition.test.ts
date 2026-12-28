// Tests for native OS Speech Recognition capability in Denext 4.31.0:
// 1. Config validation (`desktop.capabilities.speechRecognition`)
// 2. macOS Info.plist (`NSSpeechRecognitionUsageDescription` + `NSMicrophoneUsageDescription`) and
//    Hardened Runtime entitlement (`com.apple.security.device.audio-input`)
// 3. Bridge capability (`speechRecognitionCapability`) + client API round-trip and teardown

import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import {
  desktopSpeechRecognition,
  mediaCaptureEntitlements,
  withMediaUsageDescriptions,
} from "../src/build/desktop-media-capture.ts";
import { resetDesktopBridgeForTesting } from "@denext/desktop/bridge-client";
import { speechRecognitionCapability } from "../packages/desktop/caps/speech-recognition.ts";
import {
  onSpeechRecognitionEvent,
  speechRecognitionCapabilities,
  type SpeechRecognitionEvent,
  speechRecognitionLocales,
  startSpeechRecognition,
  stopSpeechRecognition,
} from "@denext/desktop/window";
import type { DenextConfig } from "../src/server/config.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import { createFakeDesktopRuntime, type FakeMethod } from "./helpers/desktop-fake-runtime.ts";

const validate = (config: unknown) => validateDenextConfig(config as DenextConfig);

const BASE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Qutty</string>
</dict>
</plist>
`;

Deno.test("config + macOS plist/entitlements: desktop.capabilities.speechRecognition", () => {
  validate({ desktop: { capabilities: { speechRecognition: true } } });
  validate({
    desktop: {
      capabilities: {
        speechRecognition: {
          usageDescription: "Qutty transcribes your voice.",
          microphoneUsageDescription: "Qutty listens for dictation.",
        },
      },
    },
  });

  assertThrows(
    () => validate({ desktop: { capabilities: { speechRecognition: "yes" } } }),
    Error,
    "desktop.capabilities.speechRecognition",
  );
  assertThrows(
    () => validate({ desktop: { capabilities: { speechRecognition: { unknown: "x" } } } }),
    Error,
    "desktop.capabilities.speechRecognition.unknown",
  );
  assertThrows(
    () => validate({ desktop: { capabilities: { speechRecognition: { usageDescription: "" } } } }),
    Error,
    "desktop.capabilities.speechRecognition.usageDescription",
  );

  // Entitlements include audio-input even when `microphone` capability is not enabled.
  const cfg = { desktop: { capabilities: { speechRecognition: true } } };
  assertEquals(desktopSpeechRecognition(cfg), {});
  assertEquals(mediaCaptureEntitlements(cfg), {
    "com.apple.security.device.audio-input": true,
  });

  // Info.plist gets both default usage descriptions.
  const plist = withMediaUsageDescriptions(BASE_PLIST, cfg);
  assertStringIncludes(plist, "<key>NSSpeechRecognitionUsageDescription</key>");
  assertStringIncludes(plist, "<string>Qutty uses speech recognition.</string>");
  assertStringIncludes(plist, "<key>NSMicrophoneUsageDescription</key>");
  assertStringIncludes(plist, "<string>Qutty uses your microphone.</string>");

  // Custom descriptions override defaults.
  const custom = withMediaUsageDescriptions(BASE_PLIST, {
    desktop: {
      capabilities: {
        speechRecognition: {
          usageDescription: "Custom STT text.",
          microphoneUsageDescription: "Custom mic text.",
        },
      },
    },
  });
  assertStringIncludes(custom, "<string>Custom STT text.</string>");
  assertStringIncludes(custom, "<string>Custom mic text.</string>");
});

Deno.test("speechRecognition capability: start, events, locales, stop, and validation", async () => {
  const listenerRef: { fn: ((ev: Record<string, unknown>) => void) | null } = { fn: null };
  const calls: Array<[string, unknown?]> = [];
  const cap = speechRecognitionCapability({
    api: {
      windowCapabilities: () => ({ speechRecognition: true }),
      speechRecognition: {
        start: (opts) => {
          calls.push(["start", opts]);
        },
        stop: () => {
          calls.push(["stop"]);
        },
        locales: () => Promise.resolve(["en-US", "fr-FR"]),
        onEvent: (fn) => {
          listenerRef.fn = fn;
          return () => {
            listenerRef.fn = null;
          };
        },
      },
    },
  });

  const methods: Record<string, FakeMethod> = {};
  const emitRef: { emit?: (ev: string, data: unknown) => void } = {};
  for (const [name, def] of Object.entries(cap.methods)) {
    methods[name] = (args) =>
      def.handler(args, {
        windowId: "main",
        emit: (ev: string, data: unknown) => emitRef.emit?.(ev, data),
      } as never);
  }
  const rt = createFakeDesktopRuntime({ speechRecognition: methods });
  const restore = rt.install();
  emitRef.emit = (ev, data) => rt.emit("speechRecognition", ev, data);

  try {
    assertEquals(await speechRecognitionCapabilities(), { supported: true });
    assertEquals(await speechRecognitionLocales(), ["en-US", "fr-FR"]);

    const received: SpeechRecognitionEvent[] = [];
    const off = onSpeechRecognitionEvent((ev) => received.push(ev));

    await startSpeechRecognition({ locale: "en-US", onDevice: true, interimResults: true });
    assertEquals(calls[0], ["start", { locale: "en-US", onDevice: true, interimResults: true }]);

    listenerRef.fn?.({ type: "partial", text: "hello", isFinal: false });
    listenerRef.fn?.({ type: "final", text: "hello world", isFinal: true, confidence: 0.96 });
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(received.length, 2);
    assertEquals(received[1].text, "hello world");

    await stopSpeechRecognition();
    assertEquals(calls.some(([m]) => m === "stop"), true);
    off();

    // Validation rejects invalid locale.
    await assertRejects(
      () => startSpeechRecognition({ locale: "" }),
      Error,
      "locale",
    );
  } finally {
    restore();
    resetDesktopBridgeForTesting();
  }
});

Deno.test("speechRecognition client & capability: off-desktop, errors, validation, and lifecycle", async () => {
  // Off desktop: capabilities returns false, locales returns [].
  resetDesktopBridgeForTesting();
  assertEquals(await speechRecognitionCapabilities(), { supported: false });
  assertEquals(await speechRecognitionLocales(), []);

  // Bridge RPC failure on capabilities falls back to { supported: false }.
  const failingRt = createFakeDesktopRuntime({
    speechRecognition: {
      capabilities: () => Promise.reject(new Error("boom")),
      start: () => null,
    },
  });
  const restoreFailing = failingRt.install();
  try {
    assertEquals(await speechRecognitionCapabilities(), { supported: false });
    await startSpeechRecognition();
  } finally {
    restoreFailing();
    resetDesktopBridgeForTesting();
  }

  // Runtime without speechRecognition API: unsupported on start, empty locales, supported: false.
  const noStt = speechRecognitionCapability({ api: {} });
  const ctx = { windowId: "win-1", emit: () => {} } as never;
  assertEquals(noStt.methods.capabilities.handler({}, ctx), { supported: false });
  assertEquals(await noStt.methods.locales.handler({}, ctx), []);
  assertThrows(() => noStt.methods.start.handler({}, ctx), Error, "not available");

  // Option validation, error mapping, and teardown hooks (onPageLoad, onWindowClosed, onAppQuit).
  let stops = 0;
  let throwOnStart: unknown = null;
  let throwOnLocales: unknown = null;
  let throwOnStop = false;
  let throwOnOff = false;
  const cap = speechRecognitionCapability({
    api: {
      speechRecognition: {
        start: () => {
          if (throwOnStart) throw throwOnStart;
        },
        stop: () => {
          stops++;
          if (throwOnStop) throw new Error("stop boom");
        },
        locales: () => {
          if (throwOnLocales) return Promise.reject(throwOnLocales);
          return Promise.resolve(["en-US"]);
        },
        onEvent: () => () => {
          if (throwOnOff) throw new Error("off boom");
        },
      },
    },
  });

  // No windowCapabilities -> defaults to supported: true when speechRecognition exists.
  assertEquals(cap.methods.capabilities.handler({}, ctx), { supported: true });
  // Undefined / null options and boolean options.
  assertEquals(cap.methods.start.handler(undefined, ctx), null);
  assertEquals(cap.methods.start.handler(null, { emit: () => {} } as never), null);
  assertEquals(cap.methods.start.handler({ continuous: true }, ctx), null);
  assertThrows(() => cap.methods.start.handler([], ctx), Error, "must be an object");
  assertThrows(
    () => cap.methods.start.handler({ onDevice: "yes" }, ctx),
    Error,
    "onDevice must be a boolean",
  );

  // Lifecycle hooks: non-matching window does nothing, matching window stops.
  const before = stops;
  cap.onPageLoad?.("other");
  assertEquals(stops, before);
  cap.onPageLoad?.("win-1");
  assertEquals(stops, before + 1);

  cap.methods.start.handler({}, ctx);
  cap.onWindowClosed?.({ id: "other" } as never);
  assertEquals(stops, before + 1);
  cap.onWindowClosed?.({ id: "win-1" } as never);
  assertEquals(stops, before + 2);

  // Throwing offEvent and stop during onAppQuit are swallowed.
  cap.methods.start.handler({}, ctx);
  throwOnOff = true;
  throwOnStop = true;
  cap.onAppQuit?.();
  throwOnOff = false;
  throwOnStop = false;

  // Error mapping: unsupported, generic Error, non-Error string.
  throwOnStart = new Error("Speech recognition is not supported on Linux");
  assertThrows(() => cap.methods.start.handler({}, ctx), Error, "not supported");
  throwOnStart = "raw failure";
  assertThrows(() => cap.methods.start.handler({}, ctx), Error, "raw failure");
  throwOnStart = null;

  throwOnLocales = new Error("locales failed");
  await assertRejects(
    () => cap.methods.locales.handler({}, ctx) as Promise<unknown>,
    Error,
    "locales failed",
  );
  throwOnLocales = null;
});
