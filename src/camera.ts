import { homedir } from "node:os";
import { describeUsbHolder } from "./usbholder.js";
import { join } from "node:path";
// Camera-level operations on top of the bridge: decoding Sony's raw property values into
// readable form, encoding requests back, and explaining why a setting can't be changed.
import { BridgeError, type BridgeClient } from "./bridge.js";

export type Property = {
  name: string;
  code: number;
  available: boolean;
  getEnabled?: boolean;
  setEnabled?: boolean;
  enableFlag?: number;
  kind?: "list" | "range" | "string";
  current?: number | string;
  values?: number[];
  setValues?: number[];
};

export type SetResult = {
  before: Property;
  after: Property;
  changed: boolean;
  confirmed: boolean;
  notified?: boolean;
  elapsedMs?: number;
};

// ---------------------------------------------------------------------------
// Value tables (from Sony's CrDeviceProperty.h)

export const EXPOSURE_MODES: Record<number, string> = {
  0x1: "M (manual)",
  0x2: "P (program)",
  0x3: "A (aperture priority)",
  0x4: "S (shutter priority)",
  0x8000: "Intelligent Auto",
  0x8001: "Superior Auto",
  0x8050: "Movie P",
  0x8051: "Movie A",
  0x8052: "Movie S",
  0x8053: "Movie M",
  0x8054: "Movie Intelligent Auto",
  0x8055: "Movie Flexible Exposure",
  0x8059: "S&Q P",
  0x805a: "S&Q A",
  0x805b: "S&Q S",
  0x805c: "S&Q M",
  0x805d: "S&Q Intelligent Auto",
  0x805e: "S&Q Flexible Exposure",
};


export const WHITE_BALANCE_PRESETS: Record<string, number> = {
  auto: 0x0000,
  underwater_auto: 0x0001,
  daylight: 0x0011,
  shade: 0x0012,
  cloudy: 0x0013,
  tungsten: 0x0014,
  fluorescent: 0x0020,
  fluorescent_warm_white: 0x0021,
  fluorescent_cool_white: 0x0022,
  fluorescent_day_white: 0x0023,
  fluorescent_daylight: 0x0024,
  flash: 0x0030,
  color_temperature: 0x0100,
  custom_1: 0x0101,
  custom_2: 0x0102,
  custom_3: 0x0103,
  custom: 0x0104,
};
const WHITE_BALANCE_NAMES = Object.fromEntries(Object.entries(WHITE_BALANCE_PRESETS).map(([k, v]) => [v, k]));

const RECORDING_STATES: Record<number, string> = {
  0: "not recording",
  1: "RECORDING",
  2: "recording failed",
  3: "interval recording, waiting",
};

// ---------------------------------------------------------------------------
// Formatting

export function formatIso(v: number): string {
  const value = v & 0xffffff;
  if (value === 0xffffff) return "AUTO";
  const mode = (v >>> 24) & 0xf;
  const ext = (v >>> 28) & 0xf;
  let s = `ISO ${value}`;
  if (ext) s += " (extended)";
  if (mode === 1) s += " Multi Frame NR";
  if (mode === 2) s += " Multi Frame NR High";
  return s;
}

export function formatAperture(v: number): string {
  if (v === 0xfffd) return "iris closed";
  if (v === 0xfffe || v === 0xffff) return "--";
  return `f/${(v / 100).toFixed(1).replace(/\.0$/, "")}`;
}

export function formatShutter(v: number): string {
  if (v === 0) return "Bulb";
  if (v >>> 0 === 0xffffffff) return "--";
  const num = v >>> 16;
  const den = v & 0xffff;
  if (den === 0) return "--";
  if (num === 1) return `1/${den}`;
  const seconds = num / den;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}"`;
}

export function formatEv(v: number): string {
  const ev = v / 1000;
  return `${ev > 0 ? "+" : ""}${ev.toFixed(1)} EV`;
}

export function formatWhiteBalance(v: number): string {
  const key = WHITE_BALANCE_NAMES[v];
  return key ? key.replace(/_/g, " ") : `unknown (0x${v.toString(16)})`;
}

// ---------------------------------------------------------------------------
// Camera

export class Camera {
  constructor(private readonly bridge: BridgeClient) {}

  /** SDK control mode for the connection: "remote" (CrSdkControlMode_Remote) or "remote_transfer" (CrSdkControlMode_RemoteTransfer). */
  mode: "remote" | "remote_transfer" = "remote";

  async ensureConnected(): Promise<{ model: string; id: string }> {
    const status = await this.bridge.call<{ connected: boolean; model: string; id: string }>("status");
    if (status.connected) return status;
    let r: { model: string; id: string };
    try {
      r = await this.bridge.call<{ model: string; id: string }>("connect", { mode: this.mode }, 30000);
    } catch (e) {
      if (e instanceof BridgeError && (e.code === "CONNECT_FAILED" || e.code === "NO_CAMERA")) {
        const holder = await describeUsbHolder();
        if (holder) throw new BridgeError(e.code, `${e.message} ${holder}`, e.data);
      }
      throw e;
    }
    // SDK-side post-view setup (SetSaveInfo to ~/Downloads, RAM transfer, and EnablePostView in remote_transfer mode).
    await this.bridge.call("post_view_setup", { dir: join(homedir(), "Downloads") });
    return r;
  }

  /** Reconnects with the given SDK control mode. */
  async setMode(mode: "remote" | "remote_transfer"): Promise<{ model: string; id: string }> {
    this.mode = mode;
    await this.bridge.call("disconnect");
    return this.ensureConnected();
  }

  async getProperties(names: readonly string[]): Promise<Record<string, Property>> {
    await this.ensureConnected();
    const r = await this.bridge.call<{ properties: Property[] }>("get", { names });
    return Object.fromEntries(r.properties.map((p) => [p.name, p]));
  }

  async getAll(): Promise<Property[]> {
    await this.ensureConnected();
    return (await this.bridge.call<{ properties: Property[] }>("get_all")).properties;
  }

  async getProperty(name: string): Promise<Property> {
    return (await this.getProperties([name]))[name];
  }

  async setProperty(name: string, value: number): Promise<SetResult> {
    await this.ensureConnected();
    const first = await this.bridge.call<SetResult>("set", { name, value });
    // ShutterSpeed only: the camera applies it as notches counted in its own list, so a direct set can overshoot.
    if (first.confirmed || name !== "ShutterSpeed" || first.after.kind !== "list") return first;
    return await this.correctByStepping(name, value, first);
  }

  /**
   * Some list settings (seen with shutter speed on the A7 IV in movie mode) are applied by the
   * camera as "move N notches", where N is counted in the list the camera reports. That list can
   * contain values the current mode skips (e.g. 1/48 and 1/96 outside 24p), so a direct set
   * overshoots. Moving one list position at a time always moves exactly one real notch, so we
   * walk the rest of the way, and stop if we pass the target (it isn't reachable in this mode).
   */
  private async correctByStepping(name: string, target: number, first: SetResult): Promise<SetResult> {
    const list = first.after.setValues ?? first.after.values ?? [];
    const targetIdx = list.indexOf(target);
    let last = first;
    let current = first.after.current as number;
    let prevDirection = 0;
    for (let step = 0; step < 60 && targetIdx >= 0; step++) {
      const idx = list.indexOf(current);
      if (idx < 0 || idx === targetIdx) break;
      const direction = Math.sign(targetIdx - idx);
      if (prevDirection && direction !== prevDirection) break; // passed the target: not reachable
      prevDirection = direction;
      const next = await this.bridge.call<SetResult>("set", { name, value: list[idx + direction] });
      const reached = next.after.current as number;
      last = next;
      if (reached === current) break; // camera didn't move; give up
      current = reached;
    }
    return { ...last, before: first.before, changed: true, confirmed: current === target };
  }

  // ---- live view and recording -------------------------------------------

  async liveViewFrame(): Promise<{ mimeType: string; data: string; bytes: number }> {
    await this.ensureConnected();
    return this.bridge.call("live_view", {}, 15000);
  }

  async movieRecord(action: "start" | "stop"): Promise<string> {
    await this.ensureConnected();
    const r = await this.bridge.call<{ changed: boolean; recordingState: number; notified?: boolean }>("movie_record", { action });
    const state = RECORDING_STATES[r.recordingState] ?? String(r.recordingState);
    if (!r.changed) return `No change: the camera is already ${state}.`;
    const ok = (action === "start") === (r.recordingState === 1);
    return ok
      ? `Recording ${action === "start" ? "started" : "stopped"}. Camera reports: ${state}.`
      : `Sent the ${action} command. Camera reports: ${state}.`;
  }
}

// ---------------------------------------------------------------------------
// Helpers

