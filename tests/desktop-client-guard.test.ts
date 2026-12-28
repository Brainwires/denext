// Import guards for the desktop page side: the client modules never touch Deno APIs (they ship
// in the browser bundle), and `denext/mobile` reaches them only through a dynamic `import()`, so
// web and mobile bundles never load the desktop code.

import { assert, assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { stripComments } from "../src/utils/strip-comments.ts";

const ROOT = fromFileUrl(new URL("../", import.meta.url));
const CLIENT_FILES = [
  "packages/desktop/client.ts",
  "packages/desktop/bridge-client.ts",
  "packages/desktop/native.ts",
  "packages/desktop/register-bridge.ts",
  "packages/desktop/window.ts",
  "packages/desktop/app.ts",
  "packages/desktop/app-actions.ts",
  "packages/desktop/pull.ts",
  "packages/runtime/ws-origin.ts",
  "packages/mobile/desktop-branch.ts",
  "packages/mobile/local-notifications.ts",
  "packages/mobile/notification-trigger.ts",
  "packages/mobile/quick-actions.ts",
  "packages/mobile/context-menu.ts",
  "packages/mobile/permissions.ts",
  "packages/mobile/push.ts",
  "packages/mobile/clipboard.ts",
  "packages/mobile/shell.ts",
  "packages/mobile/file-dialogs.ts",
  "src/updates/mod.ts",
  "src/updates/desktop.ts",
  "src/updates/mobile.ts",
  "src/updates/web.ts",
];

Deno.test("desktop client modules use no Deno APIs", async () => {
  for (const file of CLIENT_FILES) {
    const code = stripComments(await Deno.readTextFile(ROOT + file));
    assertEquals(code.match(/\bDeno\.\w+/g), null, `${file} must stay browser-only`);
  }
});

Deno.test("denext/mobile imports the desktop modules only lazily", async () => {
  for (const dir of ["src/mobile", "packages/mobile"]) {
    for await (const entry of Deno.readDir(ROOT + dir)) {
      if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
      const code = stripComments(await Deno.readTextFile(`${ROOT}${dir}/${entry.name}`));
      // `import type` / `export type` are erased at compile time, so they load nothing.
      const staticImports = [
        ...code.matchAll(/^\s*(?:import|export)\b(?!\s+type\b)[^;]*?from\s+"([^"]+)"/gm),
      ].map((m) => m[1]);
      for (const spec of staticImports) {
        assert(!spec.includes("../desktop/"), `${dir}/${entry.name} statically imports ${spec}`);
      }
      if (dir === "packages/mobile") {
        assert(!code.includes("../desktop/"), `packages/mobile/${entry.name} imports ../desktop/`);
      }
    }
  }
});

Deno.test("the desktop client modules never import the runtime (src/build/desktop.ts)", async () => {
  for (const file of CLIENT_FILES) {
    const code = stripComments(await Deno.readTextFile(ROOT + file));
    assert(!/build\/desktop/.test(code), `${file} must not reach the desktop runtime`);
  }
});
