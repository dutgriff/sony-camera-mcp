// Camera-level operations on top of the bridge: decoding Sony's raw property values into
// readable form, encoding requests back, and explaining why a setting can't be changed.
import { BridgeClient, BridgeError } from "./bridge.js";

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

type SetResult = {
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

/**
 * A warning when a manually chosen shutter speed is likely to show flicker (slow rolling dark
 * bands) under mains-powered lights. An exposure that lasts a whole number of light pulses
 * (1/120 s at 60 Hz, 1/100 s at 50 Hz) averages the flicker out.
 */
export function flickerHint(shutterRaw: number | undefined, mode: number | undefined): string | undefined {
  const letter = exposureLetter(mode);
  if (shutterRaw === undefined || (letter !== "M" && letter !== "S")) return undefined;
  const num = shutterRaw >>> 16;
  const den = shutterRaw & 0xffff;
  if (!num || !den) return undefined;
  const t = num / den;
  if (t >= 1 / 10) return undefined; // long enough that flicker averages out
  const whole = (x: number) => Math.abs(x - Math.round(x)) < 0.02 && Math.round(x) >= 1;
  if (whole(t * 120) || whole(t * 100)) return undefined;
  return (
    `${formatShutter(shutterRaw)} may show slow rolling dark bands under mains lighting (flicker). ` +
    "Flicker-safe speeds: 1/60, 1/30 or 1/120 with 60 Hz power (e.g. the US); 1/50, 1/25 or 1/100 with 50 Hz power."
  );
}

/** Exposure letter (P/A/S/M/Auto) for a raw ExposureProgramMode value. */
function exposureLetter(mode: number | undefined): "P" | "A" | "S" | "M" | "AUTO" | "OTHER" {
  if (mode === undefined) return "OTHER";
  const name = EXPOSURE_MODES[mode] ?? "";
  if (name.includes("Auto")) return "AUTO";
  const m = name.match(/\b([PASM])\b/);
  return m ? (m[1] as "P" | "A" | "S" | "M") : "OTHER";
}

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

function shutterSeconds(v: number): number {
  const den = v & 0xffff;
  return den ? (v >>> 16) / den : NaN;
}

export function formatEv(v: number): string {
  const ev = v / 1000;
  return `${ev > 0 ? "+" : ""}${ev.toFixed(1)} EV`;
}

export function formatWhiteBalance(v: number): string {
  const key = WHITE_BALANCE_NAMES[v];
  return key ? key.replace(/_/g, " ") : `unknown (0x${v.toString(16)})`;
}

function formatPictureProfile(v: number): string {
  if (v === 0) return "Off";
  if (v >= 1 && v <= 11) return `PP${v}`;
  if (v >= 0x41) return `LUT ${v - 0x40}`;
  return `0x${v.toString(16)}`;
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

// ---------------------------------------------------------------------------
// Camera

const STATUS_PROPERTIES = [
  "ExposureProgramMode",
  "RecordingState",
  "BatteryRemain",
  "MediaSLOT1_RemainingTime",
  "MediaSLOT2_RemainingTime",
  "WhiteBalance",
  "Colortemp",
  "AWBL",
  "IsoSensitivity",
  "FNumber",
  "ShutterSpeed",
  "ExposureBiasCompensation",
  "PictureProfile",
  "LiveViewStatus",
] as const;

export type SettingKey =
  | "white_balance"
  | "color_temperature"
  | "awb_lock"
  | "iso"
  | "aperture"
  | "shutter_speed"
  | "exposure_compensation";

const SETTING_PROPERTY: Record<SettingKey, string> = {
  white_balance: "WhiteBalance",
  color_temperature: "Colortemp",
  awb_lock: "AWBL",
  iso: "IsoSensitivity",
  aperture: "FNumber",
  shutter_speed: "ShutterSpeed",
  exposure_compensation: "ExposureBiasCompensation",
};

export class Camera {
  constructor(private readonly bridge: BridgeClient) {}

  async ensureConnected(): Promise<{ model: string; id: string }> {
    const status = await this.bridge.call<{ connected: boolean; model: string; id: string }>("status");
    if (status.connected) return status;
    return this.bridge.call("connect", {}, 30000);
  }

  async getProperties(names: readonly string[]): Promise<Record<string, Property>> {
    await this.ensureConnected();
    const r = await this.bridge.call<{ properties: Property[] }>("get", { names });
    return Object.fromEntries(r.properties.map((p) => [p.name, p]));
  }

  async getProperty(name: string): Promise<Property> {
    return (await this.getProperties([name]))[name];
  }

  private async exposureMode(): Promise<number | undefined> {
    const p = await this.getProperty("ExposureProgramMode");
    return typeof p.current === "number" ? p.current : undefined;
  }

  /** Why a property can't be set right now, in terms the user can act on. */
  async notSettableReason(propertyName: string): Promise<string> {
    const mode = await this.exposureMode();
    const modeName = mode !== undefined ? (EXPOSURE_MODES[mode] ?? `mode 0x${mode.toString(16)}`) : "unknown mode";
    const letter = exposureLetter(mode);
    const dial = `The mode dial is at ${modeName}.`;
    switch (propertyName) {
      case "FNumber":
        return `${dial} Aperture can only be set in A or M. Turn the mode dial to A or M.`;
      case "ShutterSpeed":
        return `${dial} Shutter speed can only be set in S or M. Turn the mode dial to S or M.`;
      case "IsoSensitivity":
      case "ExposureBiasCompensation":
      case "WhiteBalance":
      case "Colortemp":
      case "AWBL":
        if (letter === "AUTO")
          return `${dial} In Intelligent Auto the camera controls this itself. Turn the mode dial to P, A, S or M.`;
        if (propertyName === "Colortemp") return `Color temperature only applies when white balance is set to color temperature.`;
        if (propertyName === "AWBL") return `Auto white balance lock only applies when white balance is Auto.`;
        return `${dial} The camera does not allow changing this right now (it may be locked by another setting or by recording).`;
      default:
        return `${dial} The camera does not allow changing this right now.`;
    }
  }

  async setProperty(name: string, value: number): Promise<SetResult> {
    await this.ensureConnected();
    try {
      const first = await this.bridge.call<SetResult>("set", { name, value });
      if (first.confirmed || first.after.kind !== "list") return first;
      return await this.correctByStepping(name, value, first);
    } catch (e) {
      if (e instanceof BridgeError && e.code === "NOT_SETTABLE") {
        throw new BridgeError("NOT_SETTABLE", `${e.message} ${await this.notSettableReason(name)}`, e.data);
      }
      throw e;
    }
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

  // ---- status -------------------------------------------------------------

  async status(): Promise<{ text: string; data: Record<string, unknown> }> {
    const info = await this.ensureConnected();
    const p = await this.getProperties(STATUS_PROPERTIES);
    const num = (n: string) => (typeof p[n]?.current === "number" ? (p[n].current as number) : undefined);
    const lines: string[] = [];
    const data: Record<string, unknown> = { model: info.model, id: info.id };

    const settable = async (name: string) => {
      const prop = p[name];
      if (!prop?.available) return " [not available]";
      if (prop.setEnabled) return " [settable]";
      return ` [not settable: ${await this.notSettableReason(name)}]`;
    };

    lines.push(`Camera: ${info.model} (${info.id}), connected over USB`);
    const mode = num("ExposureProgramMode");
    data.mode = mode !== undefined ? (EXPOSURE_MODES[mode] ?? `0x${mode.toString(16)}`) : undefined;
    lines.push(`Mode dial: ${data.mode ?? "unknown"}`);
    const rec = num("RecordingState");
    data.recording = rec !== undefined ? (RECORDING_STATES[rec] ?? rec) : undefined;
    lines.push(`Recording: ${data.recording ?? "unknown"}`);
    const battery = num("BatteryRemain");
    data.batteryPercent = battery !== undefined && battery >= 0 && battery <= 100 ? battery : undefined;
    lines.push(`Battery: ${data.batteryPercent !== undefined ? `${battery}%` : "unknown"}`);
    for (const slot of [1, 2]) {
      const t = num(`MediaSLOT${slot}_RemainingTime`);
      if (t !== undefined && p[`MediaSLOT${slot}_RemainingTime`].available && (slot === 1 || t > 0)) {
        data[`slot${slot}RemainingSeconds`] = t;
        lines.push(`Card slot ${slot}: ${formatDuration(t)} of video recording time left`);
      }
    }

    const wb = num("WhiteBalance");
    data.whiteBalance = wb !== undefined ? formatWhiteBalance(wb) : undefined;
    lines.push(`White balance: ${data.whiteBalance ?? "unknown"}${await settable("WhiteBalance")}`);
    const kelvin = num("Colortemp");
    if (wb === WHITE_BALANCE_PRESETS.color_temperature && kelvin) {
      data.colorTemperatureK = kelvin;
      lines.push(`Color temperature: ${kelvin} K${await settable("Colortemp")}`);
    }
    if (wb === WHITE_BALANCE_PRESETS.auto) {
      const awbl = num("AWBL");
      data.awbLock = awbl === 2 ? "locked" : awbl === 1 ? "unlocked" : "unknown";
      lines.push(`Auto white balance lock: ${data.awbLock}${await settable("AWBL")}`);
    }
    const iso = num("IsoSensitivity");
    data.iso = iso !== undefined ? formatIso(iso) : undefined;
    lines.push(`ISO: ${data.iso ?? "unknown"}${await settable("IsoSensitivity")}`);
    const f = num("FNumber");
    data.aperture = f !== undefined ? formatAperture(f) : undefined;
    lines.push(`Aperture: ${data.aperture ?? "unknown"}${await settable("FNumber")}`);
    const ss = num("ShutterSpeed");
    data.shutterSpeed = ss !== undefined ? formatShutter(ss) : undefined;
    lines.push(`Shutter speed: ${data.shutterSpeed ?? "unknown"}${await settable("ShutterSpeed")}`);
    const flicker = flickerHint(ss, num("ExposureProgramMode"));
    if (flicker) lines.push(`  Note: ${flicker}`);
    const ev = num("ExposureBiasCompensation");
    data.exposureCompensation = ev !== undefined ? formatEv(ev) : undefined;
    lines.push(`Exposure compensation: ${data.exposureCompensation ?? "unknown"}${await settable("ExposureBiasCompensation")}`);
    const pp = num("PictureProfile");
    if (pp !== undefined) {
      data.pictureProfile = formatPictureProfile(pp);
      lines.push(`Picture profile: ${data.pictureProfile}`);
    }
    const lv = num("LiveViewStatus");
    data.liveView = lv === 2 ? "available" : lv === 1 ? "not available right now" : "not supported";
    lines.push(`Live view: ${data.liveView}`);
    return { text: lines.join("\n"), data };
  }

  // ---- options ------------------------------------------------------------

  async options(setting: SettingKey): Promise<{ text: string; data: Record<string, unknown> }> {
    const propName = SETTING_PROPERTY[setting];
    const prop = await this.getProperty(propName);
    if (!prop.available) return { text: `${setting} is not available on this camera right now.`, data: { available: false } };
    const allowed = prop.setValues ?? prop.values ?? [];
    const fmt = (v: number): string => {
      switch (setting) {
        case "white_balance": return formatWhiteBalance(v);
        case "color_temperature": return `${v} K`;
        case "awb_lock": return v === 2 ? "locked" : v === 1 ? "unlocked" : String(v);
        case "iso": return formatIso(v);
        case "aperture": return formatAperture(v);
        case "shutter_speed": return formatShutter(v);
        case "exposure_compensation": return formatEv(v);
      }
    };
    const current =
      setting === "color_temperature" && !prop.getEnabled
        ? "not in use (white balance is not set to color temperature)"
        : typeof prop.current === "number"
          ? fmt(prop.current)
          : String(prop.current);
    let optionsText: string;
    let options: string[] | { min: number; max: number; step: number };
    if (prop.kind === "range" && allowed.length >= 2) {
      options = { min: allowed[0], max: allowed[1], step: allowed[2] ?? 1 };
      optionsText = `${fmt(allowed[0])} to ${fmt(allowed[1])}${allowed[2] ? ` in steps of ${allowed[2]}` : ""}`;
    } else {
      options = allowed.map(fmt);
      optionsText = options.length ? options.join(", ") : "(the camera did not list any values)";
    }
    const settableText = prop.setEnabled ? "It can be changed now." : `It cannot be changed now: ${await this.notSettableReason(propName)}`;
    return {
      text: `${setting}: currently ${current}. ${settableText}\nAllowed values: ${optionsText}`,
      data: { setting, current, settable: !!prop.setEnabled, options },
    };
  }

  // ---- setters ------------------------------------------------------------

  async setWhiteBalance(args: { preset?: string; kelvin?: number }): Promise<string> {
    const out: string[] = [];
    if (args.kelvin !== undefined) {
      const k = Math.round(args.kelvin / 100) * 100;
      const wb = await this.setProperty("WhiteBalance", WHITE_BALANCE_PRESETS.color_temperature);
      out.push(describeSet("White balance", wb, formatWhiteBalance));
      const ct = await this.setProperty("Colortemp", k);
      out.push(describeSet("Color temperature", ct, (v) => `${v} K`));
      if (k !== args.kelvin) out.push(`(Rounded ${args.kelvin} K to ${k} K: the camera uses 100 K steps.)`);
    } else if (args.preset) {
      const code = WHITE_BALANCE_PRESETS[args.preset];
      if (code === undefined) throw new BridgeError("INVALID_VALUE", `Unknown white balance preset "${args.preset}".`);
      const r = await this.setProperty("WhiteBalance", code);
      out.push(describeSet("White balance", r, formatWhiteBalance));
    } else {
      throw new BridgeError("BAD_REQUEST", "Give either a preset or a kelvin value.");
    }
    return out.join("\n");
  }

  async setAwbLock(locked: boolean): Promise<string> {
    const wb = await this.getProperty("WhiteBalance");
    if (wb.current !== WHITE_BALANCE_PRESETS.auto) {
      throw new BridgeError(
        "NOT_APPLICABLE",
        `Auto white balance lock only works when white balance is Auto; it is currently ${formatWhiteBalance(wb.current as number)}, which is already fixed.`,
      );
    }
    const r = await this.setProperty("AWBL", locked ? 2 : 1);
    return describeSet("Auto white balance lock", r, (v) => (v === 2 ? "locked" : v === 1 ? "unlocked" : String(v)));
  }

  async setExposure(args: {
    iso?: string | number;
    aperture?: number;
    shutter_speed?: string;
    exposure_compensation?: number;
  }): Promise<string> {
    const out: string[] = [];
    const tryStep = async (label: string, fn: () => Promise<string>) => {
      try {
        out.push(await fn());
      } catch (e) {
        out.push(`${label}: NOT CHANGED. ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    if (args.iso !== undefined) {
      await tryStep("ISO", async () => {
        const prop = await this.getProperty("IsoSensitivity");
        const target = pickIso(args.iso!, prop.setValues ?? prop.values ?? []);
        return describeSet("ISO", await this.setProperty("IsoSensitivity", target), formatIso);
      });
    }
    if (args.aperture !== undefined) {
      await tryStep("Aperture", async () => {
        const prop = await this.getProperty("FNumber");
        const allowed = prop.setValues ?? prop.values ?? [];
        const wanted = Math.round(args.aperture! * 100);
        const target = allowed.length ? nearest(allowed.filter((v) => v < 0xfffd), wanted) : wanted;
        return describeSet("Aperture", await this.setProperty("FNumber", target), formatAperture);
      });
    }
    if (args.shutter_speed !== undefined) {
      await tryStep("Shutter speed", async () => {
        const prop = await this.getProperty("ShutterSpeed");
        const allowed = prop.setValues ?? prop.values ?? [];
        const target = pickShutter(args.shutter_speed!, allowed);
        return describeSet("Shutter speed", await this.setProperty("ShutterSpeed", target), formatShutter);
      });
    }
    if (args.exposure_compensation !== undefined) {
      await tryStep("Exposure compensation", async () => {
        const prop = await this.getProperty("ExposureBiasCompensation");
        const allowed = prop.setValues ?? prop.values ?? [];
        const wanted = Math.round(args.exposure_compensation! * 1000);
        const target = allowed.length ? nearest(allowed, wanted) : wanted;
        return describeSet("Exposure compensation", await this.setProperty("ExposureBiasCompensation", target), formatEv);
      });
    }
    if (!out.length) throw new BridgeError("BAD_REQUEST", "Nothing to change: pass iso, aperture, shutter_speed or exposure_compensation.");
    return out.join("\n");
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
      : `Sent the ${action} command, but the camera reports: ${state}. Check the camera (card inserted, not in a menu, movie mode).`;
  }
}

// ---------------------------------------------------------------------------
// Helpers

function describeSet(label: string, r: SetResult, fmt: (v: number) => string): string {
  const before = fmt(r.before.current as number);
  const after = fmt(r.after.current as number);
  if (!r.changed) return `${label}: already ${after} (no change needed).`;
  if (r.confirmed) return `${label}: ${before} → ${after} (confirmed by reading it back).`;
  return `${label}: changed from ${before}, but the camera is now at ${after}, not the requested value. That value is probably not available in the camera's current mode or frame rate (e.g. 1/48 is only offered for 24p); ${after} is the closest it would take.`;
}

function nearest(values: number[], wanted: number): number {
  return values.reduce((best, v) => (Math.abs(v - wanted) < Math.abs(best - wanted) ? v : best), values[0]);
}

function pickIso(input: string | number, allowed: number[]): number {
  if (typeof input === "string" && input.trim().toUpperCase() === "AUTO") return 0xffffff;
  const wanted = typeof input === "number" ? input : Number(String(input).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(wanted) || wanted <= 0) throw new BridgeError("INVALID_VALUE", `"${input}" is not an ISO value.`);
  // Prefer a normal (non-extended, no multi-frame NR) entry with that exact number.
  const exact = allowed.filter((v) => (v & 0xffffff) === wanted).sort((a, b) => a - b);
  if (exact.length) return exact[0];
  if (!allowed.length) return wanted;
  const normal = allowed.filter((v) => (v & 0xffffff) !== 0xffffff && v >>> 24 === 0);
  const best = nearest(normal, wanted);
  throw new BridgeError("INVALID_VALUE", `ISO ${wanted} is not available. The closest is ${formatIso(best)}.`);
}

function pickShutter(input: string, allowed: number[]): number {
  const s = input.trim().replace(/s$|sec$|"$/i, "");
  let seconds: number;
  if (s.includes("/")) {
    const [a, b] = s.split("/").map(Number);
    seconds = a / b;
  } else {
    seconds = Number(s);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) throw new BridgeError("INVALID_VALUE", `"${input}" is not a shutter speed (use e.g. "1/50").`);
  const candidates = allowed.filter((v) => v !== 0 && v >>> 0 !== 0xffffffff);
  if (!candidates.length) throw new BridgeError("INVALID_VALUE", "The camera did not list any shutter speeds it accepts right now.");
  const best = candidates.reduce((b, v) =>
    Math.abs(Math.log(shutterSeconds(v) / seconds)) < Math.abs(Math.log(shutterSeconds(b) / seconds)) ? v : b,
  );
  if (Math.abs(Math.log(shutterSeconds(best) / seconds)) > 0.05) {
    throw new BridgeError("INVALID_VALUE", `Shutter speed ${input} is not available. The closest is ${formatShutter(best)}.`);
  }
  return best;
}
