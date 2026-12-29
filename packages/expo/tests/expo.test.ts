import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  CodedError,
  createSnapshotFriendlyRef,
  EventEmitter,
  getExpoGoProjectConfig,
  isRunningInExpoGo,
  Platform,
  registerRootComponent,
  requireOptionalNativeModule,
  UnavailabilityError,
  uuid,
} from "@denext/expo";
import { EXPO_SHIMS } from "@denext/expo/manifest";
import { EXPO_PACKAGE_URL } from "@denext/expo/package-root";
import * as Haptics from "@denext/expo/haptics";
import * as Constants from "@denext/expo/constants";
import * as Checkbox from "@denext/expo/checkbox";

Deno.test("@denext/expo: root exports, manifest, and shims load standalone", () => {
  assertEquals(Platform.OS, "web");
  assertEquals(Platform.select({ ios: 1, web: 2, default: 3 }), 2);
  assertEquals(Platform.select({ ios: 1, default: 3 }), 3);
  assertEquals(isRunningInExpoGo(), false);
  assertEquals(getExpoGoProjectConfig(), null);
  assertEquals(requireOptionalNativeModule("NonExistentModule"), null);
  assertEquals(createSnapshotFriendlyRef(), { current: null });
  assert(/^[0-9a-f-]{36}$/.test(uuid.v4()));
  assertEquals(new CodedError("E_TEST", "msg").code, "E_TEST");
  assertEquals(new UnavailabilityError("Mod", "fn").code, "ERR_UNAVAILABLE");

  const emitter = new EventEmitter<{ ping: (v: number) => void }>();
  const seen: number[] = [];
  const sub = emitter.addListener("ping", (v) => seen.push(v));
  emitter.emit("ping", 42);
  sub.remove();
  emitter.emit("ping", 99);
  assertEquals(seen, [42]);

  assert(Object.keys(EXPO_SHIMS).length >= 75);
  assertEquals(EXPO_SHIMS["expo-haptics"]?.module, "./haptics.ts");
  assert(EXPO_PACKAGE_URL.endsWith("/"));
  assertEquals(typeof Haptics.impactAsync, "function");
  assertEquals(typeof Constants.default, "object");
  assertEquals(typeof Checkbox.default, "function");
  assertEquals(typeof registerRootComponent, "function");
  // Without a DOM, calling registerRootComponent throws cleanly rather than crashing on load.
  assertThrows(() => registerRootComponent(() => null as never));
});
