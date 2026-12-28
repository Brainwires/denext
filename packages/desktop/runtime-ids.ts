/**
 * The denext ids added to a runtime document that names a window and a web view by the runtime's
 * numbers (`windowId`, `webviewId`): the WebAuthn provider's requests and the autofill hook's
 * events. Every field of the document is kept unchanged.
 *
 * Runtime-only (imported by `runDesktop`'s hooks, never a client bundle). Internal to denext.
 *
 * @module
 */

/**
 * `raw` with `window` (the denext id `windowOf` gives the runtime's `windowId`; `""` for a window
 * the app does not track, or when the lookup throws) and, when `webviewId` is a web view's (not
 * `0`), `webView` (its id as `createWebView` reports it), frozen. `raw` itself is not changed.
 *
 * @param raw The runtime's document.
 * @param windowOf The window lookup.
 * @returns The document with the denext ids.
 */
export function withDenextIds<T>(
  raw: Record<string, unknown>,
  windowOf: ((windowId: number) => string | undefined) | undefined,
): T {
  const windowId = typeof raw.windowId === "number" ? raw.windowId : 0;
  const webviewId = typeof raw.webviewId === "number" ? raw.webviewId : 0;
  let window = "";
  try {
    window = windowOf?.(windowId) ?? "";
  } catch {
    window = "";
  }
  return Object.freeze({
    ...raw,
    window,
    ...(webviewId !== 0 ? { webView: String(webviewId) } : {}),
  }) as unknown as T;
}
