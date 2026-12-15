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
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { speechRecognitionCapability } from "../src/desktop/caps/speech-recognition.ts";
import {
  onSpeechRecognitionEvent,
  speechRecognitionCapabilities,
  type SpeechRecognitionEvent,
  speechRecognitionLocales,
  startSpeechRecognition,
  stopSpeechRecognition,
} from "../src/desktop/window.ts";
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
