---
title: "Our Deno Desktop runtime: what we ship and why"
slug: desktop-runtime
lead: denext ships Deno Desktop at Electron parity today on a prebuilt runtime from public forks of Deno and laufey. This page lists every change in it, the problem each one solves, how it is tested and verified, and how it retires as the work lands upstream.
---

A denext desktop app is a [Deno Desktop](https://deno.com) app. Stock Deno Desktop already gives
you a native window around your app with no bundled Chromium. denext goes further, to Electron
parity, by shipping a prebuilt **Deno Desktop runtime** built from two public forks:
[Brainwires/deno](https://github.com/Brainwires/deno) (Deno 2.9.8 plus the desktop patches) and
[Brainwires/laufey](https://github.com/Brainwires/laufey) (the native window hosts Deno Desktop
uses). You don't install anything for it: `denext desktop` and the packaging scripts fetch it,
verify it and use it.

## Why a custom runtime at all

denext's promise is **write it once, ship it everywhere**: one codebase becomes a web app, an iOS
and Android app, and a macOS, Windows and Linux app. On the desktop that promise means Electron
parity. An app that runs on Electron today, with its sign-in provider, its deep links, its menus,
its notifications and its auto-updater, has to run on denext without a rewrite and without
bundling a browser engine.

Stock Deno Desktop 2.9.7 is a good foundation for that, and it couldn't carry a real app the
whole way. The app that forced the issue was a large real-world app whose
desktop build signs in through Clerk, and the sign-in never worked. Clerk checks the
page's `Origin`, Deno Desktop served the page from `http://127.0.0.1:<random port>`, and Clerk's
Frontend API answered `origin_invalid`. With a custom-scheme origin (`myapp://app`) it accepted
the same request, from the server and from the page. Looking further, stock Deno Desktop 2.9.7
also:

- lost `localStorage` and IndexedDB on every launch, because the loopback port, and so the
  origin, changes each time
  ([denoland/deno#35444](https://github.com/denoland/deno/issues/35444)). On the CEF backend
  nothing persisted at all: each process got a fresh profile in `/tmp/laufey_cef_<pid>`;
- declared a deep-link event (`DesktopEvent::OpenUrl`) that nothing ever emitted, and had no
  single-instance lock;
- could not cancel a window close or quit the app from code, and had no maximize, minimize or
  fullscreen state, size limits or screen list;
- had no native file dialogs, drag-and-drop paths, global shortcuts, launch at login, passkeys or
  OS sign-in sessions, and the clipboard was text only;
- folded notification actions into `click`, had no scheduled notifications, and dropped the click
  that launched the app;
- crashed the first time a Node-API addon was called on Windows
  ([denoland/deno#36596](https://github.com/denoland/deno/issues/36596));
- updated itself by patching the runtime library in place with bsdiff, which breaks a signed
  macOS `.app`'s code signature, runs on Unix only, treats the signature as optional and has no
  downgrade guard.

**Why we didn't wait for upstream.** Some of these already had open upstream pull requests, a few
of them for months; others had none. denext 3.1 promised desktop apps that work now, so we did the
work, and we offer every change upstream as it is ready (see [Upstream first](#upstream-first)).

**Why prebuilt, and why public forks.** The runtime is a full-LTO Rust build of `libdenort` plus
laufey's native hosts and CEF, for six targets. Asking every app author to build that is a
non-starter, so denext downloads a prebuilt archive, pinned by SHA-256. Building it in public, in
forks anyone can read, from commits each release names, with build provenance attestations, means
you never have to trust a binary you can't trace back to source (see
[Supply chain and trust](#supply-chain-and-trust)).

**The exit criterion.** The fork is a bridge, not a destination. When stock Deno ships all of it,
denext uses the stock runtime and the forks are archived.

## What it is

The runtime is the part of Deno Desktop an app is embedded into: the `libdenort` library and
laufey's backend hosts (`webview` and `cef`). It is published as GitHub releases tagged
`denext-runtime-v<version>` on the Deno fork (`denext-runtime-v2.9.7-denext.<n>` up to `denext.22`,
then the fork's own version: `denext-runtime-v3.0.0-rc.1`, see [Runtime releases](#runtime-releases)),
one archive per target and backend:

| Target               | Backends         |
| -------------------- | ---------------- |
| macOS arm64          | `webview`, `cef` |
| macOS x86_64 (Intel) | `webview`, `cef` |
| Linux x86_64         | `webview`, `cef` |
| Linux arm64          | `webview`, `cef` |
| Windows x86_64       | `webview`, `cef` |
| Windows arm64        | `webview`, `cef` |

Each release carries a `SHA256SUMS` file, a `manifest.json` (URL, SHA-256 and size per target and
backend, plus the Deno and laufey commits it was built from) and a build provenance attestation for
every archive.

The `deno` CLI that builds is denext's [Deno toolchain](/docs/toolchain) (denext 5.0 builds on no
other); denext points its `deno desktop` at the runtime through two environment variables the CLI already reads, `DENORT_DESKTOP_BIN`
(the runtime library) and `LAUFEY_DEV_DIR` (the backend hosts).

Three layers carry the changes below:

- **laufey**: the native hosts (WKWebView, WebView2, WebKitGTK, CEF) and their C ABI. Built from
  `denext/integration` on [Brainwires/laufey](https://github.com/Brainwires/laufey).
- **Deno runtime**: `libdenort` and the `Deno.desktop` APIs on top of laufey. Built from
  `development-denext` on [Brainwires/deno](https://github.com/Brainwires/deno).
- **denext**: the pin, the launcher and packager, and the `denext/desktop` and `denext/mobile`
  APIs your app calls.

## What it adds over stock Deno Desktop

Every change the runtime carries, with what it is, why it exists, the layer it lives in and where
it stands upstream. "Planned" means the change is not yet offered upstream; no Deno pull request of
ours is open yet.

| Change                                                                                       | Layer                | Upstream                                                                     |
| -------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------- |
| [A stable app origin](#a-stable-app-origin)                                                  | Deno runtime, denext | builds on deno#35675; ours planned                                           |
| [The navigation guard](#the-navigation-guard)                                                | laufey, Deno, denext | planned                                                                      |
| [Custom schemes as secure origins](#custom-schemes-as-secure-origins)                        | laufey               | [laufey#84](https://github.com/littledivy/laufey/pull/84)                    |
| [Request and response bodies on Linux](#request-and-response-bodies-on-linux)                | laufey               | [laufey#86](https://github.com/littledivy/laufey/pull/86); rest planned      |
| [Per-app persistent storage](#per-app-persistent-storage)                                    | laufey, Deno runtime | [laufey#88](https://github.com/littledivy/laufey/pull/88); Deno side planned |
| [The launch configuration file](#the-launch-configuration-file)                              | laufey, Deno, denext | [laufey#87](https://github.com/littledivy/laufey/pull/87)                    |
| [The app identifier](#the-app-identifier)                                                    | Deno runtime         | builds on deno#35662; ours planned                                           |
| [Deep links, opened files and single instance](#deep-links-opened-files-and-single-instance) | laufey, Deno, denext | builds on laufey#77; ours planned                                            |
| [Scheme registration with the OS](#scheme-registration-with-the-os)                          | Deno runtime         | planned                                                                      |
| [Native passkeys](#native-passkeys)                                                          | laufey, Deno, denext | planned                                                                      |
| [OS sign-in sessions and main-thread code](#os-sign-in-sessions-and-main-thread-code)        | laufey, Deno, denext | builds on laufey#79; ours planned                                            |
| [The window API](#the-window-api)                                                            | laufey, Deno, denext | builds on deno#36761, #36789, laufey#80, #81                                 |
| [Device-independent sizing on Windows](#device-independent-sizing-on-windows)                | laufey               | planned                                                                      |
| [Streaming on WebView2](#streaming-on-webview2)                                              | laufey               | planned                                                                      |
| [Drag and drop](#drag-and-drop)                                                              | laufey, Deno, denext | planned                                                                      |
| [Title bar preferences](#title-bar-preferences)                                              | laufey, Deno, denext | planned                                                                      |
| [Native file dialogs](#native-file-dialogs)                                                  | laufey, Deno, denext | planned                                                                      |
| [Native message boxes](#native-message-boxes)                                                | laufey, Deno runtime | planned                                                                      |
| [Page downloads](#page-downloads)                                                            | laufey, Deno runtime | planned                                                                      |
| [The secure store on Linux](#the-secure-store-on-linux)                                      | laufey, Deno, denext | planned                                                                      |
| [The secure store on macOS](#the-secure-store-on-macos)                                      | laufey, Deno, denext | planned                                                                      |
| [The secure store on Windows](#the-secure-store-on-windows)                                  | laufey, denext       | planned                                                                      |
| [Baked capabilities](#baked-capabilities)                                                    | Deno runtime, denext | planned                                                                      |
| [System stats](#system-stats)                                                                | Deno runtime, denext | planned                                                                      |
| [The rich clipboard](#the-rich-clipboard)                                                    | laufey, Deno, denext | planned                                                                      |
| [Global shortcuts](#global-shortcuts)                                                        | laufey, Deno, denext | planned                                                                      |
| [Launch at login](#launch-at-login)                                                          | laufey, Deno, denext | planned                                                                      |
| [DevTools control](#devtools-control)                                                        | laufey, Deno, denext | planned                                                                      |
| [Menus, accelerators and close events](#menus-accelerators-and-close-events)                 | laufey, Deno, denext | planned                                                                      |
| [Progress on the app's icon](#progress-on-the-apps-icon)                                     | laufey, Deno runtime | planned                                                                      |
| [Notifications](#notifications)                                                              | laufey, Deno, denext | planned                                                                      |
| [Node-API addons on Windows](#node-api-addons-on-windows)                                    | Deno runtime         | planned (Linux half upstream in deno#36718)                                  |
| [Chromium's sandbox on Windows (CEF)](#chromiums-sandbox-on-windows-cef)                     | laufey, Deno, denext | planned                                                                      |
| [Chromium's sandbox on Linux (CEF)](#chromiums-sandbox-on-linux-cef)                         | laufey, Deno, denext | planned                                                                      |
| [Clean exits and the Linux session](#clean-exits-and-the-linux-session)                      | laufey, Deno runtime | planned                                                                      |
| [No network requests from the CEF backend](#no-network-requests-from-the-cef-backend)        | laufey               | planned                                                                      |
| [Headless workers and forks of the app](#headless-workers-and-forks-of-the-app)              | laufey, Deno runtime | planned                                                                      |
| [Async context across a first-time import](#async-context-across-a-first-time-import)        | Deno core            | planned                                                                      |
| [Signed full-app self-updates](#signed-full-app-self-updates)                                | Deno runtime, denext | builds on deno#36421; ours planned                                           |
| [Reliability fixes](#reliability-fixes)                                                      | laufey               | planned                                                                      |
| [Build fixes](#build-fixes)                                                                  | laufey               | [laufey#85](https://github.com/littledivy/laufey/pull/85)                    |
| [A minimal environment for spawned programs](#a-minimal-environment-for-spawned-programs)    | Deno runtime         | planned                                                                      |
| [Turning a baked idle trim off](#turning-a-baked-idle-trim-off)                              | Deno runtime         | planned                                                                      |
| [Cargo-style concurrency locks](#cargo-style-concurrency-locks)                              | Deno CLI             | proposed in deno#36943                                                       |

The [Desktop apps](/docs/desktop) guide covers each of these from the page's side.

### A stable app origin

- **What:** `desktop.app.origin` (`myapp://app`) serves the app from a custom scheme. A scheme
  handler bridges each request into `Deno.serve` over an in-process memory transport
  (`DENO_SERVE_ADDRESS=memory:<name>`), and WebSockets go through a loopback relay that accepts an
  upgrade only when the `Origin` header is byte-exact to the app origin (403 otherwise, 400 for a
  non-upgrade request, 421 for another host on the scheme). The page is a secure context, `fetch`
  streams, and cross-origin requests carry `Origin: myapp://app`.
- **Why:** the loopback origin changes every launch, so web storage was wiped each time
  (deno#35444), and Clerk's Frontend API answers `origin_invalid` for it while it accepts
  `myapp://app`. Two hardening fixes ride along: an absolute-form request target over TCP can't
  claim an `http+memory:` URL (400), and the relay times out a request head that never arrives.
  denext's bridge trusts a request only when `Deno.serve` reports the memory transport, never from
  the URL. The runtime marks what its relay forwards (`x-deno-desktop-relay`, stripped from client
  input); on such a request denext accepts only a WebSocket upgrade with the exact `Origin`, never
  serves `/_denext/desktop/*` and never injects the per-launch token.
- **Layer:** Deno runtime; denext writes the origin into the package (an embedded
  `.deno-desktop/app.json`, so the stock CLI can carry it) and gates its bridge on the transport.
- **Upstream:** the memory transport is ported from
  [denoland/deno#35675](https://github.com/denoland/deno/pull/35675); the configured origin is
  planned.

### The navigation guard

- **What:** a top-level navigation in an app window to an origin other than the app's (a link,
  `location = …`, a form, a server redirect, `window.open()`, `target="_blank"`) never loads in the
  window (from runtime 2.9.7-denext.18, laufey API 48). An `http(s)` destination opens in the system
  browser through laufey's checked open-external path; anything else (`file:`, a custom scheme,
  `data:`) is dropped. The window may load the origin the runtime navigated it to, the app origin, a
  development run's dev server and `desktop.app.allowedNavigationOrigins` (exact origins, carried in
  `.deno-desktop/app.json`). Subframes are left to the page's CSP.
- **Why:** the page-side interceptor caught only user-initiated link clicks, so a script
  navigation, a redirect or a form could replace the app's page with a remote one in a window that
  holds the app's capabilities and storage.
- **Layer:** laufey decides natively on every backend: CEF `OnBeforeBrowse` (main frame),
  WKWebView `decidePolicyForNavigationAction` (main frame), WebView2 `NavigationStarting` (main
  frame only), each asked again per redirect. WebKitGTK's navigation policy names no frame, so its
  backend refuses the main frame's response instead (after any redirect): the request has been
  sent, but nothing from the response is shown or run. While an `onWillNavigate` handler is
  subscribed and leaves a navigation to the guard, WebKitGTK decides a page with no child frames
  at the navigation action instead, before anything loads; with no handler the guard still
  refuses at the response. The Deno runtime passes the allowed origins
  at startup; denext writes `allowedNavigationOrigins` into `app.json`.
- **Upstream:** planned.

### Custom schemes as secure origins

- **What:** a scheme the embedder registers (`myapp`, not only the built-in `app`) is a real
  origin on WKWebView, WebKitGTK, WebView2 and CEF: `location.origin` is `myapp://app`, it is a
  secure context, same-origin `fetch` streams, cross-origin requests carry the `Origin` header
  with CORS applied, and `localStorage` and IndexedDB are per origin. The handler is registered
  before the first window, because WebKit reads it when the web view is created.
- **Why:** laufey accepted any scheme name but served only `app` as an origin, so the stable
  origin above had nothing to stand on. The same change fixes two existing bugs: WebKitGTK sent
  responses with no MIME type, and CEF passed the charset as the MIME type.
- **Layer:** laufey.
- **Upstream:** [littledivy/laufey#84](https://github.com/littledivy/laufey/pull/84), "serve
  embedder-registered custom schemes as secure origins on every backend" (open). It includes and
  credits the CEF sub-process fix of [laufey#34](https://github.com/littledivy/laufey/pull/34) by
  @yyq1025.

### Request and response bodies on Linux

- **What:** on WebKitGTK, a custom-scheme request's body reaches the runtime, and a response body
  is a pollable in-memory stream instead of a pipe.
- **Why:** every `POST`, `PUT` or `PATCH` to the app on Linux arrived with an **empty body**, so
  Server Actions and API routes got nothing. On the way back, the pipe's blocking write stalled
  the runtime's event loop as soon as 64 KiB sat unread. Now writes never block, and a response
  past 64 MiB unread fails cleanly.
- **Layer:** laufey.
- **Upstream:** request bodies in
  [littledivy/laufey#86](https://github.com/littledivy/laufey/pull/86), "forward custom-scheme
  request bodies on WebKitGTK" (open); the non-blocking response body is planned.

### Per-app persistent storage

- **What:** each app's web storage (`localStorage`, IndexedDB, cookies, the HTTP and Cache Storage
  caches) lives in its own profile directory, chosen from the app identifier, on every backend,
  and survives a relaunch.
- **Why:** CEF used a fresh temporary profile per process (`/tmp/laufey_cef_<pid>`), so nothing
  persisted. WebView2 used `<exe>.WebView2` next to the host executable, shared by every app on
  that host and possibly read-only in an install directory. WKWebView keyed the store by the host
  bundle, shared by every app on it, and WebKitGTK kept cookies in memory only. A desktop app that
  forgets its sign-in at every launch isn't at Electron parity.
- **Layer:** laufey (`LAUFEY_APP_ID` / `LAUFEY_DATA_DIR`), Deno runtime (hands every backend the
  identifier).
- **Upstream:** [littledivy/laufey#88](https://github.com/littledivy/laufey/pull/88), "per-app
  persistent web data directories on every backend" (open); the Deno side is planned.

### The launch configuration file

- **What:** the backend reads `laufey-launch.json` next to the executable (`Contents/Resources` in
  a macOS bundle) for the app id, custom schemes, data directory, the DevTools setting and, for
  CEF on Linux, whether the app requires Chromium's sandbox (`requireSandbox`); an environment
  variable still wins, except where the shipped file locks a setting down. denext's packager
  writes it into every package.
- **Why:** these settings are needed before the runtime loads: CEF reads its schemes and profile
  while it initializes, WebKitGTK sets the Wayland `app_id` in `main()`. The only channel was
  `LAUFEY_*` environment variables, and an app started directly (Explorer, the Start menu, the
  Dock, a desktop shortcut, `exec`) has no launcher to set them. The runtime also stopped calling
  `setenv` for its own variables (an environment overlay instead), because `setenv` while the
  host's UI thread runs races `getenv`, which is undefined behavior on glibc.
- **Layer:** laufey (the file), Deno runtime (the overlay), denext (writes the file).
- **Upstream:** [littledivy/laufey#87](https://github.com/littledivy/laufey/pull/87), "read
  launch configuration from laufey-launch.json next to the executable" (open); the overlay is
  planned.

### The app identifier

- **What:** `desktop.app.identifier` (reverse DNS) reaches every launch path as `LAUFEY_APP_ID`,
  and sets the Linux `app_id` / `WM_CLASS`. An app origin requires an identifier.
- **Why:** storage, login items, scheme ownership and notifications all key off a stable app id;
  without one, apps on the same host shared state. On Wayland the window also showed a generic
  icon instead of the app's.
- **Layer:** Deno runtime.
- **Upstream:** the Wayland part is a port of
  [denoland/deno#35662](https://github.com/denoland/deno/pull/35662) by Leo Kettmeir
  (@crowlKats), kept under his authorship; the rest is planned.

### Deep links, opened files and single instance

- **What:** `openurl`, `openfile` and `secondinstance` events plus `Deno.desktop.launchUrls` /
  `launchFiles` for the ones that started the app; `desktop.app.singleInstance` hands a second
  launch to the running app (a `flock` plus a Unix socket that checks the peer's uid; on Windows a
  named pipe with a per-user DACL). denext surfaces them as `onDeepLink` and `onOpenFile`, pulled
  by the page so a reconnect never replays one twice.
- **Why:** stock Deno Desktop declared `DesktopEvent::OpenUrl` and never emitted it, so OAuth
  callbacks, magic links and "open with" did nothing, and a second launch opened a second copy of
  the app.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** built on [littledivy/laufey#77](https://github.com/littledivy/laufey/pull/77)
  (`on_open_url`, by @diegoholiveira, open), cherry-picked with his authorship. The Windows and
  Linux routing and the single-instance lock are planned; that pull request waits on #77 and #87.

### Scheme registration with the OS

- **What:** `Deno.desktop.getSchemeOwner` and `registerScheme({ force })`, plus a first-launch
  registration that runs only when the scheme is unowned or already the app's: Windows `HKCU` with
  an owner marker (the user's `UserChoice` is read, never written), macOS LaunchServices, Linux a
  hidden XDG `.desktop` entry with `xdg-mime`, then KDE's `kbuildsycoca6` / `kbuildsycoca5` where
  installed (it rebuilds Plasma's service cache after the registration, so the first link on
  Plasma reaches the app without a re-login). The Windows `.msi` writes the same keys at install.
- **Why:** a deep link only reaches an app the OS knows about, and on Windows a link clicked
  before the app's first launch failed until the installer registered it. Registration must never
  take a scheme another app owns.
- **Layer:** Deno runtime.
- **Upstream:** planned.

### Native passkeys

- **What:** `Deno.desktop.passkeys` (`capabilities`, `create`, `get`) runs WebAuthn through the
  OS platform authenticator: macOS AuthenticationServices (Touch ID, iCloud Keychain, security
  keys) and Windows Hello (`webauthn.dll`); Linux reports `not_supported`. The request and
  response envelope is the one of `@clerk/electron-passkeys`, so with `denext/desktop/clerk`,
  `@clerk/electron/passkeys` runs unchanged.
- **Why:** the web engine's own WebAuthn can't serve a relying party on the web (`example.com`)
  from a page at `myapp://app` or a loopback origin: the RP ID must match the page's origin.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### OS sign-in sessions and main-thread code

- **What:** `Deno.desktop.authSession` runs a browser sign-in in the OS's own session,
  `ASWebAuthenticationSession` anchored to the app's window on macOS, ending at a custom-scheme
  (or, on macOS 14.4+, https) callback. Windows and Linux have no OS equivalent and answer
  `not_supported`, so denext's `openAuthSession` falls back to the system browser (RFC 8252).
  denext runs `openAuthSession`'s custom-scheme sign-in in it on macOS (`preferEphemeral` makes it
  ephemeral) and, where the system browser has the sign-in, shows the page a Cancel overlay, since
  the browser reports no cancellation. When the page cancels, the timeout passes or the starting
  page goes away, denext closes the sheet with `Deno.desktop.authSession.cancel()`.
  `Deno.desktop.runOnMainThread` calls native code on the
  app's UI thread, which a `defineDesktopExtension` reaches as `ctx.runOnMainThread` (full trust:
  it is FFI and needs `--allow-ffi`; `unsupported` on the stock runtime).
- **Why:** sign-in should look and behave like the platform's, share its cookies and close itself
  when the provider redirects back. AppKit APIs must be called on the main thread, and laufey's
  existing UI-task hook forgot a task posted after the event loop ended, so a caller waiting on
  one during quit hung, and the shutdown with it. The new dispatcher runs each task exactly once,
  or reports that it could not.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** the UI-thread hop builds on
  [littledivy/laufey#79](https://github.com/littledivy/laufey/pull/79) (`run_on_ui_thread`, by
  Kenta Moriuchi, @petamoriken, open), cherry-picked with his authorship; the rest is planned.

### The window API

- **What:** maximize, minimize and fullscreen with events, minimum and maximum size,
  `getBounds` / `setBounds` / `getNormalBounds`, `Deno.desktop.screens()` and display changes,
  title-bar styles and the traffic-light position, Mica / Acrylic and vibrancy, a cancelable
  `close` event, `Deno.desktop.quit()` (cancelable, like Electron's `app.quit()`),
  `quitOnLastWindowClosed`, and `windowCapabilities()` to ask what the current backend supports.
- **Why:** stock Deno Desktop had none of the window state, size limits or screens, could not
  cancel a close (an editor couldn't ask "save changes?"), and `quit()` had no op. Along the way:
  a tray-only app is kept alive and revealed correctly, and on WebView2 the tray's message window
  moved to the UI thread: created on the runtime thread, which never pumps messages, tray clicks
  and the tray menu never arrived
  ([denoland/deno#36778](https://github.com/denoland/deno/issues/36778)).
- **Layer:** laufey, Deno runtime, denext (`denext/desktop/window`).
- **Upstream:** built on [denoland/deno#36761](https://github.com/denoland/deno/pull/36761)
  (`devicePixelRatio`, inner and outer size, by Kenta Moriuchi),
  [denoland/deno#36789](https://github.com/denoland/deno/pull/36789) (`desktop.initialWindow`, by
  Sasivarnan R), [littledivy/laufey#80](https://github.com/littledivy/laufey/pull/80) (Kenta
  Moriuchi) and [littledivy/laufey#81](https://github.com/littledivy/laufey/pull/81) (Sasivarnan R),
  all open and cherry-picked with their authorship. Ours is planned.

### The macOS hidden mode

- **What:** `macosHiddenMode` on a `BrowserWindow` (and `desktop.initialWindow.macosHiddenMode`
  in deno.json or `.deno-desktop/app.json`): `"invisible"` (the default) hides a window by keeping
  it ordered in but invisible (transparent, clicks passing through, never key or main, out of
  window cycling, Mission Control, the Window menu and screen sharing); `"orderOut"` really removes
  it. A full-screen window is always ordered out. While an invisible-hidden window is open the app
  holds an App Nap activity, and occlusion is ignored for its view. Creation time only; other
  platforms ignore it.
- **Why:** macOS throttles the page of a window that is ordered out, whatever the page asks, so a
  hidden window doing the app's background work with `backgroundThrottling: false` lost its timer
  rate. Kept ordered in and invisible, it keeps full rate; `"orderOut"` is there for a window
  that should leave the screen completely and may be throttled.
- **Layer:** laufey (`MacosHiddenMode`), Deno runtime.

### Embedded web views: keyboard and focus

- **What:** for a `Deno.WebView` (`createWebView`): `blur()` returns the keyboard to the window's
  page without activating the app or reordering windows; a `forwardKeys` entry starting with `!`
  (`"!CmdOrCtrl+W"`, the `!` counted in the 64 characters) is matched before the app menu's
  accelerators, where plain entries come after them; `"key"` events carry `type: "keydown"` or
  `"keyup"` (a forwarded keydown's keyup, and a keyup for every key still down when the view loses
  the focus); `"focus-change"` carries `reason: "hidden"` or `"blur"` when the app took the focus
  away, and hiding a focused view gives the keyboard back to the page. `webViewCapabilities()`
  reports `blur`, `keyUp` and `forwardKeysBeforeMenu`. `evaluate()` runs in the isolated world
  even under a page CSP that refuses `eval` (on WKWebView and WebKitGTK through the engine's own
  evaluate, where a promise result isn't awaited).
- **Why:** an app that embeds another site needs to take the keyboard back (an address bar, a
  shortcut that closes the view), to see a forwarded key's release so a held shortcut doesn't
  stick, and to keep a shortcut such as Cmd+W for itself even when the menu binds it.
- **Layer:** laufey, Deno runtime. `denext/desktop/window` passes `forwardKeys` entries through,
  so a `!` entry works there; `blur()`, keyups, the `reason` and the three capability keys are
  the runtime's own API ([Desktop apps](/docs/desktop#desktop-web-views-keys)).

### Title bar preferences

- **What:** `Deno.desktop.titleBarPreferences()` and its `titlebarpreferenceschanged` event: how
  the user set up title bars — the window buttons on each side and their
  order, the double-click action, the colour scheme, the accent colour, the title bar font. On
  Linux it reads xdg-desktop-portal's Settings first (Plasma's portal reports KWin's button order;
  GNOME's, `button-layout`), then GSettings, then GTK's defaults, and follows `SettingChanged`
  live; macOS reports the traffic lights on the left and `AppleActionOnDoubleClick`; Windows the
  caption buttons on the right.
- **Why:** windows with a frame already look like the rest of the desktop (the compositor draws
  it on KWin, Sway and X11; GTK's own header bar on GNOME), but a page that hides its title bar
  and draws its own had nothing to match. `denext/desktop/window`'s `getTitleBarPreferences()`
  and `makeWindowDraggable` (its double click) use it.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Overlay windows, tray events and the activation policy

What a transparent, click-through desktop companion and a tray-first app need, in Electron's names
so denext binds them as they are (runtime `3.0.0-denext.6`, laufey API 50):

- **Overlay windows.** `BrowserWindow.setIgnoreMouseEvents(ignore, { forward })` (click-through;
  with `forward` the page still hears pointer moves on macOS), `setHitRegion(rects | null)` (only
  these rectangles, in CSS pixels, take the mouse: macOS follows the cursor, Windows a transparent
  window style on a cursor timer, Linux the input shape), `setVisibleOnAllWorkspaces(visible, {
  visibleOnFullScreen })`, `setSkipTaskbar(skip)` and `setAlwaysOnTop(flag, level)` with
  Electron's levels (`"floating"`, `"status"`, `"pop-up-menu"`, `"screen-saver"`, …; every level
  on macOS, one floating level on Windows and Linux). New windows take `show: false` (created
  hidden, no flash), `overlay: true` (a wlr-layer-shell surface on wlroots compositors, KDE Plasma
  and COSMIC; an ordinary window elsewhere) and `skipTaskbar`; `transparent` now works on
  Windows' WebView2 too. `windowCapabilities()` reports each (`clickThrough`, `hitRegion`,
  `visibleOnFullScreen`, `layerShell`, `activationPolicy`, `nonActivating`, `textToSpeech`, …).
  denext's `denext/desktop/window` calls feature-detect them.
- **Tray events.** Every click is a `"click"` `TrayMouseEvent` with `button`, `modifiers`, `x` /
  `y` and `double`; a right click is also `"contextmenu"`, a middle click `"auxclick"`, a double
  click `"dblclick"`, and hover `"mouseenter"` / `"mouseleave"` (macOS, Windows).
  `tray.popUpMenu()` opens the menu at the icon, and `Deno.Tray.capabilities()` says which events
  and data this OS delivers. On Linux a session with a StatusNotifierWatcher gets laufey's own
  StatusNotifierItem, so clicks arrive there too. denext hands them on by their DOM names, with
  `click` the primary button's (`tray.on(type, handler)` in `denext/desktop/app`).
  `Tray.attachPanel` creates its panel hidden and off the taskbar, toggles it on a plain left click
  only, and places it from the icon and the display's work area.
- **The activation policy.** `Deno.dock.setActivationPolicy("regular" | "accessory" |
  "prohibited")` and `getActivationPolicy()` (macOS). The launch file's `"activationPolicy"`
  (`LAUFEY_ACTIVATION_POLICY` for an unpackaged run) is the policy the host starts in, so an
  accessory app shows no Dock icon from its first frame; laufey's hosts used to force regular at
  launch. denext writes it from `desktop.app.activationPolicy`, or `"accessory"` for
  `desktop.app.dock: false`, and only for a runtime that reads it.
- **Text to speech.** `Deno.desktop.speech.speak(text, { voice, lang, rate, pitch, volume })`
  resolves when the utterance ends (also when cut off), `stop()`, `voices()`: AVSpeechSynthesizer,
  SAPI, speech-dispatcher (which the `.deb` / `.rpm` recommend, with gtk-layer-shell). `speak()`
  in `denext/mobile` uses it where the window has no Web Speech (WebKitGTK).

### Device-independent sizing on Windows

- **What:** window sizes, positions and size limits are the page area in device-independent
  pixels on every backend, as documented.
- **Why:** WebView2 sized the outer window rectangle in physical pixels (asking for 900×700 gave
  an 884×661 page), and CEF on Windows and macOS sized the whole window. WebView2 now converts all
  window geometry with the window's DPI and handles `WM_DPICHANGED`.
- **Layer:** laufey; denext gates its drag-region scaling on the `dipGeometry` capability.
- **Upstream:** planned.

### Streaming on WebView2

- **What:** a custom-scheme response that stays open (Server-Sent Events, a streamed `fetch`, a
  long `XMLHttpRequest`) reaches the page as it is written. A document-start shim tags same-origin
  requests and the runtime posts their bodies to the page under a 4 MiB credit window, capped at
  64 MiB, without ever blocking the runtime's write.
- **Why:** WebView2 reads a custom-scheme response stream to its end before the page sees a byte
  ([MicrosoftEdge/WebView2Feedback#3519](https://github.com/MicrosoftEdge/WebView2Feedback/issues/3519)),
  so an SSE stream never arrived, and with it denext's live bridge events on Windows. WKWebView,
  WebKitGTK and CEF already streamed.
- **Layer:** laufey.
- **Upstream:** planned.

### Drag and drop

- **What:** `dragenter` / `dragover` / `dragleave` / `drop` with the dropped files' native paths,
  and `startDrag({ files, icon })` to drag files out of the app.
- **Why:** a web page sees dropped files only as `File` objects without paths, and can't start a
  drag of real files to the Finder or Explorer; editors and file managers need both.
- **Layer:** laufey, Deno runtime, denext (drops pulled by the page, drag-out confined to what the
  app may read).
- **Upstream:** planned.

### The window order and the pointer

- **What:** `Deno.desktop.windowOrder()` lists the app's on-screen windows as the OS stacks them,
  front to back, and `Deno.desktop.pointer()` answers where the pointer is on the screen, which
  mouse buttons are held and which window of the app a click there would reach, asked of the OS
  at each call. Both are `null` on Wayland, where no client is told either
  (`windowCapabilities().windowOrder` / `.pointer`).
- **Why:** an app with several windows could only guess which one is in front, from the order
  they were focused in (wrong for a window raised without the focus, an always-on-top window, or
  another app's window in between), and a page hears the pointer only inside its own window, so a
  drag from one window of the app to another could not be followed.
- **Layer:** laufey (AppKit's window list and mouse location, `EnumWindows` / `GetCursorPos` /
  `WindowFromPoint`, the X server's root window), Deno runtime, denext (`getWindowOrder`,
  `getPointer`, `startDragSession` / `onDragSession` in `denext/desktop/window`).
- **Upstream:** not proposed.

### What runs in a terminal

- **What:** `Deno.Pty.foreground()` names the process in a terminal's foreground (the command a
  shell is waiting for, or the shell at its prompt) with its process group, name, arguments and
  working directory, and `Deno.Pty.ttyName` the terminal device. macOS and Linux read the
  terminal's foreground process group; Windows, which has none, finds the process in the tree
  below the terminal's program. On Windows ConPTY, `SIGHUP` closes the pseudo-console
  (`ClosePseudoConsole`) with a grace period before forceful termination, and `SIGINT` sends
  `Ctrl+C` (`0x03`).
- **Why:** a terminal app shows what each tab runs. The runtime holds the terminal's master
  descriptor and never exposed it, so an app had to call `proc_pidinfo` over FFI on macOS, read
  `/proc` on Linux, and had nothing on Windows.
- **Layer:** Deno runtime (`ext/pty`), denext (`ptyInfo` in `denext/desktop/client`).
- **Upstream:** not proposed (`Deno.openPty` itself is this runtime's).

### Native file dialogs

- **What:** `Deno.desktop.dialog.showOpenDialog` / `showSaveDialog`: the OS's own panels,
  cancelable with an `AbortSignal`, never blocking the runtime (on Windows they run on laufey's
  own STA thread).
- **Why:** stock Deno Desktop had only `alert` / `confirm` / `prompt`. Without the runtime, denext
  falls back to shelling out to osascript (macOS) or PowerShell (Windows); on Linux the dialogs are
  only the runtime's.
- **Linux:** the desktop's own dialog through xdg-desktop-portal's FileChooser, called directly (not
  only inside Flatpak / Snap), wherever the portal offers one; GTK's chooser where it doesn't (a
  wlroots desktop with only `xdg-desktop-portal-wlr`). `platformFeatures().fileChooser` says which,
  `fileChooserReason` why GTK's.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Native message boxes

- **What:** `Deno.desktop.dialog.showMessageBox([window,] options)` (from `3.0.0-denext.16`, laufey
  API 54): the OS's own message box (NSAlert, TaskDialogIndirect, GtkMessageDialog) with the app's
  button labels and Electron's options (`message`, `detail`, `title`, `type`, `buttons`,
  `defaultId`, `cancelId`, `window`). It resolves `{ response, cancelled }`: the pressed button's
  index, or `cancelId` (else -1) with `cancelled: true` when the box was dismissed without a
  button. Without a window it is app-modal and needs no window open. It never blocks the runtime,
  and several may be open at once. `windowCapabilities().messageDialogs` says whether it works; the
  Winit backend, or no display, rejects with an `Error`.
- **Why:** stock Deno Desktop had only the page's `alert` / `confirm`, which need a window, so a
  quit guard or a tray app with every window closed couldn't ask the user anything.
- **Layer:** laufey, Deno runtime.
- **Upstream:** planned.

### Page downloads

- **What:** a page's `<a download>`, a `Content-Disposition: attachment` response or a blob export
  opens the platform's save dialog on every backend (from `2.9.7-denext.22`), only for the app's
  own origins, with a sanitized file name and at most three save dialogs per window in 10 s.
  From `3.0.0-rc.4` that includes a custom-scheme app origin (`desktop.app.origin`, such as
  `myapp://app`) on every backend: WebKit (WKWebView on macOS, WebKitGTK on Linux) downloads its
  `Content-Disposition: attachment` responses, and CEF and WebView2 its `<a download>` links;
  before, each of those opened no save dialog.
- **Why:** under the stock runtime such a download is inert or cancelled, so an app's "Export" or
  "Download" button does nothing in the window, though it works in a browser.
- **Layer:** laufey.
- **Upstream:** planned.

### Microphone and camera

- **What:** every `getUserMedia` request goes to the backend, which decides it once and refuses
  it by default (from `3.0.0-denext.10`, laufey API 53). The launch file's `mediaCapture` key
  (`{ "microphone": [origins], "camera": [origins] }`, exact `scheme://host[:port]` origins) grants
  those origins the kinds it lists. A request from a sub-frame of another origin than the
  top-level document's, from an opaque origin, or for screen capture (`getDisplayMedia`) is always
  refused, and an allowed one still meets the OS's consent (macOS's privacy prompt, Windows'
  privacy switch). On Linux WebKitGTK does not say which frame asks, so a sub-frame the page
  delegates the device to (`allow="microphone"`) gets it. denext's packager writes the grant for
  the app origin alone when `desktop.capabilities.microphone` / `camera` is on, with the macOS
  usage strings and entitlements, and refuses to package either on a runtime that doesn't
  grant capture; `deno
  desktop` writes it from deno.json's `desktop.app.mediaCapture`. In a denext app that deno.json
  key has no effect: denext writes `laufey-launch.json` after `deno desktop` and replaces whatever
  `mediaCapture` it held with its own grant, the app origin alone for the kinds
  `desktop.capabilities` turns on (none when neither is on), so no other origin can be granted.
  `denext desktop package` warns, and `denext doctor` reports it, when deno.json sets a different
  grant.
- **Why:** before it, each engine asked (or refused) by its own rules, for whatever origin asked,
  so a page the window navigated to could reach the device as easily as the app's own. A grant
  names the app's own documents and nothing else, and nothing is remembered between requests.
- **Layer:** laufey (the decision and the launch key), Deno runtime (`desktop.app.mediaCapture`),
  denext (writes the grant, the usage strings and the entitlements).
- **Upstream:** planned.

### The secure store on Linux

- **What:** `Deno.desktop.secureStore`: `get` / `set` / `delete` of a small secret per (service,
  account) in the Secret Service through libsecret (`libsecret-1.so.0`, loaded at run time),
  with the state around it read over D-Bus first: no provider ("install gnome-keyring", "enable
  KWallet's Secret Service"), a locked keyring no one here can unlock (refused at once) or an
  unlock prompt nobody answers (refused after the timeout) reject `SecureStoreUnavailable` with
  the reason. Never a plaintext fallback, and a locked item is never `null`. When another daemon
  takes the Secret Service's name over (a second gnome-keyring daemon), the next call opens a
  session with the new owner (from `2.9.7-denext.13`; before, writes failed until a restart).
- **Why:** denext's `secure-store` ran `secret-tool`, which a stock Ubuntu desktop doesn't ship, and
  told a locked keyring from a missing item only by parsing its output. That path is gone: on Linux
  the secure store is the runtime's alone, and a `.deb` / `.rpm` with `secure-store` on depends on
  libsecret itself (`libsecret-1-0` / `libsecret`). Items keep the `service` / `account`
  attributes `secret-tool` wrote, so values stored before stay readable. From `3.0.0-denext.1`
  each item also carries the app id (`laufey-app-id`, the packaged app's `desktop.app.identifier`),
  because the Secret Service doesn't keep one user's programs apart: two apps using the same service
  and account no longer read and overwrite each other's secret. An item an older build wrote under
  the shared attributes moves into the app's namespace on the app's first lookup of it during its
  first run of the updated build (a `.laufey-secret-store-v2` marker in the app data directory ends
  that run's window), and only when the app had run here before, so a newly installed app never
  takes another app's item. An app without an identifier has no namespace: it neither moves nor
  sees the shared items.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### The secure store on macOS

- **What:** `Deno.desktop.secureStore` on macOS (from `2.9.7-denext.13`): a generic password per
  (service, account) that the app's own process writes through Security.framework. With a
  provisioning profile that grants a keychain access group it goes to the data-protection
  keychain, in the app's access group; otherwise to the login keychain with an access list whose
  only trusted application is the app (its designated requirement, so updates signed by the same
  identity keep access). `set` and `delete` never prompt (a locked keychain rejects
  `SecureStoreUnavailable`); `get` may (a locked keychain, a rebuilt ad-hoc app) and rejects after
  its timeout. An item another program wrote for the same service and account is never read
  (`null`) and makes `set` reject until it is deleted. The login keychain's access list guards
  reads, not writes: another program of the same user can replace an item's value or plant one
  without a prompt, and macOS stamps the writer's partition on it. An app signed by a team
  (Developer ID, development, App Store) checks that partition on every lookup and store, so it
  reads such an item as not there and refuses to store into it; an ad-hoc signed build can't tell
  it from its own earlier build (macOS's prompt); an unsigned build shares its partition with every
  unsigned program and has no protection against another program's writes. A delete macOS refuses
  without asking (an ad-hoc CEF bundle isn't always the item's owner) empties the item instead,
  which then reads as not there.
- **Why:** denext's `secure-store` wrote macOS items with `/usr/bin/security`, which the item then
  trusts, so any program of the same user could read them back with `security find-generic-password
  -w`, without a prompt. Now another program gets macOS's prompt, never the secret, and a signed app
  never reads a value another program put there. denext moves the items it wrote that way on their
  first read (read with `security`, stored in the runtime's store, then deleted), so a signed-in
  user stays signed in; a runtime without the store keeps the `security` path.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### The secure store on Windows

- **What:** `Deno.desktop.secureStore` on Windows (from `3.0.0-denext.25`, laufey 0.8.1): a
  generic credential per (service, account) in the Credential Manager, written by the app's own
  process (`CredWriteW` / `CredReadW` / `CredDeleteW`, kept for this user on this machine, not
  roamed), which Windows encrypts with the user's DPAPI key. Each credential's name carries the app
  id (the packaged app's `desktop.app.identifier`), so one app never reads or overwrites another's
  item. A value up to 64 KiB is split over several credentials (a reader sees the whole old value
  or the whole new one); a larger one is refused. Nothing prompts or waits; a logon session with
  no credential store (a service, an SSH key logon) rejects `SecureStoreUnavailable` with the
  reason, never a plaintext fallback.
- **Why:** the runtime had no Windows store, so denext's `secure-store` ran the WinRT
  `PasswordVault` through Windows PowerShell, which meant baking `--allow-run` of PowerShell, a
  script interpreter: full trust for any code in the app. With the runtime's store denext bakes no
  program on Windows. The values keep denext's base64 form, and an item an older denext wrote to
  the `PasswordVault` (resource = service, user name = key) moves into the Credential Manager on
  the app's lookup of it during its first run of the updated build (the Linux rule: a
  `.laufey-secret-store-v2` marker in the app data directory ends that run's window, and only an
  app that had run here before, with an identifier, moves anything). A key the app first reads
  after that run stays in the `PasswordVault`, which the app no longer reads.
- **Layer:** laufey, denext.
- **Upstream:** planned.

### Baked capabilities

- **What:** the embedded `.deno-desktop/app.json` takes `"capabilities": string[]` (from
  `3.0.0-denext.16`): the desktop capabilities the app's packaging baked in. The runtime knows
  `"secureStore"` and `"systemStats"`, and ignores a name it doesn't know, so a newer packager can
  bake one an older runtime has no API for. `Deno.desktop.secureStore` and
  `Deno.desktop.systemStats` answer when their capability is baked **or** an unscoped
  `--allow-sys` is granted; with neither they reject `NotCapable`, naming both fixes. denext writes
  the list from `desktop.capabilities` on a runtime that reads it, and then bakes no
  `--allow-sys` for the secure store.
- **Why:** the store is shared by every app of the user, so it was gated on the whole `sys` grant:
  an app that wanted a keychain had to grant every other `sys` read too.
- **Layer:** Deno runtime, denext.
- **Upstream:** planned.

### System stats

- **What:** `Deno.desktop.systemStats.createSampler()` (from `3.0.0-denext.16`) returns a sampler
  whose `stats({ perCore })` resolves to `{ at, cpu: { total, cores? }, gpu: { utilization,
  devices? }, memory: { pressure, usedBytes?, totalBytes? } }` (percent figures 0-100 with one
  decimal, `null` when unknown) and whose `onStats(cb, { intervalMs, perCore })` calls back every
  `intervalMs` (at least 1000) until unsubscribed; `close()` stops it. Each sampler keeps its own
  previous CPU snapshot, so its CPU figure is the share since its previous sample. It samples only
  on a call or a tick, with no background thread, and skips a tick while the app has windows and
  every one is hidden. macOS reads Mach and IOKit, Linux `/proc` plus amdgpu and NVIDIA's NVML,
  Windows the system-time, memory and PDH GPU counters. Aggregate figures only: no per-process
  data, host names or device serials. It needs the baked `systemStats` capability or an unscoped
  `--allow-sys`, and no other permission.
- **Why:** a desktop app that shows the machine's load had to read `/proc` under `--allow-read`,
  run `ioreg` or `nvidia-smi` under `--allow-run`, or reach Mach and IOKit through `--allow-ffi`.
- **Layer:** Deno runtime, denext (`system.stats` / `system.onStats`).
- **Upstream:** planned.

### The rich clipboard

- **What:** `Deno.desktop.clipboard` reads and writes text, HTML and PNG images, lists
  `availableFormats()` and fires a `change` event.
- **Why:** the stock clipboard was text only, so copying a table as HTML or pasting a screenshot
  needed the web clipboard, with its focus and permission rules.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Global shortcuts

- **What:** `Deno.desktop.shortcuts.register(accelerator)` binds a system-wide hotkey with the
  OS's own API (Carbon on macOS, `RegisterHotKey` on Windows, X11 key grabs or the XDG
  GlobalShortcuts portal on Wayland), with typed errors for invalid, conflicting or denied keys.
- **Why:** "show the quick-entry window" from any app is a standard Electron feature
  (`globalShortcut`) with no web equivalent.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Launch at login

- **What:** `Deno.desktop.launchAtLogin.get()` / `set(enabled)`: `SMAppService` on macOS 13+, the
  `HKCU` `Run` key on Windows, an XDG autostart entry on Linux, named after the app id. It reports
  `requires-approval` when macOS waits for the user.
- **Why:** start-with-the-session is another Electron staple (`app.setLoginItemSettings`).
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### DevTools control

- **What:** `Deno.desktop.devtools` and per-window open / close / toggle / is-open, and an
  app-wide switch: with DevTools off (`"inspectable": false`), `openDevtools()` does nothing. denext
  turns them on in `denext desktop dev` and off in a packaged app unless `desktop.inspectable` is
  `true`.
- **Why:** a shipped app should not hand every user a web inspector, and a developer needs one in
  development.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Menus, accelerators and close events

- **What:** menu `accelerator`s work on every backend (`menuCapabilities()` says what each
  supports), `showContextMenu` resolves with the chosen item (`null` when dismissed) and fires
  `contextmenuclose`, and the Dock badge clears with `setBadge(null)`.
  From `3.0.0-denext.16` (laufey API 55) every application-menu click also reaches the app as
  `Deno.desktop`'s `"menuclick"` (`{ id, windowId }`), after the window's own `"menuclick"`, with
  the window that set the menu open or not.
- **Why:** accelerators were bound on macOS only, a context menu gave no answer when dismissed,
  and `setBadge(null)` showed the text "null" because the op coerced its argument to a string. The
  menu's clicks came only through the window that set it, so on macOS an app kept running with its
  windows closed had a menu bar whose items did nothing.
- **Layer:** laufey, Deno runtime, denext (`denext/desktop/app`).
- **Upstream:** planned.

### Progress on the app's icon

- **What:** `Deno.dock.setProgress(value, mode?)` (from `3.0.0-denext.37`, laufey API 61) puts a
  progress bar on the app's icon, as a browser shows a download. `value` runs from 0 to 1
  (clamped; `NaN` or an unknown `mode` is a `TypeError`), `null` or `undefined` removes it, and
  `mode` is `"normal"` (the default), `"indeterminate"`, `"error"` or `"paused"`. It is app-scoped
  like `setBadge`: it needs no window, so a tray app with none open shows it too.
  `Deno.desktop.platformFeatures().progress` says how it shows: `"dock"` on macOS (the Dock tile
  draws the icon with the bar along its bottom, under the badge: red for `"error"`, yellow for
  `"paused"`, a moving segment for `"indeterminate"`), `"taskbar"` on Windows (the taskbar
  button's progress on every top-level window, applied again when the shell makes a new button: a
  window opened later, an Explorer restart), `"launcher-entry"` on Linux where a dock reads
  `com.canonical.Unity.LauncherEntry` (no colours, and `"indeterminate"` shows no bar), and `null`
  elsewhere, with `progressReason` saying why.
- **Why:** a long download, export or sync should show on the icon while the window is hidden or
  behind others, as Electron's `setProgressBar` does.
- **Layer:** laufey, Deno runtime, denext (`setProgress` in `denext/desktop/app`, `app.setProgress` in `desktop.ts`, and `appCapabilities().progress` / `progressShows` / `progressReason`).
- **Upstream:** planned.

### Notifications

- **What:** `Notification` takes `actions` and `data` and fires a separate `action` event;
  `Deno.desktop.notifications` adds `schedule({ at })`, `getScheduled()`, `cancel(tag)`,
  `capabilities()` and `requestPermission()`. A click on a notification from an earlier run, or
  the one that launched the app, arrives as `notificationresponse`, kept in
  `launchNotificationResponses` until the app listens. Windows toasts carry action buttons and
  reach the app through its COM activator. laufey signs what it posts with a per-install key
  (`<app data dir>/laufey-notification-key`) and drops a click whose arguments don't carry its
  MAC, so a click it never posted is ignored; a click whose tag (256 bytes), data (4 KiB) or
  action id (1 KiB) is over the limits a notification is posted with is dropped too (denext's
  `notifications` capability refuses to post anything larger, counted in UTF-8 bytes). The MAC
  proves only that the click came from this install: its tag, action and data stay untrusted
  input (any process of the same user can read the key, as it can call the app over D-Bus on
  Linux or activate a toast on Windows).
- **Why:** actions were folded into `click`, nothing could be scheduled, and the click that
  launched the app was lost, so a reminder couldn't open the item it was about.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned. macOS shows notifications only from a signed app. On Linux (runtime
  2.9.7-denext.11) the runtime posts through the xdg-desktop-portal, so a click starts an app that
  quit (D-Bus activation of the app id's name, from the `.deb` / `.rpm`'s service file), and a
  systemd transient user timer posts a scheduled notification while the app is closed; without the
  portal (1.19+) it falls back to the freedesktop protocol, which sends a click to the connection
  that posted it, so there is no click after quit.

### Node-API addons on Windows

- **What:** native addons (`.node` files from node-gyp, napi-rs or neon) load and run on Windows.
  At startup the runtime gives the host executable an in-memory export table whose Node-API
  entries jump to the runtime DLL's functions.
- **Why:** addons look the Node-API functions up in the host executable, which in a desktop app
  is laufey's host and exports nothing, so the first Node-API call killed the process
  (`0xC06D007F`). macOS and Linux already resolved them.
- **Layer:** Deno runtime. The release smoke test loads a probe addon on every target.
- **Upstream:** planned; it fixes the Windows half of deno#36596. The Linux half landed upstream
  in [denoland/deno#36718](https://github.com/denoland/deno/pull/36718) (Leo Kettmeir), which the
  fork includes.

### Chromium's sandbox on Windows (CEF)

- **What:** on the `cef` backend, Windows apps run their web content in Chromium's sandbox:
  renderers at Untrusted integrity, the GPU process at Low. CEF's Windows sandbox exists only
  inside its `bootstrap.exe`, so that is the app's executable and laufey's CEF host is a library it
  loads (see [the Windows CEF layout](#the-windows-cef-layout)).
- **Why:** the Windows CEF backend ran every child process unsandboxed, so a compromised renderer
  had the user's full rights. macOS and Linux already ran sandboxed.
- **Limits:** the bootstrap starts the app in its install folder, so an app started from a shell
  or a shortcut does not keep the directory it was started from (denext's launchers, the forked
  workers and the updater pass theirs in `LAUFEY_CWD`, which the host changes back to); a
  bootstrap signed with a certificate Windows doesn't trust refuses to start (trust a self-signed
  development certificate first); and an app packaged with denext 3.1.x or earlier (runtime
  denext.8) can't update itself to the new layout: reinstall it.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Chromium's sandbox on Linux (CEF)

- **What:** on the `cef` backend the host probes the machine the way Chromium will, before CEF
  starts: unprivileged user namespaces (a child in a new user namespace that creates a nested
  one), else the `chrome-sandbox` helper next to the executable (root-owned, setuid, which only a
  `.deb` / `.rpm` install arranges; never on a `nosuid` mount such as an AppImage's), else off
  (and always off as root). It logs `laufey: sandbox: <mode> (<reason>)` and reports the mode as
  the platform facts `sandbox` (`"namespace"`, `"setuid"`, `"chromium"` when the probe could not
  run, `"off"`) and `sandboxReason`, which denext passes on in `appCapabilities()`. An app that
  would rather not start unsandboxed sets `requireSandbox` (denext: `desktop.linux.requireSandbox:
  true`, written to the Linux bundle's `laufey-launch.json`; or `LAUFEY_REQUIRE_SANDBOX=1`): where
  the mode would be `off` the host prints one line and exits with status 78 before the runtime
  loads, and `LAUFEY_REQUIRE_SANDBOX=0` can't undo a shipped `true`. `denext desktop doctor
  --linux` says which sandbox the machine allows.
- **Why:** Ubuntu 23.10 and later restrict unprivileged user namespaces with AppArmor, so a
  tarball or AppImage has no sandbox there and Chromium would refuse to start ("No usable
  sandbox!"); the host starts it unsandboxed instead, which an app must be able to see and refuse.
- **Layer:** laufey, Deno runtime, denext.
- **Upstream:** planned.

### Clean exits and the Linux session

- **What:** `Deno.exit()` ends the app through the backend (laufey's `exit_app`) on every OS, so the
  web engine flushes its storage (a `localStorage` write just before the exit is kept) and the
  process ends with the code given. On Linux both backends quit cleanly on `SIGTERM`, `SIGINT` and
  `SIGHUP` (through the app's own quit, as a window close does; the WebView backend since
  `2.9.7-denext.13`). A quit cancels any GTK dialog that is open (the runtime's alert, confirm or
  prompt, a page's script dialog), so the quit ends instead of waiting for someone to dismiss it; a
  signal whose quit the UI thread doesn't take within 10 seconds (it is stuck in a call that never
  returns to its loop) ends the process by the signal's default action, and a second signal does so
  at once. Every `exit()` in the process parks the UI thread before any exit handler runs, so a
  handler that tears a library down can't pull it out from under a frame being painted.
  `platformFeatures().sessionType` follows the display that is there: a declared `wayland` with only
  `$DISPLAY` (GDM's autologin into Xorg XFCE or i3) is `x11`, and CEF's Ozone platform follows it
  too, so it opens its window. An X11 window manager's XEmbed system tray counts as a tray host.
  WebKitGTK renders with shared-memory frames on X11 (`WEBKIT_DMABUF_RENDERER_FORCE_SHM`, unless the
  app sets one of WebKit's renderer variables itself), and CEF's cookie store uses the KWallet
  daemon Chromium's own rule picks (`kwalletd6` / `kwalletd5` / `kwalletd`, from
  `KDE_SESSION_VERSION`), the one the probe asks, so an app started without the session's
  environment no longer reports `"os"` while Chromium falls back to a fixed key.
- **Why:** an app that ended through `Deno.exit()` or a signal could lose its last writes, a
  service manager's `SIGTERM` left a CEF app's profile mid-write (and a WebView app's storage
  unflushed), a `SIGTERM` while the uncaught-error dialog was open took about 80 seconds, one sent
  while the UI thread was stuck was ignored until `SIGKILL`, a WebKitGTK app on X11 could crash in
  its exit (an exit handler unloaded the GBM backend while the UI thread still painted), and a
  session that named the wrong display opened no window at all.
- **Layer:** laufey, Deno runtime.
- **Upstream:** planned.

### No network requests from the CEF backend

- **What:** the CEF host makes no network requests of its own (runtime 2.9.7-denext.11): no
  network time, component updater, account or search-engine traffic, no DNS-over-HTTPS (secure
  DNS) connections, even when the system resolver is a DoH provider, and on Linux no Hunspell
  dictionary downloads. A feature or switch the app's own command line sets still wins. From
  2.9.7-denext.21 the Linux CEF archives ship Chromium's dictionaries for en-US, en-GB, de-DE,
  fr-FR, es-ES, pt-BR and it-IT (pinned by SHA-256, licenses in `licenses/hunspell/`), copied into
  the profile for the languages in use before the first browser starts; an app adds or replaces
  `.bdic` files in `dictionaries/` beside the host executable (or `LAUFEY_SPELLCHECK_DICTIONARIES`
  names a folder).
- **Why:** Chromium contacted Google from a CEF window even with background networking off, so a
  window's traffic was not only the app's.
- **Layer:** laufey.
- **Upstream:** planned.

### Headless workers and forks of the app

- **What:** a child the running app starts from its own executable (a module sidecar's
  `spawnSelf`, `child_process.fork()`, `spawn(process.execPath, …)` with an IPC channel) runs as a
  headless worker, and from `2.9.7-denext.14`:
  - its stdout is its own: the runtime loader's launch messages (`Runtime loaded successfully
    from: …`, `Runtime started`) go to stderr on every launch, so a line protocol (MCP, ACP, a
    forked worker's output) starts with the child's first byte;
  - it never applies or rolls back a pending full-app update: only the app's own launch does, so a
    child started while an update is staged runs the installed version and leaves the update for
    the app's next launch;
  - a fork of the executable that the runtime authorized (an IPC channel and the per-launch worker
    token it hands its own forks) needs no `--allow-run` for the executable's path, which isn't
    known when the app's permissions are baked. The `LD_*` / `DYLD_*` check still applies; any other
    program, or a spawn without an IPC channel, is checked as before.
- **Why:** every child's stdout began with two lines its program never wrote (denext stripped them
  in `spawnSelf`; a spawn of the app's own did not); a child started while an update was staged
  could swap the app's runtime under the running app, or roll back an update whose first launch had
  not confirmed yet; and an app that forked itself had to grant `run: ["*"]`.
- **Layer:** laufey, Deno runtime.
- **Upstream:** planned.

### Async context across a first-time import

- **What:** a dynamic `import()` of a module not loaded before puts the importer's async context
  (`AsyncLocalStorage`, `AsyncContext`) back once the module is evaluated (from
  `2.9.7-denext.14`). The module's top-level code still runs in the importer's context, as in Node.
- **Why:** the importer's context stayed the isolate's ambient one, so the next task the runtime
  started on its own inherited it: the next `Deno.serve` request saw the previous request's
  `als.getStore()`, and the test runner's next test saw the last test's store. Only a first-time
  import took that path (plain, top-level `await`, JSON, Wasm); a cached one did not.
- **Layer:** Deno core (`deno_core`'s module map).
- **Upstream:** planned.

### Signed full-app self-updates

- **What:** `Deno.desktop.updater` replaces the whole signed app (a macOS `.app`, a Windows or
  Linux app directory, an AppImage). The manifest must be signed (ECDSA P-256, against a key baked
  in at package time); the version must be strictly newer (no downgrades, and rolled-back versions
  are refused); the download is size-capped, hashed and safely extracted; the new app must carry
  the same code-signing identity (Team ID on macOS, signer on Windows). A helper swaps it in
  atomically, and a version that doesn't confirm itself on its next launch is rolled back. On
  Linux the helper first waits (up to 60 seconds) for every process still running from the install
  to leave it, CEF's subprocesses and an AppImage's mount included (not its own). denext's
  `denext/desktop/updater` confirms after the first window loads.
- **macOS requirements:** the runtime checks the staged app in this order: `codesign --verify
  --deep --strict`; the same Team ID as the running app; `spctl --assess --type execute`
  (Gatekeeper); the same signing identifier. So "same signer" on macOS means the same Team ID
  _and_ Gatekeeper acceptance: any notarized identity from the same team passes, but a Developer ID
  build that is not notarized is refused (`os_signature: Gatekeeper rejects the staged app`) even
  with the same signer, and so is an Apple Development–signed build from the same team. Notarize
  the build you publish (`DENEXT_NOTARY_PROFILE` at package time); `denext desktop publish-update`
  warns when Gatekeeper does not accept the `.app` as notarized.
- **Windows requirements:** every PE image of the staged app (`.exe`, `.dll`, `.node`, found by
  its header) must carry the running app's Authenticode signer with a revocation check that
  succeeded. Every file but the `.exe` (`laufey-launch.json`, CEF's `.pak` / `icudtl.dat` /
  snapshot files, sidecar JavaScript, and the DLLs as signed) is listed with its SHA-256 in a tree
  manifest, with the app's identifier and version, that the package build writes into the `.exe`
  before signing (the `DENEXT_TREE` resource; the DLLs are signed first, the `.exe` last): from
  runtime 3.0.0-denext.8 on, a staged app whose manifest is for another app or version, whose
  files differ from it, that holds a symlink, or that has no manifest when the installed app has
  one is refused (`os_signature`). So publish the bundle exactly as it was signed;
  `denext desktop publish-update` refuses one changed afterwards.
- **Why:** Deno's `Deno.autoUpdate` patches the runtime library in place with bsdiff. Inside a
  signed `.app` that breaks the code signature; it is Unix only, the signature is optional, and
  nothing stops a downgrade. The updater ops are also gated to a packaged app: they had been
  reachable from a plain `deno run` through internal ops, where they read and could rewrite update
  state next to the `deno` executable without any permission.
- **Layer:** Deno runtime, denext (`denext desktop publish-update`, `denext/desktop/updater`).
- **Upstream:** includes the macOS JIT entitlement fix of
  [denoland/deno#36421](https://github.com/denoland/deno/pull/36421) by Matt Johnston
  (@johnstonmatt), cherry-picked with his authorship; ours is planned.

### Reliability fixes

- **What:** fixes found by making every end-to-end test run reliably in CI, each a bug a user
  could hit:
  - a synchronous cross-thread call notified its condition variable after releasing the lock, so
    the notify could reach a stack frame that was already gone (a use-after-free): the next call
    slept forever or crashed. A stress test of the old pattern hung within a few hundred calls;
    the fixed one completes a million;
  - `quit()` on the macOS WebView backend returned from the run loop without shutting the runtime
    down, so the process could exit under the running app;
  - CEF gave a new window's browser 5 seconds to appear. On a slow machine the window was
    returned without one, and its first page load was silently dropped; it now waits up to 30;
  - macOS fullscreen transitions and a winit frameless-resize loop;
  - every quit of a macOS CEF app waited out a 5-second bound for Chromium's code-sign clone
    cleanup helper, which only exits once the browser has (2.9.7-denext.21: the host leaves it
    out of the wait, as it does the zygotes, and a quit takes about 0.65 s instead of 5.2 s).
- **Why:** these surfaced as "flaky tests" that turned out to be real hangs and crashes.
- **Layer:** laufey.
- **Upstream:** planned (they touch upstream code, so they are candidates on their own).

### Build fixes

- **What:** laufey's Windows build stops predefining `_WCHAR_T_DEFINED` for bindgen.
- **Why:** with it, bindgen failed on Windows without an extra `-xc++` clang flag, so a stock
  toolchain couldn't build the C API bindings.
- **Layer:** laufey (build only).
- **Upstream:** [littledivy/laufey#85](https://github.com/littledivy/laufey/pull/85), "stop
  predefining `_WCHAR_T_DEFINED` for bindgen" (open).

### The fork's own `deno` CLI

- **What:** from `2.9.7-denext.15` each runtime release also ships the fork's own `deno` CLI, one
  zip per platform (`deno-cli-<version>-<target>.zip`, the binary at the top), listed in the
  release's `manifest.json` (`cli`) and `SHA256SUMS` and attested like the runtime archives. Its
  `deno --version` and `Deno.version.deno` are the release (`2.9.7-denext.15`, or from
  `3.0.0-rc.1` the fork's own version); where a check needs a Deno release, denext uses the one
  the build is made from (`2.9.8`, the pin's `deno`). It is the binary
  [denext's Deno toolchain](/docs/toolchain) pins, and its `deno upgrade` is off from
  `3.0.0-rc.1` (it would replace the build with stock Deno).
- **Why:** the CLI-side features (Vitest / Jest compatibility in `deno test`, `Deno.SQL` in
  `deno run`) exist only in this build; the stock CLI does not have them.
- **Layer:** the Deno CLI, a separate download from the runtime archives. `deno desktop` with it
  packages against the same release's runtime archive as the stock 2.9.8 CLI does.
- **Upstream:** planned for the features that would help everyone.

### Vitest and Jest under `deno test`

- **What:** `deno test` runs Vitest suites (`vi.mock` module mocking, Vite's resolution, CSS /
  asset / `?raw` / `?url` imports, the jsdom / happy-dom environments, tsconfig paths) and Jest
  projects on the Vitest layer, in the fork's own CLI (from `2.9.7-denext.15`). From
  `2.9.7-denext.16` the layer needs no permission of its own: its reads of the project (the
  config, `__mocks__`, automock) and of the variables Vitest reads take no `--allow-read` or
  `--allow-env`, so a suite runs with only the grants its tests use, and `deno coverage` maps the
  modules the layer transformed. From `2.9.7-denext.17` `vitest`, `vite-plus/test` and
  `@jest/globals` are typed without the package installed, and `deno coverage` merges a module's
  profiles from a plain run and a Vitest run (see [the toolchain](/docs/toolchain)), each through
  its own source map.
- **Why:** an existing Vitest or Jest suite runs as it is, with no second test runner to install.
- **Layer:** the Deno CLI (`deno test`).
- **Upstream:** planned.

### `Deno.SQL`

- **What:** `new Deno.SQL(url | options)` / `Deno.sql`: a built-in Postgres and SQLite client with
  `Bun.sql`'s tagged-template surface, every value sent as a parameter (from `2.9.7-denext.15`, in
  the CLI and the desktop runtime). [`postgresClient()`](/docs/database#postgres) runs on it.
- **Why:** a Postgres client with no npm dependency.
- **Layer:** a Deno extension (`ext/sql`), in the CLI and `libdenort`.
- **Upstream:** planned.

### A minimal environment for spawned programs

- **What:** `--clean-run-env[=<VARIABLE_NAME>...]` (from `3.0.0-denext.16`, opt-in) makes a program
  the app spawns (`Deno.Command`, `Deno.run`, `Deno.openPty`, `node:child_process`) inherit only
  `PATH`, `HOME`, `LANG`, `LC_*`, `TERM`, `TMPDIR` / `TEMP` / `TMP`, `USER` / `USERNAME` and, on
  Windows, its system variables, plus the names listed (`NAME` or `PREFIX*`). What a caller passes
  in `env` is still set, and `clearEnv: true` still means exactly the caller's environment. A
  worker spawns under its parent's rule, and `deno compile` (so a desktop app too) carries the
  flag. The `run` prompt and the `--allow-run` help now say that run access is effectively full
  trust.
- **Why:** only `LD_*` / `DYLD_*` were kept from a spawned program, but many programs run code
  named by other variables (`BASH_ENV`, `NODE_OPTIONS`, `PYTHONSTARTUP`, `GIT_*`, …).
- **Layer:** Deno runtime (permissions, `ext/process`, `ext/node`).
- **Upstream:** planned.

### Turning a baked idle trim off

- **What:** `DENO_UNSTABLE_IDLE_TRIM=0` turns the idle trim off (from `3.0.0-denext.16`): at start
  it wins over a compiled program's baked `--unstable-idle-trim`, and the variable is read again
  each time a trim is due, so `Deno.env.set("DENO_UNSTABLE_IDLE_TRIM", "0")` turns it off from the
  program's own code.
- **Why:** the environment could only turn a baked trim on, so a deployment that wanted it off had
  to recompile, and denext's compiled server could hold it off only with a timer of its own.
- **Layer:** Deno runtime.
- **Upstream:** planned.

### Cargo-style concurrency locks

- **What:** cross-process locks for `DENO_DIR` and Deno's build outputs, as Cargo does them: a
  shared lock to read the package cache and an exclusive one to change it, merged `deno.lock`
  writes, and a lock per output directory for `deno compile`, `deno bundle`, `deno doc --html`
  and `deno test --coverage`.
- **Why:** several `deno` processes routinely share one cache and one project (an editor's
  language server, a dev server, a test run, a parallel CI job). `deno clean` can delete entries
  another process is reading, two coverage runs clear each other's directory, and two
  `deno compile`s delete each other's temporary output.
- **Layer:** the Deno CLI (from `3.0.0-denext.31`), which denext's [toolchain](/docs/toolchain)
  ships; it is not part of the runtime archive. A contended lock prints Cargo's
  `Blocking waiting for file lock on <what>` and waits. Every command that finishes on its own
  (`cache`, `check`, `test`, `install`, `compile`, `bundle`, …) holds a shared lock on the cache for
  its run, downloads hold the download lock, `deno clean` takes the exclusive one, and `run`,
  `serve`, `task`, `repl`, `lsp` and any `--watch` hold none. denext's own commands take the same
  kind of lock on `.denext/`, `out/` and `dist/` (see
  [Concurrency and build locks](/docs/cli#build-locks)).
- **Upstream:** proposed in [denoland/deno#36943](https://github.com/denoland/deno/issues/36943).

## Runtime releases

Each release is a tag on the Deno fork; denext pins one (`src/build/desktop-runtime-pin.json`;
`denext runtime version` names it).

**Naming.** Up to `2.9.7-denext.22` a release was named after the Deno release it was built from
plus `-denext.<n>`. The next releases were `3.0.0-rc.1` through `3.0.0-rc.6`: the fork's own
version, tagged `denext-runtime-v3.0.0-rc.1`, with its archives named after it
(`deno-desktop-runtime-3.0.0-rc.1-<target>-<backend>.tar.gz`). After `3.0.0-rc.6` the release
candidates end: the fork's releases are `3.0.0-denext.1`, `3.0.0-denext.2`, and so on, tagged
`denext-runtime-v3.0.0-denext.1`. There is no upstream 3.0: upstream Deno stays on its 2.9.x LTS
line, and denext's runtime is the forward line. The Deno release a runtime is built from stays in
the pin's `deno` field (2.9.8 from `3.0.0-rc.4`, 2.9.7 before), and the toolchain's
`deno desktop` that packages with it is built from that release. denext compares runtime versions by semver with one exception: on
the `3.0.0` core a `denext.N` release ranks above every `rc.N` one, where plain semver would put it
below, so `2.9.7-denext.22` < `3.0.0-rc.1` < `3.0.0-rc.6` < `3.0.0-denext.1` < `3.0.0-denext.2` < `3.0.0-denext.3` < `3.0.0-denext.5` < `3.0.0-denext.6` < `3.0.0-denext.7` < `3.0.0-denext.8` < `3.0.0-denext.10` < `3.0.0-denext.12` < `3.0.0-denext.13` < `3.0.0-denext.16` < `3.0.0-denext.17` < `3.0.0-denext.18` < `3.0.0-denext.21` < `3.0.0-denext.22` < `3.0.0-denext.23` < `3.0.0-denext.24` < `3.0.0-denext.25` < `3.0.0-denext.27` < `3.0.0-denext.28` < `3.0.0-denext.30` < `3.0.0-denext.31` < `3.0.0-denext.32` < `3.0.0-denext.34` < `3.0.0-denext.36` < `3.0.0-denext.37` < `3.0.0-denext.38` < `3.0.0-denext.47` < `3.0.0-denext.48` < `3.0.0-denext.49` < `3.0.0-denext.50` < `3.0.0-denext.51` < `3.0.0-denext.52`.
From `3.0.0-rc.3` denext tells its own Deno from stock Deno by an identity marker rather than the version: `Deno.build.denext` and a
`denext <version> (Brainwires)` line in `deno --version` (see the
[toolchain notes](/docs/toolchain#identity)).

| Release           | What it adds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2.9.7-denext.1`  | The stable app origin over the memory transport, per-app storage, the launch file, the app identifier, deep links and single instance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `2.9.7-denext.2`  | Scheme registration with the OS (and the `.msi` registering it), native passkeys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `2.9.7-denext.3`  | The window API: state, size limits, screens, chrome, a cancelable close and quit, the initial window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `2.9.7-denext.4`  | Drag and drop, native file dialogs, the rich clipboard, signed full-app self-updates, Node-API addons on Windows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `2.9.7-denext.5`  | Global shortcuts, launch at login, DevTools control, menu accelerators and close events, scheduled and actionable notifications.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `2.9.7-denext.6`  | OS sign-in sessions (`Deno.desktop.authSession`) and `runOnMainThread` (laufey API 42).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `2.9.7-denext.7`  | The 3.1 security and fork-code audit fixes: the WebSocket relay forwards one marked upgrade (`x-deno-desktop-relay`) and only a `101` back, `node:http` serves under the memory transport, cancelled scheme requests abort the app's `request.signal`, updater hardening. `Deno.desktop.authSession.cancel()`, which closes the macOS sheet from code. laufey `b993068` (crate 0.8.0, API 43). **denext requires it.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `2.9.7-denext.8`  | macOS windows open in front at launch (the first window had opened behind other apps' windows, so WebKit paused `requestAnimationFrame`), WKWebView reports `outerWidth` / `outerHeight`, and a DevTools lock-ordering deadlock fix. laufey `e1bfe17` (API 43).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `2.9.7-denext.9`  | The 3.1.1 audit: the WebSocket relay requires a per-launch token (`DENO_DESKTOP_WS_URL`), the scheme bridge marks requests from other origins' documents (`x-deno-desktop-cross-origin`), bindings answer only the app's own documents (`bindOptions.origins`, the launch file's `bridgeOrigins`), the clipboard reads, global shortcuts, launch at login, notifications and forced scheme registration need an unscoped `--allow-sys`, update manifests must carry `expiresAt` and `sequence`, a staged update must be built as the manifest's version (`version_mismatch`), and single-instance helper and worker launches run headless, so the host and runtime classifiers agree. laufey `1d1ae22` (API 44). **denext requires it.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `2.9.7-denext.10` | Linux, probed rather than guessed: `Deno.desktop.platformFeatures()` (async) reports the session type, a tray host (followed live, with a `platformfeatureschanged` event), the Secret Service and its lock state, KWallet, the notification server and the portal versions. CEF's cookie store no longer hangs on a keyring no one can unlock: a profile with no OS-key cookies starts with `--password-store=basic`, one that has them waits for the key and is never switched (Chromium would delete them). The Chromium sandbox for CEF on macOS and Linux (user namespaces, else a setuid-root `chrome-sandbox` from a `.deb` / `.rpm`, else off with a warning). Wayland clipboard, global-shortcut, client-side-decoration sizing and exit fixes. WebKitGTK streamed `fetch` bodies reach the page as each write arrives (WebKit bug 322545). `.deb` / `.rpm` install the icon under the app id, refresh the desktop databases and depend on `secret-tool` only when the app runs it. laufey `611abcd` (API 45).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `2.9.7-denext.11` | Chromium's sandbox for CEF on Windows, behind CEF's bootstrap (`<App>.exe` is the bootstrap, `<App>.dll` the laufey host, `<App>.runtime.dll` the runtime; see [the Windows CEF layout](#the-windows-cef-layout)). Linux notifications through the xdg-desktop-portal: D-Bus activation, so a click starts an app that quit, systemd transient user timers that post a scheduled notification while the app is closed, and launcher badges. The runtime never rewrites the process's argv in place (a D-Bus-activated app crashed), and `Deno.args` leaves out the runtime's own switches. The CEF host makes no network requests of its own (no network time, component updater, account or search-engine traffic, and on Linux no Hunspell dictionary downloads). FFI libraries load from paths relative to the app, the X11 clipboard takes large (INCR) transfers, and the webview `.deb`'s dependencies, the AppImage icon and a tray created late are fixed. laufey `00f2128` (API 45).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `2.9.7-denext.12` | Title bar preferences (`Deno.desktop.titleBarPreferences()`, followed live). The secure store in the runtime on Linux (`Deno.desktop.secureStore`: the Secret Service through libsecret, with the reason it can't answer). Linux file dialogs through xdg-desktop-portal's FileChooser, GTK's chooser where the portal has none (`platformFeatures().fileChooser`). The CEF sandbox mode on Linux as platform facts (`sandbox`, `sandboxReason`) and `requireSandbox` (exit 78 instead of running unsandboxed). `Deno.exit()` ends the app through the backend on every OS (storage is flushed); `SIGTERM` / `SIGINT` / `SIGHUP` quit a Linux CEF app cleanly; `sessionType` follows the display that is there; KDE's service cache is rebuilt after a scheme registration; WebKitGTK uses shared-memory frames on X11; the KWallet daemon matches Chromium's. Notification clicks are signed per install (`laufey-notification-key`) and size-capped; macOS CEF cookies report `cookieEncryption: "basic"` (Chromium's mock keychain). laufey `4f6f00f` (API 47).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `2.9.7-denext.13` | A maintenance release (bug and security fixes). The secure store in the runtime on macOS (`Deno.desktop.secureStore`: the Keychain, written by the app's own process; a team-signed app ignores items another program planted or replaced). On Linux, `SIGTERM` / `SIGINT` / `SIGHUP` quit the WebView backend cleanly too, a quit cancels open GTK dialogs, a signal ends an app whose UI thread is stuck, and every `exit()` parks the UI thread before any exit handler runs (a WebKitGTK crash at exit on X11); the secure store follows the Secret Service to a new owner; a headless runtime launch is no longer cut off after 10 seconds, and the update helper waits for the install's processes (AppImage included). laufey `6974b61` (API 47).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `2.9.7-denext.14` | A maintenance release (bug fixes). A child the app starts from its own executable (a sidecar's `spawnSelf`, `child_process.fork()`) has a stdout of its own (the runtime loader's launch messages go to stderr), never applies or rolls back a staged full-app update, and, as a fork the runtime authorized, needs no `--allow-run` for the executable's path. A first-time dynamic `import()` puts the importer's async context (`AsyncLocalStorage`) back, so the next `Deno.serve` request doesn't inherit it. On Windows a passkey request whose window closes at once frees the ceremony slot. laufey `09ad1b6` (API 47). **denext requires it.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `2.9.7-denext.15` | The fork's own `deno` CLI ships with the release (`deno-cli-*`, one zip per platform: the binary [denext's Deno toolchain](/docs/toolchain) pins), with Vitest / Jest compatibility in `deno test` and `Deno.SQL` / `Deno.sql` (a built-in Postgres and SQLite client, in the runtime too). `deno --version` and `Deno.version.deno` name the release (`2.9.7-denext.15`). laufey `09ad1b6` (API 47).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `2.9.7-denext.16` | Vitest compatibility needs no permission of its own: the layer's own reads (its config, `__mocks__`, automock) need no `--allow-read` inside the project, and it needs no `--allow-env`. `deno coverage` maps a module the Vitest transform changed. `vi.mock` works under a path with `~` or a space. Upstream Deno picks: `deno compile` checks read permission for a dynamic import, Node-API fixes, coverage runs skip V8's code cache, the `fetch` connection pool, `rand` 0.9.3. laufey `09ad1b6` (API 47).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `2.9.7-denext.17` | CLI only: each `deno-cli-*` zip carries esbuild 0.25.5 beside `deno` (its version and SHA-256 in the manifest), which `deno bundle` and denext's builds use instead of downloading one. The CLI keeps its own type-check, code and analysis caches in `DENO_DIR` (a `_denext` suffix), so alternating it with stock Deno keeps both sets warm. `vitest`, `vite-plus/test` and `@jest/globals` are typed when the package isn't installed (`deno check` and the editor too), and a Vitest / Jest config project's test files are type-checked. `deno coverage` merges a module's profiles from a plain run and a Vitest run, line for line. laufey `09ad1b6` (API 47).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `2.9.7-denext.18` | The navigation guard: a top-level navigation in an app window to another origin never loads in the window; an `http(s)` destination opens in the system browser, on every backend. `desktop.app.allowedNavigationOrigins` (in `app.json`) lists exact origins the window may load. laufey `63c05e2` (API 48).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `2.9.7-denext.19` | Fixes an intermittent crash (SIGSEGV) at exit, seen in `deno lint` with a lint plugin: op contexts are kept alive until the isolate is disposed (a cherry-pick of the still-open upstream PR denoland/deno#37026). No API change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `2.9.7-denext.20` | The OS's delivered notifications on macOS and Windows (`Deno.desktop.notifications.getDelivered()` / `removeDelivered()`, `capabilities().delivered`: `UNUserNotificationCenter`, Windows' toast history). Destructive menu items (`destructive: true`: red on macOS, WebKitGTK and CEF's menus; `menuCapabilities().destructive`). The share sheet over a window (`BrowserWindow.share()`: macOS `NSSharingServicePicker`, Windows `DataTransferManager`). Handoff and Spotlight (`Deno.desktop.userActivity`, macOS `NSUserActivity`). A team-signed macOS CEF app keeps its cookie key in a keychain item of its own (`"<app id> Safe Storage"`, the mock-keychain profile migrated once; `cookieEncryption: "os"`); ad-hoc and unsigned builds keep the mock keychain. The Windows CEF host warms its proxy resolver up as the window is created, and the `"proxy"` launch setting (`LAUFEY_PROXY`: `system`, `direct`) skips proxy discovery altogether. The navigation guard hands at most 3 refused navigations a second per window to the browser. The CEF hosts wait for the profile's LevelDB locks before starting and for their helpers after shutdown; a Windows file dialog aborted before it exists settles cancelled. The release ships its own `denort` per target (`deno-denort-*`, the manifest's `denort` section), so `deno compile` (and `denext build --compile`) builds onto the fork: a compiled app has `Deno.SQL` and the toolchain's patches. laufey `d296cd7` (API 49).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `2.9.7-denext.21` | Windows on Arm: `aarch64-pc-windows-msvc` runtime archives (`webview` and `cef`) and the CLI and `denort` built for it, so the toolchain, `denext build --compile --target aarch64-pc-windows-msvc` and `desktop package --target-os windows --arch arm64` have a pinned build; an Arm64 `.msi` from `deno desktop` declares Windows Installer schema 500 (Windows refuses a lower one with 1620). A compiled program keeps `--unstable-no-legacy-abort` from its metadata, so it no longer aborts `request.signal` after each response or prints the legacy-abort notice on its first request. Linux CEF spellcheck from bundled Hunspell dictionaries (en-US, en-GB, de-DE, fr-FR, es-ES, pt-BR, it-IT; others from `dictionaries/` beside the host executable). A macOS CEF quit no longer waits 5 s for Chromium's code-sign clone cleanup helper (about 5.2 s to 0.65 s). CLI only: `deno desktop --inspect-renderer[=<addr>]` on its own opens the window's renderer to a debugger (a prototype; `denext desktop dev --inspect-renderer` sets the same environment). laufey `165d2c7` (API 49).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `2.9.7-denext.22` | Page downloads: a page's `<a download>`, `Content-Disposition: attachment` response or blob export opens the platform's save dialog on every backend, only for the app's own origins, with a sanitized file name and at most three save dialogs per window in 10 s. A CEF quit keeps what the page just wrote to `localStorage` and IndexedDB (a write the quit cut short no longer costs later launches their writes), a macOS CEF quit no longer hangs with every core busy, a CEF app started elevated on Windows stays elevated, and a deep-link launch keeps CEF's own disabled features. The CLI type-checks with the native TypeScript 7.0.2 compiler (`typescript-check/` in each `deno-cli-*` zip, pinned by SHA-256) and runs npm packages more as Node.js does (hoisted `node_modules`, Node's export conditions, CommonJS detection, git and tarball dependencies, `better-sqlite3`). Security: a `cargo audit` pass, deny scopes held through symlinks, op buffers never borrowing shared or resizable memory, hickory 0.26. laufey `2dd0988` (no API change).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `3.0.0-rc.1`      | The fork's own version (`3.0.0-rc.N`; the archives are named after it). `Deno.SQL` reports result column types (what `denext/prisma-adapter` needs), Linux reports window blur and signs in with USB security keys natively, the native TypeScript 7 check resolves absolute `file:` imports and also checks `--doc` code blocks and `deno bundle --check`, `deno bundle --define`, CEF 150.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-rc.2`      | `--max-memory`, `--max-cpu-time` and `--max-time`; `--allow-net-connect` / `--allow-net-listen`; the native TypeScript 7 check keeps its generated project across edits, checks an import-map JSX runtime natively and adapts a `tsconfig.json`'s removed options. Security: the rustls, rustls-webpki and webpki-roots advisories fixed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `3.0.0-rc.3`      | An identity marker: `deno --version` ends with a `denext 3.0.0-rc.3 (Brainwires)` line and `Deno.build.denext` holds the version (the release manifest records both under `cli.identity`), which is how denext tells its runtime from upstream Deno of the same number. TypeScript 7 is the language server's own default (`deno lsp` runs tsgo unless `deno.unstable` lists features without `tsgo-lsp`, or `DENO_UNSTABLE_TSGO_LSP=0`), and it no longer writes or rewrites a project's root `tsconfig.json`. A `node --watch` / `deno run --watch` child keeps its parent's IPC channel across restarts (Unix). On Windows a `file:` link on another drive keeps its import map. `createIpcHandle` reports a failed handle's errno, and an npm `bin` named `..` is skipped. `deno check -- <files>` checks those files, and the native check's TS2307 for an unresolvable import carries Deno's `deno add` hint. laufey `ef41855`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `3.0.0-rc.4`      | Built from Deno 2.9.8 (X.509 v1 TLS certificates handled as OpenSSL does, safer npm symlinking, zsh completions, `mock.reset()`, the distrusted eMudhra CAs removed). Page downloads from a custom-scheme app origin on every backend: WebKit (macOS, Linux) downloads a `Content-Disposition: attachment` response, and CEF and WebView2 an `<a download>` link to the app's scheme. rustls-webpki 0.103.16 in the desktop runtime; built with Rust 1.99.1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-rc.5`      | Two Deno 3.0 defaults: `request.signal` aborts only when a response is not delivered (the opt-out is `--unstable-legacy-abort` or `DENO_LEGACY_ABORT=1`), and an approved dependency's lifecycle script runs jailed (`--no-jail-scripts` or `"supplyChain": { "jailScripts": false }` opts out). Type-aware lint rules (`deno lint --type-aware`) through a pinned tsgolint shipped in the CLI zip; `--unstable-idle-trim` returns a server's memory to the OS when its event loop goes idle (glibc Linux). On Windows a spawned child inherits only its own handles, so a concurrent spawn no longer holds another's output pipe open; a workspace member's import map can map a module on another drive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `3.0.0-rc.6`      | The narrower lifecycle-script jail: a package's `net` may list the hosts its scripts reach, held by an allow-listing proxy for every program a script starts (chained through an `http://` proxy in `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`); a script writes only beneath its own package and its `write` paths (which may start with `~`); `"executables": true` keeps a program it downloads into `~` and `"allowPrivate": true` lets a listed host resolve to a private address; an exceptions object that lists only packages configures the jail without turning it on. Node's `module.register()` hooks and `--trace-sigint`, coverage written when SIGINT or SIGTERM ends a run, `deno check`'s `Checked N files` summary, an unresolved `compilerOptions.types` entry reported as an error, and `deno jupyter` cells run with the config's permissions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `3.0.0-denext.1`  | The hardened lifecycle-script jail: a package's declared download host needs `jailScripts.knownPackages`, `deno info --json` reports `lifecycleJail` (the OS confinement on this machine and what it can't hold), and in a project with a package.json and no deno.json, package.json's `"deno": { "allowScripts", "supplyChain" }` object holds the settings. A link whose path and target both lie in a jailed script's write roots is allowed on macOS and Linux. The packaged app's launch file fails closed (`"strictPolicy": true`: no bridge pin gives the bridge to no document, no RP list refuses every passkey ceremony), and the Linux secure store keys items by the app id too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `3.0.0-denext.2`  | Download deadlines: a stalled npm / JSR fetch gives up and retries on a fresh connection (`DENO_DOWNLOAD_*`). The Deploy token's Secret Service session is encrypted, and so is the secure-store migration's read of older items. Windows pipe and spawn fixes, Node compatibility fixes, V8 15.2, and Linux binaries built for glibc 2.27 and later (the manifest's `cli.glibc`, which the toolchain pin records as `minGlibc`). Security advisory [GHSA-6f6m-g5gm-hc4m](https://github.com/Brainwires/deno/security/advisories/GHSA-6f6m-g5gm-hc4m).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `3.0.0-denext.3`  | V8 15.2.124.45, with the fixes for two V8 bugs exploited in the wild (security advisory [GHSA-qr84-w8xw-f7r4](https://github.com/Brainwires/deno/security/advisories/GHSA-qr84-w8xw-f7r4)). New runtime APIs: the `HTMLRewriter` global (`--unstable-html-rewriter`), `resolveCertificate` (a certificate per server name for `Deno.listenTls` / `Deno.serve`, `--unstable-net`), a cookie jar for `fetch` (`Deno.CookieJar`, `Deno.Cookie`, `Deno.CookieMap`, `--unstable-cookies`) and npm `patchedDependencies`. A desktop bind call whose page navigated away or whose window was destroyed is rejected and dropped. The idle trim keeps a wake-up that arrives during a trim and skips the GC on a large live heap (`DENO_IDLE_TRIM_MAX_GC_HEAP_MB`). Sloppy-import hints only for modules the graph prepared (no file-existence probe for a computed `import()` without read permission). Node compatibility: better-sqlite3 under Jest, a shell-spawned `node` shim, `node:test` subtests, a package.json script's arguments without npm's `--`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `3.0.0-denext.5`  | Security: in a package.json-only project `require()` no longer reads, without read permission, files a `node_modules` link leads to outside `node_modules` (advisory [GHSA-xhq4-83x4-g734](https://github.com/Brainwires/deno/security/advisories/GHSA-xhq4-83x4-g734)), and the memory behind `tickInfo` / `immediateInfo` / `timerInfo` belongs to its V8 backing store, so it is never read after it is freed (advisory [GHSA-mvh6-5whv-26gw](https://github.com/Brainwires/deno/security/advisories/GHSA-mvh6-5whv-26gw)). On Windows a finished process ends with `TerminateProcess`, so it can't spin in its teardown instead of exiting. The panic banner names the subcommand and argument count, not the command line. Opt-in crash reports (`DENEXT_CRASH_REPORT_URL`) from the CLI and `denort`, and the desktop runtime's panic report on the same schema. `3.0.0-denext.4` was never released.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `3.0.0-denext.6`  | Overlay windows, tray events and the activation policy ([above](#overlay-windows-tray-events-and-the-activation-policy)): click-through, hit regions, every workspace (over full-screen apps too), the taskbar entry, always-on-top levels, `show: false`, `overlay` (wlr-layer-shell) and `skipTaskbar` window options, transparent windows on WebView2; tray `click` events with their detail, `contextmenu`, `auxclick`, `mouseenter` / `mouseleave`, `popUpMenu()`, `Tray.capabilities()`, laufey's own StatusNotifierItem on Linux; `Deno.dock.setActivationPolicy` and the launch file's `activationPolicy`; `Deno.desktop.speech`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `3.0.0-denext.7`  | Security: CEF 156.0.14 (Chromium 156.0.8078.48), up from CEF 150, with Chrome's fixes from 151 through 156.0.8078.48 (advisory [GHSA-fp5v-5vcj-35wj](https://github.com/Brainwires/deno/security/advisories/GHSA-fp5v-5vcj-35wj)); Chrome's fixes from 156.0.8078.73 on come with the next runtime. Linux Wayland: `.deno-desktop/app.json`'s `initialWindow.overlay` makes the window the app starts with a layer-shell surface, a tray panel is one where the compositor has layer-shell (and opens at the click when the tray has no icon position), a non-resizable window keeps its size rather than 800 × 600, KWin leaves a frameless window frameless, and app.json's `name` titles an untitled window. Linux: `libdenort.so` is linked `-Bsymbolic`, so `node:zlib`'s Brotli no longer binds to the system `libbrotlidec` a web view loaded (a packaged webview app that used it hung). `deno doc --json` and `--html` carry no ANSI color escapes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-denext.8`  | Security: V8 15.6.75.33 (Chrome Extended Stable 156), up from 15.2.124.45, with the V8 fixes from Chrome 153 through 156; CEF 156.0.15 (Chromium 156.0.8078.80), with Chrome's fixes from 156.0.8078.73 on. Full-app update and install checks: a Windows update's files that are not PE images are under the `.exe`'s signed tree manifest, bound to the app and version; the staged tree is checked and swapped without a race, and a rollback restores only the tree it checked; a revocation check that can't complete refuses a Windows update; a macOS update needs a notarized Developer ID Application signature. The CLI embeds the expected `denort` SHA-256s and refuses a target the list doesn't name. OS quits (Cmd+Q, the Dock's Quit, a logout, a Windows session end) reach the close handlers with `reason: "quit"`; `BrowserWindow`'s `backgroundThrottling` (a hidden macOS page is throttled, not frozen); `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE` in baked permissions and scoped read and environment grants; `Deno.disarmResourceLimits(import.meta)`; the type check's npm copy under `DENO_DIR`; `--deny-write` holds against renames and links of a parent, and Windows compares paths as NTFS does. Known issue: a CEF app on an Intel Mac can crash in Chromium's own teardown when it quits, about once in 5,600 quits ([details](/docs/desktop#desktop-cef-macos-x64-quit)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `3.0.0-denext.10` | There is no `3.0.0-denext.9` release (its tag was pushed on a commit still versioned `3.0.0-denext.8`, and a tag is never reused), so this release carries that work. Security: V8 15.6.75.38, with five security merges, among them CVE-2026-121057 (type confusion in module star exports) and CVE-2026-121137 (type confusion when a debugger breaks inside optimized WebAssembly); release builds use no caches, run on pinned runner images and fail a V8 or CEF pin more than 14 days behind its branch. Microphone and camera requests decided by the backend and granted per origin by the launch file's `mediaCapture` (laufey API 53); a program sidecar's run grant records its SHA-256, and the runtime writes, guards and checks the program at every spawn; a rename needs write access to every path it moves. The macOS CEF quit crash is gone (the shutdown drain ends with `_exit` after the helpers, as on Windows); windows are sized before they are first shown (Wayland), CEF honours hidden-on-create, a custom-scheme page's localStorage commit waits longer. Node's `node --test` runner, the CommonJS compile cache (signed under `DENO_DIR`), `NODE_OPTIONS` preloads, seeded `node:crypto` and the `deno compile` argument-separator warning. Still CEF 156.0.15.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `3.0.0-denext.12` | There is no `3.0.0-denext.11` release (its tag could not pass the release gate, and a tag is never reused), so this release carries that work, with test and release-gate fixes. Terminals: `Deno.openPty`, `Deno.Command`'s `pty` option and node-pty over them (what the `pty` capability runs on); on Windows they throw `NotSupported` in this release. `node:crypto`'s `argon2()` / `argon2Sync()`; `node:stream/iter`, `node:zlib/iter` and `node:vfs`; `--seed` pins the time zone to UTC and the locale to en-US; an idle program under resource limits no longer wakes every 20 ms. A signed macOS app gets the device entitlements its `mediaCapture` asks for, and a `mediaCapture` grant to an origin other than the app's warns. Still CEF 156.0.15 (laufey API 53).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.13` | Native Node addons (node-pty) load in packaged apps again (#134): when a package ships its own addon, the runtime uses it instead of the built-in node-pty shim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `3.0.0-denext.16` | There are no `3.0.0-denext.14` or `3.0.0-denext.15` releases (neither tag produced one), so this release carries that work. Native message boxes (`Deno.desktop.dialog.showMessageBox`, app-modal with no window open), application-menu clicks delivered app-wide as a `menuclick` event on `Deno.desktop` (laufey API 55), `Deno.desktop.systemStats`, and the baked capability list in `.deno-desktop/app.json`, which serves the secure store without an unscoped `--allow-sys`. `--clean-run-env` spawns programs with a minimal environment, and `DENO_UNSTABLE_IDLE_TRIM=0` turns a baked idle trim off. Security: Node compatibility fixes in `tls.checkServerIdentity` and `http.Agent`, and SQLite 3.54.1 (RUSTSEC-2026-0459).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `3.0.0-denext.17` | Allow scopes hold on the path a symlink leads to (`--allow-read` / `--allow-write` need the target granted too; a scope covers its own resolved location), `Deno.permissions.names`, and a `permissions` object that denies every name it leaves out. Node.js gaps filled: `fetch()` through Node's global proxy, `node:http` keep-alive, pipelining and header-limit fixes, real `node:tls` session resumption and `ciphers`, the legacy `node:crypto` ciphers and brainpool ECDH, Node-named `--cpu-prof` / `--heap-prof` profiles and the `v8` / `Worker` profiling APIs, `net.Socket({ fd })` / `listen({ fd })` on descriptors the process owns, `process.execve()` and the rest of `process`, and `node:sea` over a compiled program's files; native addons install in a plain package.json project. In app windows, a chunk the app writes in one piece reaches the page as one write (WebKit could hold part of it until the next write).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.18` | Node.js gaps filled: `process.report` writes Node's diagnostic report, `NODE_V8_COVERAGE` with `v8.takeCoverage()` / `v8.stopCoverage()`, trace event files from `--trace-event-categories`, `node --permission`'s grants mapped onto Deno's permissions instead of running with every permission, ML-DSA / ML-KEM `KeyObject`s with `crypto.encapsulate()` / `decapsulate()` and brainpoolP512r1, `async_hooks` resource graphs as Node reports them, a `net.Server` sent over IPC that keeps listening in the sender, and a worker adopting a stream another thread opened through `node:fs`. Native addons build from source inside the lifecycle-script jail (node-gyp's link to the system Python is allowed). Still CEF 156.0.15. denext never pinned this release; its work reaches denext with `3.0.0-denext.21`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `3.0.0-denext.21` | There are no `3.0.0-denext.19` or `3.0.0-denext.20` releases (the `3.0.0-denext.19` tag build failed on Windows and the `3.0.0-denext.20` one was cancelled, and a tag is never reused), so this release carries that work. Terminals on Windows: `Deno.openPty`, `Deno.Command`'s `pty` option and node-pty run on ConPTY (Windows 10 1809 and later). Deno Desktop (laufey API 56): a cancelable `"willnavigate"` event on each `BrowserWindow` before the navigation guard decides (`Deno.desktop.navigationEvents`; on CEF and WebView2 a non-GET navigation is never held and goes to the guard), bridge requests marked with the requesting frame by the engine under CEF and WKWebView (`Deno.desktop.marksFrames`), `Deno.desktop.setApplicationMenu()` for a menu owned by no window, and Windows' microphone and camera privacy switches reported instead of a failing capture. Node.js: `"node": "20"` (22, 24, 26) in deno.json picks the Node.js major `process.version` reports, `--trace-exit`, `require(esm)` throwing the module's own error, and Windows fixes (unsigned child exit codes, files named like a DOS device, an IPC message sent just before exit, shell execs while Deno is `node` on PATH); an inherited descriptor needs the permission its kind implies (net for a TCP socket's address, read and write for a pipe or terminal). `--deterministic` pins `Math.random`, the time zone and the locale (`--seed=1`), not the cryptographic random sources; `Deno.createHttpClient({ userAgent })` replaces or drops the default `User-Agent`; `new Worker()` no longer blocks while the worker starts. Supply chain: `deno add` also checks the dependencies it brings in and suggests the popular name a near-miss may imitate, the malicious-version check reads every page of OSV's answer, and the lifecycle-script jail's built-in download hosts are open on port 443 only. Security: V8 15.6.75.57 (19 V8 fixes from Chrome 156's branch); CEF 156.0.28 (Chromium 156.0.8078.88), which does not yet carry the fix for the exploited CVE-2026-125350, so keep `desktop.app.allowedNavigationOrigins` minimal; Little CMS 2.19 for `createImageBitmap()`. |
| `3.0.0-denext.22` | Deno Desktop (laufey API 57 and 58): `BrowserWindow.setTitleVisibility()` and `setToolbarStyle()`, an accessory app's focused window brought to the front on macOS, and embedded web views (`BrowserWindow.prototype.createWebView()`, a `Deno.WebView` per child view, with stacking, zoom, find, print, DevTools, a context-menu event, clipboard policy and key forwarding, as `Deno.desktop.webViewCapabilities()` reports per engine). `LAUFEY_HEADLESS=1` keeps every window hidden (CEF's first one included) and leaves the app in the background at launch; an accessory app is no longer activated at launch. Web MIDI (`navigator.requestMIDIAccess()`, `--allow-midi[=devices,sysex]`) and WebRTC data channels (`RTCPeerConnection`, `RTCDataChannel`). Node.js: `node:fs` reaches an inherited descriptor and one a native addon opened, a worker without IPC has no IPC members, a self-signal on Windows writes its profiles first. An inherited property name is an unknown style in the window setters, and a packaged program busy for a moment is spawned instead of failing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.23` | WebRTC media (transceivers, senders and receivers with every browser codec, `MediaStream`), certificates (`generateCertificate()`), DTLS and ICE transports, DTMF and candidate pairs, plus `Deno.webrtc` for servers: encoded media tracks, RTP reading, certificate export, shared-port networks with 1:1 NAT, ICE-lite, ICE over TCP and mDNS host names, and the engine's log level. `info.completed` rejects a cut-short HTTP/1.1 stream, `WebSocket.close()` gives up after 5 s, refused HTTP/2 streams are retried, `node:http2` no longer re-enters nghttp2, `existsSync()` answers `false` for an unreachable special path, `deno compile` handles deeply nested npm files, every packaged Windows app gets an app id for its WebView2 data, and the language server resolves configured npm dependencies lazily.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `3.0.0-denext.24` | The [kernel sandbox](/docs/kernel-sandbox) preview: `--kernel-sandbox`, `--kernel-sandbox-report`, deno.json `permissions.kernelSandbox`, `DENO_KERNEL_SANDBOX`, `deno compile --kernel-sandbox` and `kernelSandbox` in `deno info --json` (settings and reports; nothing is enforced, and `enforce` / `broker` refuse to start). A tighter Linux script-jail socket filter (GHSA-9363-h8qp-jg52), and upstream fixes: HTTP/1 early responses and `Connection: close`, CR / LF in header values, an abort cancelling a collected `fetch` body, WebSocket close code 1006 and a checked `Sec-WebSocket-Accept`, cached async modules awaited by dynamic imports, a BOM stripped from `.env` and `.npmrc`, symlinked entrypoints, `deno compile --exclude` on canonical paths, `*.localhost` resolving to localhost, Windows timestamps on read-only files, and on the desktop the backend's process tree ended with a Windows dev run and the WebGPU surface created on the UI thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `3.0.0-denext.25` | The [kernel sandbox](/docs/kernel-sandbox)'s `--kernel-sandbox=enforce` confines `deno run` and `deno serve` on Linux (Landlock and seccomp) and macOS (Seatbelt): it refuses to start over a rule the kernel would hold more loosely than Deno and runs with the documented gaps its report lists; on Linux it scrubs the environment to the `--allow-env` names, refuses chmod / utime by path and treats an unreadable `.npmrc` as absent; `test`, `bench`, the REPL and `compile` refuse it; `broker` and `auto` are unchanged. Linux `/proc` and `/sys` files take the matching `--allow-sys` name instead of `--allow-all` (`processInfo` and `processes` are new names), and an external permission broker can hand back opened files (protocol v2, Unix). `--seed=0` seeds `Math.random`, DNS works with a zoned link-local name server, a lockfile package name starting with a multi-byte character no longer panics, and `--trace-exit` exits when `Error.prepareStackTrace` throws. Deno Desktop: the CEF host makes no DNS-over-HTTPS (secure DNS) connections, even when the system resolver is a DoH provider. Security hardening.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.27` | The content first tagged `3.0.0-denext.26`. The [kernel sandbox](/docs/kernel-sandbox) reaches the processes a program starts: a nested `deno` intersects its grant with the inherited policy, `--kernel-sandbox-exec=strict` limits the whole tree to the `--allow-run` programs, and a sandboxed run's caches live in `DENO_DIR/sandboxed/`. WebRTC Encoded Transform (`RTCRtpScriptTransform`) and SFrame, `navigator.mediaDevices` with fake devices (`DENO_FAKE_MEDIA_DEVICES=1`), and WebRTC conformance fixes. The Linux lifecycle-script jail resolves a script's metadata changes within its own root ([GHSA-488g-7qvv-g92h](https://github.com/Brainwires/denext/security/advisories/GHSA-488g-7qvv-g92h)). Deno Desktop: laufey 0.8.2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.28` | The kernel sandbox's supervising broker (`--kernel-sandbox=broker`, and `enforce` for a host-scoped `--allow-net` or a write deny inside a write allow), warn mode's observer, Linux listeners bound before the sandbox applies, and `deno compile --kernel-sandbox=enforce` (Linux, macOS, and Windows' job object and Low integrity). `Deno.Pty.foreground()` / `ttyName`, cache databases per runtime version, and the fix for RUSTSEC-2026-0592. Deno Desktop (laufey 0.9.0, API 60, CEF 156.0.31): web view downloads and permission requests, `Deno.desktop.windowOrder()` / `pointer()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `3.0.0-denext.30` | There is no `3.0.0-denext.29` release. Deno Desktop: an app that declares itself a web browser (`desktop.app.browser`) receives the `http` / `https` links the OS opens with it, as it does its deep links; a baked `unix:` network grant may start with `$DENO_DESKTOP_DATA` / `$DENO_DESKTOP_CACHE`, expanded to the app's folder at launch; the full-app update no longer waits for a detached sidecar kept across updates; a `desktop.permissions: "strict"` app is held by the [kernel sandbox](/docs/kernel-sandbox) where its engine can run inside it (otherwise its own process runs unconfined and one stderr line says so); a window can host a native view tree drawn by the `gpui` backend. The kernel sandbox: deny ceilings, `deno test` / `deno bench` under `enforce`, the broker on its own, and `auto` still applies nothing. `Deno.openRoot` (a directory handle nothing in it can escape), `Deno.createHttpClient({ denyAddresses })` (addresses a client refuses to connect to), `DENO_NARROW_PERMISSIONS` (a compiled program run with less than its baked permissions), `Deno.pipeServerIdentity` (Windows: who serves a named pipe), and the CLI reads denext's revoked-runtimes list at startup. WebRTC: the next round of web-platform-tests and ECN / L4S. `structuredClone` and `Symbol.toStringTag` follow the platform for more interfaces; `rsa` 0.10. CEF 156.0.8078.100.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `3.0.0-denext.31` | Worker, `MessagePort` and `node:worker_threads` messages are each their own task, so a listener added a few microtasks after one message (a `once` listener behind `Promise.race()`) no longer misses the next. Cargo-style cross-process locks for `DENO_DIR`, build outputs and `deno.lock`: a `deno clean`, two downloads of one package or two `deno compile -o` to one path no longer break each other, concurrent `deno.lock` writes are merged, and a contended lock prints `Blocking waiting for file lock on …`. WebRTC moves to the rtci 0.2 engine: a check that outruns its trickled candidate no longer delays the connection by a second, a receiver that loses a video frame asks for a key frame, `.local` host names resolve between peers, an answer lists only the formats the offer listed, `setCodecPreferences()` takes the audio capabilities again, and a `bundle-only` section is reached through its BUNDLE group.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-denext.32` | WebRTC: a sender's `getParameters().codecs` (and its `codec` stats) list the codecs negotiated for sending, a sender encodes the format negotiation picked (a packet cut for another format went out labelled as the negotiated one, a silent media corruption), and an `EncodedMediaTrack` sends only on a negotiated format of its own codec.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `3.0.0-denext.34` | There is no `3.0.0-denext.33` release. Deno Desktop: CEF 158.0.6 (Chromium 158.0.8127.89) through laufey 0.9.2; cookies and other profile data a Chromium 156 build wrote keep opening. Security: the WebRTC engine moves to rtci 0.4.1, which fixes a forged DTLS 1.2 ChangeCipherSpec that could end an established association (advisory [GHSA-v8j2-vmv8-623p](https://github.com/Brainwires/deno/security/advisories/GHSA-v8j2-vmv8-623p)); the engine host is now the `rtci-host` crate. A `deno.exe` cross-built for Windows has its icon and version resource.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `3.0.0-denext.36` | There is no `3.0.0-denext.35` release (its release build failed to sign, and a tag is never reused), so this release carries that work. Security: the external permission broker's protocol v2 opens locally only the fixed `/dev` and `/proc` names as written, so a path through a link that could be repointed between the check and the open goes to the broker, and a broker's descriptor must match the requested append mode ([GHSA-hwpf-vw93-r9fx](https://github.com/Brainwires/deno/security/advisories/GHSA-hwpf-vw93-r9fx)), be the same file when the broker reports another spelling on macOS ([GHSA-4qvf-mqh2-vr9r](https://github.com/Brainwires/deno/security/advisories/GHSA-4qvf-mqh2-vr9r)), and stray bytes on the broker pipe are a protocol error ([GHSA-24pj-m45j-9pjf](https://github.com/Brainwires/deno/security/advisories/GHSA-24pj-m45j-9pjf)). `Deno.openRoot` closes the gaps a review found: a recursive remove honours denies beneath it, the special-file rules apply, `stat` / `lstat` stay relative to the held folder on macOS, and `writeFile` applies `mode` to an existing file. WebRTC on rtci 0.5 (`rtci-host` 0.3), with its security fixes: SCTP FORWARD TSN hardening, an ICE restart into the `"relay"` policy no longer keeps a host or server-reflexive pair, an alternate TURN server's certificate is checked, and a DTLS 1.3 0-RTT to DTLS 1.2 downgrade is refused. The runtime owns its op contexts from its creation (a use-after-free fix). `fs.rm` / `fs.rmSync` take `maxRetries` / `retryDelay` and remove read-only files on Windows. Deno Desktop: laufey 0.9.3 shows the macOS tray tooltip only with the pointer on the icon.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-denext.37` | 3.0.0-denext.37 is published on GitHub but the runtime channel doesn't offer it: its compatibility check found a type-declaration conflict with denext, and 3.0.0-denext.38 carries its fixes. The Origin Private File System (`navigator.storage.getDirectory()` and the File System handles). Deno Desktop: `Deno.dock.setProgress(value, mode?)`, a progress bar on the app's icon. Security: V8 15.6.75.97, with 34 fixes from Chrome 156's branch, most of them security fixes; the stream resource sink is addressed by resource id, so a closed sink can't be used after it is freed ([GHSA-rjpj-wv2g-9368](https://github.com/Brainwires/deno/security/advisories/GHSA-rjpj-wv2g-9368)); internal ops stay unreachable from user code after the first lazily loaded module ([GHSA-qjq8-7hqp-ccpr](https://github.com/Brainwires/deno/security/advisories/GHSA-qjq8-7hqp-ccpr)); a native response pointer `Deno.serve` reads back from JavaScript is checked before use, so a copied one can't be freed twice (reachable without FFI only up to `3.0.0-denext.18`; [GHSA-fq38-8phh-2cfp](https://github.com/Brainwires/deno/security/advisories/GHSA-fq38-8phh-2cfp)); a `child_process.fork()` child's IPC channel is close-on-exec, so the programs it starts don't inherit it ([GHSA-h663-vw3h-5vrh](https://github.com/Brainwires/deno/security/advisories/GHSA-h663-vw3h-5vrh)); WebRTC on rtci 0.6 (`rtci-host` 0.4), whose SCTP paths cost what the input costs, whose DTLS handshake isn't locked out by junk fragments, and where a replayed ICE success response no longer keeps a path alive. `node:sqlite` reads TEXT past a NUL, `--abort-on-uncaught-exception` exits 134 on Windows as Node does, and `deno install -g` gives the right advice for skipped lifecycle scripts.                                                                                                                                                                                                                                                                                                                                                                                            |
| `3.0.0-denext.38` | Carries 3.0.0-denext.37's work, with the fix its compatibility check needed: an OPFS directory's entries are typed as TypeScript's DOM library types them. Security: V8 15.8.62.91, Chrome Stable 158's V8, up from 15.6.75.97, with the V8 security fixes of Chrome 157 and 158; V8 now follows Chrome Stable instead of Extended Stable, and a release fails when V8 is behind Stable's milestone or a patch on its branch is more than 14 days old; on the HTTP/1.1 server a chunked request body's read limit bounds the payload, not the framing, so a client can't make the server buffer a whole upload. `worker.terminate()` interrupts a worker running synchronous code (a loop, a long WebAssembly call), a V8 patch keeps the interrupt check in an optimized loop that creates arrays, and `Worker[Symbol.asyncDispose]` (under `--unstable-worker-options`) waits for the stop. `Deno.serve` has default header (60 s) and keep-alive (75 s) timeouts, options for them and for size limits, and answers an over-long request head with 431. `Deno.stat` and `node:fs` stats keep sub-millisecond times (`mtimeNs` and the other `*Ns` fields). Node: a server listening with no host is dual-stack on Windows, `node:http` resends only an idempotent request the caller hasn't destroyed, zstd decompression decodes every frame, `process.abort()` exits 134 on Windows, `node:test` fails a run on a top-level throw and validates `timeout` and `concurrency`, and `Buffer` `write` / `fill` follow Node. The TypeScript checker runs on its own thread. Rust 1.100.1 with refreshed TLS crates (rustls offers `X25519MLKEM768` first). Deno Desktop: laufey 0.11.0 (API 62), with vibrancy `state` and `cornerRadius` for `setVibrancy` / `setBackgroundMaterial`; a baked `unix:$DENO_DESKTOP_IPC` grants the app's whole local IPC namespace; the Linux `.desktop` `Name=` is `desktop.app.name` even with an output path; `deno desktop` downloads the pinned laufey release's hosts again.                                                                                                                                                                              |
| `3.0.0-denext.47` | Deno Desktop: laufey 0.17.0 (API 70) — OS-attached child windows, window-level tracking and lifecycle hardening across macOS, Windows and Linux.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `3.0.0-denext.48` | Deno Desktop: laufey 0.18.0 (API 71) — native OS speech recognition (`SFSpeechRecognizer` on macOS, WinRT `SpeechRecognizer` on Windows) and Browser Waves 2–4 (media state, muting, Picture-in-Picture, find-in-page, zoom, print/PDF, custom schemes and navigation controls).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `3.0.0-denext.49` | Deno Desktop: laufey 0.19.0 (API 72) — native WebView tab suspension (`setSuspended` / `isSuspended`), per-tab `cpuPercent` in `processInfo()`, full-page and clipped WebView screenshots (`captureFullPage` / `captureClip`), per-cookie inspection and deletion including `HttpOnly` (`listWebViewCookies` / `deleteWebViewCookie`), OS hardware media keys and system Now Playing (`setNowPlaying` / `media-command`), and strict per-tab process isolation (`isolatedProcess`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `3.0.0-denext.50` | Node.js v26.15.1 compatibility wave (including post-quantum crypto `ML-KEM`, `ML-DSA`, and `SLH-DSA` via `aws-lc-rs`) and native hybrid classical + post-quantum ML-DSA-65 signature verification for desktop self-updates and runtime manifests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `3.0.0-denext.51` | Node.js v26.15.1 parity checkpoint: strict FIFO plaintext delivery in `TLSWrap` under backpressure, TLS/HTTP2/crypto/worker/fs/test-runner fixes verified across all 6 OSes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `3.0.0-denext.52` | Upgrades WebRTC to `rtci` v1.3.0 (`rtci-host` 0.8.0) and lands the Denext 5.0.0 Node.js v26.15.1 parity waves (TLS session stores & SNI, worker stdio/error propagation, module hooks, `node:test`, REPL, inspector, perf_hooks, WebStreams, CryptoKey hidden slots, and V8 serialization).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `3.0.0-denext.53` | Moves the native TypeScript 7 checker and LSP (`tsgo` / `tsgoLsp`) to TypeScript 7.1.2, lands Nest Phase 1 runtime fixes, and completes all stage-r4 kernel-sandbox fixes and verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `3.0.0-denext.54` | Deno Desktop: laufey 0.20.0 (API 73) — embedded child WebView `autoplayPolicy` (`"allow"` \| `"user-gesture"` \| `"no-audio"`), native blank-canvas `backgroundColor` (hex or `"transparent"` across WKWebView, WebView2, WebKitGTK and CEF), and macOS 12+ `pauseAllMediaPlayback()` / `setMediaPlaybackSuspended(boolean)` with corresponding `webViewCapabilities()` flags. Ships lean `denort-slim` binaries for `deno compile` (auto-selected when the entry omits WebGPU/FFI/WebRTC/KV/etc.; opt out with `--full-runtime`) and hardens SQLite cache databases against `SQLITE_READONLY` environments.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

denext needs the runtime it pins. A runtime supplied some other way may lack what denext relies
on: a quiet launch for a child the app starts from its own executable (a sidecar's `spawnSelf`,
which otherwise begins its stdout with the loader's launch messages and needs `permissions.run`
over the executable), the relay URL the page's WebSockets use, the update manifests' `expiresAt`
and `sequence`, and the launch file's `bridgeOrigins`. No release number is readable at run time,
so denext detects only one of these by what the runtime offers: an app at its custom origin whose
runtime publishes no `DENO_DESKTOP_WS_URL` prints one warning that says the page's WebSockets,
full-app updates and `spawnSelf` won't work as documented, and gives the fix (repackage with the
runtime denext pins). The endpoints stay up there as long as the runtime marks relayed requests.
The other gaps aren't detected; the fix is the same.

A runtime that doesn't mark relayed requests is refused outright wherever the app runs at its
custom origin. The relay mark is how the app tells a request any local process sent through the relay
from one its own page made, so a window on such a runtime (supplied through
`DENORT_DESKTOP_BIN` / `LAUFEY_DEV_DIR`, `DENEXT_DESKTOP_RUNTIME_DIR` or an older build) gets no
per-launch token and every `/_denext/desktop/*` endpoint is refused, with a startup message naming
the fix. denext detects that release by `Deno.desktop.authSession.cancel`, which shipped with the
mark. The stock runtime has no relay and is unaffected by either check.

## How it's tested

Each layer has its own gate, and a release runs all of them:

- **laufey, on every backend.** laufey's CI runs a `native_e2e` battery, the same
  backend-agnostic checks (state readbacks, event callbacks, the clipboard, menu and tray click
  round trips, custom-scheme pages and streaming) under winit, WebView and CEF on macOS and
  Windows and CEF on Linux, plus storage that must survive a relaunch, the launch file and the
  single-instance lock. On Linux WebKitGTK, which isn't thread-safe under a headless worker-thread
  runtime, it runs the request-body round trip and the storage test.
- **The Deno fork, at upstream's bar.** The fork removes upstream's generated workflows, so it
  runs upstream Deno's own test bar itself on macOS, Windows and Linux: `tools/lint.js` (clippy
  with upstream's deny flags, dlint) and the format checks, `cargo test --lib` over upstream's
  crate list, and the unit and spec test suites, with the same commands and flags as Deno's CI.
- **The runtime, packaged and launched.** The release workflow builds every target on its own
  runner, packages a small app with the toolchain's `deno desktop` on both backends and launches it.
  An end-to-end suite then packages one app per area (the origin and memory transport, per-app
  storage, deep links and scheme ownership, the window API, drag and drop and dialogs, passkeys,
  shortcuts and DevTools, menus and notifications, full-app updates with throwaway keys), launches
  them the ways the OS does, and fails the job on any failure or timeout. On Windows it installs
  the real `.msi`.
- **denext, from the page.** The
  [desktop kitchen sink](https://github.com/Brainwires/denext/tree/main/examples/desktop-kitchen-sink)
  turns on every capability, calls each one from the page and asserts the results, including a
  real update installed, left unconfirmed and rolled back, and the backend hooks (Window-menu
  items, a second launch, will-navigate, `ctx.caller`, `notify()` and a quit guard's message box
  outlasting the guards' deadline) on a launch of their own. Its window test
  (`.github/workflows/desktop-window.yml`) runs on Linux, macOS arm64, macOS Intel and Windows,
  when dispatched before a release and on every push that touches the desktop code; a check that can't run on a hosted
  runner must say why.

## How it works

denext pins the runtime in
[`src/build/desktop-runtime-pin.json`](https://github.com/Brainwires/denext/blob/main/src/build/desktop-runtime-pin.json):
the release tag, the Deno version and commit, the laufey commit and C API version, and for every
target and backend the archive's URL, size and SHA-256. When `denext desktop run`, `dev` or
`package` (or a scaffolded `scripts/package-*.ts`) needs the runtime, it:

1. reuses `<Deno cache>/denext-desktop-runtime/<version>/<target>-<backend>/` when that directory
   carries a marker matching the pin and every recorded file is present at its recorded size. No
   network is needed after the first download. `--verify-runtime` (or
   `DENEXT_DESKTOP_RUNTIME_VERIFY=1`) re-hashes every file instead, and so does the first use a
   week after the last full check (recorded in `.denext-verified-at`), so a same-size change to a
   cached file is caught without the flag too;
2. otherwise streams the archive into a private temp directory, refusing it the moment it grows
   past its pinned size, and checks the size and SHA-256 before anything touches it. Nothing is
   extracted from an unverified archive;
3. extracts it with a safe extractor (no absolute paths, no `..` entries, no links that leave the
   directory, no special files), writes the marker (each file's size and SHA-256) and moves the
   tree into place in one rename. Two builds racing each other are safe;
4. runs the toolchain's `deno desktop` with `DENORT_DESKTOP_BIN` and `LAUFEY_DEV_DIR` set.

The Deno cache is `DENO_DIR` when it is set, otherwise the default Deno itself uses
(`~/Library/Caches/deno`, `%LOCALAPPDATA%\deno`, `$XDG_CACHE_HOME/deno` or `~/.cache/deno`). The
backend comes from `desktop.backend` in `deno.json` (`webview` by default, or `cef`).

**denext's Deno, built from 2.9.8.** `deno desktop` embeds the runtime, so the `deno` that builds
must be denext's Deno runtime (its `denext <version> (Brainwires)` identity line, `3.0.0-denext.8` or
later) built from the runtime's Deno release. `denext desktop run`, `dev` and `package` build with
the toolchain (`package` puts it first on the packaging script's `PATH`), as does the scaffolded
`desktop:package` task, which runs `denext desktop package`; a task of your own that runs a
packaging script on an upstream `deno` stops before the build with the fix. denext 5.0 has no stock-runtime fallback for `run` / `dev`.

**Cross-OS packaging.** 2.9.8's CLI looks a `LAUFEY_DEV_DIR` backend up under the host's
executable name (`laufey_webview.exe` on Windows, `laufey_webview` elsewhere), then copies the
backend's directory into the app and renames the binary to the app's launcher. For a Windows app
packaged on macOS or Linux, or a Linux app on Windows, denext offers the backend under the host's
name from a sibling of the verified runtime (`<target>-<backend>.cross-host`, hard links into it,
copies where the filesystem can't link), so every Linux and Windows target packages from any host.
`--verify-runtime` re-hashes that sibling too, against the runtime it copies, and rebuilds it on
any difference. macOS apps package on a Mac.

**`denext doctor`** reports the pinned runtime version, whether it is cached and verified on this
machine, and whether `deno` is denext's runtime built from the release it needs.

| Variable                           | Effect                                                                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DENEXT_DESKTOP_RUNTIME=pinned`    | The default: denext's runtime, downloaded and verified.                                                                                                                       |
| `DENEXT_DESKTOP_RUNTIME=stock`     | Refused since denext 5.0 (see [No stock runtime](#no-stock-runtime)).                                                                                                         |
| `DENEXT_DESKTOP_RUNTIME_DIR=<dir>` | A local runtime build, checked for its layout only (runtime work). Its `BUILD_INFO.json` version decides the packaged launch policies; without one the app gets none of them. |
| `DENEXT_DESKTOP_RUNTIME_VERIFY=1`  | Re-hash every cached file before use (`--verify-runtime`).                                                                                                                    |
| `DENEXT_DESKTOP_RUNTIME_ATTEST=1`  | Require `gh attestation verify` of a fresh download (`--attest-runtime`).                                                                                                     |
| `DENEXT_DESKTOP_RUNTIME_ATTEST=0`  | Never run it (unset: run it when `gh` is signed in, else say so).                                                                                                             |

The provenance check accepts only an attestation from the runtime repository's release workflow
(`.github/workflows/denext_runtime.yml`) built from the pinned tag. The build may run on a
GitHub-hosted runner or on one of the runtime repository's own self-hosted runners.

A new runtime release is pinned in the denext repository with
`deno task desktop:pin-runtime <tag>` (for example `denext-runtime-v2.9.7-denext.6`). It reads the
release's `manifest.json` and `SHA256SUMS`, requires them to agree on every archive and every URL to
be that tag's download, then downloads (or, with `--archives <dir>`, reads) each archive, hashes it
and runs the same provenance check, and writes `src/build/desktop-runtime-pin.json` only when all of
them pass.

The packaged app's `--allow-*` flags don't change: the download happens in the packaging step, not
in the app.

### The Windows CEF layout

A runtime whose CEF backend runs Chromium's sandbox on Windows (2.9.7-denext.11) lays a Windows
CEF app out as:

```
<App>/
  <App>.exe          CEF's bootstrap, with the app's icon and version resources
  <App>.dll          laufey's CEF host (laufey.dll, renamed): the bootstrap loads it by its name
  <App>.runtime.dll  the runtime: the host loads it by the executable's name
  libcef.dll, ...
```

The 2.9.8-based CLI names the runtime `<App>.dll` and leaves `laufey.dll` in place, so denext's
package script and `denext desktop run` / `dev` move the two and stamp the executable's resources
(TypeScript, so it works from any host) whenever `laufey.dll` is in the bundle; a bundle that
already has `<App>.runtime.dll` is used as it is. The signing step signs every PE file, both
libraries included: a signed bootstrap loads only a client library signed with the same, trusted,
certificate. The webview backend keeps `<App>.exe` (its host) and `<App>.dll` (the runtime).

## No stock runtime

denext 5.0 removed the `DENEXT_DESKTOP_RUNTIME=stock` opt-out: every window `denext desktop run`,
`dev` and `package` build runs on the pinned runtime (or a `DENEXT_DESKTOP_RUNTIME_DIR` build of
it), and `stock` is refused with the fix. An app built some other way (`deno desktop` on an
upstream Deno, outside denext) still degrades instead of breaking: it is served from a loopback
origin that changes each launch, window calls beyond size, position, title and show / hide reject
`unsupported`, and capabilities that need the runtime answer `unavailable` while the page keeps
its web path. Every `denext/mobile` and `denext/desktop` function is feature-detected this way.

## Upstream first

The fork is a bridge, not a destination. Every change is offered upstream, and the fork retires
feature by feature as Deno and laufey merge them. **The exit criterion is stock Deno shipping it
all**: when it does, denext uses the stock runtime and the forks are archived.

Our open pull requests to [laufey](https://github.com/littledivy/laufey):

- [#84](https://github.com/littledivy/laufey/pull/84): feat(scheme): serve embedder-registered
  custom schemes as secure origins on every backend
- [#85](https://github.com/littledivy/laufey/pull/85): fix(capi/windows): stop predefining
  `_WCHAR_T_DEFINED` for bindgen
- [#86](https://github.com/littledivy/laufey/pull/86): fix(webview/linux): forward custom-scheme
  request bodies on WebKitGTK
- [#87](https://github.com/littledivy/laufey/pull/87): feat: read launch configuration from
  `laufey-launch.json` next to the executable
- [#88](https://github.com/littledivy/laufey/pull/88): feat: per-app persistent web data
  directories on every backend

The rest of the laufey work and the Deno pull requests for the runtime patches follow, one area at
a time. The forks also carry open upstream work by other contributors, cherry-picked with their
authorship, ahead of a release that includes it: Deno
[#35662](https://github.com/denoland/deno/pull/35662),
[#35675](https://github.com/denoland/deno/pull/35675),
[#36421](https://github.com/denoland/deno/pull/36421),
[#36761](https://github.com/denoland/deno/pull/36761),
[#36789](https://github.com/denoland/deno/pull/36789) and
[#37026](https://github.com/denoland/deno/pull/37026) (the exit-crash fix in `2.9.7-denext.19`), and
laufey
[#77](https://github.com/littledivy/laufey/pull/77),
[#79](https://github.com/littledivy/laufey/pull/79),
[#80](https://github.com/littledivy/laufey/pull/80) and
[#81](https://github.com/littledivy/laufey/pull/81). When those merge, the fork takes the
upstream version.

## Supply chain and trust

- **Public source.** Both forks are public, and each runtime release names the exact Deno and
  laufey commits it was built from.
- **Reproducible CI.** The release workflow
  ([`.github/workflows/denext_runtime.yml`](https://github.com/Brainwires/deno/blob/development-denext/.github/workflows/denext_runtime.yml)
  in the Deno fork) builds every target on its own runner, checks architectures and dynamic
  dependencies, and packages and launches a small app with the fork's `deno desktop` on both
  backends before anything is published. The fork's repository describes how to reproduce a
  build locally.
- **One laufey revision.** laufey's C API is version-exact, so the `laufey` crate `libdenort`
  links and the backend hosts are built from the same commit, and the workflow fails if their API
  versions differ.
- **Verified before use.** denext checks the size and SHA-256 of every archive against its own pin
  before extracting it, and the cached files against the marker before reusing them.
- **Attested.** Every archive has a build provenance attestation, checked on every fresh download
  whenever the GitHub CLI is signed in (the build says so when it is not); `--attest-runtime` makes
  the check required.

```sh
gh attestation verify deno-desktop-runtime-<version>-<target>-<backend>.tar.gz -R Brainwires/deno
```

The runtime binaries are not code-signed: your app is signed with your own identity when you
package it (see [Desktop apps](/docs/desktop)).
