# @denext/desktop

Deno Desktop capability bridge, window and app controls, sidecar host, and signed overlay updater for denext apps.

## Usage

```ts
import { desktopExtension, desktopOs } from "@denext/desktop";
import { openWindow, setWindowTitle } from "@denext/desktop/window";
import { getTray, registerShortcut } from "@denext/desktop/app";
```

## Subpaths

- `@denext/desktop` — Browser-safe desktop client runtime, window controls, and app controls.
- `@denext/desktop/client` — Typed desktop capability bridge client, extension caller, PTY client, system stats, and WebSocket relay URL helper.
- `@denext/desktop/window` — Window bounds, title bar, drag regions, child windows, embedded webviews, speech recognition, and window messaging.
- `@denext/desktop/app` — Application menus, tray, dock, global shortcuts, launch-at-login, user activity, default browser, and power monitor.
- `@denext/desktop/clerk` — Native Clerk passkey and OAuth bridge for Deno Desktop windows.
- `@denext/desktop/updater` — Signed UI overlay updater and manifest verification.
- `@denext/desktop/updater-delta` — Block-level delta patch creation and verification for UI overlays.
- `@denext/desktop/binary-channel` — Framed binary streaming channel over desktop transport.
- `@denext/desktop/power-monitor` — Battery, thermal, suspend/resume, and idle state events.
- `@denext/desktop/sidecar-worker` — Worker bootstrap and lifecycle protocol for bundled desktop sidecars.
