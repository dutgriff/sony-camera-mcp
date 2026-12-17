// Generic access to any camera property by its SDK name (e.g. IsoSensitivity, FocusMode).
// Values are shown as "label (raw)"; set accepts either. The camera's allowed list is the only check.
import { BridgeError } from "./bridge.js";
import type { Camera, Property, SetResult } from "./camera.js";
import { GROUPS } from "./catalog.js";
import { decodeValue, hasEnum } from "./report.js";
import { DISABLED_NOTE, DISABLED_PROPERTIES } from "./disabled.js";
import { enumFromDoc, getEnums, propertyDoc, propertyOutline } from "./sdkdocs.js";

const CATALOG_DECODERS: Record<string, string> = Object.fromEntries(
  GROUPS.flatMap((g) => g.entries.map((e) => [e.prop, e.decode])),
);

const SPECIAL: Record<string, string> = {
  IsoSensitivity: "iso",
  FNumber: "aperture",
  ShutterSpeed: "shutter",
  ExposureBiasCompensation: "ev",
  WhiteBalance: "wb",
  Colortemp: "kelvin",
  ExposureProgramMode: "mode",
};

/** How to label a property's values: catalog entry, a known format, or the SDK enum named Cr<Name>. */
function decoderFor(name: string): string | undefined {
  const d = SPECIAL[name] ?? CATALOG_DECODERS[name];
  if (d && d !== "number" && d !== "text") return d;
  if (hasEnum(`Cr${name}`)) return `enum:Cr${name}`;
  const fromDoc = enumFromDoc(propertyDoc(name));
  return fromDoc ? `enum:${fromDoc}` : undefined;
}

function show(name: string, v: number | string | undefined, p: Property): string {
  if (v === undefined) return "--";
  if (typeof v === "string") return JSON.stringify(v);
  const d = decoderFor(name);
  if (!d) return String(v);
  const label = decodeValue(d, v, p);
  return label === String(v) ? label : `${label} (${v})`;
}

function allowedOf(p: Property): number[] {
  return p.setValues?.length ? p.setValues : (p.values ?? []);
}

/** The SDK's CrPropertyEnableFlag for the property, by its SDK name (True, False, DisplayOnly, SetOnly, NotSupported). */
function enableFlag(p: Property): string {
  const f = p.enableFlag;
  if (f === undefined) return "";
  const label = getEnums().CrPropertyEnableFlag?.[String(f)] ?? String(f);
  return ` enableFlag=${label}`;
}

function describe(p: Property, full: boolean): string {
  if (!p.available) return `${p.name}: not available`;
  const value = p.getEnabled === false ? "not readable" : show(p.name, p.current, p);
  const outline = propertyOutline(p.name);
  let line = `${p.name}${outline ? ` (${outline})` : ""}: ${value} [${p.name in DISABLED_PROPERTIES ? "disabled for safety" : p.setEnabled ? "settable" : "not settable"}${enableFlag(p)}]`;
  if (p.kind === "range") {
    const [min, max, step] = p.values ?? [];
    if (min !== undefined) line += ` range ${show(p.name, min, p)} to ${show(p.name, max, p)} step ${step ?? 1}`;
  } else if (p.kind !== "string") {
    const allowed = allowedOf(p);
    if (allowed.length && (full || allowed.length <= 12)) line += ` values: ${allowed.map((v) => show(p.name, v, p)).join(", ")}`;
    else if (allowed.length) line += ` ${allowed.length} values (get_setting lists them)`;
  }
  return line;
}

export async function listSettings(camera: Camera, filter?: string): Promise<string> {
  const all = await camera.getAll();
  const f = filter?.toLowerCase();
  const props = all.filter((p) => !f || p.name.toLowerCase().includes(f)).sort((a, b) => a.name.localeCompare(b.name));
  const full = props.length <= 10;
  return `${props.length} of ${all.length} properties. Some camera actions and properties are disabled in this MCP for safety; see the server instructions or set_setting's description.\n` + props.map((p) => describe(p, full)).join("\n");
}

export async function getSetting(camera: Camera, name: string): Promise<string> {
  const p = await camera.getProperty(name);
  const doc = propertyDoc(name);
  return describe(p, true) + (doc ? `\nSDK reference: ${doc}` : "");
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9./-]/g, "");

function encode(name: string, p: Property, input: string | number): number {
  if (p.kind === "string") throw new BridgeError("BAD_REQUEST", `${name} is a text property; set_setting handles numeric values.`);
  const asNumber = typeof input === "number" ? input : /^-?(0x[0-9a-f]+|\d+)$/i.test(input.trim()) ? Number(input) : undefined;
  if (p.kind === "range") {
    const [min, max, step] = p.values ?? [];
    if (asNumber === undefined || !Number.isInteger(asNumber)) throw new BridgeError("INVALID_VALUE", `${name} takes an integer.`);
    if (min !== undefined && (asNumber < min || asNumber > max || (step && (asNumber - min) % step))) {
      throw new BridgeError("INVALID_VALUE", `${name}: ${input} is not in the camera's range ${min} to ${max} step ${step ?? 1}.`);
    }
    return asNumber;
  }
  const allowed = allowedOf(p);
  if (!allowed.length) throw new BridgeError("NOT_SETTABLE", `${name}: the camera lists no allowed values right now.`);
  if (asNumber !== undefined && allowed.includes(asNumber)) return asNumber;
  const d = decoderFor(name);
  const hit = d ? allowed.find((v) => norm(decodeValue(d, v, p)) === norm(String(input))) : undefined;
  if (hit !== undefined) return hit;
  throw new BridgeError(
    "INVALID_VALUE",
    `${name}: "${input}" is not in the camera's allowed values: ${allowed.map((v) => show(name, v, p)).join(", ")}.`,
  );
}

export async function setSetting(camera: Camera, name: string, input: string | number): Promise<string> {
  if (name in DISABLED_PROPERTIES) throw new BridgeError("DISABLED", `${name} (${DISABLED_PROPERTIES[name]}): ${DISABLED_NOTE}`);
  const p = await camera.getProperty(name);
  if (!p.available) throw new BridgeError("NOT_AVAILABLE", `${name}: not available.`);
  const r: SetResult = await camera.setProperty(name, encode(name, p, input));
  const before = show(name, r.before.current, r.before);
  const after = show(name, r.after.current, r.after);
  if (!r.changed) return `${name}: already ${after}.`;
  if (r.confirmed) return `${name}: ${before} → ${after} (read back).`;
  return `${name}: requested value not reached. Before: ${before}. Camera now reports: ${after}.`;
}
