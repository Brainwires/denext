// Tests for managed detached sidecars across updates + per-version instances (Denext 4.31.0):
// 1. `detached.instance` validation & `<name>--<instance>` registry keying
// 2. `cleanDetachedLeftovers` preserves live older versioned instances (e.g. `ptyd--v2`) while
//    pruning dead records and unowned leftovers
// 3. `endSidecarsForUpdate()` releases (never stops) detached sidecars configured with
//    `keepAcrossUpdates: true`, while stopping non-kept sidecars

import { assertEquals } from "@std/assert";
import {
  detachedRegistryKey,
  type SidecarDefinition,
  sidecarListError,
} from "../src/desktop/sidecar.ts";
import {
  cleanDetachedLeftovers,
  type DetachedRecord,
  detachedRecordPath,
  detachedRegistryDir,
  listDetachedRecords,
  newDetachedKey,
  serveDetachedControl,
  writeDetachedRecord,
} from "../src/desktop/sidecar-detached.ts";
import { createSidecarHost } from "../src/desktop/sidecar-host.ts";
import { endSidecarsForUpdate } from "../src/desktop/sidecar-registry.ts";

function makeRecord(name: string, controlPort: number, key: string): DetachedRecord {
  return {
    v: 1,
    name,
    control: { host: "127.0.0.1", port: controlPort },
    key,
    pid: Deno.pid,
    startedAt: Date.now(),
    appVersion: "1.0.0",
  };
}

Deno.test("detached.instance: validation and registry key derivation", () => {
  const valid: SidecarDefinition = {
    name: "ptyd",
    run: { module: "./ptyd.ts" },
    detached: { keepAcrossUpdates: true, instance: "v3" },
  };
  assertEquals(sidecarListError([valid]), null);
  assertEquals(detachedRegistryKey(valid), "ptyd--v3");

  const plain: SidecarDefinition = {
    name: "ptyd",
    run: { module: "./ptyd.ts" },
    detached: true,
  };
  assertEquals(detachedRegistryKey(plain), "ptyd");

  for (const bad of ["", "../v2", "v 2", "v2/foo", "a".repeat(65), 123]) {
    const err = sidecarListError([{
      name: "ptyd",
      run: { module: "./ptyd.ts" },
      detached: { instance: bad as string },
    }]);
    assertEquals(typeof err, "string", `expected error for instance=${JSON.stringify(bad)}`);
  }
});

Deno.test("cleanDetachedLeftovers: keeps live versioned instances and prunes dead records", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "denext-sidecar-inst-" });
  const regDir = detachedRegistryDir(dataDir);
  const key = newDetachedKey();
  const shutdowns: string[] = [];

  const v2 = await serveDetachedControl({
    key,
    identity: { name: "ptyd--v2", pid: 12345, appVersion: "1.0.0", startedAt: Date.now() },
    onShutdown: () => {
      shutdowns.push("ptyd--v2");
      v2.close();
    },
  });
  const orphan = await serveDetachedControl({
    key,
    identity: { name: "orphan", pid: 12347, appVersion: "1.0.0", startedAt: Date.now() },
    onShutdown: () => {
      shutdowns.push("orphan");
      orphan.close();
    },
  });

  // Unused port for dead/stale `ptyd--v1`.
  const gone = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const gonePort = (gone.addr as Deno.NetAddr).port;
  gone.close();

  try {
    await writeDetachedRecord(regDir, makeRecord("ptyd--v1", gonePort, newDetachedKey()));
    await writeDetachedRecord(regDir, makeRecord("ptyd--v2", v2.port, key));
    await writeDetachedRecord(regDir, makeRecord("ptyd--v3", gonePort, newDetachedKey()));
    await writeDetachedRecord(regDir, makeRecord("orphan", orphan.port, key));

    const removed = await cleanDetachedLeftovers(regDir, ["ptyd--v3"], 1000, ["ptyd--"]);

    // `ptyd--v2` is live and matches `ptyd--`, so it MUST NOT be stopped and its record stays.
    // `ptyd--v1` is stale (dead), so its record is removed without stopping.
    // `orphan` does not match `ptyd--`, so it IS stopped and removed.
    assertEquals(shutdowns, ["orphan"]);
    assertEquals(removed.sort(), ["orphan", "ptyd--v1"]);
    assertEquals(
      (await listDetachedRecords(regDir)).map((r) => r.name).sort(),
      ["ptyd--v2", "ptyd--v3"],
    );
    assertEquals(
      await Deno.stat(detachedRecordPath(regDir, "ptyd--v2")).then(() => true).catch(() => false),
      true,
    );
    assertEquals(
      await Deno.stat(detachedRecordPath(regDir, "ptyd--v1")).then(() => true).catch(() => false),
      false,
    );
  } finally {
    v2.close();
    orphan.close();
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("endSidecarsForUpdate: releases keepAcrossUpdates detached sidecars instead of stopping them", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "denext-sidecar-upd-" });
  const events: string[] = [];
  const keptDef: SidecarDefinition = {
    name: "ptyd",
    run: { module: "./ptyd.ts" },
    detached: { keepAcrossUpdates: true, instance: "v3" },
  };
  const normalDef: SidecarDefinition = {
    name: "worker",
    run: { module: "./worker.ts" },
    detached: { keepAcrossUpdates: false },
  };

  const host = await createSidecarHost({
    sidecars: [keptDef, normalDef],
    dataDir,
    cacheDir: dataDir,
    appVersion: "1.0.0",
    launcher: (def) => () => {
      let resolveExit!: (exit: { code?: number; signal?: string }) => void;
      const exited = new Promise<{ code?: number; signal?: string }>((r) => {
        resolveExit = r;
      });
      return Promise.resolve({
        pid: def.name === "ptyd" ? 1001 : 1002,
        detached: true,
        exited,
        stop: () => {
          events.push(`stop:${def.name}`);
          resolveExit({ code: 0 });
          return Promise.resolve();
        },
        detach: () => {
          events.push(`detach:${def.name}`);
        },
      });
    },
  });

  try {
    host.startAll();
    await host.handle("ptyd").whenReady();
    await host.handle("worker").whenReady();
    await endSidecarsForUpdate();

    assertEquals(events.includes("detach:ptyd"), true, `events=${events.join(",")}`);
    assertEquals(events.includes("stop:ptyd"), false, `events=${events.join(",")}`);
    assertEquals(events.includes("stop:worker"), true, `events=${events.join(",")}`);
  } finally {
    await host.stopAll();
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
});
