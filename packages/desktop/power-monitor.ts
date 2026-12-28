/**
 * Desktop `powerMonitor` primitive (`src/desktop/power-monitor.ts`): Electron-parity power,
 * battery, thermal, sleep/resume, and screen-lock monitoring for Deno Desktop apps.
 *
 * Backend resolution order:
 * 1. An injected {@linkcode PowerMonitorBackend} (via {@linkcode setPowerMonitorBackend} or
 *    {@linkcode createPowerMonitor}) for deterministic tests or custom adapters.
 * 2. Native `Deno.desktop.powerMonitor` hooks when running inside a Deno Desktop host runtime that
 *    provides them.
 * 3. The desktop page bridge (`desktopRpc("powerMonitor", …)` / `subscribeDesktopEvent`) when
 *    running in a desktop webview page.
 * 4. OS-level probe adapters in the Deno host runtime:
 *    - macOS: `ioreg -c IOHIDSystem` (idle time), `pmset -g batt` / `pmset -g` (battery / low-power),
 *      `pmset -g therm` (thermal state).
 *    - Linux: `/sys/class/power_supply` (AC / battery / low-power), `/sys/class/thermal` (thermal),
 *      `loginctl` / `xssstate` (idle time & screen lock).
 *    - Windows: Win32 / PowerShell probes (`GetLastInputInfo`, `Win32_Battery` / `SystemInformation`,
 *      `MSAcpi_ThermalZoneTemperature`).
 * 5. A safe no-op fallback off desktop (browsers, SSR).
 *
 * Client-safe: accesses `Deno` only through a dynamic `globalThis` lookup, so importing this
 * module in browser bundles never throws or references bare `Deno.*` globals.
 *
 * @module
 */

import { desktopRpc, hasDesktopBridge, subscribeDesktopEvent } from "./bridge-client.ts";

/** Current system power / battery state. */
export type PowerBatteryState = "ac" | "battery" | "low-power";

/** Current thermal pressure state (mirrors macOS `NSProcessInfoThermalState` / Electron). */
export type PowerThermalState = "nominal" | "fair" | "serious" | "critical";

/** System user-idle classification ({@linkcode getSystemIdleState}). */
export type SystemIdleState = "active" | "idle" | "locked" | "unknown";

/** Event names emitted by {@linkcode PowerMonitorBackend}. */
export type PowerMonitorEventName =
  | "suspend"
  | "resume"
  | "lock-screen"
  | "unlock-screen"
  | "battery-state-change"
  | "thermal-state-change";

/** Payload types for each {@linkcode PowerMonitorEventName}. */
export interface PowerMonitorEventMap {
  /** The system is entering sleep / suspend. */
  readonly suspend: void;
  /** The system resumed from sleep / suspend. */
  readonly resume: void;
  /** The user's screen was locked. */
  readonly "lock-screen": void;
  /** The user's screen was unlocked. */
  readonly "unlock-screen": void;
  /** Power source or low-power mode changed. */
  readonly "battery-state-change": PowerBatteryState;
  /** Thermal pressure state changed. */
  readonly "thermal-state-change": PowerThermalState;
}

/** Emitter callback handed to {@linkcode PowerMonitorBackend.subscribe}. */
export type PowerMonitorEmit = <K extends PowerMonitorEventName>(
  event: K,
  ...args: PowerMonitorEventMap[K] extends void ? [] : [data: PowerMonitorEventMap[K]]
) => void;

/**
 * Pluggable backend driving a {@linkcode PowerMonitor} instance. Inject one in tests via
 * {@linkcode setPowerMonitorBackend} or {@linkcode createPowerMonitor} to deterministically drive
 * every power event and state query without OS side effects.
 */
export interface PowerMonitorBackend {
  /** Query seconds since the last user input (`>= 0`). */
  getSystemIdleTime(): Promise<number> | number;
  /** Optional direct idle-state query overriding the default `isScreenLocked` + idle-time logic. */
  getSystemIdleState?(idleThresholdSeconds: number): Promise<SystemIdleState> | SystemIdleState;
  /** Optional direct screen-lock probe. */
  isScreenLocked?(): Promise<boolean> | boolean;
  /** Query the current power / battery state. */
  getBatteryState(): Promise<PowerBatteryState> | PowerBatteryState;
  /** Query the current thermal state. */
  getThermalState(): Promise<PowerThermalState> | PowerThermalState;
  /**
   * Begin emitting power events into `emit`. Called lazily on the first subscriber; the returned
   * teardown function runs when the last subscriber unsubscribes or `dispose()` is called.
   */
  subscribe?(emit: PowerMonitorEmit): () => void;
}

/** Electron-parity desktop power monitor surface. */
export interface PowerMonitor {
  /** Subscribe to system suspend / sleep events. Returns an unsubscribe function. */
  onSuspend(handler: () => void): () => void;
  /** Subscribe to system resume / wake events. Returns an unsubscribe function. */
  onResume(handler: () => void): () => void;
  /** Subscribe to screen-lock events. Returns an unsubscribe function. */
  onLockScreen(handler: () => void): () => void;
  /** Subscribe to screen-unlock events. Returns an unsubscribe function. */
  onUnlockScreen(handler: () => void): () => void;
  /** Subscribe to AC / battery / low-power transitions. Returns an unsubscribe function. */
  onBatteryStateChange(handler: (state: PowerBatteryState) => void): () => void;
  /** Subscribe to thermal state transitions. Returns an unsubscribe function. */
  onThermalStateChange(handler: (state: PowerThermalState) => void): () => void;
  /** Seconds elapsed since the last keyboard or pointer input. */
  getSystemIdleTime(): Promise<number>;
  /**
   * Classify user activity against `idleThresholdSeconds`: `"locked"` when the screen is locked,
   * `"idle"` when idle time is at least `idleThresholdSeconds`, `"active"` when below, or
   * `"unknown"` when idle time cannot be determined.
   */
  getSystemIdleState(idleThresholdSeconds: number): Promise<SystemIdleState>;
  /** Current AC / battery / low-power state. */
  getBatteryState(): Promise<PowerBatteryState>;
  /** Current thermal pressure state. */
  getThermalState(): Promise<PowerThermalState>;
  /** Detach all listeners and release any backend subscription. */
  dispose(): void;
}

// --- Pure OS output parsers --------------------------------------------------

/**
 * Parse `ioreg -c IOHIDSystem` stdout on macOS into whole idle seconds (`HIDIdleTime` is reported
 * in nanoseconds). Returns `-1` when `HIDIdleTime` cannot be found.
 *
 * @param ioregOutput Stdout from `ioreg -c IOHIDSystem`.
 * @returns Idle time in whole seconds, or `-1` if absent.
 */
export function parseMacOsIdleTime(ioregOutput: string): number {
  // Matches `"HIDIdleTime" = 42350000000` (avoiding matching the enclosing dictionary).
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(ioregOutput);
  if (!match) return -1;
  const ns = Number(match[1]);
  if (!Number.isFinite(ns) || ns < 0) return -1;
  return Math.floor(ns / 1_000_000_000);
}

/**
 * Parse macOS `pmset -g batt` (and optional `pmset -g`) output into a {@linkcode PowerBatteryState}.
 *
 * @param pmsetBattOutput Stdout from `pmset -g batt`.
 * @param pmsetSettingsOutput Optional stdout from `pmset -g` (for `lowpowermode 1`).
 * @returns `"ac"`, `"battery"`, or `"low-power"`.
 */
export function parseMacOsBatteryState(
  pmsetBattOutput: string,
  pmsetSettingsOutput?: string,
): PowerBatteryState {
  const lowPowerFlag = pmsetSettingsOutput !== undefined &&
    /\blowpowermode\s+1\b/i.test(pmsetSettingsOutput);
  const onBattery = /Now drawing from\s+['"]?Battery Power['"]?/i.test(pmsetBattOutput) ||
    (/\bdischarging\b/i.test(pmsetBattOutput) &&
      !/Now drawing from\s+['"]?AC Power['"]?/i.test(pmsetBattOutput));
  if (!onBattery) {
    return lowPowerFlag ? "low-power" : "ac";
  }
  if (lowPowerFlag) return "low-power";
  const pctMatch = /(\d{1,3})%/.exec(pmsetBattOutput);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct) && pct <= 20) return "low-power";
  }
  return "battery";
}

function macOsThermalFromSpeedLimit(output: string): PowerThermalState | undefined {
  const speedMatch = /CPU_Speed_Limit\s*=\s*(\d+)/i.exec(output);
  if (!speedMatch) return undefined;
  const limit = Number(speedMatch[1]);
  if (!Number.isFinite(limit)) return undefined;
  if (limit >= 100) return "nominal";
  if (limit >= 70) return "fair";
  if (limit >= 40) return "serious";
  return "critical";
}

function macOsThermalFromLevel(output: string): PowerThermalState | undefined {
  const levelMatch = /Thermal_Level\s*=\s*(\d+)/i.exec(output);
  if (!levelMatch) return undefined;
  const level = Number(levelMatch[1]);
  if (level <= 0) return "nominal";
  if (level === 1) return "fair";
  if (level === 2) return "serious";
  return "critical";
}

/**
 * Parse macOS `pmset -g therm` output into a {@linkcode PowerThermalState}.
 *
 * @param pmsetThermOutput Stdout from `pmset -g therm`.
 * @returns `"nominal"`, `"fair"`, `"serious"`, or `"critical"`.
 */
export function parseMacOsThermalState(pmsetThermOutput: string): PowerThermalState {
  if (/No thermal warning level has been recorded/i.test(pmsetThermOutput)) return "nominal";
  const bySpeed = macOsThermalFromSpeedLimit(pmsetThermOutput);
  if (bySpeed !== undefined) return bySpeed;
  const byLevel = macOsThermalFromLevel(pmsetThermOutput);
  if (byLevel !== undefined) return byLevel;
  if (/critical|trap|shutdown/i.test(pmsetThermOutput)) return "critical";
  if (/serious|heavy/i.test(pmsetThermOutput)) return "serious";
  if (/fair|moderate|warning/i.test(pmsetThermOutput)) return "fair";
  return "nominal";
}

/** One device directory read from Linux `/sys/class/power_supply/*`. */
export interface LinuxPowerSupplyEntry {
  /** Content of `type` (`"Mains"`, `"Battery"`, `"USB"`, …). */
  readonly type?: string;
  /** Content of `online` (`"1"` or `"0"`). */
  readonly online?: string;
  /** Content of `status` (`"Charging"`, `"Discharging"`, `"Full"`, `"Not charging"`). */
  readonly status?: string;
  /** Content of `capacity` (percentage `"0"`–`"100"`). */
  readonly capacity?: string;
}

interface LinuxPowerAccumulator {
  mainsOnline: boolean;
  discharging: boolean;
  minBatteryCapacity: number;
}

function accumulateLinuxPowerEntry(
  acc: LinuxPowerAccumulator,
  entry: LinuxPowerSupplyEntry,
): void {
  const type = entry.type?.trim().toLowerCase() ?? "";
  if (type === "mains" || type === "usb") {
    if ((entry.online?.trim() ?? "") === "1") acc.mainsOnline = true;
    return;
  }
  if (type !== "battery") return;
  const status = entry.status?.trim().toLowerCase() ?? "";
  if (status === "charging" || status === "full") {
    acc.mainsOnline = true;
    return;
  }
  if (status !== "discharging") return;
  acc.discharging = true;
  const cap = Number(entry.capacity?.trim() ?? "");
  if (Number.isFinite(cap)) acc.minBatteryCapacity = Math.min(acc.minBatteryCapacity, cap);
}

/**
 * Derive {@linkcode PowerBatteryState} from Linux `/sys/class/power_supply/*` entries.
 *
 * @param entries Power supply sysfs entries.
 * @returns `"ac"`, `"battery"`, or `"low-power"`.
 */
export function parseLinuxPowerSupply(
  entries: readonly LinuxPowerSupplyEntry[],
): PowerBatteryState {
  const acc: LinuxPowerAccumulator = {
    mainsOnline: false,
    discharging: false,
    minBatteryCapacity: Infinity,
  };
  for (const entry of entries) accumulateLinuxPowerEntry(acc, entry);
  if (acc.mainsOnline && !acc.discharging) return "ac";
  if (acc.discharging) return acc.minBatteryCapacity <= 15 ? "low-power" : "battery";
  return "ac";
}

/**
 * Derive {@linkcode PowerThermalState} from Linux `/sys/class/thermal/thermal_zone*\/temp` readings
 * (millidegrees Celsius).
 *
 * @param temperaturesMillicelsius Temperature values in millidegrees Celsius (e.g. `52000` = 52°C).
 * @returns `"nominal"`, `"fair"`, `"serious"`, or `"critical"`.
 */
export function parseLinuxThermalZones(
  temperaturesMillicelsius: readonly number[],
): PowerThermalState {
  let maxMilliC = -Infinity;
  for (const temp of temperaturesMillicelsius) {
    if (Number.isFinite(temp) && temp > maxMilliC) maxMilliC = temp;
  }
  if (maxMilliC === -Infinity) return "nominal";
  if (maxMilliC >= 95_000) return "critical";
  if (maxMilliC >= 80_000) return "serious";
  if (maxMilliC >= 65_000) return "fair";
  return "nominal";
}

/**
 * Parse Linux idle-time output from `xssstate -i` (milliseconds) or `loginctl show-session`
 * (`IdleHint` / `IdleSinceHintUSec`). Returns `-1` when unavailable.
 *
 * @param output Command stdout.
 * @param nowMicros Current epoch timestamp in microseconds (default `Date.now() * 1000`).
 * @returns Idle time in whole seconds, or `-1`.
 */
export function parseLinuxIdleTime(
  output: string,
  nowMicros: number = Date.now() * 1000,
): number {
  const trimmed = output.trim();
  if (/^\d+$/.test(trimmed)) {
    // `xssstate -i` prints idle milliseconds as a bare integer.
    return Math.floor(Number(trimmed) / 1000);
  }
  const idleHint = /^IdleHint=(yes|no)$/m.exec(trimmed);
  if (idleHint && idleHint[1] === "no") return 0;
  const since = /^IdleSinceHintUSec=(\d+)$/m.exec(trimmed);
  if (since) {
    const micros = Number(since[1]);
    if (Number.isFinite(micros) && micros > 0) {
      return Math.max(0, Math.floor((nowMicros - micros) / 1_000_000));
    }
    return 0;
  }
  return -1;
}

/**
 * Parse `loginctl show-session` output for `LockedHint=yes`.
 *
 * @param loginctlOutput Stdout from `loginctl show-session`.
 * @returns `true` if the session reports itself locked.
 */
export function parseLinuxSessionLocked(loginctlOutput: string): boolean {
  return /^LockedHint=yes$/mi.test(loginctlOutput);
}

function isWindowsBatteryBelowThreshold(output: string): boolean {
  const pct = /BatteryLifePercent\s*=\s*(\d+(?:\.\d+)?)/i.exec(output);
  if (!pct) return false;
  const value = Number(pct[1]);
  const normalized = value <= 1 ? value * 100 : value;
  return Number.isFinite(normalized) && normalized <= 15;
}

/**
 * Parse Windows PowerShell / WMI battery status output into {@linkcode PowerBatteryState}.
 * Accepts key=value lines (`PowerLineStatus=Online|Offline`, `BatteryLifePercent=0..100`,
 * `EnergySaverStatus=On|Off`, or `BatteryStatus=1|2`).
 *
 * @param output PowerShell probe stdout.
 * @returns `"ac"`, `"battery"`, or `"low-power"`.
 */
export function parseWindowsBatteryState(output: string): PowerBatteryState {
  const saver = /EnergySaverStatus\s*=\s*(On|1|true)/i.test(output);
  if (/PowerLineStatus\s*=\s*Online/i.test(output)) {
    return saver ? "low-power" : "ac";
  }
  const onBattery = /PowerLineStatus\s*=\s*Offline/i.test(output) ||
    /BatteryStatus\s*=\s*1\b/i.test(output);
  if (!onBattery) return saver ? "low-power" : "ac";
  return saver || isWindowsBatteryBelowThreshold(output) ? "low-power" : "battery";
}

/**
 * Parse Windows idle-time output (milliseconds or whole seconds from `GetLastInputInfo`).
 *
 * @param output PowerShell probe stdout (idle milliseconds).
 * @returns Idle time in whole seconds, or `-1`.
 */
export function parseWindowsIdleTime(output: string): number {
  const trimmed = output.trim();
  if (!/^\d+$/.test(trimmed)) return -1;
  return Math.floor(Number(trimmed) / 1000);
}

/**
 * Parse Windows `MSAcpi_ThermalZoneTemperature` readings (tenths of Kelvin) into
 * {@linkcode PowerThermalState}.
 *
 * @param decikelvinValues Readings in tenths of Kelvin (e.g. `3232` = 50.05°C).
 * @returns `"nominal"`, `"fair"`, `"serious"`, or `"critical"`.
 */
export function parseWindowsThermalState(
  decikelvinValues: readonly number[],
): PowerThermalState {
  const milliC = decikelvinValues
    .filter((v) => Number.isFinite(v) && v > 0)
    .map((v) => Math.round((v / 10 - 273.15) * 1000));
  return parseLinuxThermalZones(milliC);
}

// --- Dynamic runtime / OS probe helpers (browser-safe) -----------------------

/** Shape of native `Deno.desktop.powerMonitor` hooks when provided by the host runtime. */
export interface NativePowerMonitorApi {
  /** Query idle seconds. */
  getSystemIdleTime?(): Promise<number> | number;
  /** Query idle state for a threshold. */
  getSystemIdleState?(threshold: number): Promise<SystemIdleState> | SystemIdleState;
  /** Query current battery state. */
  getBatteryState?(): Promise<PowerBatteryState> | PowerBatteryState;
  /** Query current thermal state. */
  getThermalState?(): Promise<PowerThermalState> | PowerThermalState;
  /** Query whether the screen is locked. */
  isScreenLocked?(): Promise<boolean> | boolean;
  /** Subscribe to suspend. */
  onSuspend?(cb: () => void): (() => void) | void;
  /** Subscribe to resume. */
  onResume?(cb: () => void): (() => void) | void;
  /** Subscribe to lock-screen. */
  onLockScreen?(cb: () => void): (() => void) | void;
  /** Subscribe to unlock-screen. */
  onUnlockScreen?(cb: () => void): (() => void) | void;
  /** Subscribe to battery state changes. */
  onBatteryStateChange?(cb: (state: PowerBatteryState) => void): (() => void) | void;
  /** Subscribe to thermal state changes. */
  onThermalStateChange?(cb: (state: PowerThermalState) => void): (() => void) | void;
  /** EventTarget-style fallback listener registration. */
  addEventListener?(type: string, listener: (ev: unknown) => void): void;
  /** EventTarget-style fallback listener removal. */
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
}

interface DynamicDeno {
  readonly build?: { readonly os?: string };
  readonly desktop?: { readonly powerMonitor?: NativePowerMonitorApi };
  readonly Command?: new (
    cmd: string,
    opts?: { args?: string[]; stdin?: string; stdout?: string; stderr?: string },
  ) => { output(): Promise<{ success: boolean; stdout: Uint8Array }> };
  readTextFile?(path: string): Promise<string>;
  readDir?(path: string): AsyncIterable<{ name: string; isDirectory: boolean; isFile: boolean }>;
  unrefTimer?(id: ReturnType<typeof setInterval>): void;
}

function getDeno(): DynamicDeno | undefined {
  return (globalThis as { Deno?: DynamicDeno }).Deno;
}

const textDecoder = new TextDecoder();

/** Run an OS probe command best-effort; returns `null` when unavailable or denied. */
async function runProbe(cmd: string, args: string[]): Promise<string | null> {
  const deno = getDeno();
  if (typeof deno?.Command !== "function") return null;
  try {
    const out = await new deno.Command(cmd, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!out.success) return null;
    return textDecoder.decode(out.stdout);
  } catch {
    return null;
  }
}

/** Read a small sysfs text file best-effort; returns `undefined` on any error. */
async function readTextOptional(path: string): Promise<string | undefined> {
  const deno = getDeno();
  if (typeof deno?.readTextFile !== "function") return undefined;
  try {
    return await deno.readTextFile(path);
  } catch {
    return undefined;
  }
}

/**
 * Create a {@linkcode PowerMonitorBackend} delegating to `Deno.desktop.powerMonitor` when present.
 *
 * @param native Optional native hook object (defaults to `Deno.desktop?.powerMonitor`).
 * @returns The backend, or `null` when native hooks are not available.
 */
export function createNativePowerMonitorBackend(
  native: NativePowerMonitorApi | undefined = getDeno()?.desktop?.powerMonitor,
): PowerMonitorBackend | null {
  if (!native || typeof native !== "object") return null;
  return {
    async getSystemIdleTime(): Promise<number> {
      if (typeof native.getSystemIdleTime !== "function") return -1;
      return await native.getSystemIdleTime();
    },
    ...(typeof native.getSystemIdleState === "function"
      ? {
        getSystemIdleState: (threshold: number) => native.getSystemIdleState!(threshold),
      }
      : {}),
    ...(typeof native.isScreenLocked === "function"
      ? { isScreenLocked: () => native.isScreenLocked!() }
      : {}),
    async getBatteryState(): Promise<PowerBatteryState> {
      if (typeof native.getBatteryState !== "function") return "ac";
      return normalizeBatteryState(await native.getBatteryState());
    },
    async getThermalState(): Promise<PowerThermalState> {
      if (typeof native.getThermalState !== "function") return "nominal";
      return normalizeThermalState(await native.getThermalState());
    },
    subscribe(emit: PowerMonitorEmit): () => void {
      const cleanups: Array<() => void> = [];
      const addHook = (
        method:
          | "onSuspend"
          | "onResume"
          | "onLockScreen"
          | "onUnlockScreen"
          | "onBatteryStateChange"
          | "onThermalStateChange",
        event: PowerMonitorEventName,
      ) => {
        const fn = native[method];
        if (typeof fn === "function") {
          const stop = (fn as (cb: (data?: unknown) => void) => (() => void) | void).call(
            native,
            (data?: unknown) => {
              if (event === "battery-state-change") {
                emit("battery-state-change", normalizeBatteryState(data));
              } else if (event === "thermal-state-change") {
                emit("thermal-state-change", normalizeThermalState(data));
              } else {
                emit(event);
              }
            },
          );
          if (typeof stop === "function") cleanups.push(stop);
          return true;
        }
        return false;
      };

      const hooks: ReadonlyArray<
        readonly [
          | "onSuspend"
          | "onResume"
          | "onLockScreen"
          | "onUnlockScreen"
          | "onBatteryStateChange"
          | "onThermalStateChange",
          PowerMonitorEventName,
        ]
      > = [
        ["onSuspend", "suspend"],
        ["onResume", "resume"],
        ["onLockScreen", "lock-screen"],
        ["onUnlockScreen", "unlock-screen"],
        ["onBatteryStateChange", "battery-state-change"],
        ["onThermalStateChange", "thermal-state-change"],
      ];

      for (const [method, event] of hooks) {
        if (!addHook(method, event) && typeof native.addEventListener === "function") {
          const listener = (ev: unknown) => {
            const detail = (ev as { detail?: unknown })?.detail;
            if (event === "battery-state-change") {
              emit("battery-state-change", normalizeBatteryState(detail));
            } else if (event === "thermal-state-change") {
              emit("thermal-state-change", normalizeThermalState(detail));
            } else {
              emit(event);
            }
          };
          native.addEventListener(event, listener);
          cleanups.push(() => native.removeEventListener?.(event, listener));
        }
      }

      return () => {
        for (const stop of cleanups.splice(0)) stop();
      };
    },
  };
}

/** Create a page-side backend over the desktop capability bridge (`cap = "powerMonitor"`). */
function createBridgePowerMonitorBackend(): PowerMonitorBackend {
  return {
    async getSystemIdleTime(): Promise<number> {
      const out = await desktopRpc<{ seconds?: unknown }>("powerMonitor", "getSystemIdleTime", {});
      return typeof out?.seconds === "number" ? out.seconds : -1;
    },
    async getSystemIdleState(idleThresholdSeconds: number): Promise<SystemIdleState> {
      const out = await desktopRpc<{ state?: unknown }>("powerMonitor", "getSystemIdleState", {
        idleThresholdSeconds,
      });
      return normalizeIdleState(out?.state);
    },
    async getBatteryState(): Promise<PowerBatteryState> {
      const out = await desktopRpc<{ state?: unknown }>("powerMonitor", "getBatteryState", {});
      return normalizeBatteryState(out?.state);
    },
    async getThermalState(): Promise<PowerThermalState> {
      const out = await desktopRpc<{ state?: unknown }>("powerMonitor", "getThermalState", {});
      return normalizeThermalState(out?.state);
    },
    subscribe(emit: PowerMonitorEmit): () => void {
      const stops = [
        subscribeDesktopEvent("powerMonitor", "suspend", () => emit("suspend")),
        subscribeDesktopEvent("powerMonitor", "resume", () => emit("resume")),
        subscribeDesktopEvent("powerMonitor", "lock-screen", () => emit("lock-screen")),
        subscribeDesktopEvent("powerMonitor", "unlock-screen", () => emit("unlock-screen")),
        subscribeDesktopEvent("powerMonitor", "battery-state-change", (data) => {
          const state = typeof data === "object" && data !== null && "state" in data
            ? (data as { state?: unknown }).state
            : data;
          emit("battery-state-change", normalizeBatteryState(state));
        }),
        subscribeDesktopEvent("powerMonitor", "thermal-state-change", (data) => {
          const state = typeof data === "object" && data !== null && "state" in data
            ? (data as { state?: unknown }).state
            : data;
          emit("thermal-state-change", normalizeThermalState(state));
        }),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
  };
}

/** Options for {@linkcode createOsPowerMonitorBackend}. */
export interface OsPowerMonitorOptions {
  /** Override detected OS (`"darwin" | "linux" | "windows"`). */
  readonly os?: string;
  /** Polling interval in ms for battery/thermal state transitions (default `15_000`; `0` disables). */
  readonly pollIntervalMs?: number;
}

/**
 * Create an OS-level probe/fallback {@linkcode PowerMonitorBackend} for macOS, Linux, and Windows.
 *
 * @param options Optional OS override and polling interval.
 * @returns The OS-probe backend.
 */
export function createOsPowerMonitorBackend(
  options: OsPowerMonitorOptions = {},
): PowerMonitorBackend {
  const os = options.os ?? getDeno()?.build?.os ?? "unknown";
  const pollMs = options.pollIntervalMs ?? 15_000;

  const getSystemIdleTime = async (): Promise<number> => {
    if (os === "darwin") {
      const out = await runProbe("ioreg", ["-c", "IOHIDSystem"]);
      return out !== null ? parseMacOsIdleTime(out) : -1;
    }
    if (os === "linux") {
      const xss = await runProbe("xssstate", ["-i"]);
      if (xss !== null) {
        const parsed = parseLinuxIdleTime(xss);
        if (parsed >= 0) return parsed;
      }
      const login = await runProbe("loginctl", ["show-session", "self"]);
      return login !== null ? parseLinuxIdleTime(login) : -1;
    }
    if (os === "windows") {
      const script = [
        "$code = 'using System; using System.Runtime.InteropServices; " +
        "public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } " +
        'public class Idle { [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); ' +
        "public static uint Ms() { var l = new LASTINPUTINFO(); l.cbSize = (uint)Marshal.SizeOf(l); " +
        "return GetLastInputInfo(ref l) ? ((uint)Environment.TickCount - l.dwTime) : 0; } }';",
        "Add-Type $code; [Idle]::Ms()",
      ].join(" ");
      const out = await runProbe("powershell", ["-NoProfile", "-Command", script]);
      return out !== null ? parseWindowsIdleTime(out) : -1;
    }
    return -1;
  };

  const isScreenLocked = async (): Promise<boolean> => {
    if (os === "linux") {
      const out = await runProbe("loginctl", ["show-session", "self", "-p", "LockedHint"]);
      return out !== null ? parseLinuxSessionLocked(out) : false;
    }
    return false;
  };

  const getBatteryState = async (): Promise<PowerBatteryState> => {
    if (os === "darwin") {
      const [batt, settings] = await Promise.all([
        runProbe("pmset", ["-g", "batt"]),
        runProbe("pmset", ["-g"]),
      ]);
      return batt !== null ? parseMacOsBatteryState(batt, settings ?? undefined) : "ac";
    }
    if (os === "linux") {
      const deno = getDeno();
      if (typeof deno?.readDir !== "function") return "ac";
      const entries: LinuxPowerSupplyEntry[] = [];
      try {
        for await (const item of deno.readDir("/sys/class/power_supply")) {
          const base = `/sys/class/power_supply/${item.name}`;
          const [type, online, status, capacity] = await Promise.all([
            readTextOptional(`${base}/type`),
            readTextOptional(`${base}/online`),
            readTextOptional(`${base}/status`),
            readTextOptional(`${base}/capacity`),
          ]);
          entries.push({ type, online, status, capacity });
        }
      } catch {
        return "ac";
      }
      return parseLinuxPowerSupply(entries);
    }
    if (os === "windows") {
      const script =
        "Add-Type -AssemblyName System.Windows.Forms; $p = [System.Windows.Forms.SystemInformation]::PowerStatus; " +
        'Write-Output ("PowerLineStatus=" + $p.PowerLineStatus); ' +
        'Write-Output ("BatteryLifePercent=" + [math]::Round($p.BatteryLifePercent * 100))';
      const out = await runProbe("powershell", ["-NoProfile", "-Command", script]);
      return out !== null ? parseWindowsBatteryState(out) : "ac";
    }
    return "ac";
  };

  const readLinuxThermalState = async (): Promise<PowerThermalState> => {
    const deno = getDeno();
    if (typeof deno?.readDir !== "function") return "nominal";
    const temps: number[] = [];
    try {
      for await (const item of deno.readDir("/sys/class/thermal")) {
        if (!item.name.startsWith("thermal_zone")) continue;
        const raw = await readTextOptional(`/sys/class/thermal/${item.name}/temp`);
        const val = raw !== undefined ? Number(raw.trim()) : NaN;
        if (Number.isFinite(val)) temps.push(val);
      }
    } catch {
      return "nominal";
    }
    return parseLinuxThermalZones(temps);
  };

  const readWindowsThermalState = async (): Promise<PowerThermalState> => {
    const script =
      "(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue).CurrentTemperature";
    const out = await runProbe("powershell", ["-NoProfile", "-Command", script]);
    if (out === null) return "nominal";
    const values = out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return parseWindowsThermalState(values);
  };

  const getThermalState = async (): Promise<PowerThermalState> => {
    if (os === "darwin") {
      const out = await runProbe("pmset", ["-g", "therm"]);
      return out !== null ? parseMacOsThermalState(out) : "nominal";
    }
    if (os === "linux") return await readLinuxThermalState();
    if (os === "windows") return await readWindowsThermalState();
    return "nominal";
  };

  return {
    getSystemIdleTime,
    isScreenLocked,
    getBatteryState,
    getThermalState,
    subscribe(emit: PowerMonitorEmit): () => void {
      if (pollMs <= 0) return () => {};
      let lastBattery: PowerBatteryState | undefined;
      let lastThermal: PowerThermalState | undefined;
      let stopped = false;
      let polling = false;
      let pending = false;

      const tick = async () => {
        if (stopped) return;
        if (polling) {
          pending = true;
          return;
        }
        polling = true;
        try {
          do {
            pending = false;
            const [battery, thermal] = await Promise.all([getBatteryState(), getThermalState()]);
            if (stopped) return;
            if (lastBattery !== undefined && battery !== lastBattery) {
              emit("battery-state-change", battery);
            }
            lastBattery = battery;
            if (lastThermal !== undefined && thermal !== lastThermal) {
              emit("thermal-state-change", thermal);
            }
            lastThermal = thermal;
          } while (pending && !stopped);
        } finally {
          polling = false;
        }
      };

      const id = setInterval(() => void tick(), pollMs);
      getDeno()?.unrefTimer?.(id);
      return () => {
        stopped = true;
        clearInterval(id);
      };
    },
  };
}

/** No-op fallback backend off desktop / in plain web browsers. */
const NOOP_BACKEND: PowerMonitorBackend = {
  getSystemIdleTime: () => 0,
  getBatteryState: () => "ac",
  getThermalState: () => "nominal",
};

function normalizeBatteryState(value: unknown): PowerBatteryState {
  return value === "battery" || value === "low-power" ? value : "ac";
}

function normalizeThermalState(value: unknown): PowerThermalState {
  return value === "fair" || value === "serious" || value === "critical" ? value : "nominal";
}

function normalizeIdleState(value: unknown): SystemIdleState {
  return value === "active" || value === "idle" || value === "locked" ? value : "unknown";
}

/** Resolve the default backend for the current execution environment. */
function resolveDefaultBackend(): PowerMonitorBackend {
  const native = createNativePowerMonitorBackend();
  if (native) return native;
  if (hasDesktopBridge()) return createBridgePowerMonitorBackend();
  if (getDeno()?.build?.os) return createOsPowerMonitorBackend();
  return NOOP_BACKEND;
}

// --- Core PowerMonitor factory -----------------------------------------------

/**
 * Create an isolated {@linkcode PowerMonitor} bound to `backend` (or the default environment
 * backend when omitted).
 *
 * @param backend Optional custom or mock {@linkcode PowerMonitorBackend}.
 * @returns A {@linkcode PowerMonitor} instance.
 */
export function createPowerMonitor(backend?: PowerMonitorBackend): PowerMonitor {
  const activeBackend = backend;
  let screenLocked = false;
  let unsubBackend: (() => void) | undefined;

  const suspendListeners = new Set<() => void>();
  const resumeListeners = new Set<() => void>();
  const lockListeners = new Set<() => void>();
  const unlockListeners = new Set<() => void>();
  const batteryListeners = new Set<(state: PowerBatteryState) => void>();
  const thermalListeners = new Set<(state: PowerThermalState) => void>();

  const getBackend = (): PowerMonitorBackend => activeBackend ?? resolveDefaultBackend();

  const totalListeners = () =>
    suspendListeners.size +
    resumeListeners.size +
    lockListeners.size +
    unlockListeners.size +
    batteryListeners.size +
    thermalListeners.size;

  const emit: PowerMonitorEmit = (event, ...args) => {
    switch (event) {
      case "suspend":
        for (const fn of [...suspendListeners]) safeCall(fn);
        return;
      case "resume":
        for (const fn of [...resumeListeners]) safeCall(fn);
        return;
      case "lock-screen":
        screenLocked = true;
        for (const fn of [...lockListeners]) safeCall(fn);
        return;
      case "unlock-screen":
        screenLocked = false;
        for (const fn of [...unlockListeners]) safeCall(fn);
        return;
      case "battery-state-change": {
        const state = normalizeBatteryState(args[0]);
        for (const fn of [...batteryListeners]) safeCall(() => fn(state));
        return;
      }
      case "thermal-state-change": {
        const state = normalizeThermalState(args[0]);
        for (const fn of [...thermalListeners]) safeCall(() => fn(state));
        return;
      }
    }
  };

  const ensureSubscribed = () => {
    if (unsubBackend !== undefined) return;
    const b = getBackend();
    unsubBackend = b.subscribe?.(emit) ?? (() => {});
  };

  const maybeUnsubscribe = () => {
    if (totalListeners() === 0 && unsubBackend !== undefined) {
      const stop = unsubBackend;
      unsubBackend = undefined;
      screenLocked = false;
      stop();
    }
  };

  const add = <F>(set: Set<F>, handler: F): () => void => {
    set.add(handler);
    ensureSubscribed();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set.delete(handler);
      maybeUnsubscribe();
    };
  };

  const getSystemIdleTime = async (): Promise<number> => {
    const t = await getBackend().getSystemIdleTime();
    return typeof t === "number" && Number.isFinite(t) ? t : -1;
  };

  const getSystemIdleState = async (idleThresholdSeconds: number): Promise<SystemIdleState> => {
    if (
      typeof idleThresholdSeconds !== "number" ||
      !Number.isFinite(idleThresholdSeconds) ||
      idleThresholdSeconds < 0
    ) {
      throw new RangeError("idleThresholdSeconds must be a non-negative finite number");
    }
    const b = getBackend();
    if (typeof b.getSystemIdleState === "function") {
      return normalizeIdleState(await b.getSystemIdleState(idleThresholdSeconds));
    }
    const locked = typeof b.isScreenLocked === "function"
      ? Boolean(await b.isScreenLocked())
      : screenLocked;
    if (locked) return "locked";
    const idleTime = await getSystemIdleTime();
    if (!Number.isFinite(idleTime) || idleTime < 0) return "unknown";
    return idleTime >= idleThresholdSeconds ? "idle" : "active";
  };

  const getBatteryState = async (): Promise<PowerBatteryState> =>
    normalizeBatteryState(await getBackend().getBatteryState());

  const getThermalState = async (): Promise<PowerThermalState> =>
    normalizeThermalState(await getBackend().getThermalState());

  const dispose = () => {
    suspendListeners.clear();
    resumeListeners.clear();
    lockListeners.clear();
    unlockListeners.clear();
    batteryListeners.clear();
    thermalListeners.clear();
    screenLocked = false;
    if (unsubBackend !== undefined) {
      const stop = unsubBackend;
      unsubBackend = undefined;
      stop();
    }
  };

  return {
    onSuspend: (handler) => add(suspendListeners, handler),
    onResume: (handler) => add(resumeListeners, handler),
    onLockScreen: (handler) => add(lockListeners, handler),
    onUnlockScreen: (handler) => add(unlockListeners, handler),
    onBatteryStateChange: (handler) => add(batteryListeners, handler),
    onThermalStateChange: (handler) => add(thermalListeners, handler),
    getSystemIdleTime,
    getSystemIdleState,
    getBatteryState,
    getThermalState,
    dispose,
  };
}

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    // One throwing listener must never break other powerMonitor subscribers.
  }
}

// --- Deterministic mock backend for tests ------------------------------------

/** Initial state for {@linkcode createMockPowerMonitorBackend}. */
export interface MockPowerMonitorInitialState {
  /** Initial system idle time in seconds (default `0`). */
  readonly idleTime?: number;
  /** Initial screen-locked flag (default `false`). */
  readonly locked?: boolean;
  /** Initial battery state (default `"ac"`). */
  readonly batteryState?: PowerBatteryState;
  /** Initial thermal state (default `"nominal"`). */
  readonly thermalState?: PowerThermalState;
}

/** Deterministic {@linkcode PowerMonitorBackend} controller for tests. */
export interface MockPowerMonitorBackend extends PowerMonitorBackend {
  /** Update the reported system idle time (seconds). */
  setIdleTime(seconds: number): void;
  /** Update the screen-locked state without emitting an event. */
  setScreenLocked(locked: boolean): void;
  /** Update battery state and emit `"battery-state-change"` if it changed. */
  setBatteryState(state: PowerBatteryState): void;
  /** Update thermal state and emit `"thermal-state-change"` if it changed. */
  setThermalState(state: PowerThermalState): void;
  /** Emit a `"suspend"` event. */
  emitSuspend(): void;
  /** Emit a `"resume"` event. */
  emitResume(): void;
  /** Set screen locked to `true` and emit `"lock-screen"`. */
  emitLockScreen(): void;
  /** Set screen locked to `false` and emit `"unlock-screen"`. */
  emitUnlockScreen(): void;
  /** Emit `"battery-state-change"` unconditionally and update stored state. */
  emitBatteryStateChange(state: PowerBatteryState): void;
  /** Emit `"thermal-state-change"` unconditionally and update stored state. */
  emitThermalStateChange(state: PowerThermalState): void;
  /** Number of currently active `subscribe()` attachments. */
  readonly subscriberCount: number;
}

/**
 * Create an injectable mock {@linkcode PowerMonitorBackend} for deterministic testing of all
 * `powerMonitor` events and state transitions without OS side effects.
 *
 * @param initial Optional initial idle/lock/battery/thermal state.
 * @returns The mock backend controller.
 */
export function createMockPowerMonitorBackend(
  initial: MockPowerMonitorInitialState = {},
): MockPowerMonitorBackend {
  let idleTime = initial.idleTime ?? 0;
  let locked = initial.locked ?? false;
  let batteryState: PowerBatteryState = initial.batteryState ?? "ac";
  let thermalState: PowerThermalState = initial.thermalState ?? "nominal";
  const emitters = new Set<PowerMonitorEmit>();

  const broadcast: PowerMonitorEmit = (event, ...args) => {
    for (const emit of [...emitters]) {
      (emit as (e: PowerMonitorEventName, ...a: unknown[]) => void)(event, ...args);
    }
  };

  return {
    get subscriberCount() {
      return emitters.size;
    },
    getSystemIdleTime: () => idleTime,
    isScreenLocked: () => locked,
    getBatteryState: () => batteryState,
    getThermalState: () => thermalState,
    subscribe(emit: PowerMonitorEmit): () => void {
      emitters.add(emit);
      return () => {
        emitters.delete(emit);
      };
    },
    setIdleTime(seconds: number) {
      idleTime = seconds;
    },
    setScreenLocked(next: boolean) {
      locked = next;
    },
    setBatteryState(state: PowerBatteryState) {
      if (state === batteryState) return;
      batteryState = state;
      broadcast("battery-state-change", state);
    },
    setThermalState(state: PowerThermalState) {
      if (state === thermalState) return;
      thermalState = state;
      broadcast("thermal-state-change", state);
    },
    emitSuspend() {
      broadcast("suspend");
    },
    emitResume() {
      broadcast("resume");
    },
    emitLockScreen() {
      locked = true;
      broadcast("lock-screen");
    },
    emitUnlockScreen() {
      locked = false;
      broadcast("unlock-screen");
    },
    emitBatteryStateChange(state: PowerBatteryState) {
      batteryState = state;
      broadcast("battery-state-change", state);
    },
    emitThermalStateChange(state: PowerThermalState) {
      thermalState = state;
      broadcast("thermal-state-change", state);
    },
  };
}

// --- Singleton `powerMonitor` & top-level helpers ----------------------------

let injectedBackend: PowerMonitorBackend | null = null;
let singleton: PowerMonitor = createPowerMonitor();

/**
 * Override the backend used by the default {@linkcode powerMonitor} singleton (primarily for tests
 * or custom runtime integrations). Disposes any prior singleton subscriptions and returns a
 * function that restores the previous backend.
 *
 * @param backend The backend to install, or `null` to restore default environment detection.
 * @returns A restore function.
 */
export function setPowerMonitorBackend(backend: PowerMonitorBackend | null): () => void {
  const prev = injectedBackend;
  singleton.dispose();
  injectedBackend = backend;
  singleton = createPowerMonitor(backend ?? undefined);
  return () => {
    singleton.dispose();
    injectedBackend = prev;
    singleton = createPowerMonitor(prev ?? undefined);
  };
}

/** Subscribe to system suspend / sleep events. Returns an unsubscribe function. */
export function onSuspend(handler: () => void): () => void {
  return singleton.onSuspend(handler);
}

/** Subscribe to system resume / wake events. Returns an unsubscribe function. */
export function onResume(handler: () => void): () => void {
  return singleton.onResume(handler);
}

/** Subscribe to screen-lock events. Returns an unsubscribe function. */
export function onLockScreen(handler: () => void): () => void {
  return singleton.onLockScreen(handler);
}

/** Subscribe to screen-unlock events. Returns an unsubscribe function. */
export function onUnlockScreen(handler: () => void): () => void {
  return singleton.onUnlockScreen(handler);
}

/** Subscribe to AC / battery / low-power transitions. Returns an unsubscribe function. */
export function onBatteryStateChange(
  handler: (state: PowerBatteryState) => void,
): () => void {
  return singleton.onBatteryStateChange(handler);
}

/** Subscribe to thermal state transitions. Returns an unsubscribe function. */
export function onThermalStateChange(
  handler: (state: PowerThermalState) => void,
): () => void {
  return singleton.onThermalStateChange(handler);
}

/** Seconds elapsed since the last user input. */
export function getSystemIdleTime(): Promise<number> {
  return singleton.getSystemIdleTime();
}

/**
 * Classify system user activity against `idleThresholdSeconds`: `"active"`, `"idle"`, `"locked"`,
 * or `"unknown"`.
 *
 * @param idleThresholdSeconds Threshold in seconds above which the system counts as `"idle"`.
 * @returns The idle state.
 */
export function getSystemIdleState(idleThresholdSeconds: number): Promise<SystemIdleState> {
  return singleton.getSystemIdleState(idleThresholdSeconds);
}

/** Current system power / battery state (`"ac"`, `"battery"`, or `"low-power"`). */
export function getBatteryState(): Promise<PowerBatteryState> {
  return singleton.getBatteryState();
}

/** Current system thermal state (`"nominal"`, `"fair"`, `"serious"`, or `"critical"`). */
export function getThermalState(): Promise<PowerThermalState> {
  return singleton.getThermalState();
}

/** Electron-parity `powerMonitor` namespace object delegating to the active backend. */
export const powerMonitor: Omit<PowerMonitor, "dispose"> = {
  onSuspend,
  onResume,
  onLockScreen,
  onUnlockScreen,
  onBatteryStateChange,
  onThermalStateChange,
  getSystemIdleTime,
  getSystemIdleState,
  getBatteryState,
  getThermalState,
};
