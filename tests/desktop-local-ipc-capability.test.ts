// Tests for packaged per-user `localIpc` capability (`unix:$DENO_DESKTOP_IPC`) in Denext 4.31.0:
// 1. `permission-entries.ts` accepts standalone `unix:$DENO_DESKTOP_IPC` (and rejects suffixes)
// 2. `desktop.capabilities.localIpc: true` bakes `unix:$DENO_DESKTOP_IPC` into `--allow-net` and
//    split `--allow-net-connect` / `--allow-net-listen`, requiring `desktop.app.identifier` and a
//    runtime >= 3.0.0-denext.38
// 3. `localIpcPermissionError` recommends `desktop.capabilities.localIpc: true`

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { supportsDesktopIpcToken } from "../src/build/deno-version.ts";
import { desktopBuildFlags } from "../src/build/desktop-capabilities.ts";
import { localIpcPermissionError } from "../src/desktop/local-ipc.ts";
import {
  DESKTOP_IPC_NET_ENTRY,
  isDesktopIpcTokenEntry,
  isDesktopUnixTokenEntry,
  netHostError,
} from "../src/desktop/permission-entries.ts";
import type { DenextConfig } from "../src/server/config.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";

const validate = (config: unknown) => validateDenextConfig(config as DenextConfig);

Deno.test("permission-entries: unix:$DENO_DESKTOP_IPC stands alone and rejects suffixes", () => {
  const desktop = { desktopTokens: true } as const;
  assertEquals(isDesktopIpcTokenEntry(DESKTOP_IPC_NET_ENTRY), true);
  assertEquals(isDesktopUnixTokenEntry(DESKTOP_IPC_NET_ENTRY), true);
  assertEquals(netHostError(DESKTOP_IPC_NET_ENTRY, desktop), null);

  // Suffixes after $DENO_DESKTOP_IPC are refused (matching Deno's parser).
  for (
    const bad of [
      "unix:$DENO_DESKTOP_IPC/hub.sock",
      "unix:$DENO_DESKTOP_IPC\\hub",
      "unix:$DENO_DESKTOP_IPCX",
    ]
  ) {
    assertEquals(isDesktopIpcTokenEntry(bad), false, bad);
    assertEquals(isDesktopUnixTokenEntry(bad), false, bad);
    assertEquals(typeof netHostError(bad, desktop), "string", bad);
  }

  // Compiled server binaries (non-desktop) refuse it.
  assertEquals(typeof netHostError(DESKTOP_IPC_NET_ENTRY), "string");
});

Deno.test("config + desktopBuildFlags: desktop.capabilities.localIpc bakes scoped unix:$DENO_DESKTOP_IPC", () => {
  validate({
    desktop: {
      app: { identifier: "com.acme.qutty" },
      capabilities: { localIpc: true },
    },
  });
  assertThrows(
    () => validate({ desktop: { capabilities: { localIpc: "yes" } } }),
    Error,
    "desktop.capabilities.localIpc",
  );

  // Single --allow-net flag.
  const flags = desktopBuildFlags(
    {
      desktop: {
        app: { identifier: "com.acme.qutty" },
        capabilities: { localIpc: true },
      },
    },
    "windows",
    { ipcTokenScope: true },
  );
  assertEquals(flags[0], "--allow-net=127.0.0.1,localhost,unix:$DENO_DESKTOP_IPC");

  // Split --allow-net-connect + --allow-net-listen flags.
  const split = desktopBuildFlags(
    {
      desktop: {
        app: { identifier: "com.acme.qutty" },
        capabilities: { localIpc: true },
      },
    },
    "darwin",
    { netSplit: true, ipcTokenScope: true },
  );
  assertEquals(
    split.includes("--allow-net-connect=127.0.0.1,localhost,unix:$DENO_DESKTOP_IPC"),
    true,
    split.join(" "),
  );
  assertEquals(
    split.includes("--allow-net-listen=127.0.0.1,localhost,unix:$DENO_DESKTOP_IPC"),
    true,
    split.join(" "),
  );

  // Fails closed without desktop.app.identifier or on older runtimes.
  assertThrows(
    () =>
      desktopBuildFlags(
        { desktop: { capabilities: { localIpc: true } } },
        "linux",
        { ipcTokenScope: true },
      ),
    Error,
    "desktop.app.identifier",
  );
  assertThrows(
    () =>
      desktopBuildFlags(
        { desktop: { app: { identifier: "com.acme.qutty" }, capabilities: { localIpc: true } } },
        "linux",
        { ipcTokenScope: false },
      ),
    Error,
    "$DENO_DESKTOP_IPC",
  );

  assertEquals(supportsDesktopIpcToken("3.0.0-denext.37"), false);
  assertEquals(supportsDesktopIpcToken("3.0.0-denext.38"), true);
});

Deno.test("localIpcPermissionError: recommends desktop.capabilities.localIpc", () => {
  const err = localIpcPermissionError("/tmp/app/ipc/hub.sock", "listen", new Error("denied"));
  assertStringIncludes(err.message, "desktop.capabilities.localIpc: true");
  assertStringIncludes(err.message, "unix:$DENO_DESKTOP_IPC");
});
