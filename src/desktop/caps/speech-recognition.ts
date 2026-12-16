/**
 * The `speechRecognition` capability (`denext desktop add speech-recognition`): native OS
 * speech-to-text over the runtime's `Deno.desktop.speechRecognition` (`SFSpeechRecognizer` on
 * macOS, WinRT `SpeechRecognizer` on Windows; unsupported on Linux).
 *
 * The page calls it through `startSpeechRecognition` / `stopSpeechRecognition` /
 * `speechRecognitionLocales` / `onSpeechRecognitionEvent` from `denext/desktop/window`.
 *
 * Runtime-only (imported by the caps resolver, never a client bundle).
 *
 * @module
 */

import { type DesktopCapability, type DesktopCapCtx, DesktopCapError } from "../extension.ts";
import { type DesktopAppApi, desktopAppApi } from "../launch-events.ts";

/** Options for {@linkcode speechRecognitionCapability}. */
export interface SpeechRecognitionCapabilityOptions {
  /** The runtime's app API (default `Deno.desktop`); tests pass a fake. */
  readonly api?: DesktopAppApi;
}

/** Validate and normalize `start` options. */
function parseStartOptions(args: unknown): {
  locale?: string;
  onDevice?: boolean;
  interimResults?: boolean;
  continuous?: boolean;
} {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new DesktopCapError("validation", "speech recognition options must be an object");
  }
  const a = args as Record<string, unknown>;
  const out: {
    locale?: string;
    onDevice?: boolean;
    interimResults?: boolean;
    continuous?: boolean;
  } = {};
  if (a.locale !== undefined) {
    if (typeof a.locale !== "string" || a.locale.trim() === "" || a.locale.length > 64) {
      throw new DesktopCapError("validation", "locale must be a non-empty BCP-47 string");
    }
    out.locale = a.locale.trim();
  }
  for (const key of ["onDevice", "interimResults", "continuous"] as const) {
    if (a[key] !== undefined) {
      if (typeof a[key] !== "boolean") {
        throw new DesktopCapError("validation", `${key} must be a boolean`);
      }
      out[key] = a[key] as boolean;
    }
  }
  return out;
}

/** Map a runtime error to a bridge error. */
function mapError(err: unknown): DesktopCapError {
  if (err instanceof DesktopCapError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.toLowerCase().includes("unsupported") || msg.toLowerCase().includes("not supported")) {
    return new DesktopCapError("unsupported", msg, { status: 501 });
  }
  return new DesktopCapError("internal", msg, { status: 500 });
}

/**
 * Build the `speechRecognition` bridge capability.
 *
 * @param options The runtime API (tests).
 * @returns The capability (`name: "speechRecognition"`, event `event`).
 */
export function speechRecognitionCapability(
  options: SpeechRecognitionCapabilityOptions = {},
): DesktopCapability {
  const api = () => options.api ?? desktopAppApi();
  let offEvent: (() => void) | null = null;
  let activeWindow: string | null = null;

  const stopQuietly = (force = false): void => {
    const wasActive = activeWindow !== null;
    try {
      offEvent?.();
    } catch {
      // ignore teardown errors
    }
    offEvent = null;
    activeWindow = null;
    if (wasActive || force) {
      try {
        api()?.speechRecognition?.stop();
      } catch {
        // ignore teardown errors
      }
    }
  };

  const capabilities = () => {
    const a = api();
    const caps = a?.windowCapabilities?.();
    const supported = Boolean(a?.speechRecognition && (caps?.speechRecognition ?? true));
    return { supported };
  };

  const start = (args: unknown, ctx: DesktopCapCtx) => {
    const stt = api()?.speechRecognition;
    if (!stt) {
      throw new DesktopCapError(
        "unsupported",
        "native OS speech recognition is not available in this Deno Desktop runtime",
        { status: 501 },
      );
    }
    const opts = parseStartOptions(args);
    const windowId = ctx.windowId ?? "main";
    stopQuietly();
    activeWindow = windowId;
    try {
      offEvent = stt.onEvent((payload) => {
        ctx.emit("event", payload, { window: windowId, retain: false });
      });
      stt.start(opts);
    } catch (err) {
      stopQuietly();
      throw mapError(err);
    }
    return null;
  };

  const stop = () => {
    stopQuietly(true);
    return null;
  };

  const locales = async () => {
    const stt = api()?.speechRecognition;
    if (!stt) return [];
    try {
      return await stt.locales();
    } catch (err) {
      throw mapError(err);
    }
  };

  return {
    name: "speechRecognition",
    events: ["event"],
    perWindow: true,
    onPageLoad: (windowId?: string) => {
      if (activeWindow === (windowId ?? "main")) stopQuietly();
    },
    onWindowClosed: (info) => {
      if (activeWindow === info.id) stopQuietly();
    },
    onAppQuit: stopQuietly,
    methods: {
      capabilities: { handler: capabilities },
      start: { handler: start },
      stop: { handler: stop },
      locales: { handler: locales },
    },
  };
}
