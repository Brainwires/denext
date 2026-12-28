import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  isNativeShell,
  nativePlatform,
  otaSignaturePayload,
  runtimePlatform,
} from "@denext/mobile";
import { installClerkMobileBridge } from "@denext/mobile/clerk";
import {
  applicationId,
  applicationInfoAsync,
  applicationName,
  nativeApplicationVersion,
  nativeBuildVersion,
  readAndroidId,
  readIosIdForVendorAsync,
  reloadApplicationInfoForTesting,
} from "@denext/mobile/app-info";
import { SwipeableRow } from "@denext/mobile/swipe-row";
import {
  actionEnd,
  fullDistance,
  isFullSwipe,
  lockRowAxis,
  rowOffset,
  settleRow,
} from "../swipe-row/math.ts";
import {
  attachSheetDrag,
  EdgeSwipeTracker,
  listenAll,
  rubberband,
  snapSheet,
  stackFrames,
  VelocityTracker,
} from "@denext/mobile/gestures";
import { loadDesktopNative, registerDesktopBridge } from "@denext/mobile/desktop-branch";
import { fakePlugin, inShell, Target } from "./_fakes.ts";

Deno.test("@denext/mobile: web defaults and core pure exports", async () => {
  assertEquals(isNativeShell(), false);
  assertEquals(nativePlatform(), "web");
  assertEquals(runtimePlatform(), "web");
  assertEquals(installClerkMobileBridge({ scheme: "myapp" }), undefined);
  assertEquals(typeof SwipeableRow, "function");
  const payload = await otaSignaturePayload({ version: "a".repeat(64) });
  assert(payload instanceof Uint8Array && payload.length > 0);
});

Deno.test("@denext/mobile/app-info: web defaults and Capacitor iOS/Android shell live bindings", async () => {
  const web = await reloadApplicationInfoForTesting();
  assertEquals(web, {
    applicationName: null,
    applicationId: null,
    nativeApplicationVersion: null,
    nativeBuildVersion: null,
  });
  assertEquals(readAndroidId(), null);
  assertEquals(await readIosIdForVendorAsync(), null);

  const app = fakePlugin(["getInfo"], {
    getInfo: { name: "Demo", id: "dev.demo.ios", version: "1.2.3", build: "42" },
  });
  const device = fakePlugin(["getId"], { getId: { identifier: "IOS-VENDOR-1" } });
  await inShell("ios", { App: app.plugin, Device: device.plugin }, async () => {
    const info = await reloadApplicationInfoForTesting();
    assertEquals(info, {
      applicationName: "Demo",
      applicationId: "dev.demo.ios",
      nativeApplicationVersion: "1.2.3",
      nativeBuildVersion: "42",
    });
    assertEquals(applicationName, "Demo");
    assertEquals(applicationId, "dev.demo.ios");
    assertEquals(nativeApplicationVersion, "1.2.3");
    assertEquals(nativeBuildVersion, "42");
    assertEquals(await readIosIdForVendorAsync(), "IOS-VENDOR-1");
    assertEquals(readAndroidId(), null);
  });

  const androidDevice = fakePlugin(["getId"], { getId: { identifier: "ANDROID-ID-9" } });
  await inShell("android", { App: app.plugin, Device: androidDevice.plugin }, async () => {
    await reloadApplicationInfoForTesting();
    await applicationInfoAsync();
    assertEquals(readAndroidId(), "ANDROID-ID-9");
    assertEquals(await readIosIdForVendorAsync(), null);
  });

  await reloadApplicationInfoForTesting();
});

Deno.test("@denext/mobile/swipe-row: math primitives work standalone", () => {
  const geom = {
    leading: { width: 80, full: true },
    trailing: { width: 120, full: false },
    rowWidth: 360,
  };
  assertEquals(lockRowAxis(4, 3), "pending");
  assertEquals(lockRowAxis(24, 5), "horizontal");
  assertEquals(lockRowAxis(4, 24), "reject");
  assertEquals(rowOffset(50, geom), 50);
  assert(Math.abs(rowOffset(-160, geom)) > 120);
  assertEquals(isFullSwipe(fullDistance(geom, geom.leading), geom), true);
  assertEquals(settleRow(220, 0.2, geom), "full-leading");
  assertEquals(settleRow(-90, 0, geom), "trailing");
  assertEquals(settleRow(10, 0, geom), "closed");
  assertEquals(actionEnd(0, 2, 100, false), 50);
});

Deno.test("@denext/mobile/gestures: gesture, animation, listen, and sheet-drag primitives", () => {
  const tracker = new EdgeSwipeTracker();
  assertEquals(tracker.start(10, 100, 0, 0, 400), true);
  const move = tracker.move(120, 102, 50);
  assertEquals(move.phase, "tracking");
  assertEquals(tracker.move(250, 102, 100).phase, "tracking");
  assertEquals(tracker.end(100)?.decision, "commit");

  const vel = new VelocityTracker();
  vel.add(0, 0, 0);
  vel.add(50, 100, 0);
  assertEquals(vel.velocity().x, 2);

  assert(rubberband(100, 400) > 0 && rubberband(100, 400) < 100);
  assertEquals(snapSheet([200, 400], 310, 0, true), 1);

  const frames = stackFrames("default", "push", "ios");
  assert(frames.duration > 0);
  assert(frames.incoming.length >= 2);

  const target = new Target();
  let fired = 0;
  const off = listenAll(target, { ping: () => fired++ });
  target.fire("ping");
  assertEquals(fired, 1);
  off();
  target.fire("ping");
  assertEquals(fired, 1);

  assertEquals(typeof attachSheetDrag, "function");
});

Deno.test("@denext/mobile/desktop-branch: rejects cleanly when no desktop bridge is registered", async () => {
  registerDesktopBridge({});
  await assertRejects(() => loadDesktopNative(), Error, "desktop");
});
