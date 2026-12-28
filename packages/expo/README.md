# @denext/expo

Expo SDK shims, native capability bridges, UI wrappers, and shim manifest for denext apps.

## Usage

```ts
import { registerRootComponent } from "@denext/expo";
import * as Haptics from "@denext/expo/haptics";
import { EXPO_SHIMS } from "@denext/expo/manifest";
```

## Subpaths

- `@denext/expo` — Core `expo` runtime (`registerRootComponent`, `EventEmitter`, `NativeModule`, `SharedObject`, `Platform`, `fetch`, and releasing shared-object hooks).
- `@denext/expo/<name>` — Individual Expo SDK package shims (`haptics`, `camera`, `image`, `file-system`, `sqlite`, `notifications`, `auth-session`, and more).
- `@denext/expo/manifest` — The `EXPO_SHIMS` manifest mapping each supported Expo package to its shim module, pinned SDK version, and coverage status.
- `@denext/expo/package-root` — Package base URL helper for `@denext/denext`'s build pipeline.
