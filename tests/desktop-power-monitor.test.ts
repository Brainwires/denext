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
