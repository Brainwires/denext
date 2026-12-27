# @denext/drive

Unified CDP and WebKit inspector driver for running denext apps across web, desktop, Android, and iOS with stale-build protection.

## Usage

```ts
import { driveTarget } from "@denext/drive";

const tree = await driveTarget({ target: "web", action: "tree" });
console.log(tree.formatted);
```

## Subpaths

- `@denext/drive` — high-level `driveTarget`, option normalization, and text formatting.
- `@denext/drive/actions` — CDP actions (`tree`, `screenshot`, `tap`, `type`, `state`, `logs`, `prefer`).
- `@denext/drive/protocol` — `CdpTransport`, `WebSocketCdpTransport`, and `evaluateInPage`.
- `@denext/drive/stale` — stale-build freshness checks (`checkBuildFreshness`, `assertBuildFresh`, `StaleBuildError`).
- `@denext/drive/targets` — target discovery (`web`, `desktop`, `android`, `ios`) and Android ADB/DevTools helpers.
