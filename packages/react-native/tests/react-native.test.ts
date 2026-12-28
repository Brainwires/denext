import { assert, assertEquals } from "@std/assert";
import {
  Alert,
  AppState,
  DeviceInfo,
  DynamicColorIOS,
  EventPhase,
  HandledEventPhase,
  I18nManager,
  Platform,
  PlatformColor,
  ReactNativeVersion,
  UTFSequence,
  VirtualViewMode,
} from "@denext/react-native";
import { DESKTOP_ALIASES } from "@denext/react-native/desktop-manifest";
import { LIST_PACKAGES, RN_LIST_COMPONENTS } from "@denext/react-native/lists/manifest";
import { COMMUNITY_ALIASES } from "@denext/react-native/compat/manifest";
import {
  blurStyle,
  flattenStyle,
  hasReactNative,
  hostView,
  viewStyle,
} from "@denext/react-native/compat/internal/view-helpers";
import { REACT_NATIVE_PACKAGE_URL } from "@denext/react-native/package-root";

Deno.test("@denext/react-native: root exports and manifests load standalone", () => {
  assertEquals(Platform.OS, "web");
  assertEquals(typeof Alert.alert, "function");
  assertEquals(typeof AppState.addEventListener, "function");
  assertEquals(typeof I18nManager.isRTL, "boolean");
  assertEquals(typeof DeviceInfo.getConstants, "function");
  assert(typeof ReactNativeVersion.major === "number");
  assertEquals(typeof UTFSequence.BULLET, "string");
  assert(typeof VirtualViewMode.Visible === "number");
  assertEquals(EventPhase.Bubbling, 3);
  assertEquals(HandledEventPhase.Bubbling, 3);
  assert(typeof PlatformColor("systemBlue") === "string");
  assert(typeof DynamicColorIOS({ light: "#fff", dark: "#000" }) === "string");
  assert(Object.keys(DESKTOP_ALIASES).includes("react-native-macos"));
  assert(Object.keys(DESKTOP_ALIASES).includes("react-native-windows"));
  assert(RN_LIST_COMPONENTS.includes("FlatList"));
  assert("@shopify/flash-list" in LIST_PACKAGES);
  assert("react-native-webview" in COMMUNITY_ALIASES);
  assert(REACT_NATIVE_PACKAGE_URL.endsWith("/"));
});

Deno.test("@denext/react-native: view-helpers web fallback works without react-native-web", () => {
  assertEquals(hasReactNative(), false);
  assertEquals(hostView(), "div");
  assertEquals(flattenStyle([{ a: 1 }, false, [{ b: 2 }, { a: 3 }]]), { a: 3, b: 2 });
  assertEquals(
    viewStyle({ paddingHorizontal: 12, marginVertical: 4 }, { flex: 1 }),
    {
      display: "flex",
      flexDirection: "column",
      position: "relative",
      boxSizing: "border-box",
      minWidth: 0,
      minHeight: 0,
      flex: 1,
      paddingLeft: 12,
      paddingRight: 12,
      marginTop: 4,
      marginBottom: 4,
    },
  );
  const blur = blurStyle(50, "dark");
  assertEquals(blur.backdropFilter, "blur(10px)");
  assert(blur.backgroundColor.startsWith("rgba(25,25,25,"));
});
