/**
 * Native OS speech recognition (`denext/desktop/window`): macOS `SFSpeechRecognizer`, Windows
 * WinRT `SpeechRecognizer` (unsupported on Linux). Gated behind
 * `desktop.capabilities.speechRecognition` (`denext desktop add speech-recognition`).
 *
 * Client-safe: web APIs only, nothing runs at import.
 *
 * @module
 */

import { desktopRpc, hasDesktopBridge, subscribeDesktopEvent } from "./bridge-client.ts";

/** Capability name on the desktop bridge. */
const CAP = "speechRecognition";

/** Capabilities reported for native OS speech recognition. */
export interface SpeechRecognitionCapabilities {
  /** Whether the running OS and desktop runtime support native speech recognition. */
  readonly supported: boolean;
}

/** Options for {@linkcode startSpeechRecognition}. */
export interface StartSpeechRecognitionOptions {
  /** BCP-47 locale identifier (e.g. `"en-US"`). Unset uses the OS default locale. */
  readonly locale?: string;
  /** Prefer on-device recognition without network audio upload (default `true` where supported). */
  readonly onDevice?: boolean;
  /** Emit partial transcription updates before utterance finalization (default `true`). */
  readonly interimResults?: boolean;
  /** Keep recognizing across utterances until {@linkcode stopSpeechRecognition} is called. */
  readonly continuous?: boolean;
}

/** An event emitted by an active native speech recognition session. */
export interface SpeechRecognitionEvent {
  /** Event kind: `"partial"`, `"final"`, `"end"`, or `"error"`. */
  readonly type: "partial" | "final" | "end" | "error";
  /** Recognized transcript text (for `"partial"` and `"final"`). */
  readonly text?: string;
  /** Whether this result is final. */
  readonly isFinal?: boolean;
  /** Optional recognizer confidence score in `[0, 1]`. */
  readonly confidence?: number;
  /** Human-readable error detail (for `"error"`). */
  readonly error?: string;
  /** Machine-readable error code (for `"error"`, e.g. `"denied"`, `"unsupported"`). */
  readonly code?: string;
}

/**
 * Query whether native OS speech recognition is supported on this machine and enabled in the app.
 *
 * @returns `{ supported: true }` when enabled and supported, `{ supported: false }` otherwise.
 */
export async function speechRecognitionCapabilities(): Promise<SpeechRecognitionCapabilities> {
  if (!hasDesktopBridge()) return { supported: false };
  try {
    return await desktopRpc<SpeechRecognitionCapabilities>(CAP, "capabilities", {});
  } catch {
    return { supported: false };
  }
}

/**
 * Start native OS speech recognition. Transcription updates arrive via
 * {@linkcode onSpeechRecognitionEvent}.
 *
 * @param options Optional recognition settings (locale, on-device, interim results, continuous).
 */
export async function startSpeechRecognition(
  options: StartSpeechRecognitionOptions = {},
): Promise<void> {
  await desktopRpc<null>(CAP, "start", options);
}

/** Stop the active native OS speech recognition session. */
export async function stopSpeechRecognition(): Promise<void> {
  await desktopRpc<null>(CAP, "stop", {});
}

/**
 * List BCP-47 locales supported by the OS speech recognizer (empty array off desktop or where
 * unsupported).
 *
 * @returns Supported BCP-47 locale identifiers.
 */
export async function speechRecognitionLocales(): Promise<string[]> {
  if (!hasDesktopBridge()) return [];
  return await desktopRpc<string[]>(CAP, "locales", {});
}

/**
 * Subscribe to live events (`partial`, `final`, `end`, `error`) from the active speech recognition
 * session.
 *
 * @param handler Listener invoked for each recognition event.
 * @returns Unsubscribe function.
 */
export function onSpeechRecognitionEvent(
  handler: (event: SpeechRecognitionEvent) => void,
): () => void {
  return subscribeDesktopEvent(CAP, "event", (data) => handler(data as SpeechRecognitionEvent));
}
