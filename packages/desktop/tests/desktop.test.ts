import { assertEquals } from "@std/assert";
import * as desktop from "../mod.ts";
import { DESKTOP_ADD_CAPABILITY_KEYS } from "../config-types.ts";

Deno.test("@denext/desktop root entrypoint re-exports client, window, and app surfaces", () => {
  assertEquals(typeof desktop.desktopOs, "function");
  assertEquals(typeof desktop.desktopExtension, "function");
  assertEquals(typeof desktop.desktopWebSocketUrl, "function");
  assertEquals(typeof desktop.setWindowTitle, "function");
  assertEquals(typeof desktop.openWindow, "function");
  assertEquals(typeof desktop.registerShortcut, "function");
  assertEquals(typeof desktop.getTray, "function");
  assertEquals(desktop.desktopOs(), undefined);
  assertEquals(DESKTOP_ADD_CAPABILITY_KEYS.includes("secureStore"), true);
});
