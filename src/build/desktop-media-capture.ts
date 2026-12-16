// The microphone and camera of a Deno Desktop app (`denext desktop add microphone` / `camera`):
// what the packaged app needs for a page's `getUserMedia` to reach the device.
//
// - `laufey-launch.json` `"mediaCapture"`: the webview backend grants the kinds to the app's own
//   origin only (exact match: never another origin the window navigates to, nor a sub-frame of
//   another origin; on Linux, where WebKitGTK does not say which frame asks, a sub-frame the page
//   delegates the device to with `allow="microphone"` is honoured), from runtime `3.0.0-denext.10`
//   (laufey API 53), which refuses every other request (`NotAllowedError`).
// - macOS `Info.plist` `NSMicrophoneUsageDescription` / `NSCameraUsageDescription`: the text
//   macOS shows when it asks the user (TCC). Without it macOS ends the app the first time the page
//   captures. `microphone: { speechRecognitionUsageDescription }` adds
//   `NSSpeechRecognitionUsageDescription`, which macOS asks for before a page's speech recognition
//   (WebKit's `webkitSpeechRecognition`) may run; it needs no entitlement of its own.
// - macOS Hardened Runtime entitlements `com.apple.security.device.audio-input` /
//   `com.apple.security.device.camera`: without them a signed, hardened app is refused the device.
//   On the main executable only: TCC checks the responsible process, which for a CEF helper
//   (Chromium's audio service runs in one) is the app that launched it, so Chromium signs only its
//   app with them (`chrome/app/app-entitlements.plist`) and its helpers without.
//
// An older runtime does not enforce the grant: each engine then asks (or refuses) by its own
// rules, for whatever origin asks, and the usage strings and entitlements would take away the only
// barriers left. So packaging with either kind on refuses such a runtime
// ({@linkcode assertMediaCaptureRuntime}), and nothing here is written for it.

import { parsePlist, type PlistNode, renderPlist } from "./plist-value.ts";

/** The devices a page may capture. */
export type DesktopMediaKind = "microphone" | "camera";

/** Each kind's config key, Info.plist usage key and Hardened Runtime entitlement. */
const KINDS: Readonly<
  Record<DesktopMediaKind, { readonly plistKey: string; readonly entitlement: string }>
> = {
  microphone: {
    plistKey: "NSMicrophoneUsageDescription",
    entitlement: "com.apple.security.device.audio-input",
  },
  camera: {
    plistKey: "NSCameraUsageDescription",
    entitlement: "com.apple.security.device.camera",
  },
};

/** The Info.plist key for speech recognition text. */
const SPEECH_RECOGNITION_PLIST_KEY = "NSSpeechRecognitionUsageDescription";

/** Enabled native OS speech recognition capability (`desktop.capabilities.speechRecognition`). */
export interface DesktopSpeechRecognitionGrant {
  readonly usageDescription?: string;
  readonly microphoneUsageDescription?: string;
}

/** Option keys accepted by `desktop.capabilities.speechRecognition`. */
const SPEECH_OPTION_KEYS: readonly string[] = ["usageDescription", "microphoneUsageDescription"];

/** The kinds, in the order they are written. */
const DESKTOP_MEDIA_KINDS: readonly DesktopMediaKind[] = ["microphone", "camera"];

/** One enabled kind: the text macOS shows when it asks the user (`undefined`: the default). */
export interface DesktopMediaGrant {
  readonly usageDescription?: string;
  /** The microphone only: `NSSpeechRecognitionUsageDescription` (`undefined`: not written). */
  readonly speechRecognitionUsageDescription?: string;
}

/** The option keys each kind takes. */
const OPTION_KEYS: Readonly<Record<DesktopMediaKind, readonly string[]>> = {
  microphone: ["usageDescription", "speechRecognitionUsageDescription"],
  camera: ["usageDescription"],
};

/** A trimmed, non-empty string, else `undefined`. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The enabled kinds of `desktop.capabilities` (`microphone` / `camera`: `true` or
 * `{ usageDescription }`, the microphone also `{ speechRecognitionUsageDescription }`; `false`,
 * absent or an invalid value is off, an object with any other key too: a package script reads the
 * config unvalidated, and `{ enabled: false }` must not turn the device on).
 *
 * @param config The project config.
 * @returns The enabled kinds with their usage text.
 */
export function desktopMediaCapture(
  config: unknown,
): Partial<Record<DesktopMediaKind, DesktopMediaGrant>> {
  const caps = (config as { desktop?: { capabilities?: unknown } } | null | undefined)?.desktop
    ?.capabilities;
  const out: Partial<Record<DesktopMediaKind, DesktopMediaGrant>> = {};
  if (typeof caps !== "object" || caps === null) return out;
  for (const kind of DESKTOP_MEDIA_KINDS) {
    const value = (caps as Record<string, unknown>)[kind];
    if (value === true) out[kind] = {};
    else if (
      typeof value === "object" && value !== null && !Array.isArray(value) &&
      Object.keys(value).every((k) => OPTION_KEYS[kind].includes(k))
    ) {
      const options = value as Record<string, unknown>;
      const usage = text(options.usageDescription);
      const speech = text(options.speechRecognitionUsageDescription);
      out[kind] = {
        ...(usage ? { usageDescription: usage } : {}),
        ...(speech ? { speechRecognitionUsageDescription: speech } : {}),
      };
    }
  }
  return out;
}

/**
 * Whether `desktop.capabilities.speechRecognition` is enabled (`true` or
 * `{ usageDescription?, microphoneUsageDescription? }`), returning its trimmed usage text.
 *
 * @param config The project config.
 * @returns The grant, or `undefined` when off.
 */
export function desktopSpeechRecognition(
  config: unknown,
): DesktopSpeechRecognitionGrant | undefined {
  const caps = (config as { desktop?: { capabilities?: unknown } } | null | undefined)?.desktop
    ?.capabilities;
  if (typeof caps !== "object" || caps === null) return undefined;
  const value = (caps as Record<string, unknown>).speechRecognition;
  if (value === true) return {};
  if (
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every((k) => SPEECH_OPTION_KEYS.includes(k))
  ) {
    const opts = value as Record<string, unknown>;
    const usage = text(opts.usageDescription);
    const mic = text(opts.microphoneUsageDescription);
    return {
      ...(usage ? { usageDescription: usage } : {}),
      ...(mic ? { microphoneUsageDescription: mic } : {}),
    };
  }
  return undefined;
}

/**
 * The launch file's `"mediaCapture"` for the enabled kinds, each granted to `appOrigin` alone, or
 * `undefined` when neither kind is on.
 *
 * @param config The project config.
 * @param appOrigin The app's own origin (`desktop.app.origin`, else `app://localhost`).
 * @returns The grant.
 */
export function mediaCaptureLaunchGrant(
  config: unknown,
  appOrigin: string,
): Partial<Record<DesktopMediaKind, string[]>> | undefined {
  const enabled = desktopMediaCapture(config);
  const kinds = DESKTOP_MEDIA_KINDS.filter((k) => enabled[k]);
  if (kinds.length === 0) return undefined;
  return Object.fromEntries(kinds.map((k) => [k, [appOrigin]]));
}

/**
 * Why deno.json's own `desktop.app.mediaCapture` will not reach the packaged app, or `null` when
 * nothing is lost. `deno desktop` writes it into `laufey-launch.json`, but denext's packaging
 * rewrites that file afterwards ({@linkcode mediaCaptureLaunchGrant}: the app origin alone, for the
 * kinds `desktop.capabilities` turns on), so any other grant is replaced. `null` when deno.json
 * sets none (or an empty one) or the same grant denext writes.
 *
 * @param denoJson The parsed deno.json (`undefined`: none).
 * @param grant The grant denext writes (`undefined`: none).
 * @returns The message (one line), or `null`.
 */
export function denoJsonMediaCaptureProblem(
  denoJson: unknown,
  grant: Partial<Record<DesktopMediaKind, string[]>> | undefined,
): string | null {
  const own = (denoJson as { desktop?: { app?: { mediaCapture?: unknown } } } | null | undefined)
    ?.desktop?.app?.mediaCapture;
  if (own === undefined || own === null) return null;
  const sorted = (value: unknown): string => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return JSON.stringify(value);
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => !(Array.isArray(v) && v.length === 0))
      .map(([k, v]) => [k, Array.isArray(v) ? [...v].map(String).sort() : v] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return JSON.stringify(entries);
  };
  if (sorted(own) === sorted(grant ?? {})) return null;
  const written = grant
    ? DESKTOP_MEDIA_KINDS.filter((k) => grant[k]).map((k) => `${k} for ${grant[k]!.join(", ")}`)
      .join(", ")
    : "no grant (neither desktop.capabilities.microphone nor camera is on)";
  return "deno.json sets desktop.app.mediaCapture, which denext's packaging replaces: it rewrites " +
    "laufey-launch.json after `deno desktop` with its own grant, the app origin alone for the " +
    `kinds desktop.capabilities turns on (here: ${written})`;
}

/** What to do about {@linkcode denoJsonMediaCaptureProblem}. */
export const DENO_JSON_MEDIA_CAPTURE_FIX = "remove desktop.app.mediaCapture from deno.json and " +
  "turn on desktop.capabilities.microphone / camera in denext.config.ts " +
  "(`denext desktop add microphone camera`); no other origin can be granted";

/**
 * The Hardened Runtime entitlements the enabled kinds need on macOS.
 *
 * @param config The project config.
 * @returns The entitlements, `true` each (empty when neither kind is on).
 */
export function mediaCaptureEntitlements(config: unknown): Record<string, boolean> {
  const enabled = desktopMediaCapture(config);
  const out: Record<string, boolean> = Object.fromEntries(
    DESKTOP_MEDIA_KINDS.filter((k) => enabled[k]).map((k) => [KINDS[k].entitlement, true]),
  );
  if (desktopSpeechRecognition(config) !== undefined) {
    out[KINDS.microphone.entitlement] = true;
  }
  return out;
}

/** The text macOS shows for `kind` when the config gives none: names the app by `name`. */
export function defaultUsageDescription(kind: DesktopMediaKind, name: string | undefined): string {
  const app = name?.trim() || "This app";
  return kind === "microphone" ? `${app} uses your microphone.` : `${app} uses your camera.`;
}

/** Default macOS speech recognition usage description when `speechRecognition` is enabled. */
function defaultSpeechUsageDescription(name: string | undefined): string {
  const app = name?.trim() || "This app";
  return `${app} uses speech recognition.`;
}

/** A dict's string value, if it has one. */
function plistString(entries: ReadonlyArray<[string, PlistNode]>, key: string): string | undefined {
  const node = entries.find(([k]) => k === key)?.[1];
  return node?.kind === "string" ? node.text : undefined;
}

/**
 * `Info.plist` with the enabled kinds' usage descriptions: the config's text, else one naming the
 * bundle (`CFBundleDisplayName`, else `CFBundleName`), and the microphone's
 * `NSSpeechRecognitionUsageDescription` when the config gives that text. A description the plist
 * already has is replaced; a kind (or the speech text) that is off is left as it is.
 *
 * @param text The `Info.plist` XML.
 * @param config The project config.
 * @returns The plist, unchanged when neither kind is on.
 */
export function withMediaUsageDescriptions(text: string, config: unknown): string {
  const enabled = desktopMediaCapture(config);
  const kinds = DESKTOP_MEDIA_KINDS.filter((k) => enabled[k]);
  const stt = desktopSpeechRecognition(config);
  if (kinds.length === 0 && stt === undefined) return text;
  const root = parsePlist(text);
  if (root.kind !== "dict") throw new Error("Info.plist is not a dict");
  const name = plistString(root.entries, "CFBundleDisplayName") ??
    plistString(root.entries, "CFBundleName");
  const written: Array<[string, string]> = kinds.map((kind) => [
    KINDS[kind].plistKey,
    enabled[kind]?.usageDescription ?? defaultUsageDescription(kind, name),
  ]);
  if (stt !== undefined && !enabled.microphone) {
    written.push([
      KINDS.microphone.plistKey,
      stt.microphoneUsageDescription ?? defaultUsageDescription("microphone", name),
    ]);
  }
  const speech = stt !== undefined
    ? (stt.usageDescription ?? enabled.microphone?.speechRecognitionUsageDescription ??
      defaultSpeechUsageDescription(name))
    : enabled.microphone?.speechRecognitionUsageDescription;
  if (speech) written.push([SPEECH_RECOGNITION_PLIST_KEY, speech]);
  const keys = new Set(written.map(([k]) => k));
  const entries: Array<[string, PlistNode]> = root.entries.filter(([k]) => !keys.has(k));
  for (const [key, value] of written) entries.push([key, { kind: "string", text: value }]);
  return renderPlist({ kind: "dict", entries });
}

/** The enabled kinds, in order. */
function enabledKinds(config: unknown): DesktopMediaKind[] {
  const enabled = desktopMediaCapture(config);
  return DESKTOP_MEDIA_KINDS.filter((k) => enabled[k]);
}

/**
 * Why the microphone or camera cannot be packaged: a runtime that does not enforce the launch
 * file's grant (`"mediaCapture"`), so the app's own origin could not be the only one that captures.
 *
 * @param config The project config.
 * @param supported Whether the runtime reads `"mediaCapture"` (`mediaCaptureRuntime()`).
 * @param runtime The runtime the build uses, for the message (`runtime 3.0.0-denext.7`, "the stock
 *   runtime").
 * @returns The message (one line), or `null` when nothing is missing.
 */
export function mediaCaptureRuntimeProblem(
  config: unknown,
  supported: boolean,
  runtime: string,
): string | null {
  const kinds = enabledKinds(config);
  if (kinds.length === 0 || supported) return null;
  return `desktop.capabilities.${kinds.join(" / ")} needs a Deno Desktop runtime with ` +
    `media-capture grants to package (this build uses ${runtime}, which has none): a runtime ` +
    "without them cannot restrict capture to the app's origin";
}

/**
 * Refuse to package the microphone or camera on a runtime that does not enforce the grant
 * ({@linkcode mediaCaptureRuntimeProblem}): `denext desktop package` fails with that one line.
 *
 * @param config The project config.
 * @param supported Whether the runtime reads `"mediaCapture"` (`mediaCaptureRuntime()`).
 * @param runtime The runtime the build uses, for the message.
 * @throws {Error} When either kind is on and `supported` is false.
 */
export function assertMediaCaptureRuntime(
  config: unknown,
  supported: boolean,
  runtime: string,
): void {
  const problem = mediaCaptureRuntimeProblem(config, supported, runtime);
  if (problem) {
    throw new Error(
      `${problem}. Build on denext's pinned runtime, which has them (unset ` +
        "DENEXT_DESKTOP_RUNTIME / DENEXT_DESKTOP_RUNTIME_DIR, `denext upgrade`), or turn the " +
        "capability off.",
    );
  }
}

/**
 * The fix for {@linkcode linuxWebRtcProblem}: CEF for Linux only, in `denext.config.ts`'s per-OS
 * `desktop.backend` (macOS and Windows keep the system WebView, which has WebRTC).
 */
export const LINUX_WEBRTC_FIX = "an app that uses WebRTC: set " +
  'desktop: { backend: { linux: "cef" } } in denext.config.ts (Chromium on Linux only; macOS ' +
  "and Windows keep the system WebView, which has WebRTC). An app that only records needs nothing";

/**
 * Why WebRTC is missing from the Linux build: the microphone or camera is on and the Linux engine
 * is the webview backend (WebKitGTK). No distribution builds WebKitGTK with WebRTC, so
 * `RTCPeerConnection` is undefined there; `getUserMedia` itself works, so an app that only
 * records is fine. The CEF backend (Chromium) has WebRTC on every OS.
 *
 * @param config The project config.
 * @param backend The project's Linux engine (`desktop.backend` for Linux: `"webview"` or `"cef"`;
 *   `null` when unknown).
 * @returns The message (one line), or `null` when it does not apply.
 */
export function linuxWebRtcProblem(config: unknown, backend: string | null): string | null {
  const kinds = enabledKinds(config);
  if (kinds.length === 0 || backend === null || backend === "cef") return null;
  return `desktop.capabilities.${kinds.join(" / ")} is on and the Linux engine is the webview ` +
    "backend (WebKitGTK): no distribution's WebKitGTK is built with WebRTC, so " +
    "RTCPeerConnection is undefined in the Linux app (getUserMedia works)";
}
