// Full settings readout: reads the catalog's properties in one batch and decodes each value into
// plain words, grouped by area. Read-only.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GROUPS, type CatalogEntry } from "./catalog.js";
import {
  EXPOSURE_MODES,
  flickerHint,
  formatAperture,
  formatEv,
  formatIso,
  formatShutter,
  formatWhiteBalance,
  type Camera,
  type Property,
} from "./camera.js";

type EnumTable = Record<string, Record<string, string>>;

let enumsCache: EnumTable | undefined;
function enums(): EnumTable {
  if (enumsCache) return enumsCache;
  const path = process.env.SONY_ENUMS_PATH ?? fileURLToPath(new URL("../native/build/sdk-enums.json", import.meta.url));
  enumsCache = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as EnumTable) : {};
  return enumsCache;
}

// Labels from the SDK header are identifiers; make the common ones read naturally.
const LABEL_FIXES: Array<[RegExp, string]> = [
  [/^AF ([SCAD])$/, "AF-$1"],
  [/^Number(\d+)$/, "PP$1"],
  [/^LUT Number(\d+)$/, "PP LUT $1"],
  [/^(\d+) (\d+)p$/, "$1.$2p"],
  [/^NoError$/, "no error"],
  [/^(\d) (\d) ?PowerSupply$/, "$1/$2, on USB power"],
  [/^(\d) (\d)$/, "$1/$2"],
  [/^OK$/, "OK"],
];

function humanize(label: string): string {
  for (const [re, to] of LABEL_FIXES) if (re.test(label)) return label.replace(re, to);
  return label
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

const NOT_APPLICABLE = new Set([0xffffffff, 0xffff, -1]);

export function decodeValue(decode: string, v: number | string | undefined, p?: Property): string {
  if (v === undefined) return "--";
  if (typeof v === "string") return v || "--";
  if (decode.startsWith("enum:")) {
    // "enum:Name|unit": values the enum doesn't name are plain numbers in that unit.
    const [name, unit] = decode.slice(5).split("|");
    const table = enums()[name];
    const label = table?.[String(v)] ?? table?.[String(v >>> 0)];
    if (label) return humanize(label);
    if (unit !== undefined) return `${v}${unit}`;
    return NOT_APPLICABLE.has(v) || NOT_APPLICABLE.has(v >>> 0) ? "n/a" : `value ${v} (0x${(v >>> 0).toString(16)})`;
  }
  switch (decode) {
    case "mode":
      return EXPOSURE_MODES[v] ?? `0x${v.toString(16)}`;
    case "iso":
      return v === 0 ? "n/a" : formatIso(v);
    case "aperture":
      return formatAperture(v);
    case "shutter":
      return formatShutter(v);
    case "ev":
      return formatEv(v);
    case "wb":
      return formatWhiteBalance(v);
    case "kelvin":
      return `${v} K`;
    case "percent":
      return `${v}%`;
    case "seconds": {
      const h = Math.floor(v / 3600);
      const m = Math.floor((v % 3600) / 60);
      return h ? `${h} h ${m} min` : `${m} min`;
    }
    case "tuning": {
      // A range centred on "no shift"; each camera step is two raw units.
      const [min, max, step] = p?.values ?? [];
      if (min === undefined || max === undefined) return String(v);
      const steps = (v - (min + max) / 2) / (step || 1);
      return steps === 0 ? "0 (no shift)" : `${steps > 0 ? "+" : ""}${steps} steps`;
    }
    default:
      return String(v);
  }
}

function describeOptions(entry: CatalogEntry, p: Property): string {
  if (!p.setEnabled) return "";
  if (p.kind === "range") {
    const [min, max] = p.values ?? [];
    if (min === undefined || max === undefined) return " [settable]";
    if (entry.decode === "tuning") return ` [settable, ${decodeValue("tuning", min, p)} to ${decodeValue("tuning", max, p)}]`;
    return ` [settable, ${decodeValue(entry.decode, min, p)} to ${decodeValue(entry.decode, max, p)}]`;
  }
  const opts = p.setValues?.length ? p.setValues : (p.values ?? []);
  if (opts.length > 1 && opts.length <= 12) {
    return ` [settable: ${opts.map((o) => decodeValue(entry.decode, o, p)).join(", ")}]`;
  }
  return opts.length > 12 ? ` [settable, ${opts.length} options]` : " [settable]";
}

export async function settingsReport(camera: Camera, groupIds?: string[]): Promise<string> {
  const groups = groupIds?.length ? GROUPS.filter((g) => groupIds.includes(g.id)) : GROUPS;
  const names = groups.flatMap((g) => g.entries.map((e) => e.prop));
  const props = await camera.getProperties(names);
  const out: string[] = [
    "Values marked [settable] can be changed from the computer right now; the rest follow the camera's own controls or other settings.",
  ];
  const ss = props.ShutterSpeed?.current;
  const mode = props.ExposureProgramMode?.current;
  const flicker = flickerHint(typeof ss === "number" ? ss : undefined, typeof mode === "number" ? mode : undefined);
  if (flicker) out.push(`Warning: ${flicker}`);
  for (const g of groups) {
    const lines: string[] = [];
    const missing: string[] = [];
    for (const entry of g.entries) {
      const p = props[entry.prop];
      if (!p?.available || p.getEnabled === false) {
        missing.push(entry.label);
        continue;
      }
      const value = decodeValue(entry.decode, p.current, p);
      if (value === "n/a" && !p.setEnabled) {
        missing.push(entry.label);
        continue;
      }
      lines.push(`- ${entry.label}: ${value}${describeOptions(entry, p)}`);
    }
    out.push(`\n## ${g.title}`);
    out.push(...lines);
    if (missing.length) out.push(`- Not in use in this mode: ${missing.join(", ")}`);
  }
  return out.join("\n");
}
