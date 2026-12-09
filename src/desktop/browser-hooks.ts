/**
 * The backend's browser role, shared by `runDesktop`'s result (`DesktopRuntime`) and an
 * extension's host (`DesktopExtensionHost`): the app as its pages' password manager (the autofill
 * hook, `./autofill.ts`) and as its web views' FedCM account chooser (`./fedcm.ts`). Each is one
 * handler per app, whichever side installs it.
 *
 * Types only. Internal to denext (re-exported from `denext/desktop`).
 *
 * @module
 */

import type { DesktopAutofillRefusedEvent, DesktopSetAutofillHandler } from "./autofill.ts";
import type {
  DesktopFedcmCancelEvent,
  DesktopFedcmRefusedEvent,
  DesktopSetFedcmHandler,
} from "./fedcm.ts";

/**
 * The backend's browser-role hooks: `setAutofillHandler` / `onAutofillRefused` (the pages' password
 * manager) and `setFedcmHandler` / `onFedcmRefused` / `onFedcmCancel` (the web views' FedCM
 * account chooser), on `runDesktop`'s result and on an extension's host.
 */
export interface DesktopBrowserHooks {
  /**
   * Become the password manager of the app's windows' and embedded web views' pages (or, with
   * `null`, stop being it), as `runDesktop({ autofill })` does:
   * every event of a page's login forms reaches `handler` with the window's denext id
   * (`event.window`) and, for a web view's page, the view's id (`event.webView`). One handler per
   * app: a later call, from anywhere, replaces the earlier (the events it has not answered are
   * answered `none`). Returns whether the window backend runs the hook; `false`, installing nothing
   * that is ever called, on a runtime without it (no `Deno.desktop.setAutofillHandler`, or a
   * backend without it such as WebView2 or CEF). Throws a `TypeError` for a handler that is neither
   * a function nor `null`. Never log an event or an answer: they may carry the fields' values.
   */
  setAutofillHandler: DesktopSetAutofillHandler;
  /**
   * Call `fn` with every autofill answer the runtime refused as one the event can't take (values
   * in an `offer`, a `fill` to anything but a user's click): `{ id, kind, answer }`. Returns the
   * unsubscribe; never called on a runtime without the hook (or in a sidecar's child).
   */
  onAutofillRefused(fn: (event: DesktopAutofillRefusedEvent) => void): () => void;
  /**
   * Become the browser UI of the app's web views' FedCM (or, with `null`, stop being it), as
   * `runDesktop({ fedcm })` does: a page's
   * `navigator.credentials.get({ identity })` is carried out by the runtime, and `handler` only
   * shows the account chooser, with the window's denext id (`request.window`) and the view's id
   * (`request.webView`). One handler per app: a later call, from anywhere, replaces the earlier (the
   * requests it has not answered are cancelled). Returns whether the window backend runs the hook;
   * `false`, installing nothing that is ever called, on a runtime without it (no
   * `Deno.desktop.setFedcmHandler`, or a backend without it such as WebView2 or CEF). Throws a
   * `TypeError` for a handler that is neither a function nor `null`. Never log a request or an
   * answer.
   */
  setFedcmHandler: DesktopSetFedcmHandler;
  /**
   * Call `fn` with every FedCM answer the runtime refused (`{ id, kind }`; the request still
   * waits). Returns the unsubscribe; never called on a runtime without the hook (or in a sidecar's child).
   */
  onFedcmRefused(fn: (event: DesktopFedcmRefusedEvent) => void): () => void;
  /**
   * Call `fn` with every FedCM request the page ended first (`{ id }`). Returns the unsubscribe;
   * never called on a runtime without the hook (or in a sidecar's child).
   */
  onFedcmCancel(fn: (event: DesktopFedcmCancelEvent) => void): () => void;
}
