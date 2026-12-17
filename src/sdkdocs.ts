// Sony's reference text for properties and control codes (built from the SDK's API reference by
// scripts/gen-docs.mjs) and the enum index from the SDK headers (scripts/gen-enums.mjs).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Docs = { properties: Record<string, string>; controlCodes: Record<string, string> };
type Enums = Record<string, Record<string, string>> & { __entries?: Record<string, [string, number]> };

function load<T>(file: string, fallback: T): T {
  const path = fileURLToPath(new URL(`../native/build/${file}`, import.meta.url));
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

let docs: Docs | undefined;
let enums: Enums | undefined;
const getDocs = () => (docs ??= load<Docs>("sdk-docs.json", { properties: {}, controlCodes: {} }));
export const getEnums = () => (enums ??= load<Enums>("sdk-enums.json", {} as Enums));

/** Sony's full reference text for a device property, without the leading identifier. */
export function propertyDoc(name: string): string | undefined {
  return getDocs().properties[name]?.replace(/^CrDeviceProperty_\S+\s*/, "");
}

/** The first sentence of the property's reference text (before "CrDataType:"). */
export function propertyOutline(name: string): string | undefined {
  return propertyDoc(name)?.split(" CrDataType:")[0].trim();
}

export function controlCodeDoc(name: string): string | undefined {
  return getDocs().controlCodes[name]?.replace(/^CrControlCode_\S+\s*/, "");
}

/** Numeric value of an SDK enum entry such as CrControlCode_NearFar. */
export function enumEntryValue(id: string): number | undefined {
  return getEnums().__entries?.[id]?.[1];
}

/** The enum whose entries the reference text mentions (e.g. CrLockIndicator for S2). */
export function enumFromDoc(doc: string | undefined): string | undefined {
  if (!doc) return undefined;
  const index = getEnums().__entries ?? {};
  for (const m of doc.matchAll(/\bCr[A-Za-z0-9]+_[A-Za-z0-9_]+/g)) {
    const hit = index[m[0]];
    if (hit && !hit[0].startsWith("CrDeviceProperty") && !hit[0].startsWith("CrControlCode") && !hit[0].startsWith("CrDataType")) return hit[0];
  }
  return undefined;
}
