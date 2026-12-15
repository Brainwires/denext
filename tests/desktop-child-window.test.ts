// OS-attached child windows (`openWindow({ parent })` + `windowCapabilities().childWindow`):
// option validation, unknown/closed parent refusal, capability gating on unsupported runtimes /
// compositors, constructor option forwarding (frameless/transparent/non-activating/skipTaskbar
// without alwaysOnTop), and cascading close with `onClosed` delivery before app exit.

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createWindowController } from "../src/desktop/caps/window.ts";
import { type DesktopCapCtx, DesktopCapError } from "../src/desktop/extension.ts";
import type { DesktopAppApi } from "../src/desktop/launch-events.ts";
import {
  createWindowRegistry,
  openWindowSettings,
  type RegistryWindow,
} from "../src/desktop/window-registry.ts";
import { openWindow } from "../src/desktop/window.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createFakeDesktopRuntime } from "./helpers/desktop-fake-runtime.ts";

class FakeWindow extends EventTarget implements RegistryWindow {
  static created: Array<{ instance: FakeWindow; options: Record<string, unknown> | undefined }> =
    [];
  static nextWindowId = 100;
  readonly windowId: number;
  readonly navigated: string[] = [];
  closed = false;
  hidden = false;
  shown = true;

  constructor(options?: Record<string, unknown>) {
    super();
    this.windowId = FakeWindow.nextWindowId++;
    if (options?.show === false) this.shown = false;
    FakeWindow.created.push({ instance: this, options });
  }

  bind(): void {}
  navigate(url: string): void {
    this.navigated.push(url);
  }
  show(): void {
    this.shown = true;
    this.hidden = false;
  }
  hide(): void {
    this.shown = false;
    this.hidden = true;
  }
  focus(): void {}
  setSkipTaskbar(): void {}
  close(): void {
    this.closed = true;
  }
  isVisible(): boolean {
    return this.shown;
  }
}

const DUMMY_CTX = { windowId: "main" } as unknown as DesktopCapCtx;

function makeRegistry(opts: {
  childWindow?: boolean;
  omitCapability?: boolean;
  keepAlive?: boolean;
  throwNotSupported?: boolean;
} = {}) {
  FakeWindow.created = [];
  const emitted: Array<{ cap: string; event: string; data: unknown; target?: string }> = [];
  const closedEvents: Array<{ id: string; appQuitting: boolean }> = [];
  let exited = 0;

  const api: DesktopAppApi = {
    quit: () => true,
    windowCapabilities: (): Record<string, boolean> =>
      opts.omitCapability
        ? { state: true }
        : { state: true, childWindow: opts.childWindow ?? true },
  };

  const Ctor = opts.throwNotSupported
    ? class extends FakeWindow {
      constructor(options?: Record<string, unknown>) {
        super(options);
        if (options?.parent !== undefined) {
          throw new Deno.errors.NotSupported("child windows not supported on this backend");
        }
      }
    }
    : FakeWindow;

  const registry = createWindowRegistry({
    BrowserWindow: Ctor,
    api,
    appUrl: (path) => `app://localhost${path}`,
    emit: (cap, event, data, target) => emitted.push({ cap, event, data, target }),
    controller: (window, _id, closed, overlay) =>
      createWindowController({
        window,
        api,
        emit: (cap, event, data) => emitted.push({ cap, event, data }),
        closed,
        overlay,
      }),
    keepAlive: () => opts.keepAlive ?? false,
    onClosed: (id, _entry, appQuitting) => closedEvents.push({ id, appQuitting }),
    exit: () => {
      exited++;
    },
  });

  const mainWin = new FakeWindow();
  FakeWindow.created = [];
  registry.adopt(mainWin, "main", "main");
  return { registry, mainWin, emitted, closedEvents, exits: () => exited, api };
}

Deno.test("windowCapabilities: childWindow defaults false and mirrors runtime capability", async () => {
  const win = new FakeWindow();
  const baseCtrl = createWindowController({
    window: win,
    api: { windowCapabilities: () => ({ state: true }) },
    emit: () => {},
  });
  const baseCaps = await baseCtrl.capability.methods.capabilities.handler({}, DUMMY_CTX) as Record<
    string,
    unknown
  >;
  assertEquals(baseCaps.childWindow, false);

  const supportedCtrl = createWindowController({
    window: win,
    api: { windowCapabilities: () => ({ state: true, childWindow: true }) },
    emit: () => {},
  });
  const supportedCaps = await supportedCtrl.capability.methods.capabilities.handler(
    {},
    DUMMY_CTX,
  ) as Record<string, unknown>;
  assertEquals(supportedCaps.childWindow, true);

  const waylandCtrl = createWindowController({
    window: win,
    api: { windowCapabilities: () => ({ state: true, childWindow: false }) },
    emit: () => {},
  });
  const waylandCaps = await waylandCtrl.capability.methods.capabilities.handler(
    {},
    DUMMY_CTX,
  ) as Record<string, unknown>;
  assertEquals(waylandCaps.childWindow, false);
});

Deno.test("openWindowSettings: validates parent option shape", () => {
  assertEquals(openWindowSettings({ url: "/dock", parent: "main" }).parent, "main");
  assertEquals(openWindowSettings({ url: "/dock" }).parent, undefined);

  for (const bad of ["", 123, null, {}, "x".repeat(65)]) {
    const err = assertThrows(
      () => openWindowSettings({ url: "/dock", parent: bad }),
      DesktopCapError,
    );
    assertEquals(err.code, "validation");
  }
});

Deno.test("windowRegistry: rejects unknown or closed parent with validation", () => {
  const { registry } = makeRegistry({ childWindow: true });

  const unknownErr = assertThrows(
    () => registry.open({ url: "/dock", parent: "no-such-window" }),
    DesktopCapError,
  );
  assertEquals(unknownErr.code, "validation");

  // Open a second window, close it, then try to attach to it.
  const win1 = registry.open({ url: "/workspace" });
  registry.close(win1.id);
  const closedErr = assertThrows(
    () => registry.open({ url: "/dock", parent: win1.id }),
    DesktopCapError,
  );
  assertEquals(closedErr.code, "validation");
});

Deno.test("windowRegistry: rejects parent with unsupported when childWindow is false or absent", () => {
  for (
    const opts of [{ childWindow: false }, { omitCapability: true }, { throwNotSupported: true }]
  ) {
    const { registry } = makeRegistry(opts);
    const err = assertThrows(
      () => registry.open({ url: "/dock", parent: "main" }),
      DesktopCapError,
    );
    assertEquals(err.code, "unsupported");
  }
});

Deno.test("windowRegistry: passes parent window and overlay/non-activating flags without forcing alwaysOnTop", () => {
  const { registry, mainWin } = makeRegistry({ childWindow: true });

  const dock = registry.open({
    url: "/companion/dock",
    parent: "main",
    frameless: true,
    transparent: true,
    focusable: false,
    skipTaskbar: true,
    width: 320,
    height: 240,
  });

  assertEquals(dock.parentId, "main");
  assertEquals(FakeWindow.created.length, 1);
  const ctorOpts = FakeWindow.created[0].options!;
  assertEquals(ctorOpts.parent, mainWin);
  assertEquals(ctorOpts.frameless, true);
  assertEquals(ctorOpts.transparent, true);
  assertEquals(ctorOpts.noActivate, true);
  assertEquals(ctorOpts.skipTaskbar, true);
  assertEquals("alwaysOnTop" in ctorOpts, false);
});

Deno.test("windowRegistry: closing parent closes attached children and grandchildren, firing onClosed before app exit", () => {
  const { registry, emitted, closedEvents, exits } = makeRegistry({ childWindow: true });

  const child = registry.open({ url: "/companion/dock", parent: "main", focusable: false });
  const childWin = FakeWindow.created[0].instance;
  const grandchild = registry.open({
    url: "/companion/popover",
    parent: child.id,
    focusable: false,
  });
  const grandchildWin = FakeWindow.created[1].instance;

  // Closing the parent cascades cleanly through grandchild -> child -> main before exiting.
  registry.close("main");

  assertEquals(grandchildWin.closed, true);
  assertEquals(childWin.closed, true);
  assertEquals(registry.list().length, 0);
  assertEquals(
    closedEvents.map((e) => e.id),
    [grandchild.id, child.id, "main"],
  );
  const windowsClosed = emitted
    .filter((e) => e.cap === "windows" && e.event === "closed")
    .map((e) => (e.data as { id: string }).id);
  assertEquals(windowsClosed, [grandchild.id, child.id, "main"]);
  assertEquals(exits(), 1);
});

Deno.test("windowRegistry: user-closed secondary parent closes only its attached child without exiting app", () => {
  const { registry, closedEvents, exits } = makeRegistry({ childWindow: true });

  const secondary = registry.open({ url: "/workspace" });
  const secondaryWin = FakeWindow.created[0].instance;
  const dock = registry.open({ url: "/companion/dock", parent: secondary.id, focusable: false });
  const dockWin = FakeWindow.created[1].instance;

  // Simulate OS user-initiated close on secondary window.
  secondaryWin.dispatchEvent(new Event("close", { cancelable: true }));

  assertEquals(dockWin.closed, true);
  assertEquals(registry.get(dock.id), undefined);
  assertEquals(registry.get(secondary.id), undefined);
  assertEquals(registry.get("main") !== undefined, true);
  assertEquals(closedEvents.map((e) => e.id), [dock.id, secondary.id]);
  assertEquals(exits(), 0);
});

Deno.test("windowRegistry: prevented parent close keeps attached child open", () => {
  const { registry, closedEvents } = makeRegistry({ childWindow: true });

  const secondary = registry.open({ url: "/workspace" });
  const secondaryWin = FakeWindow.created[0].instance;
  const dock = registry.open({ url: "/companion/dock", parent: secondary.id });
  const dockWin = FakeWindow.created[1].instance;

  // Turn on close guard on secondary so its close is prevented.
  secondary.controller.capability.methods.setCloseGuard.handler({ enabled: true }, DUMMY_CTX);
  const ev = new Event("close", { cancelable: true });
  secondaryWin.dispatchEvent(ev);

  assertEquals(ev.defaultPrevented, true);
  assertEquals(dockWin.closed, false);
  assertEquals(registry.get(dock.id)?.id, dock.id);
  assertEquals(closedEvents.length, 0);
});

Deno.test("client openWindow: forwards parent option over the windows RPC", async () => {
  const rt = createFakeDesktopRuntime({
    windows: {
      open: (args) => {
        if ((args as Record<string, unknown>).parent === "missing") {
          throw new DesktopCapError("validation", "parent window is unknown");
        }
        return { id: "window-1" };
      },
    },
  });
  const restore = rt.install();
  try {
    const handle = await openWindow({
      url: "/companion/dock",
      parent: "main",
      frameless: true,
      transparent: true,
      focusable: false,
    });
    assertEquals(handle.id, "window-1");
    assertEquals(rt.calls[0].cap, "windows");
    assertEquals(rt.calls[0].method, "open");
    assertEquals((rt.calls[0].args as Record<string, unknown>).parent, "main");

    await assertRejects(
      () => openWindow({ url: "/companion/dock", parent: "missing" }),
    );
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});
