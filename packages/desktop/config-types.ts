/**
 * The canonical `desktop.capabilities` key list, drift-tested against the `denext desktop add`
 * catalog. The `desktop` config TYPES themselves live in {@link ../server/config.ts} (so
 * `deno task gen:config-schema` resolves them into a real object schema for the `denext ui` form,
 * the same way it does `MobileConfig`) — import `DesktopConfig` etc. from there.
 *
 * Nothing runs at import beyond the const; safe to reference anywhere.
 *
 * @module
 */

/**
 * The capability keys `denext desktop add <name>` writes — the canonical list, kept in lockstep
 * with the catalog in {@link ../build/desktop-capabilities.ts} by a drift test. `echo` (a built-in
 * diagnostic) and `extensions` (user-extension module paths) are NOT `desktop add` capabilities and
 * are intentionally absent. When the catalog gains a capability, add it here AND to
 * `DesktopCapabilitiesConfig` in `../server/config.ts`, or the drift test fails.
 */
export const DESKTOP_ADD_CAPABILITY_KEYS = [
  "secureStore",
  "fs",
  "sqlite",
  "contextMenu",
  "shell",
  "authSession",
  "dialogs",
  "notifications",
  "keepAwake",
  "clipboard",
  "device",
  "passkeys",
  "globalShortcuts",
  "launchAtLogin",
  "systemStats",
  "updates",
  "pty",
  "microphone",
  "camera",
  "localIpc",
  "speechRecognition",
  "midi",
] as const;

/**
 * Reverse-proxy configuration for SPA serving — the SPA analogue of a Vite dev
 * server's `server.proxy`. The client talks to its own origin and denext relays
 * matched requests (HTTP + WebSocket) to a separate backend.
 */
export interface SpaProxyConfig {
  /**
   * Path prefixes forwarded to {@link target}, matched against the start of the
   * request pathname — a prefix matches the exact path and any sub-path (e.g. `/api`
   * matches `/api` and `/api/users`). Everything else is served from the SPA export.
   */
  prefixes: string[];
  /**
   * Backend origin matched requests are forwarded to (e.g. `"http://127.0.0.1:3773"`).
   * HTTP is relayed via `fetch` (cookies passed through, `Set-Cookie` `Domain`/`Secure`
   * stripped so they bind to the proxy origin over http); a WebSocket upgrade is
   * bridged to the backend with the request `Cookie` forwarded on the handshake.
   *
   * This is a **desktop/dev convenience** for reaching a *local* backend, not a
   * production reverse proxy — the target must be loopback unless
   * {@link allowNonLoopback} is set (at which point the security implications of
   * running an open reverse proxy are yours).
   */
  target: string;
  /** Permit a non-loopback {@link target}. Default `false` (loopback-only). */
  allowNonLoopback?: boolean;
}

/** The `shell` desktop capability's scoped options (an allowlist per action). */
export interface DesktopShellConfig {
  /** URL schemes `openExternal` may hand to the system browser (e.g. `["https:", "mailto:"]`). */
  openExternal?: string[];
  /** Allow `openPath` (open a path with its default app). */
  openPath?: boolean;
  /** Allow `reveal` (show a path in the file manager). */
  reveal?: boolean;
  /** Allow `trash` (move a path to the OS trash). */
  trash?: boolean;
  /**
   * File extensions `openPath` may open despite its executable/script denylist — bare, no
   * leading dot, case-insensitive (e.g. `["py", "sh"]`). By default `openPath` refuses
   * programs, scripts and launchers, because the OS default handler would RUN them; list an
   * extension to opt back in when you trust the handler for that type. Ignored unless
   * `openPath` is true; `reveal` and `trash` never execute, so they are unaffected.
   */
  openPathAllowExtensions?: string[];
}

/**
 * The `fs` desktop capability's scoped roots (path tokens `$APPDATA` / `$CACHE` / `$DOCUMENTS`,
 * plus the per-session `$PICKED` set the user grows through native dialogs).
 */
export interface DesktopFsConfig {
  /** Roots the app may read. */
  read?: string[];
  /** Roots the app may write. */
  write?: string[];
}

/**
 * `desktop.secureStore`: the `secureStore` capability's options. Every caller's items are kept
 * apart: the pages under `<identifier>/page`, an extension (`ctx.secureStore` / `host.secureStore`)
 * under `<identifier>/ext/<name>`; items an earlier denext stored for the pages under the bare
 * identifier move into the page namespace on their first read.
 */
export interface DesktopSecureStoreConfig {
  /**
   * macOS: move the items an earlier denext wrote through `/usr/bin/security` (which any program of
   * the user could read through it) into the runtime's own Keychain store on their first read, and
   * use `security` as the store under a runtime without its own. While on, the packaged app keeps
   * `--allow-run=security`. Set `false` for an app that never shipped that path: `security` is then
   * never run nor baked, and a runtime without its own macOS store fails every call
   * `backend_unavailable`. Default `true`; `denext desktop add secure-store` writes `false` when it
   * enables the capability for the first time.
   */
  legacy?: boolean;
}

/**
 * `desktop.capabilities`: which native capabilities the page may reach, keyed by the name
 * `denext desktop add <name>` writes. `true` enables a capability with its defaults; an object
 * scopes it. Anything absent is denied. An unknown key is allowed (a newer `desktop add`) and the
 * validator warns on it.
 */
export interface DesktopCapabilitiesConfig {
  /** OS keychain: macOS Keychain / Linux libsecret / Windows WinRT PasswordVault (the Windows
   * backend is verified by the Windows CI round-trip). */
  secureStore?: boolean;
  /** App files under the OS app-support / cache folders. */
  fs?: boolean | DesktopFsConfig;
  /** An app SQLite database under the app-support folder. */
  sqlite?: boolean;
  /**
   * `showContextMenu` / `useContextMenu` as the OS's native menu (submenus, disabled and checked
   * items, a real dismissal) through denext's pinned runtime; under the stock runtime the page keeps
   * its in-page menu.
   */
  contextMenu?: boolean;
  /** Open external URLs / paths / reveal / trash (scoped). */
  shell?: boolean | DesktopShellConfig;
  /**
   * System-browser OAuth via `openAuthSession` (loopback redirect). The runtime's auth-session
   * endpoint is default-deny unless this is enabled; the packaged app then bakes the browser
   * opener's `--allow-run`.
   */
  authSession?: boolean;
  /** Native open/save/folder dialogs returning paths. */
  dialogs?: boolean;
  /**
   * Local notifications as the OS's own through denext's pinned runtime: shown now or scheduled
   * (repeating triggers too), cancelled and listed, with action buttons, the permission status, and
   * clicks routed to `onLocalNotificationTapped` (including the one that launched the app). Under the
   * stock runtime the page keeps the WebView's Notification API (immediate only).
   */
  notifications?: boolean;
  /**
   * System-wide keyboard shortcuts (`registerShortcut` in `denext/desktop/app`) through denext's
   * pinned runtime: macOS hot keys, Windows `RegisterHotKey`, X11 key grabs, the Wayland
   * GlobalShortcuts portal (the user approves each).
   */
  globalShortcuts?: boolean;
  /**
   * Start the app at login (`getLaunchAtLogin` / `setLaunchAtLogin` in `denext/desktop/app`)
   * through denext's pinned runtime: a macOS login item, a Windows `Run` value, a Linux XDG
   * autostart entry, named after `desktop.app.identifier`.
   */
  launchAtLogin?: boolean;
  /**
   * The machine's aggregate CPU, GPU and memory load (`system.stats` / `system.onStats` in
   * `denext/desktop/client` and `denext/desktop`) through `Deno.desktop.systemStats` in denext's Deno
   * Desktop runtime (`unsupported` on a runtime without it). Percentages only, no per-process data; it bakes no
   * Deno permission (the runtime serves it to an app whose launch config lists the capability).
   */
  systemStats?: boolean;
  /**
   * The page drives the app's own updates (`checkForUpdates` / `applyUpdates` from
   * `denext/updates`): the signed UI overlay ({@link DesktopUpdateConfig.ui}) and the whole app
   * ({@link DesktopUpdateConfig.manifestUrl}, denext's pinned runtime), with download progress.
   */
  updates?: boolean;
  /** Prevent the machine from sleeping while held. */
  keepAwake?: boolean;
  /**
   * Terminals for the page (`spawnPty`, `writePty`, `onPtyData`, … in `denext/desktop/client`)
   * over the runtime's `Deno.openPty` (denext's Deno Desktop runtime; `unsupported` on a runtime
   * without it, or whose `Deno.openPty` has no terminals on this OS, as an older one on Windows). A page starts only a program on the {@link DesktopPtyConfig.shells}
   * allow-list, which the packaged app bakes as its `--allow-run`; each terminal belongs to the
   * window that started it. `true` takes the defaults.
   */
  pty?: boolean | DesktopPtyConfig;
  /**
   * The OS clipboard — text, HTML and PNG images (`readClipboard` / `writeClipboard` /
   * `clipboardFormats`) — through denext's pinned runtime; under the stock runtime the page keeps
   * the WebView's `navigator.clipboard` (text).
   */
  clipboard?: boolean;
  /** Device info (`os`, `osVersion`, `model?`). */
  device?: boolean;
  /**
   * Native passkeys (macOS Touch ID / iCloud Keychain, Windows Hello; none on Linux) through
   * denext's pinned runtime, for a page whose custom-scheme origin the webview's own WebAuthn cannot
   * use (the bridge behind `denext/desktop/clerk`). `{ rpIds }` pins the relying-party IDs the app
   * may request and is required; anything else answers `invalid_rp` without reaching the OS.
   * The list is also written to the packaged app's `laufey-launch.json` (`"passkeyRpIds"`), so the
   * webview backend enforces it natively; under a runtime that reads `"strictPolicy"` a launch
   * file without it refuses every ceremony. `false` (or leaving it out) disables it.
   */
  passkeys?: false | DesktopPasskeysConfig;
  /**
   * The page's `getUserMedia({ audio })` gets the microphone, for the app's own origin only (never
   * another origin the window navigates to, nor a sub-frame of another origin, except on Linux,
   * where WebKitGTK does not say which frame asks: a sub-frame the page delegates the device to with
   * `allow="microphone"` gets it). The packaged app's `laufey-launch.json` carries the grant
   * (`"mediaCapture"`), macOS's `Info.plist` its `NSMicrophoneUsageDescription`, and a signed macOS
   * build the `com.apple.security.device.audio-input` entitlement. It needs a Deno Desktop runtime
   * that reads `"mediaCapture"` and so enforces the grant: `denext desktop package` refuses an
   * older one. macOS still asks the user once. The options take `usageDescription` and
   * `speechRecognitionUsageDescription` (macOS's `NSSpeechRecognitionUsageDescription`, written
   * only when given: the text macOS shows before a page's speech recognition may run).
   */
  microphone?: boolean | DesktopMicrophoneConfig;
  /**
   * The page's `getUserMedia({ video })` gets the camera, as `microphone` does the microphone
   * (`NSCameraUsageDescription`, `com.apple.security.device.camera`).
   */
  camera?: boolean | DesktopMediaCaptureConfig;
  /**
   * Per-user local IPC (`listenLocalIpc` / `connectLocalIpc` from `denext/desktop`): grants
   * `unix:$DENO_DESKTOP_IPC` (the app's per-user POSIX socket folder `<app data>/ipc` or Windows
   * per-user named pipe prefix `\\.\pipe\<appId>.<user>.`) without global `--allow-write` or
   * `--allow-net`. Requires `desktop.app.identifier` and a Deno Desktop runtime that expands
   * `$DENO_DESKTOP_IPC`.
   */
  localIpc?: boolean;
  /**
   * Native OS speech recognition (`startSpeechRecognition` / `stopSpeechRecognition` /
   * `speechRecognitionLocales` / `onSpeechRecognitionEvent` from `denext/desktop/window`):
   * macOS `SFSpeechRecognizer`, Windows WinRT `SpeechRecognizer` (unsupported on Linux). On macOS,
   * packaging writes `NSSpeechRecognitionUsageDescription` + `NSMicrophoneUsageDescription` into
   * `Info.plist` and adds `com.apple.security.device.audio-input` to signed builds.
   */
  speechRecognition?: boolean | DesktopSpeechRecognitionConfig;
  /**
   * Web MIDI (`navigator.requestMIDIAccess()`) in the packaged app's Deno backend: CoreMIDI on
   * macOS, WinMM on Windows, the ALSA sequencer on Linux. `true` bakes `--allow-midi` (device
   * access without SysEx); `{ sysex: true }` bakes `--allow-midi=devices,sysex` so the backend may
   * also send and receive System Exclusive messages.
   */
  midi?: boolean | DesktopMidiConfig;
  /** The `echo` diagnostic capability (bridge connectivity check). */
  echo?: boolean;
  /** User extension module paths (`defineDesktopExtension`); each module's `name` is its cap name. */
  extensions?: string[];
}

/** `desktop.capabilities.pty` options. */
export interface DesktopPtyConfig {
  /**
   * What closing the window that started a terminal (or reloading its page) does to it: `"kill"`
   * (the default) ends it; `"detach"` keeps it running with no window, and a window finds it with
   * `listPtys()` and takes it over with `attachPty(id)`, getting the output it missed. Detaching
   * only helps while the app keeps running with no window (`desktop.app.keepAlive`, or a tray):
   * `denext desktop doctor` warns otherwise.
   */
  onWindowClose?: "kill" | "detach";
  /**
   * The most bytes of output kept per terminal for `attachPty` (and its `exit`): 0 keeps none,
   * else 4096 to 64 MiB. Default 512 KiB.
   */
  replayBytes?: number;
  /**
   * The programs a page may start, as absolute paths (`/bin/zsh`,
   * `C:\Windows\System32\cmd.exe`); an entry for another OS is ignored on this one. The
   * packaged app bakes `--allow-run` for exactly these paths. Default: the OS's login shells and
   * `/bin/sh` on macOS and Linux, Windows PowerShell and `cmd.exe` on Windows. With no `shell`, a
   * terminal starts the user's `$SHELL` when it is on the list, else the first entry.
   */
  shells?: string[];
}

/** `desktop.capabilities.microphone` / `camera` options. */
export interface DesktopMediaCaptureConfig {
  /**
   * What macOS shows when it asks the user for the device (`NSMicrophoneUsageDescription` /
   * `NSCameraUsageDescription`). Default: "<app name> uses your microphone." / "… camera.".
   */
  usageDescription?: string;
}

/** `desktop.capabilities.microphone` options. */
export interface DesktopMicrophoneConfig {
  /**
   * What macOS shows when it asks the user for the microphone (`NSMicrophoneUsageDescription`).
   * Default: "<app name> uses your microphone.".
   */
  usageDescription?: string;
  /**
   * What macOS shows when a page's speech recognition (WebKit's `webkitSpeechRecognition`) asks
   * the user (`NSSpeechRecognitionUsageDescription` in `Info.plist`). Written only when set: macOS
   * ends an app that starts speech recognition without it. It needs no entitlement of its own.
   */
  speechRecognitionUsageDescription?: string;
}

/** `desktop.capabilities.speechRecognition` options. */
export interface DesktopSpeechRecognitionConfig {
  /**
   * What macOS shows when asking the user for speech recognition permission
   * (`NSSpeechRecognitionUsageDescription` in `Info.plist`). Default: `"<app name> uses speech
   * recognition."`.
   */
  usageDescription?: string;
  /**
   * What macOS shows when asking the user for microphone permission if `microphone` is not also
   * configured (`NSMicrophoneUsageDescription` in `Info.plist`). Default: `"<app name> uses your
   * microphone."`.
   */
  microphoneUsageDescription?: string;
}

/** `desktop.capabilities.midi` options. */
export interface DesktopMidiConfig {
  /**
   * Also allow System Exclusive (SysEx) messages (`--allow-midi=devices,sysex` instead of
   * `--allow-midi`). SysEx can reprogram connected MIDI hardware, so it is opt-in.
   */
  sysex?: boolean;
}

/** `desktop.capabilities.passkeys` options. */
export interface DesktopPasskeysConfig {
  /**
   * The relying-party IDs (`"example.com"`) the app may request. Required: an empty list allows
   * none (enforced natively and failing closed; `denext doctor` flags it), and no default allows
   * any.
   */
  rpIds: string[];
}

/**
 * {@link DesktopConfig.backend} per OS: each target's window engine. An OS left out takes
 * `default`, else `"webview"`.
 */
export interface DesktopBackendConfig {
  /** The macOS app's engine (`"webview"`: WKWebView). */
  macos?: "webview" | "cef" | "raw" | "gpui";
  /** The Windows app's engine (`"webview"`: WebView2). */
  windows?: "webview" | "cef" | "raw" | "gpui";
  /** The Linux app's engine (`"webview"`: WebKitGTK, which has no WebRTC). */
  linux?: "webview" | "cef" | "raw" | "gpui";
  /** The engine of every OS not named here. */
  default?: "webview" | "cef" | "raw" | "gpui";
}

/** How far above other windows an always-on-top window floats (Electron's level names). */
export type DesktopWindowLevel = "floating" | "status" | "pop-up-menu" | "screen-saver";

/**
 * When macOS vibrancy blurs: `"followsWindow"` (the OS default) only while the window is key, so a
 * window that never becomes key (`focusable: false`) shows the flat inactive material; `"active"`
 * always (an overlay); `"inactive"` never.
 */
export type DesktopVibrancyState = "active" | "inactive" | "followsWindow";

/** A macOS window button position ({@link DesktopWindowConfig.windowButtonPosition}). */
export interface DesktopWindowButtonPosition {
  /**
   * Points from the window's left edge.
   *
   * @minimum 0
   */
  x: number;
  /**
   * Points from the window's top edge.
   *
   * @minimum 0
   */
  y: number;
}
