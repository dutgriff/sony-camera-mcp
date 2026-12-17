#!/usr/bin/env node
// Builds a value → label table from the SDK's CrDeviceProperty.h so the server can describe
// settings in plain words. The output is derived from Sony's header, so it goes to
// native/build/ (git-ignored) at build time and is never committed.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const header = ["CrDeviceProperty.h", "CrControlCode.h", "CrCommandData.h"]
  .map((f) => readFileSync(join(root, "native/vendor/crsdk/include", f), "utf8"))
  .join("\n");
const out = join(root, "native/build/sdk-enums.json");

const text = header.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const enums = {};
const entryIndex = {}; // entry identifier -> [enum name, value], e.g. CrLockIndicator_Locked -> ["CrLockIndicator", 2]
for (const m of text.matchAll(/enum\s+(\w+)\s*(?::\s*\w+)?\s*\{([\s\S]*?)\}/g)) {
  const [, name, body] = m;
  const entries = [];
  const known = {};
  let next = 0;
  for (const raw of body.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const [id, expr] = item.split("=").map((x) => x?.trim());
    let value = next;
    if (expr !== undefined) {
      const e = expr.replace(/\b(\w+)\b/g, (w) => (w in known ? String(known[w]) : w)).replace(/(\d)[uUlL]+\b/g, "$1");
      if (!/^[\s0-9a-fA-FxX+\-|<>()~]+$/.test(e)) continue; // something we can't evaluate safely
      try {
        value = Number(Function(`"use strict"; return (${e});`)());
      } catch {
        continue;
      }
    }
    known[id] = value;
    entryIndex[id] = [name, value];
    entries.push([id, value >>> 0 === value ? value : value]);
    next = value + 1;
  }
  if (!entries.length) continue;
  // Label = entry name minus the prefix all entries share.
  const ids = entries.map(([id]) => id);
  let prefix = ids[0];
  for (const id of ids) while (!id.startsWith(prefix)) prefix = prefix.slice(0, -1);
  if (ids.length === 1) prefix = prefix.replace(/[^_]*$/, "");
  prefix = prefix.replace(/[^_]*$/, ""); // cut back to an underscore boundary
  const values = {};
  for (const [id, v] of entries) {
    const label = (id.slice(prefix.length) || id).replace(/_/g, " ").trim();
    if (!(v in values)) values[v] = label;
  }
  enums[name] = values;
}
mkdirSync(dirname(out), { recursive: true });
enums.__entries = entryIndex;
writeFileSync(out, JSON.stringify(enums));
console.log(`sdk-enums.json: ${Object.keys(enums).length} enums`);
