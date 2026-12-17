#!/usr/bin/env node
// Extracts Sony's own reference text for each device property (html/dp/dp_<Name>.html) and each
// control code (html/cc/CrControlCode_<Name>.html) from the SDK's API reference zip, so the tools
// can hand the model the SDK's description, data type, value encoding and units.
// The output is derived from Sony's documentation: it is written to native/build/ (git-ignored)
// at build time and never committed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "native/build/sdk-docs.json");
const sdk = readFileSync(join(root, "native/vendor/crsdk/.source"), "utf8").trim();
const zip = readdirSync(sdk).find((n) => /^CrSDK_API_Reference_.*\.zip$/.test(n));
if (!zip) {
  console.error("SDK API reference zip not found; property and control code descriptions will be missing.");
  process.exit(0);
}

const tmp = join(tmpdir(), `sony-crsdk-docs-${process.pid}`);
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
try {
  execFileSync("unzip", ["-q", join(sdk, zip), "*/html/dp/dp_*.html", "*/html/cc/CrControlCode_*.html", "html/dp/dp_*.html", "html/cc/CrControlCode_*.html", "-d", tmp], {
    stdio: "ignore",
  });
} catch {
  /* unzip exits non-zero when one of the alternative patterns matches nothing */
}

const entity = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
function text(file) {
  const html = readFileSync(file, "utf8");
  const m = html.match(/itemprop="articleBody">([\s\S]*?)(<footer|<\/article)/);
  return (m ? m[1] : html)
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (_, e) => entity[e] ?? (e.startsWith("#") ? String.fromCharCode(Number(e.slice(1))) : " "))
    .replace(/¶/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function collect(dir, prefix) {
  const found = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.includes(`/html/${dir}/`) && e.name.startsWith(prefix) && e.name.endsWith(".html")) {
        found[e.name.slice(prefix.length, -5)] = text(p);
      }
    }
  };
  walk(tmp);
  return found;
}

const docs = { properties: collect("dp", "dp_"), controlCodes: collect("cc", "CrControlCode_") };
rmSync(tmp, { recursive: true, force: true });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(docs));
console.log(`sdk-docs.json: ${Object.keys(docs.properties).length} properties, ${Object.keys(docs.controlCodes).length} control codes`);
