// Desktop `powerMonitor` primitive:
// - Injectable `PowerMonitorBackend` event dispatch & unsubscribe cleanup
// - `getSystemIdleState(threshold)` logic (active / idle / locked / unknown)
// - Native `Deno.desktop.powerMonitor` delegation
// - Desktop bridge RPC/SSE delegation
// - macOS (`ioreg`, `pmset -g batt`, `pmset -g therm`), Linux (`/sys/class/power_supply`,
//   `/sys/class/thermal`, `xssstate`/`loginctl`), and Windows output parsers

import { assertEquals, assertRejects } from "@std/assert";
import {
  createMockPowerMonitorBackend,
  createNativePowerMonitorBackend,
  createOsPowerMonitorBackend,
  createPowerMonitor,
  getBatteryState,
  getSystemIdleState,
  getSystemIdleTime,
  getThermalState,
  onBatteryStateChange,
  onLockScreen,
  onResume,
  onSuspend,
  onThermalStateChange,
  onUnlockScreen,
  parseLinuxIdleTime,
  parseLinuxPowerSupply,
  parseLinuxSessionLocked,
  parseLinuxThermalZones,
  parseMacOsBatteryState,
  parseMacOsIdleTime,
  parseMacOsThermalState,
  parseWindowsBatteryState,
  parseWindowsIdleTime,
  parseWindowsThermalState,
  type PowerBatteryState,
  powerMonitor,
  type PowerMonitorEmit,
  type PowerThermalState,
  setPowerMonitorBackend,
} from "../src/desktop/power-monitor.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createFakeDesktopRuntime, until } from "./helpers/desktop-fake-runtime.ts";
import { withDenoProps } from "./helpers/deno-stub.ts";

Deno.test("powerMonitor: injectable backend dispatches all 6 events and cleans up on unsubscribe", async () => {
  const backend = createMockPowerMonitorBackend({
    idleTime: 5,
    batteryState: "ac",
    thermalState: "nominal",
  });
  const restore = setPowerMonitorBackend(backend);
  try {
    assertEquals(backend.subscriberCount, 0, "backend subscription must be lazy");

    const log: string[] = [];
    const batteryChanges: PowerBatteryState[] = [];
    const thermalChanges: PowerThermalState[] = [];

    const u1 = onSuspend(() => log.push("suspend"));
    const u2 = onResume(() => log.push("resume"));
    const u3 = onLockScreen(() => log.push("lock"));
    const u4 = onUnlockScreen(() => log.push("unlock"));
    const u5 = onBatteryStateChange((s) => batteryChanges.push(s));
    const u6 = onThermalStateChange((s) => thermalChanges.push(s));

    // Only one backend subscription is attached regardless of listener count.
    assertEquals(backend.subscriberCount, 1);

    backend.emitSuspend();
    backend.emitResume();
    backend.emitLockScreen();
    backend.emitUnlockScreen();
    backend.setBatteryState("battery");
    backend.setBatteryState("battery"); // duplicate value: no event
    backend.setBatteryState("low-power");
    backend.setThermalState("fair");
    backend.setThermalState("serious");
    backend.setThermalState("critical");

    assertEquals(log, ["suspend", "resume", "lock", "unlock"]);
    assertEquals(batteryChanges, ["battery", "low-power"]);
    assertEquals(thermalChanges, ["fair", "serious", "critical"]);
    assertEquals(await getBatteryState(), "low-power");
    assertEquals(await getThermalState(), "critical");

    // Unsubscribing is idempotent and tears down backend subscription after the last listener leaves.
    u1();
    u1(); // idempotent
    u2();
    u3();
    u4();
    u5();
    assertEquals(backend.subscriberCount, 1);
    u6();
    assertEquals(
      backend.subscriberCount,
      0,
      "backend subscription must detach when all listeners leave",
    );

    // Events emitted after unsubscribe are not delivered.
    backend.emitSuspend();
    backend.emitBatteryStateChange("ac");
    assertEquals(log.length, 4);
    assertEquals(batteryChanges.length, 2);
  } finally {
    restore();
  }
});

Deno.test("powerMonitor: a throwing listener does not prevent sibling listeners from running", () => {
  const backend = createMockPowerMonitorBackend();
  const pm = createPowerMonitor(backend);
  const seen: string[] = [];
  const u1 = pm.onSuspend(() => {
    seen.push("first");
    throw new Error("boom");
  });
  const u2 = pm.onSuspend(() => seen.push("second"));
  backend.emitSuspend();
  assertEquals(seen, ["first", "second"]);
  u1();
  u2();
  pm.dispose();
});

Deno.test("powerMonitor: getSystemIdleState handles active, idle, locked, unknown, and invalid thresholds", async () => {
  const backend = createMockPowerMonitorBackend({ idleTime: 10, locked: false });
  const restore = setPowerMonitorBackend(backend);
  try {
    assertEquals(await getSystemIdleTime(), 10);
    assertEquals(await getSystemIdleState(30), "active");
    assertEquals(await getSystemIdleState(10), "idle");
    assertEquals(await getSystemIdleState(5), "idle");

    // Lock screen overrides idle time regardless of threshold.
    backend.emitLockScreen();
    assertEquals(await powerMonitor.getSystemIdleState(600), "locked");
    assertEquals(await powerMonitor.getSystemIdleState(0), "locked");

    // Unlock restores idle-time classification.
    backend.emitUnlockScreen();
    backend.setIdleTime(45);
    assertEquals(await getSystemIdleState(60), "active");
    assertEquals(await getSystemIdleState(45), "idle");

    // Negative idle time means unavailable -> "unknown".
    backend.setIdleTime(-1);
    assertEquals(await getSystemIdleState(30), "unknown");

    // Invalid thresholds throw RangeError.
    await assertRejects(() => getSystemIdleState(-5), RangeError);
    await assertRejects(() => getSystemIdleState(Number.NaN), RangeError);
    await assertRejects(() => getSystemIdleState(Infinity), RangeError);
  } finally {
    restore();
  }
});

Deno.test("powerMonitor: tracks lock state from lock-screen/unlock-screen events when backend omits isScreenLocked", async () => {
  let emitFn: PowerMonitorEmit | undefined;
  const pm = createPowerMonitor({
    getSystemIdleTime: () => 2,
    getBatteryState: () => "ac",
    getThermalState: () => "nominal",
    subscribe: (emit) => {
      emitFn = emit;
      return () => {
        emitFn = undefined;
      };
    },
  });
  const stop = pm.onLockScreen(() => {});
  assertEquals(await pm.getSystemIdleState(10), "active");
  emitFn!("lock-screen");
  assertEquals(await pm.getSystemIdleState(10), "locked");
  emitFn!("unlock-screen");
  assertEquals(await pm.getSystemIdleState(10), "active");
  stop();
  pm.dispose();
});

Deno.test("powerMonitor: delegates to native Deno.desktop.powerMonitor hooks when available", async () => {
  const listeners = new Map<string, Set<(arg?: unknown) => void>>();
  const reg = <A extends unknown[]>(name: string) => (cb: (...args: A) => void) => {
    const wrapped = (arg?: unknown) => (cb as unknown as (a?: unknown) => void)(arg);
    const set = listeners.get(name) ?? new Set();
    set.add(wrapped);
    listeners.set(name, set);
    return () => {
      set.delete(wrapped);
    };
  };
  const native = {
    getSystemIdleTime: () => Promise.resolve(120),
    getBatteryState: () => Promise.resolve("battery" as const),
    getThermalState: () => Promise.resolve("fair" as const),
    onSuspend: reg<[]>("suspend"),
    onResume: reg<[]>("resume"),
    onLockScreen: reg<[]>("lock-screen"),
    onUnlockScreen: reg<[]>("unlock-screen"),
    onBatteryStateChange: reg<[PowerBatteryState]>("battery-state-change"),
    onThermalStateChange: reg<[PowerThermalState]>("thermal-state-change"),
  };

  const nativeBackend = createNativePowerMonitorBackend(native);
  assertEquals(nativeBackend !== null, true);
  const pm = createPowerMonitor(nativeBackend!);

  assertEquals(await pm.getSystemIdleTime(), 120);
  assertEquals(await pm.getSystemIdleState(60), "idle");
  assertEquals(await pm.getBatteryState(), "battery");
  assertEquals(await pm.getThermalState(), "fair");

  const events: string[] = [];
  const u1 = pm.onSuspend(() => events.push("suspend"));
  const u2 = pm.onBatteryStateChange((s) => events.push(`batt:${s}`));
  const u3 = pm.onThermalStateChange((s) => events.push(`therm:${s}`));

  for (const fn of listeners.get("suspend") ?? []) fn();
  for (const fn of listeners.get("battery-state-change") ?? []) fn("low-power");
  for (const fn of listeners.get("thermal-state-change") ?? []) fn("serious");

  assertEquals(events, ["suspend", "batt:low-power", "therm:serious"]);
  u1();
  u2();
  u3();
  assertEquals(listeners.get("suspend")?.size, 0);
  pm.dispose();
});

Deno.test("powerMonitor: page bridge adapter delegates queries and events via desktopRpc/SSE", async () => {
  const rt = createFakeDesktopRuntime({
    powerMonitor: {
      getSystemIdleTime: () => ({ seconds: 17 }),
      getSystemIdleState: (args) => ({
        state: (args as { idleThresholdSeconds: number }).idleThresholdSeconds <= 17
          ? "idle"
          : "active",
      }),
      getBatteryState: () => ({ state: "battery" }),
      getThermalState: () => ({ state: "fair" }),
    },
  });
  const restoreRuntime = rt.install();
  const restoreBackend = setPowerMonitorBackend(null);
  try {
    assertEquals(await getSystemIdleTime(), 17);
    assertEquals(await getSystemIdleState(30), "active");
    assertEquals(await getSystemIdleState(10), "idle");
    assertEquals(await getBatteryState(), "battery");
    assertEquals(await getThermalState(), "fair");

    const seen: string[] = [];
    const u1 = onSuspend(() => seen.push("suspend"));
    const u2 = onBatteryStateChange((s) => seen.push(`battery:${s}`));
    await until(() => rt.openStreams() === 1);
    rt.emit("powerMonitor", "suspend", null);
    rt.emit("powerMonitor", "battery-state-change", { state: "low-power" });
    await until(() => seen.length === 2);
    assertEquals(seen, ["suspend", "battery:low-power"]);
    u1();
    u2();
    await until(() => rt.openStreams() === 0);
  } finally {
    restoreBackend();
    resetDesktopBridgeForTesting();
    restoreRuntime();
  }
});

Deno.test("macOS parsers: ioreg HIDIdleTime, pmset -g batt, pmset -g therm", () => {
  // ioreg -c IOHIDSystem
  const ioreg = `
    +-o IOHIDSystem  <class IOHIDSystem, id 0x1000004a5, registered, matched, active>
      {
        "HIDIdleTime" = 42890123456
        "IOClass" = "IOHIDSystem"
      }
  `;
  assertEquals(parseMacOsIdleTime(ioreg), 42);
  assertEquals(parseMacOsIdleTime("no idle key"), -1);

  // pmset -g batt
  const acBatt =
    `Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t100%; charged; 0:00 remaining`;
  assertEquals(parseMacOsBatteryState(acBatt), "ac");
  assertEquals(parseMacOsBatteryState(acBatt, " lowpowermode         1\n"), "low-power");

  const normalBatt =
    `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=123)\t74%; discharging; 5:12 remaining`;
  assertEquals(parseMacOsBatteryState(normalBatt), "battery");
  assertEquals(parseMacOsBatteryState(normalBatt, " lowpowermode         1\n"), "low-power");

  const criticalBatt =
    `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=123)\t12%; discharging; 0:30 remaining`;
  assertEquals(parseMacOsBatteryState(criticalBatt), "low-power");

  // pmset -g therm
  assertEquals(
    parseMacOsThermalState(
      "Note: No thermal warning level has been recorded\nCPU_Speed_Limit = 100",
    ),
    "nominal",
  );
  assertEquals(parseMacOsThermalState("CPU_Scheduler_Limit = 100\nCPU_Speed_Limit = 85"), "fair");
  assertEquals(parseMacOsThermalState("CPU_Speed_Limit = 55"), "serious");
  assertEquals(parseMacOsThermalState("CPU_Speed_Limit = 25"), "critical");
  assertEquals(parseMacOsThermalState("Thermal_Level = 2"), "serious");
});

Deno.test("Linux parsers: /sys/class/power_supply, /sys/class/thermal, xssstate, loginctl", () => {
  // AC online
  assertEquals(
    parseLinuxPowerSupply([
      { type: "Mains\n", online: "1\n" },
      { type: "Battery\n", status: "Charging\n", capacity: "80\n" },
    ]),
    "ac",
  );
  // Discharging normal battery
  assertEquals(
    parseLinuxPowerSupply([
      { type: "Mains\n", online: "0\n" },
      { type: "Battery\n", status: "Discharging\n", capacity: "65\n" },
    ]),
    "battery",
  );
  // Discharging low battery
  assertEquals(
    parseLinuxPowerSupply([
      { type: "Mains\n", online: "0\n" },
      { type: "Battery\n", status: "Discharging\n", capacity: "10\n" },
    ]),
    "low-power",
  );
  // Desktop with no battery entries -> "ac"
  assertEquals(parseLinuxPowerSupply([]), "ac");

  // /sys/class/thermal/thermal_zone*/temp (millidegrees C)
  assertEquals(parseLinuxThermalZones([45_000, 52_000]), "nominal");
  assertEquals(parseLinuxThermalZones([50_000, 72_000]), "fair");
  assertEquals(parseLinuxThermalZones([84_000]), "serious");
  assertEquals(parseLinuxThermalZones([97_500]), "critical");
  assertEquals(parseLinuxThermalZones([]), "nominal");

  // xssstate -i (ms) & loginctl show-session
  assertEquals(parseLinuxIdleTime("65400\n"), 65);
  assertEquals(parseLinuxIdleTime("IdleHint=no\nIdleSinceHintUSec=0\n"), 0);
  const nowMicros = 2_000_000_000_000;
  assertEquals(
    parseLinuxIdleTime(`IdleHint=yes\nIdleSinceHintUSec=${nowMicros - 90_000_000}\n`, nowMicros),
    90,
  );
  assertEquals(parseLinuxSessionLocked("LockedHint=yes\n"), true);
  assertEquals(parseLinuxSessionLocked("LockedHint=no\n"), false);
});

Deno.test("Windows parsers: battery, idle time, and thermal zones", () => {
  assertEquals(parseWindowsBatteryState("PowerLineStatus=Online\nBatteryLifePercent=100\n"), "ac");
  assertEquals(
    parseWindowsBatteryState("PowerLineStatus=Offline\nBatteryLifePercent=62\n"),
    "battery",
  );
  assertEquals(
    parseWindowsBatteryState("PowerLineStatus=Offline\nBatteryLifePercent=12\n"),
    "low-power",
  );
  assertEquals(
    parseWindowsBatteryState(
      "PowerLineStatus=Offline\nBatteryLifePercent=80\nEnergySaverStatus=On\n",
    ),
    "low-power",
  );
  assertEquals(parseWindowsIdleTime("18500\r\n"), 18);
  assertEquals(parseWindowsIdleTime("error"), -1);
  // 3232 decikelvin = 50.05 C -> nominal; 3582 decikelvin = 85.05 C -> serious
  assertEquals(parseWindowsThermalState([3232]), "nominal");
  assertEquals(parseWindowsThermalState([3582]), "serious");
});

Deno.test("parsers: edge cases across macOS, Linux, and Windows", () => {
  // macOS edge cases
  assertEquals(parseMacOsIdleTime(`"HIDIdleTime" = ${"9".repeat(400)}`), -1);
  assertEquals(parseMacOsBatteryState("InternalBattery-0 50%; discharging;"), "battery");
  assertEquals(parseMacOsThermalState(`CPU_Speed_Limit = ${"9".repeat(400)}`), "nominal");
  assertEquals(parseMacOsThermalState("CPU_Speed_Limit = 100"), "nominal");
  assertEquals(parseMacOsThermalState("Thermal_Level = 0"), "nominal");
  assertEquals(parseMacOsThermalState("Thermal_Level = 1"), "fair");
  assertEquals(parseMacOsThermalState("Thermal_Level = 3"), "critical");
  assertEquals(parseMacOsThermalState("status: trap"), "critical");
  assertEquals(parseMacOsThermalState("status: heavy load"), "serious");
  assertEquals(parseMacOsThermalState("status: moderate warning"), "fair");
  assertEquals(parseMacOsThermalState("status: ok"), "nominal");

  // Linux edge cases
  assertEquals(
    parseLinuxPowerSupply([
      {},
      { type: "USB", online: "1" },
      { type: "USB", online: "0" },
      { type: "UPS", online: "1" },
      { type: "Battery" },
      { type: "Battery", status: "Not charging" },
    ]),
    "ac",
  );
  assertEquals(
    parseLinuxPowerSupply([{ type: "Battery", status: "Discharging", capacity: "invalid" }]),
    "battery",
  );
  assertEquals(parseLinuxIdleTime("IdleHint=yes\nIdleSinceHintUSec=0\n"), 0);
  assertEquals(parseLinuxIdleTime("unparseable"), -1);

  // Windows edge cases
  assertEquals(
    parseWindowsBatteryState("PowerLineStatus=Online\nEnergySaverStatus=On\n"),
    "low-power",
  );
  assertEquals(parseWindowsBatteryState("PowerLineStatus=Offline\n"), "battery");
  assertEquals(
    parseWindowsBatteryState("PowerLineStatus=Offline\nBatteryLifePercent=0.1\n"),
    "low-power",
  );
  assertEquals(parseWindowsBatteryState("BatteryStatus=1\n"), "battery");
  assertEquals(parseWindowsBatteryState("EnergySaverStatus=On\n"), "low-power");
  assertEquals(parseWindowsBatteryState("unknown"), "ac");
});

Deno.test("powerMonitor: native EventTarget fallback, optional hooks, bridge edge cases, and noop/dispose", async () => {
  // Null native backend
  assertEquals(createNativePowerMonitorBackend(null as never), null);

  // Empty native object exercises default return branches
  const emptyNative = createNativePowerMonitorBackend({});
  assertEquals(await emptyNative!.getSystemIdleTime(), -1);
  assertEquals(await emptyNative!.getBatteryState(), "ac");
  assertEquals(await emptyNative!.getThermalState(), "nominal");

  // Native with getSystemIdleState, isScreenLocked, and EventTarget fallback (addEventListener)
  const etListeners = new Map<string, Set<(ev: unknown) => void>>();
  const etNative = createNativePowerMonitorBackend({
    getSystemIdleState: () => "locked",
    isScreenLocked: () => true,
    addEventListener(type, fn) {
      const s = etListeners.get(type) ?? new Set();
      s.add(fn);
      etListeners.set(type, s);
    },
    removeEventListener(type, fn) {
      etListeners.get(type)?.delete(fn);
    },
  });
  const pmEt = createPowerMonitor(etNative!);
  assertEquals(await pmEt.getSystemIdleState(10), "locked");
  assertEquals(await etNative!.isScreenLocked!(), true);

  const etEvents: string[] = [];
  pmEt.onSuspend(() => etEvents.push("suspend"));
  pmEt.onResume(() => etEvents.push("resume"));
  pmEt.onLockScreen(() => etEvents.push("lock"));
  pmEt.onUnlockScreen(() => etEvents.push("unlock"));
  pmEt.onBatteryStateChange((s) => etEvents.push(`batt:${s}`));
  pmEt.onThermalStateChange((s) => etEvents.push(`therm:${s}`));
  for (
    const [ev, detail] of [
      ["suspend", undefined],
      ["resume", undefined],
      ["lock-screen", undefined],
      ["unlock-screen", undefined],
      ["battery-state-change", "low-power"],
      ["thermal-state-change", "critical"],
    ] as const
  ) {
    for (const fn of etListeners.get(ev) ?? []) fn({ detail });
  }
  assertEquals(etEvents, [
    "suspend",
    "resume",
    "lock",
    "unlock",
    "batt:low-power",
    "therm:critical",
  ]);
  // dispose() tears down active subscription directly
  pmEt.dispose();
  assertEquals(etListeners.get("suspend")?.size, 0);

  // Backend without subscribe + non-finite idle time + mock helpers
  const noSubPm = createPowerMonitor({
    getSystemIdleTime: () => Number.NaN,
    getBatteryState: () => "ac",
    getThermalState: () => "nominal",
  });
  const stopNoSub = noSubPm.onSuspend(() => {});
  assertEquals(await noSubPm.getSystemIdleTime(), -1);
  stopNoSub();
  noSubPm.dispose();

  const mock = createMockPowerMonitorBackend();
  const mockPm = createPowerMonitor(mock);
  const thermalSeen: PowerThermalState[] = [];
  mockPm.onThermalStateChange((s) => thermalSeen.push(s));
  mock.setScreenLocked(true);
  assertEquals(await mockPm.getSystemIdleState(60), "locked");
  mock.setThermalState("nominal"); // duplicate no-op
  mock.emitThermalStateChange("fair");
  assertEquals(thermalSeen, ["fair"]);
  mockPm.dispose();

  // Bridge edge cases: non-numeric seconds, thermal-state-change, bare string payloads, unknown idle state
  const rt = createFakeDesktopRuntime({
    powerMonitor: {
      getSystemIdleTime: () => ({ seconds: "bad" }),
      getSystemIdleState: () => ({ state: "weird" }),
      getBatteryState: () => ({ state: "ac" }),
      getThermalState: () => ({ state: "nominal" }),
    },
  });
  const restoreRt = rt.install();
  const restorePm = setPowerMonitorBackend(null);
  try {
    assertEquals(await getSystemIdleTime(), -1);
    assertEquals(await getSystemIdleState(10), "unknown");
    const bridgeEvents: string[] = [];
    const stops = [
      onResume(() => bridgeEvents.push("resume")),
      onLockScreen(() => bridgeEvents.push("lock")),
      onUnlockScreen(() => bridgeEvents.push("unlock")),
      onBatteryStateChange((s) => bridgeEvents.push(`b:${s}`)),
      onThermalStateChange((s) => bridgeEvents.push(`t:${s}`)),
    ];
    await until(() => rt.openStreams() === 1);
    rt.emit("powerMonitor", "resume", null);
    rt.emit("powerMonitor", "lock-screen", null);
    rt.emit("powerMonitor", "unlock-screen", null);
    rt.emit("powerMonitor", "battery-state-change", "battery");
    rt.emit("powerMonitor", "thermal-state-change", { state: "serious" });
    rt.emit("powerMonitor", "thermal-state-change", "critical");
    await until(() => bridgeEvents.length === 6);
    assertEquals(bridgeEvents, [
      "resume",
      "lock",
      "unlock",
      "b:battery",
      "t:serious",
      "t:critical",
    ]);
    for (const s of stops) s();
    await until(() => rt.openStreams() === 0);
  } finally {
    restorePm();
    resetDesktopBridgeForTesting();
    restoreRt();
  }
});

Deno.test("createOsPowerMonitorBackend: deterministic darwin, linux, windows, unknown probes and polling", async () => {
  const enc = new TextEncoder();
  type ProbeResult = { success: boolean; stdout: string } | "throw";
  let probeHandler: (cmd: string, args: string[]) => ProbeResult = () => ({
    success: false,
    stdout: "",
  });

  class FakeCommand {
    #cmd: string;
    #args: string[];
    constructor(cmd: string, opts?: { args?: string[] }) {
      this.#cmd = cmd;
      this.#args = opts?.args ?? [];
    }
    output(): Promise<{ success: boolean; stdout: Uint8Array }> {
      const res = probeHandler(this.#cmd, this.#args);
      if (res === "throw") return Promise.reject(new Error("spawn-failed"));
      return Promise.resolve({ success: res.success, stdout: enc.encode(res.stdout) });
    }
  }

  let files: Record<string, string> = {};
  let dirs: Record<string, Array<{ name: string; isDirectory: boolean; isFile: boolean }>> = {};
  let throwReadDir = false;

  const fakeReadTextFile = (path: string): Promise<string> => {
    if (path in files) return Promise.resolve(files[path]);
    return Promise.reject(new Deno.errors.NotFound(path));
  };
  const fakeReadDir = async function* (path: string) {
    if (throwReadDir) throw new Error("no-sysfs");
    for (const entry of dirs[path] ?? []) yield entry;
  };

  await withDenoProps(
    { Command: FakeCommand, readTextFile: fakeReadTextFile, readDir: fakeReadDir },
    async () => {
      // 1. macOS (darwin) probes: success + failure + throw
      probeHandler = (cmd, args) => {
        if (cmd === "ioreg") return { success: true, stdout: '"HIDIdleTime" = 15000000000' };
        if (cmd === "pmset" && args[1] === "batt") {
          return { success: true, stdout: "Now drawing from 'Battery Power'\n 50%; discharging;" };
        }
        if (cmd === "pmset" && args[1] === "therm") {
          return { success: true, stdout: "CPU_Speed_Limit = 75" };
        }
        return { success: true, stdout: "lowpowermode 0" };
      };
      const mac = createOsPowerMonitorBackend({ os: "darwin", pollIntervalMs: 0 });
      assertEquals(await mac.getSystemIdleTime(), 15);
      assertEquals(await mac.isScreenLocked!(), false);
      assertEquals(await mac.getBatteryState(), "battery");
      assertEquals(await mac.getThermalState(), "fair");
      mac.subscribe!(() => {})(); // pollMs <= 0 no-op

      probeHandler = () => "throw";
      assertEquals(await mac.getSystemIdleTime(), -1);
      assertEquals(await mac.getBatteryState(), "ac");
      assertEquals(await mac.getThermalState(), "nominal");

      // 2. Linux probes: xssstate, loginctl fallback, screen lock, sysfs battery & thermal
      probeHandler = (cmd, args) => {
        if (cmd === "xssstate") return { success: true, stdout: "24000\n" };
        if (cmd === "loginctl" && args.includes("LockedHint")) {
          return { success: true, stdout: "LockedHint=yes\n" };
        }
        return { success: true, stdout: "IdleHint=no\n" };
      };
      dirs = {
        "/sys/class/power_supply": [{ name: "BAT0", isDirectory: true, isFile: false }],
        "/sys/class/thermal": [
          { name: "cooling_device0", isDirectory: true, isFile: false },
          { name: "thermal_zone0", isDirectory: true, isFile: false },
          { name: "thermal_zone1", isDirectory: true, isFile: false },
        ],
      };
      files = {
        "/sys/class/power_supply/BAT0/type": "Battery\n",
        "/sys/class/power_supply/BAT0/status": "Discharging\n",
        "/sys/class/power_supply/BAT0/capacity": "40\n",
        "/sys/class/thermal/thermal_zone0/temp": "82000\n",
      };
      const linux = createOsPowerMonitorBackend({ os: "linux", pollIntervalMs: 0 });
      assertEquals(await linux.getSystemIdleTime(), 24);
      assertEquals(await linux.isScreenLocked!(), true);
      assertEquals(await linux.getBatteryState(), "battery");
      assertEquals(await linux.getThermalState(), "serious");

      // Fallback from xssstate failure -> loginctl, plus loginctl failure & sysfs readDir errors
      probeHandler = (cmd) =>
        cmd === "xssstate"
          ? { success: false, stdout: "" }
          : { success: true, stdout: "IdleHint=no\n" };
      assertEquals(await linux.getSystemIdleTime(), 0);
      probeHandler = () => ({ success: false, stdout: "" });
      assertEquals(await linux.getSystemIdleTime(), -1);
      assertEquals(await linux.isScreenLocked!(), false);
      throwReadDir = true;
      assertEquals(await linux.getBatteryState(), "ac");
      assertEquals(await linux.getThermalState(), "nominal");
      throwReadDir = false;

      // 3. Windows probes: powershell idle, battery, thermal + failure
      probeHandler = (_cmd, args) => {
        const script = args[2] ?? "";
        if (script.includes("GetLastInputInfo")) return { success: true, stdout: "9500\r\n" };
        if (script.includes("PowerStatus")) {
          return { success: true, stdout: "PowerLineStatus=Offline\r\nBatteryLifePercent=55\r\n" };
        }
        return { success: true, stdout: "3582\r\n" };
      };
      const win = createOsPowerMonitorBackend({ os: "windows", pollIntervalMs: 0 });
      assertEquals(await win.getSystemIdleTime(), 9);
      assertEquals(await win.getBatteryState(), "battery");
      assertEquals(await win.getThermalState(), "serious");

      probeHandler = () => ({ success: false, stdout: "" });
      assertEquals(await win.getSystemIdleTime(), -1);
      assertEquals(await win.getBatteryState(), "ac");
      assertEquals(await win.getThermalState(), "nominal");

      // 4. Unknown OS
      const unknown = createOsPowerMonitorBackend({ os: "freebsd", pollIntervalMs: 0 });
      assertEquals(await unknown.getSystemIdleTime(), -1);
      assertEquals(await unknown.getBatteryState(), "ac");
      assertEquals(await unknown.getThermalState(), "nominal");

      // 5. Polling subscribe() emits transitions when battery & thermal change
      let tickStep = 0;
      probeHandler = (cmd, args) => {
        if (cmd === "pmset" && args[1] === "batt") {
          return {
            success: true,
            stdout: tickStep === 0
              ? "Now drawing from 'AC Power'"
              : "Now drawing from 'Battery Power'\n 50%; discharging;",
          };
        }
        if (cmd === "pmset" && args[1] === "therm") {
          const out = tickStep === 0 ? "CPU_Speed_Limit = 100" : "CPU_Speed_Limit = 50";
          tickStep++;
          return { success: true, stdout: out };
        }
        return { success: true, stdout: "" };
      };
      const polling = createOsPowerMonitorBackend({ os: "darwin", pollIntervalMs: 10 });
      const transitions: string[] = [];
      const stopPoll = polling.subscribe!((ev, ...args) => {
        transitions.push(`${ev}:${String(args[0])}`);
      });
      try {
        await until(() => transitions.length >= 2, 1000);
        assertEquals(transitions, ["battery-state-change:battery", "thermal-state-change:serious"]);
      } finally {
        stopPoll();
      }
    },
  );

  // Missing Deno.Command / readDir / readTextFile + resolveDefaultBackend native vs NOOP_BACKEND
  await withDenoProps(
    { Command: undefined, readDir: undefined, readTextFile: undefined },
    async () => {
      const l = createOsPowerMonitorBackend({ os: "linux", pollIntervalMs: 0 });
      assertEquals(await l.getSystemIdleTime(), -1);
      assertEquals(await l.getBatteryState(), "ac");
      assertEquals(await l.getThermalState(), "nominal");
    },
  );

  await withDenoProps(
    { desktop: { powerMonitor: { getSystemIdleTime: () => 77 } } },
    async () => {
      const pm = createPowerMonitor();
      assertEquals(await pm.getSystemIdleTime(), 77);
      pm.dispose();
    },
  );

  await withDenoProps({ build: undefined, desktop: undefined }, async () => {
    const pm = createPowerMonitor();
    assertEquals(await pm.getSystemIdleTime(), 0);
    assertEquals(await pm.getBatteryState(), "ac");
    assertEquals(await pm.getThermalState(), "nominal");
    pm.dispose();
  });
});
