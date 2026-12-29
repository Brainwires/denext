/**
 * The default web browser for code in the desktop app's own Deno process (`desktop.ts`, an
 * extension), served from `denext/desktop`: {@linkcode defaultBrowserStatus},
 * {@linkcode isDefaultBrowser} and {@linkcode setAsDefaultBrowser}, straight from the runtime's
 * `Deno.desktop.defaultBrowser`, with no bridge. The page's twins are in `denext/desktop/app`, over
 * the `defaultBrowser` capability ({@linkcode createDefaultBrowserCapability}), which `runDesktop`
 * registers when `desktop.app.webBrowser` is on.
 *
 * The runtime asks the OS: macOS LaunchServices (the system confirms the change with the user),
 * Windows' association registry (only the user chooses there: setting opens Settings > Default
 * apps at the app), Linux `xdg-settings`. The OS offers only an app declared a browser, which is
 * what `desktop.app.webBrowser` makes the package scripts write (Info.plist URL and document types,
 * the MSI's Default Programs registration, the `.desktop` entry's `MimeType`).
 *
 * `Deno.desktop.defaultBrowser` is feature-detected at each call: a runtime without it answers
 * `unsupported` (501).
 *
 * Runtime-only (no page bundle imports it). Nothing runs at import.
 *
 * @module
 */

import { type DesktopCapability, DesktopCapError } from "./extension.ts";
import { desktopAppApi } from "./launch-events.ts";
import {
  type DefaultBrowserStatus,
  defaultBrowserStatusFrom,
  type SetDefaultBrowserOutcome,
  setDefaultBrowserOutcomeFrom,
} from "./default-browser-shape.ts";

export type {
  DefaultBrowserResult,
  DefaultBrowserStatus,
  SetDefaultBrowserOutcome,
} from "./default-browser-shape.ts";

/**
 * The runtime's default-browser API (`Deno.desktop.defaultBrowser`), as denext expects it: the
 * laufey entry points `default_browser_status` / `set_default_browser`, with the result spelled
 * `"ok"`, `"declined"`, `"settings-opened"`, `"not-supported"` or `"failed"`.
 */
interface DenoDefaultBrowserApi {
  /** `{ isDefault, canSet, reason?, schemes: { http, https } }`. */
  status(): Promise<unknown>;
  /** `{ result, status }`; settles once the OS (or the user, in its confirmation) answered. */
  set(): Promise<unknown>;
}

/** Why the default browser cannot be read or set under this runtime. */
const NO_RUNTIME_REASON =
  "this Deno Desktop runtime has no Deno.desktop.defaultBrowser (denext's pinned Deno Desktop " +
  "runtime has it)";

/**
 * `Deno.desktop.defaultBrowser`, or the `unsupported` (501) error naming what is missing.
 *
 * @param api `Deno.desktop` (or a fake).
 * @returns The API.
 */
function defaultBrowserApi(api: unknown): DenoDefaultBrowserApi {
  const d = (api as { defaultBrowser?: Partial<DenoDefaultBrowserApi> } | undefined)
    ?.defaultBrowser;
  if (typeof d?.status !== "function" || typeof d.set !== "function") {
    throw new DesktopCapError(
      "unsupported",
      `the default browser is not available: ${NO_RUNTIME_REASON}`,
      {
        status: 501,
        data: { reason: NO_RUNTIME_REASON },
      },
    );
  }
  return d as DenoDefaultBrowserApi;
}

/**
 * A runtime failure as a {@linkcode DesktopCapError}: its `NotCapable` (the app was packaged without
 * the grant: `desktop.app.webBrowser` bakes it) is `forbidden`, anything else a fixed `failed` (the
 * runtime's message can name paths and stays in the process).
 *
 * @param err What the runtime threw or rejected with.
 * @returns The error to throw.
 */
export function defaultBrowserError(err: unknown): DesktopCapError {
  if (err instanceof DesktopCapError) return err;
  const name = err instanceof Error ? err.name : "";
  if (name === "NotCapable") {
    return new DesktopCapError(
      "forbidden",
      "the default browser needs desktop.app.webBrowser: set it and package the app again",
      { status: 403 },
    );
  }
  return new DesktopCapError("failed", "the OS could not answer about the default browser", {
    status: 500,
  });
}

/** `Deno.desktop` for these calls (tests pass a fake). */
export interface DefaultBrowserOptions {
  /** `Deno.desktop` (default the runtime's at call time). */
  readonly api?: unknown;
}

/**
 * Whether the app is the default web browser, and whether {@linkcode setAsDefaultBrowser} can make
 * it so (with the reason when not). Asks the OS (on Linux it runs `xdg-settings`).
 *
 * @param options `Deno.desktop` (tests).
 * @returns The status. Rejects `unsupported` on a runtime without the call.
 * @example
 * ```ts
 * import { defaultBrowserStatus } from "denext/desktop";
 *
 * const { isDefault, canSet, reason } = await defaultBrowserStatus();
 * ```
 */
export async function defaultBrowserStatus(
  options: DefaultBrowserOptions = {},
): Promise<DefaultBrowserStatus> {
  const d = defaultBrowserApi(options.api ?? desktopAppApi());
  try {
    return defaultBrowserStatusFrom(await d.status());
  } catch (err) {
    throw defaultBrowserError(err);
  }
}

/**
 * Whether the app is the OS's default web browser (it handles both `http` and `https`).
 *
 * @param options `Deno.desktop` (tests).
 * @returns `true` when it is. Rejects `unsupported` on a runtime without the call.
 */
export async function isDefaultBrowser(options: DefaultBrowserOptions = {}): Promise<boolean> {
  return (await defaultBrowserStatus(options)).isDefault;
}

/**
 * Ask to make the app the default web browser. macOS shows its own confirmation (`declined` when
 * the user keeps the other browser); Windows lets only the user choose, so it opens Settings >
 * Default apps at the app (`settings-opened`); Linux sets it with `xdg-settings`. Call it only when
 * the user asks (a "Make default" button).
 *
 * @param options `Deno.desktop` (tests).
 * @returns The result and the status afterwards. Rejects `unsupported` on a runtime without the
 * call.
 * @example
 * ```ts
 * import { setAsDefaultBrowser } from "denext/desktop";
 *
 * const { result, status } = await setAsDefaultBrowser();
 * if (result === "not-supported") console.warn(status.reason);
 * ```
 */
export async function setAsDefaultBrowser(
  options: DefaultBrowserOptions = {},
): Promise<SetDefaultBrowserOutcome> {
  const d = defaultBrowserApi(options.api ?? desktopAppApi());
  try {
    return setDefaultBrowserOutcomeFrom(await d.set());
  } catch (err) {
    throw defaultBrowserError(err);
  }
}

/**
 * Create the `defaultBrowser` capability (`status`, `set`) the page's `isDefaultBrowser` /
 * `defaultBrowserStatus` / `setAsDefaultBrowser` in `denext/desktop/app` call; `runDesktop`
 * registers it when `desktop.app.webBrowser` is on. `set` waits as long as the OS's confirmation
 * stays open.
 *
 * @param api `Deno.desktop` (default the runtime's at call time; tests pass a fake).
 * @returns The capability.
 */
export function createDefaultBrowserCapability(
  api: () => unknown = desktopAppApi,
): DesktopCapability {
  return {
    name: "defaultBrowser",
    methods: {
      status: { handler: () => defaultBrowserStatus({ api: api() }) },
      set: {
        // The OS's confirmation (macOS) stays open as long as the user leaves it.
        timeoutMs: false,
        handler: () => setAsDefaultBrowser({ api: api() }),
      },
    },
  };
}
