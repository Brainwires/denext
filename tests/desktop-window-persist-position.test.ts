// Declarative `persistState` and Multi-Monitor Position Presets:
// - All 8 `WindowPositionPreset` values across single-monitor, multi-monitor, and high-DPI work areas
// - Tray-anchored presets (top menubar, bottom taskbar, screen-edge clamping, missing tray fallback)
// - `persistState: true` and `persistState: "custom-key"` save / restore / clamp / maximized lifecycle
// - DPI-aware `clampToScreens`
// - Precedence: explicit x/y/size > restored `persistState` > `position` preset > defaults
// - Config validation in `resolveDesktopWindowSettings` and client `openWindow` / `positionWindow`

import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import type { DesktopRect, DesktopScreen } from "../src/desktop/launch-events.ts";
import {
  applyDesktopWindowSettings,
  desktopWindowKeyProblem,
  resolveDesktopWindowSettings,
  resolveInitialWindowBounds,
  windowPositionPresetProblem,
  withDefaultWindowSize,
} from "../src/desktop/window-config.ts";
import {
  attachWindowStatePersistence,
  clampToScreens,
  openWindowStore,
  type PersistableWindow,
  persistStateProblem,
  resolvePersistStateKey,
  WINDOW_STORE_FILE,
} from "../src/desktop/window-store.ts";
import {
  getWindowOrder,
  getWindows,
  openWindow,
  positionWindow,
  resolveWindowPositionPreset,
  WINDOW_POSITION_PRESETS,
} from "../src/desktop/window.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createFakeDesktopRuntime } from "./helpers/desktop-fake-runtime.ts";

const MAC_PRIMARY: DesktopScreen = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 25, width: 1440, height: 875 }, // 25px top menu bar
  scaleFactor: 2,
  isPrimary: true,
};

const LEFT_SECONDARY: DesktopScreen = {
  id: 2,
  bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: -1920, y: 0, width: 1920, height: 1040 }, // 40px bottom taskbar
  scaleFactor: 1,
  isPrimary: false,
};

const WIN_4K_HIDPI: DesktopScreen = {
  id: 3,
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  workArea: { x: 0, y: 0, width: 2560, height: 1392 }, // 48px bottom taskbar
  scaleFactor: 1.5,
  isPrimary: true,
};

/** Controllable fake window implementing `PersistableWindow`. */
class FakePersistWindow extends EventTarget implements PersistableWindow {
  bounds: DesktopRect;
  normalBounds: DesktopRect;
  maximized = false;
  screen: DesktopScreen | null;
  readonly setBoundsCalls: Partial<DesktopRect>[] = [];
  maximizeCalls = 0;

  constructor(initial: DesktopRect, screen: DesktopScreen | null = MAC_PRIMARY) {
    super();
    this.bounds = { ...initial };
    this.normalBounds = { ...initial };
    this.screen = screen;
  }

  getBounds(): DesktopRect {
    return { ...this.bounds };
  }

  getNormalBounds(): DesktopRect {
    return { ...this.normalBounds };
  }

  setBounds(next: Partial<DesktopRect>): void {
    this.setBoundsCalls.push({ ...next });
    this.bounds = {
      x: next.x ?? this.bounds.x,
      y: next.y ?? this.bounds.y,
      width: next.width ?? this.bounds.width,
      height: next.height ?? this.bounds.height,
    };
    if (!this.maximized) this.normalBounds = { ...this.bounds };
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  maximize(): void {
    this.maximized = true;
    this.maximizeCalls++;
    if (this.screen) this.bounds = { ...this.screen.workArea };
  }

  getScreen(): DesktopScreen | null {
    return this.screen;
  }

  moveTo(x: number, y: number): void {
    this.bounds = { ...this.bounds, x, y };
    if (!this.maximized) this.normalBounds = { ...this.bounds };
    this.dispatchEvent(new Event("move"));
  }

  resizeTo(width: number, height: number): void {
    this.bounds = { ...this.bounds, width, height };
    if (!this.maximized) this.normalBounds = { ...this.bounds };
    this.dispatchEvent(new Event("resize"));
  }

  triggerMaximize(): void {
    this.maximized = true;
    if (this.screen) this.bounds = { ...this.screen.workArea };
    this.dispatchEvent(new Event("maximize"));
  }

  triggerUnmaximize(): void {
    this.maximized = false;
    this.bounds = { ...this.normalBounds };
    this.dispatchEvent(new Event("unmaximize"));
  }

  triggerClose(): void {
    this.dispatchEvent(new Event("close"));
  }
}

Deno.test("resolveWindowPositionPreset: all 5 screen-relative presets on single & negative-origin multi-monitor work areas", () => {
  const size = { width: 400, height: 300 };
  // macOS primary work area (top menu bar y=25)
  assertEquals(resolveWindowPositionPreset("center", size, MAC_PRIMARY.workArea), {
    x: 520,
    y: 313,
  });
  assertEquals(resolveWindowPositionPreset("top-left", size, MAC_PRIMARY.workArea), {
    x: 0,
    y: 25,
  });
  assertEquals(resolveWindowPositionPreset("top-right", size, MAC_PRIMARY.workArea), {
    x: 1040,
    y: 25,
  });
  assertEquals(resolveWindowPositionPreset("bottom-left", size, MAC_PRIMARY.workArea), {
    x: 0,
    y: 600,
  });
  assertEquals(resolveWindowPositionPreset("bottom-right", size, MAC_PRIMARY.workArea), {
    x: 1040,
    y: 600,
  });

  // With margin=16
  assertEquals(resolveWindowPositionPreset("top-left", size, MAC_PRIMARY.workArea, null, 16), {
    x: 16,
    y: 41,
  });
  assertEquals(resolveWindowPositionPreset("bottom-right", size, MAC_PRIMARY.workArea, null, 16), {
    x: 1024,
    y: 584,
  });

  // Secondary monitor to the left (negative X coordinates)
  assertEquals(resolveWindowPositionPreset("center", size, LEFT_SECONDARY.workArea), {
    x: -1160,
    y: 370,
  });
  assertEquals(resolveWindowPositionPreset("top-left", size, LEFT_SECONDARY.workArea), {
    x: -1920,
    y: 0,
  });
  assertEquals(resolveWindowPositionPreset("top-right", size, LEFT_SECONDARY.workArea), {
    x: -400,
    y: 0,
  });
  assertEquals(resolveWindowPositionPreset("bottom-left", size, LEFT_SECONDARY.workArea), {
    x: -1920,
    y: 740,
  });
  assertEquals(resolveWindowPositionPreset("bottom-right", size, LEFT_SECONDARY.workArea), {
    x: -400,
    y: 740,
  });

  // High-DPI work area
  assertEquals(
    resolveWindowPositionPreset(
      "bottom-right",
      { width: 500, height: 400 },
      {
        ...WIN_4K_HIDPI.workArea,
        scaleFactor: WIN_4K_HIDPI.scaleFactor,
      },
      null,
      20,
    ),
    { x: 2040, y: 972 },
  );
});

Deno.test("resolveWindowPositionPreset: tray-center, tray-left, tray-right with top/bottom bars and edge clamping", () => {
  const popover = { width: 320, height: 400 };

  // macOS top menu bar: tray icon in upper half -> popover opens BELOW tray
  const midTray = { x: 800, y: 0, width: 24, height: 24 };
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, MAC_PRIMARY.workArea, midTray),
    { x: 652, y: 30 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-left", popover, MAC_PRIMARY.workArea, midTray),
    { x: 800, y: 30 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-right", popover, MAC_PRIMARY.workArea, midTray),
    { x: 504, y: 30 },
  );

  // Near right screen edge -> clamps inside right edge without clipping off-screen!
  const rightEdgeTray = { x: 1410, y: 0, width: 24, height: 24 };
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, MAC_PRIMARY.workArea, rightEdgeTray),
    { x: 1120, y: 30 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-left", popover, MAC_PRIMARY.workArea, rightEdgeTray),
    { x: 1120, y: 30 },
  );

  // Near left screen edge -> clamps inside left edge without clipping off-screen!
  const leftEdgeTray = { x: 12, y: 0, width: 24, height: 24 };
  assertEquals(
    resolveWindowPositionPreset("tray-right", popover, MAC_PRIMARY.workArea, leftEdgeTray),
    { x: 0, y: 30 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, MAC_PRIMARY.workArea, leftEdgeTray, 8),
    { x: 8, y: 33 },
  );

  // Windows bottom taskbar: tray icon in lower half -> popover opens ABOVE taskbar
  const bottomTray = { x: 2300, y: 1392, width: 32, height: 48 };
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, WIN_4K_HIDPI.workArea, bottomTray),
    { x: 2156, y: 986 },
  );
  // Bottom-right corner tray clamps x cleanly
  const cornerBottomTray = { x: 2520, y: 1392, width: 32, height: 48 };
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, WIN_4K_HIDPI.workArea, cornerBottomTray),
    { x: 2240, y: 986 },
  );

  // Missing trayRect falls back cleanly within workArea
  assertEquals(
    resolveWindowPositionPreset("tray-center", popover, MAC_PRIMARY.workArea, null),
    { x: 560, y: 31 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-left", popover, MAC_PRIMARY.workArea, undefined),
    { x: 0, y: 31 },
  );
  assertEquals(
    resolveWindowPositionPreset("tray-right", popover, MAC_PRIMARY.workArea, null),
    { x: 1120, y: 31 },
  );

  // Window larger than workArea clamps cleanly to workArea origin
  assertEquals(
    resolveWindowPositionPreset("center", { width: 3000, height: 2000 }, MAC_PRIMARY.workArea),
    { x: 0, y: 25 },
  );
  assertEquals(WINDOW_POSITION_PRESETS.length, 8);
});

Deno.test("config validation: persistState and position validate cleanly in resolveDesktopWindowSettings", () => {
  assertEquals(
    resolveDesktopWindowSettings({
      window: { width: 800, height: 600, persistState: true, position: "center" },
    }),
    { width: 800, height: 600, persistState: true, position: "center" },
  );
  assertEquals(
    resolveDesktopWindowSettings({
      window: { persistState: "editor-main", position: "tray-right" },
    }),
    { persistState: "editor-main", position: "tray-right" },
  );
  assertEquals(
    resolveDesktopWindowSettings({ window: { persistState: false } }),
    { persistState: false },
  );

  // Invalid persistState values fail fast.
  assertThrows(
    () => resolveDesktopWindowSettings({ window: { persistState: "../escape" } }),
    Error,
    "window.persistState",
  );
  assertThrows(
    () => resolveDesktopWindowSettings({ window: { persistState: 123 } }),
    Error,
    "window.persistState",
  );
  assertEquals(persistStateProblem("valid_key-1:a.b"), null);
  assert(persistStateProblem("bad/key") !== null);

  // Invalid position presets fail fast.
  assertThrows(
    () => resolveDesktopWindowSettings({ window: { position: "middle-earth" } }),
    Error,
    "window.position",
  );
  assertEquals(windowPositionPresetProblem("bottom-left"), null);
  assert(windowPositionPresetProblem("invalid") !== null);
  assertEquals(desktopWindowKeyProblem({ persistState: true, position: "top-right" }), null);

  // Key resolution helper.
  assertEquals(resolvePersistStateKey(true, "main"), "main");
  assertEquals(resolvePersistStateKey(true, "settings", "custom"), "custom");
  assertEquals(resolvePersistStateKey("explicit-key", "main"), "explicit-key");
  assertEquals(resolvePersistStateKey(false, "main", "ignored"), undefined);
  assertEquals(resolvePersistStateKey(undefined, "main", "key-only"), "key-only");
});

Deno.test("DPI-aware clampToScreens: preserves DIP behavior and rescales physical coordinates across monitors", () => {
  // Off-screen saved physical bounds on a 2x display restored onto a 1x display:
  const screens1x: DesktopScreen[] = [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      isPrimary: true,
    },
  ];
  const savedOn2x = { x: 4000, y: 200, width: 1600, height: 1200 };
  const rescaled = clampToScreens(savedOn2x, screens1x, {
    savedScaleFactor: 2,
    physicalCoordinates: true,
  });
  // Width/height halve from 1600x1200 (2x) -> 800x600 (1x) and clamp inside 1920x1040.
  assertEquals(rescaled, { x: 1120, y: 200, width: 800, height: 600 });

  // Logical DIP clamping keeps original logical dimensions capped at workArea (full height -> y=25).
  const dipClamped = clampToScreens(savedOn2x, [MAC_PRIMARY]);
  assertEquals(dipClamped, { x: 0, y: 25, width: 1440, height: 875 });
});

Deno.test("persistState lifecycle: save/restore/clamp/maximized across launches with true & custom key", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-persist-" });
  try {
    // Launch 1: no saved state -> applies `position: "top-right"`, saves on move/resize/maximize/close.
    const store1 = openWindowStore(dir, { warn: () => {}, debounceMs: 10 });
    const win1 = new FakePersistWindow({ x: 0, y: 0, width: 500, height: 400 }, MAC_PRIMARY);
    const att1 = attachWindowStatePersistence(win1, store1, {
      persistState: true,
      windowId: "main",
      position: "top-right",
      screens: () => [MAC_PRIMARY, LEFT_SECONDARY],
    });
    assertEquals(att1.key, "main");
    assertEquals(att1.restoredState, undefined);
    assertEquals(att1.appliedBounds, { x: 940, y: 25, width: 500, height: 400 });

    // User moves window onto secondary left monitor, resizes, maximizes, then closes.
    win1.moveTo(-1500, 120);
    win1.resizeTo(720, 540);
    win1.triggerMaximize();
    win1.triggerClose();
    att1.dispose();

    // Verify persisted file keeps pure `bounds` and stores `maximized`/`scaleFactor` cleanly.
    const fileJson = JSON.parse(await Deno.readTextFile(join(dir, WINDOW_STORE_FILE)));
    assertEquals(fileJson.bounds.main, { x: -1500, y: 120, width: 720, height: 540 });
    assertEquals(fileJson.states.main, { maximized: true, scaleFactor: 2 });

    // Launch 2 (secondary monitor DISCONNECTED!): saved bounds clamped onto primary + maximized restored!
    const store2 = openWindowStore(dir, { warn: () => {}, debounceMs: 10 });
    const win2 = new FakePersistWindow({ x: 0, y: 0, width: 500, height: 400 }, MAC_PRIMARY);
    const att2 = attachWindowStatePersistence(win2, store2, {
      persistState: true,
      windowId: "main",
      position: "top-right", // ignored because saved state exists!
      screens: () => [MAC_PRIMARY],
    });
    assertEquals(att2.appliedBounds, { x: 0, y: 120, width: 720, height: 540 });
    assertEquals(att2.restoredMaximized, true);
    assertEquals(win2.maximizeCalls, 1);

    // User unmaximizes, moves, and closes -> saved state updates maximized: false.
    win2.triggerUnmaximize();
    win2.moveTo(200, 150);
    win2.triggerClose();
    att2.dispose();

    // Launch 3: opens unmaximized at (200, 150).
    const store3 = openWindowStore(dir, { warn: () => {}, debounceMs: 10 });
    assertEquals(store3.state("main"), {
      x: 200,
      y: 150,
      width: 720,
      height: 540,
      maximized: false,
      scaleFactor: 2,
    });

    // Custom key persistence (`persistState: "inspector-panel"`).
    const winCustom = new FakePersistWindow({ x: 10, y: 40, width: 320, height: 480 }, MAC_PRIMARY);
    const attCustom = attachWindowStatePersistence(winCustom, store3, {
      persistState: "inspector-panel",
      windowId: "window-7",
      screens: () => [MAC_PRIMARY],
    });
    assertEquals(attCustom.key, "inspector-panel");
    winCustom.moveTo(600, 200);
    winCustom.triggerClose();
    attCustom.dispose();

    const store4 = openWindowStore(dir, { warn: () => {} });
    assertEquals(store4.bounds("inspector-panel"), { x: 600, y: 200, width: 320, height: 480 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolveInitialWindowBounds: clear precedence (explicit > persisted > position preset > default)", () => {
  const saved = { x: 120, y: 140, width: 900, height: 700, maximized: true };

  // 1. Saved state beats position preset and defaultWidth/defaultHeight.
  assertEquals(
    resolveInitialWindowBounds({
      defaultWidth: 640,
      defaultHeight: 480,
      position: "bottom-right",
      savedState: saved,
      screens: [MAC_PRIMARY],
    }),
    {
      bounds: { x: 120, y: 140, width: 900, height: 700 },
      maximized: true,
      source: "persisted",
    },
  );

  // 2. Explicit x/y/width/height override saved state.
  assertEquals(
    resolveInitialWindowBounds({
      x: 50,
      y: 60,
      width: 400,
      height: 300,
      position: "bottom-right",
      savedState: saved,
      screens: [MAC_PRIMARY],
    }),
    {
      bounds: { x: 50, y: 60, width: 400, height: 300 },
      maximized: false,
      source: "explicit",
    },
  );

  // 3. First launch (no saved state): `position` computes placement using defaultWidth/defaultHeight.
  assertEquals(
    resolveInitialWindowBounds({
      defaultWidth: 400,
      defaultHeight: 300,
      position: "center",
      screens: [MAC_PRIMARY],
    }),
    {
      bounds: { x: 520, y: 313, width: 400, height: 300 },
      maximized: false,
      source: "preset",
    },
  );

  // 4. `restoreBounds: false` ignores saved state and falls back to `position`.
  assertEquals(
    resolveInitialWindowBounds({
      width: 400,
      height: 300,
      position: "top-left",
      savedState: saved,
      restoreBounds: false,
      screens: [MAC_PRIMARY],
    }),
    {
      bounds: { x: 0, y: 25, width: 400, height: 300 },
      maximized: false,
      source: "preset",
    },
  );
});

Deno.test("applyDesktopWindowSettings: applies position preset on adopted window", () => {
  const positioned: Array<[number, number]> = [];
  const win = {
    getSize: () => [400, 300] as [number, number],
    getScreen: () => ({ workArea: MAC_PRIMARY.workArea }),
    setSize: () => {},
    getBounds: () => ({ x: 0, y: 25, width: 400, height: 300 }),
    setPosition: (x: number, y: number) => void positioned.push([x, y]),
  };
  applyDesktopWindowSettings(win, { width: 400, height: 300, position: "bottom-right" });
  assertEquals(positioned, [[1040, 600]]);
});

Deno.test("window client: openWindow forwards persistState key and resolves position preset; positionWindow snaps current window", async () => {
  const rt = createFakeDesktopRuntime({
    window: {
      screens: () => [MAC_PRIMARY, LEFT_SECONDARY],
      state: () => ({
        maximized: false,
        minimized: false,
        fullscreen: false,
        visible: true,
        bounds: { x: 100, y: 100, width: 400, height: 300 },
        contentBounds: null,
        normalBounds: null,
        screen: MAC_PRIMARY,
        minimumSize: null,
        maximumSize: null,
      }),
      setPosition: () => null,
    },
    windows: {
      open: () => ({ id: "window-1" }),
    },
  });
  const restore = rt.install();
  try {
    // openWindow with position preset (no persistState) resolves coordinates on primary screen.
    await openWindow({ url: "/quick", width: 400, height: 300, position: "bottom-right" });
    const call1 = rt.calls.find((c) => c.cap === "windows" && c.method === "open");
    assertEquals((call1?.args as Record<string, unknown>).x, 1040);
    assertEquals((call1?.args as Record<string, unknown>).y, 600);

    // openWindow with persistState: true derives key from url and does NOT override saved position.
    await openWindow({
      url: "/settings",
      width: 500,
      height: 400,
      persistState: true,
      position: "center",
    });
    const call2 = rt.calls.filter((c) => c.cap === "windows" && c.method === "open")[1];
    assertEquals((call2?.args as Record<string, unknown>).key, "settings");
    assertEquals((call2?.args as Record<string, unknown>).x, undefined);

    // openWindow with persistState: "custom-key" maps to key: "custom-key".
    await openWindow({ url: "/inspector", persistState: "custom-key" });
    const call3 = rt.calls.filter((c) => c.cap === "windows" && c.method === "open")[2];
    assertEquals((call3?.args as Record<string, unknown>).key, "custom-key");

    // positionWindow snaps current window to preset.
    const pos = await positionWindow("top-right", { margin: 12 });
    assertEquals(pos, { x: 1028, y: 37 });
    const setPosCall = rt.calls.find((c) => c.cap === "window" && c.method === "setPosition");
    assertEquals(setPosCall?.args, { x: 1028, y: 37 });
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});

Deno.test("window-store: key validation, corrupt/malformed entries, debounce flush, LRU eviction, and DPI fallbacks", async () => {
  // Invalid persistState keys
  assertEquals(resolvePersistStateKey("../bad", "main"), undefined);
  assertEquals(resolvePersistStateKey(true, "../bad"), undefined);
  assertEquals(resolvePersistStateKey(undefined, "main", "../bad"), undefined);
  assertEquals(resolvePersistStateKey(undefined, "main"), undefined);

  // Parsing malformed bounds, states (partial fields & non-object), and session (invalid/duplicate)
  const malformed = JSON.stringify({
    bounds: {
      good: { x: 10, y: 20, width: 300, height: 200 },
      badRect: "not-an-object",
      scaleOnly: { x: 0, y: 0, width: 100, height: 100 },
      maxOnly: { x: 0, y: 0, width: 100, height: 100 },
    },
    states: {
      good: null,
      scaleOnly: { scaleFactor: 2 },
      maxOnly: { maximized: true },
    },
    session: [
      null,
      { key: "../bad", url: "/ok" },
      { key: "good", url: "https://external.example" },
      { key: "good", url: "/ok" },
      { key: "good", url: "/duplicate" },
    ],
  });
  const warnings: string[] = [];
  const writes: string[] = [];
  const store1 = openWindowStore("/virtual", {
    warn: (m) => warnings.push(m),
    debounceMs: 5,
    read: () => malformed,
    write: (_p, text) => void writes.push(text),
  });
  assertEquals(store1.state("good"), { x: 10, y: 20, width: 300, height: 200 });
  assertEquals(store1.state("scaleOnly"), { x: 0, y: 0, width: 100, height: 100, scaleFactor: 2 });
  assertEquals(store1.state("maxOnly"), { x: 0, y: 0, width: 100, height: 100, maximized: true });
  assertEquals(store1.lastSession().length, 1);

  // Invalid rect ignored; setState clears extra state when maximized/scaleFactor omitted
  store1.setBounds("bad", { x: Number.NaN, y: 0, width: 0, height: 0 });
  assertEquals(store1.bounds("bad"), undefined);
  store1.setState("maxOnly", { x: 1, y: 2, width: 100, height: 100 });
  assertEquals(store1.state("maxOnly"), { x: 1, y: 2, width: 100, height: 100 });

  // Debounced timer flush fires automatically
  await new Promise((r) => setTimeout(r, 30));
  assert(writes.length >= 1, "debounced write must fire");

  // LRU eviction past MAX_KEYS (256)
  for (let i = 0; i < 260; i++) {
    store1.setState(`win-${i}`, { x: i, y: 0, width: 100, height: 100, maximized: true });
  }
  assertEquals(store1.bounds("win-0"), undefined);
  assert(store1.bounds("win-259") !== undefined);
  store1.flush();

  // Bounds as non-object, corrupt non-Error parse throw, and non-Error write throw
  const store2 = openWindowStore("/virtual", {
    warn: (m) => warnings.push(m),
    read: () => JSON.stringify({ bounds: null }),
    write: () => {
      throw "disk-full-string";
    },
  });
  store2.setBounds("a", { x: 0, y: 0, width: 100, height: 100 });
  store2.flush();
  assert(warnings.some((w) => w.includes("disk-full-string")));

  // clampToScreens: screen missing workArea & invalid scaleFactor
  const screenNoWorkArea = {
    id: 9,
    bounds: { x: 0, y: 0, width: 1000, height: 800 },
    workArea: undefined as unknown as DesktopRect,
    scaleFactor: 0,
    isPrimary: true,
  };
  assertEquals(
    clampToScreens({ x: 5000, y: 5000, width: 400, height: 300 }, [screenNoWorkArea]),
    { x: 600, y: 500, width: 400, height: 300 },
  );
});

Deno.test("attachWindowStatePersistence: disabled, explicit bounds overrides, fallback screens, and minimal windows", () => {
  const store = openWindowStore(undefined, { warn: () => {} });

  // Disabled persistence returns inert attachment
  const win0 = new FakePersistWindow({ x: 0, y: 0, width: 400, height: 300 }, MAC_PRIMARY);
  const disabled = attachWindowStatePersistence(win0, store, { persistState: false });
  assertEquals(disabled.key, undefined);
  assertEquals(disabled.appliedBounds, undefined);
  disabled.dispose();

  // Saved state with partial explicitBounds overrides (x, y, width, height) & throwing screens()
  store.setState("main", { x: 100, y: 120, width: 600, height: 400, maximized: true });
  for (const explicitBounds of [{ x: 10 }, { y: 20 }, { width: 350 }, { height: 250 }]) {
    const w = new FakePersistWindow({ x: 0, y: 0, width: 400, height: 300 }, MAC_PRIMARY);
    const att = attachWindowStatePersistence(w, store, {
      persistState: true,
      explicitBounds,
      screens: () => {
        throw new Error("no-screens");
      },
    });
    assertEquals(att.restoredMaximized, false);
    att.dispose();
  }

  // restoreBounds: false skips saved state; explicit x/y skips position preset
  const wSkip = new FakePersistWindow({ x: 0, y: 0, width: 400, height: 300 }, null);
  const attSkipX = attachWindowStatePersistence(wSkip, store, {
    persistState: true,
    restoreBounds: false,
    position: "center",
    explicitBounds: { x: 5 },
    screens: () => [MAC_PRIMARY],
  });
  assertEquals(attSkipX.appliedBounds, undefined);
  attSkipX.dispose();

  const attSkipY = attachWindowStatePersistence(wSkip, store, {
    persistState: true,
    restoreBounds: false,
    position: "center",
    explicitBounds: { y: 5 },
    screens: () => [MAC_PRIMARY],
  });
  assertEquals(attSkipY.appliedBounds, undefined);
  attSkipY.dispose();

  // applyPresetAttachment fallbacks: getScreen() null -> non-primary screens[0], empty screens -> undefined, defaultSize/800x600
  const minimalNoBounds: PersistableWindow = Object.assign(new EventTarget(), {
    getBounds: () => null,
    getScreen: () => null,
    setBounds: () => {},
  });
  const attNoScreens = attachWindowStatePersistence(minimalNoBounds, store, {
    persistState: "empty-scr",
    position: "center",
    screens: () => [],
  });
  assertEquals(attNoScreens.appliedBounds, undefined);
  // Move event when getBounds() returns null -> persistCurrent skips cleanly
  minimalNoBounds.dispatchEvent(new Event("move"));
  attNoScreens.dispose();

  const attFallbackScreen = attachWindowStatePersistence(minimalNoBounds, store, {
    persistState: "non-primary",
    position: "top-left",
    screens: () => [LEFT_SECONDARY],
  });
  assertEquals(attFallbackScreen.appliedBounds, { x: -1920, y: 0, width: 800, height: 600 });
  attFallbackScreen.dispose();

  // resolvePresetSize with explicitBounds.width/height and defaultSize
  const attSized = attachWindowStatePersistence(minimalNoBounds, store, {
    persistState: "sized-1",
    position: "top-left",
    explicitBounds: { width: 500 },
    defaultSize: { height: 350 },
    screens: () => [MAC_PRIMARY],
  });
  assertEquals(attSized.appliedBounds, { x: 0, y: 25, width: 500, height: 350 });
  attSized.dispose();

  // Window without getNormalBounds, throwing getScreen(), and maximize -> fallback to previous normal bounds
  let curBounds: DesktopRect | null = { x: 50, y: 60, width: 420, height: 310 };
  let isMax = false;
  const noNormalWin: PersistableWindow = Object.assign(new EventTarget(), {
    getBounds: () => curBounds,
    isMaximized: () => isMax,
    getScreen: () => {
      throw new Error("screen-err");
    },
  });
  const attNoNorm = attachWindowStatePersistence(noNormalWin, store, {
    persistState: "no-normal",
  });
  noNormalWin.dispatchEvent(new Event("move"));
  isMax = true;
  curBounds = { x: 0, y: 0, width: 1440, height: 900 };
  noNormalWin.dispatchEvent(new Event("maximize"));
  assertEquals(store.state("no-normal"), {
    x: 50,
    y: 60,
    width: 420,
    height: 310,
    maximized: true,
  });
  attNoNorm.dispose();
});

Deno.test("window-config: resolveInitialWindowBounds default/explicit/empty-screen fallbacks, withDefaultWindowSize single-axis, and applyInitialPosition edge cases", () => {
  // No options at all -> default source, empty bounds (hits all undefined axes in buildPartialBounds + default screens)
  assertEquals(resolveInitialWindowBounds({}), {
    bounds: {},
    maximized: false,
    source: "default",
  });

  // Explicit x/y with no savedState -> skips preset branch and returns source: "explicit"
  assertEquals(resolveInitialWindowBounds({ x: 15, y: 25, position: "center" }), {
    bounds: { x: 15, y: 25 },
    maximized: false,
    source: "explicit",
  });

  // Preset with NO width/height/defaultWidth/defaultHeight -> uses 800x600 fallback
  assertEquals(
    resolveInitialWindowBounds({ position: "top-left", screens: [MAC_PRIMARY] }),
    {
      bounds: { x: 0, y: 25 },
      maximized: false,
      source: "preset",
    },
  );

  // Preset with empty screens -> resolvePresetWindowBounds returns undefined -> falls back to default
  assertEquals(
    resolveInitialWindowBounds({ position: "center", width: 400, height: 300, screens: [] }),
    {
      bounds: { width: 400, height: 300 },
      maximized: false,
      source: "default",
    },
  );

  // Partial explicit x or y with preset -> mixes explicit axis with preset axis
  assertEquals(
    resolveInitialWindowBounds({ x: 42, position: "top-left", screens: [MAC_PRIMARY] }),
    {
      bounds: { x: 42, y: 25 },
      maximized: false,
      source: "preset",
    },
  );
  assertEquals(
    resolveInitialWindowBounds({ y: 99, position: "top-left", screens: [MAC_PRIMARY] }),
    {
      bounds: { x: 0, y: 99 },
      maximized: false,
      source: "preset",
    },
  );

  // withDefaultWindowSize with only one default axis set (exercises undefined width / undefined height spreads)
  assertEquals(withDefaultWindowSize({ defaultWidth: 640 }, false), { width: 640 });
  assertEquals(withDefaultWindowSize({ defaultHeight: 480 }, false), { height: 480 });

  // applyDesktopWindowSettings: position when getScreen() is null (no work area) -> no-op
  const posCalls1: Array<[number, number]> = [];
  applyDesktopWindowSettings(
    {
      getScreen: () => null,
      setPosition: (x: number, y: number) => void posCalls1.push([x, y]),
    },
    { position: "center" },
  );
  assertEquals(posCalls1, []);

  // applyDesktopWindowSettings: position without getSize & without width/height -> defaults to 800x600
  const posCalls2: Array<[number, number]> = [];
  applyDesktopWindowSettings(
    {
      getScreen: () => ({ workArea: MAC_PRIMARY.workArea }),
      setPosition: (x: number, y: number) => void posCalls2.push([x, y]),
    },
    { position: "center" },
  );
  // 1440x875 at y=25, window 800x600 -> x=(1440-800)/2=320, y=25+round((875-600)/2)=25+138=163
  assertEquals(posCalls2, [[320, 163]]);
});

Deno.test("window client: positionWindow screen fallbacks, openWindow persistState/defaultSize/empty-screens, getWindows & getWindowOrder edge cases", async () => {
  let currentScreen: DesktopScreen | null = MAC_PRIMARY;
  let currentBounds: DesktopRect | null = { x: 100, y: 100, width: 400, height: 300 };
  let currentScreens: DesktopScreen[] = [MAC_PRIMARY, LEFT_SECONDARY];
  let openReturn: Record<string, unknown> = { id: "win-1" };

  const rt = createFakeDesktopRuntime({
    window: {
      screens: () => currentScreens,
      state: () => ({
        maximized: false,
        minimized: false,
        fullscreen: false,
        visible: true,
        bounds: currentBounds,
        contentBounds: null,
        normalBounds: null,
        screen: currentScreen,
        minimumSize: null,
        maximumSize: null,
      }),
      setPosition: () => null,
    },
    windows: {
      open: () => openReturn,
      list: () => [null, { id: "w-bare", kind: "window" }],
      order: () => ({}),
    },
  });
  const restore = rt.install();
  try {
    // 1. positionWindow with explicit options.screen
    assertEquals(await positionWindow("top-left", { screen: LEFT_SECONDARY }), {
      x: -1920,
      y: 0,
    });

    // 2. positionWindow with state.screen === null -> falls back to primary screen in getScreens()
    currentScreen = null;
    currentScreens = [LEFT_SECONDARY, MAC_PRIMARY];
    assertEquals(await positionWindow("top-left"), { x: 0, y: 25 });

    // 3. positionWindow with no primary screen -> falls back to screens[0]
    currentScreens = [LEFT_SECONDARY];
    assertEquals(await positionWindow("top-left"), { x: -1920, y: 0 });

    // 4. positionWindow with empty screens -> returns null; with null bounds -> returns null
    currentScreens = [];
    assertEquals(await positionWindow("center"), null);
    currentScreens = [MAC_PRIMARY];
    currentBounds = null;
    assertEquals(await positionWindow("center"), null);
    currentBounds = { x: 100, y: 100, width: 400, height: 300 };

    // 5. openWindow: persistState: true with root URL "/" -> derives fallback key "window"
    const openCallsBefore = () =>
      rt.calls.filter((c) => c.cap === "windows" && c.method === "open");
    await openWindow({ url: "/", persistState: true });
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).key, "window");

    // 6. openWindow: persistState: false (sets restoreBounds: false) & persistState: false with explicit restoreBounds: true
    await openWindow({ url: "/a", persistState: false });
    assertEquals(
      (openCallsBefore().at(-1)?.args as Record<string, unknown>).restoreBounds,
      false,
    );
    await openWindow({ url: "/a", persistState: false, restoreBounds: true });
    assertEquals(
      (openCallsBefore().at(-1)?.args as Record<string, unknown>).restoreBounds,
      true,
    );

    // 7. openWindow: preset with defaultWidth/defaultHeight, and preset with neither width/height nor defaults (800x600)
    await openWindow({
      url: "/def",
      defaultWidth: 500,
      defaultHeight: 350,
      position: "top-right",
    });
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).x, 940);
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).y, 25);

    await openWindow({ url: "/nosize", position: "center" });
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).x, 320);
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).y, 163);

    // 8. openWindow: preset when screens is empty -> leaves x/y unset; and open returning {} -> empty handle id
    currentScreens = [];
    openReturn = {};
    const emptyHandle = await openWindow({ url: "/empty", position: "center" });
    assertEquals(emptyHandle.id, "");
    assertEquals((openCallsBefore().at(-1)?.args as Record<string, unknown>).x, undefined);

    // 9. getWindows with null entry and bare window (no key/title) & getWindowOrder with empty payload
    assertEquals(await getWindows(), [{ id: "w-bare", kind: "window", visible: true }]);
    assertEquals(await getWindowOrder(), { ids: [], source: "focus" });
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});
