/**
 * Registers the lazy Deno Desktop module loaders with `src/mobile/desktop-branch.ts` so
 * `denext/mobile` and `denext/react-native` reach desktop capabilities without directly importing
 * `src/desktop/*`. Every loader uses dynamic `import()`, so off desktop zero desktop bytes are
 * loaded. Client-only: web APIs, no Deno APIs.
 *
 * @module
 */

import { registerDesktopBridge } from "@denext/mobile/desktop-branch";

registerDesktopBridge({
  native: () => import("./native.ts"),
  authSession: () => import("./auth-session.ts"),
  bridgeClient: () => import("./bridge-client.ts"),
  client: () => import("./client.ts"),
  window: () => import("./window.ts"),
});
