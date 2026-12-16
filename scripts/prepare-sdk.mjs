#!/usr/bin/env node
// Copies the parts of Sony's Camera Remote SDK that the native bridge needs into
// native/vendor/crsdk (git-ignored). The SDK itself is never modified and never committed:
// its license does not allow redistributing it.
//
// SDK location, in order:
//   1. $SONY_CRSDK_DIR, the unzipped "CrSDK_vX.XX.XX_YYYYMMDDx_Mac" folder
//   2. the newest ../../sdk/CrSDK_*_Mac folder (the planning workspace layout)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, cpSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendor = join(root, "native", "vendor", "crsdk");

function findSdk() {
  if (process.env.SONY_CRSDK_DIR) return resolve(process.env.SONY_CRSDK_DIR);
  const sdkParent = resolve(root, "..", "..", "sdk");
  if (!existsSync(sdkParent)) return null;
  const candidates = readdirSync(sdkParent).filter((n) => /^CrSDK_v.*_Mac$/.test(n)).sort();
  return candidates.length ? join(sdkParent, candidates.at(-1)) : null;
}

const sdk = findSdk();
if (!sdk || !existsSync(join(sdk, "SimpleCli.zip"))) {
  console.error(
    "Sony Camera Remote SDK not found.\n" +
      "Download the macOS SDK from Sony, unzip it, and either put it in <workspace>/sdk/\n" +
      "or set SONY_CRSDK_DIR to the unzipped CrSDK_vX.XX.XX_..._Mac folder.",
  );
  process.exit(1);
}

const stamp = join(vendor, ".source");
if (existsSync(stamp) && readFileSync(stamp, "utf8") === sdk) {
  console.log(`SDK already prepared from ${sdk}`);
  process.exit(0);
}

const tmp = join(tmpdir(), `sony-crsdk-${process.pid}`);
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
try {
  execFileSync("unzip", ["-q", join(sdk, "SimpleCli.zip"), "app/CRSDK/*", "app/CrDebugString.*", "external/crsdk/*", "-d", tmp]);
  rmSync(vendor, { recursive: true, force: true });
  mkdirSync(join(vendor, "debug"), { recursive: true });
  cpSync(join(tmp, "app", "CRSDK"), join(vendor, "include"), { recursive: true });
  cpSync(join(tmp, "app", "CrDebugString.h"), join(vendor, "debug", "CrDebugString.h"));
  cpSync(join(tmp, "app", "CrDebugString.cpp"), join(vendor, "debug", "CrDebugString.cpp"));
  cpSync(join(tmp, "external", "crsdk"), join(vendor, "lib"), { recursive: true });
  // Sony's environment setup asks for the quarantine attribute to be removed from the
  // libraries. This only touches our copy.
  try {
    execFileSync("xattr", ["-dr", "com.apple.quarantine", vendor], { stdio: "ignore" });
  } catch {
    /* attribute not present */
  }
  writeFileSync(stamp, sdk);
  console.log(`Prepared SDK headers and libraries from ${sdk}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
