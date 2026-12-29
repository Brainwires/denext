# @denext/ui

Local project-management UI, self-hosted stack dashboard, and log relay backing denext ui and denext dashboard.

## Usage

```ts
import { startUiServer } from "@denext/ui";

const server = await startUiServer({ dir: "." });
console.log(server.url);
```

This package is versioned in lockstep with `@denext/denext`: `@denext/ui` X.Y.Z pins `@denext/denext` X.Y.Z exactly, and `denext ui` / `denext dashboard` load it automatically.
