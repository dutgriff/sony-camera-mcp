#!/usr/bin/env node
// End-to-end check through a real MCP client: starts the server over stdio, lists tools and
// calls them against the connected camera.
//
//   npm run smoke                      read-only: status, options, one live view frame
//   npm run smoke -- --write           also changes ISO, white balance, AWB lock, exposure compensation,
//                                      aperture, shutter speed, focus mode and Kelvin via set_setting,
//                                      then puts every one back to its original raw value
//   npm run smoke -- --frame out.jpg   save the live view frame to a file
//   npm run smoke -- --record          also records a ~5 second test clip (start, wait, stop)
//
// It only records when --record is given.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const write = args.includes("--write");
const frameIdx = args.indexOf("--frame");
const framePath = frameIdx >= 0 ? args[frameIdx + 1] : undefined;
const record = args.includes("--record");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  stderr: "inherit",
});
const client = new Client({ name: "smoke-test", version: "0.0.0" });
await client.connect(transport);

let failures = 0;
async function call(name, params = {}, { expectError = false } = {}) {
  const r = await client.callTool({ name, arguments: params });
  const textOut = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const ok = expectError ? r.isError : !r.isError;
  if (!ok) failures++;
  console.log(`\n### ${name} ${JSON.stringify(params)} ${ok ? "OK" : "UNEXPECTED"}${r.isError ? " (error)" : ""}\n${textOut}`);
  return r;
}

const tools = await client.listTools();
console.log("Tools:", tools.tools.map((t) => t.name).join(", "));

await call("camera_status");
await call("camera_report");
await call("list_settings", { filter: "Focus" });
await call("get_setting", { name: "IsoSensitivity" });
for (const s of ["white_balance", "color_temperature", "awb_lock", "iso", "aperture", "shutter_speed", "exposure_compensation"]) {
  await call("get_setting_options", { setting: s });
}
const frame = await call("get_live_view_frame");
const img = frame.content.find((c) => c.type === "image");
if (img && framePath) {
  writeFileSync(framePath, Buffer.from(img.data, "base64"));
  console.log(`Saved frame to ${framePath}`);
}

// Raw current value and raw allowed values from a get_setting line: "Name: label (raw) [...] values: a (1), b (2)".
function parseSetting(text) {
  const raws = [...text.matchAll(/\((-?\d+)\)/g)].map((m) => Number(m[1]));
  const settable = /\[settable\]/.test(text);
  return { current: raws[0], allowed: raws.slice(1), settable };
}

if (write) {
  // For each property: switch to another allowed value, then back to the original raw value.
  for (const name of ["IsoSensitivity", "WhiteBalance", "AWBL", "ExposureBiasCompensation", "FNumber", "ShutterSpeed", "FocusMode"]) {
    const g = await call("get_setting", { name });
    const { current, allowed, settable } = parseSetting(g.content[0].text);
    const other = allowed.find((v) => v !== current);
    if (!settable || current === undefined || other === undefined) {
      console.log(`Skipping ${name}: not settable now or no other value.`);
      continue;
    }
    await call("set_setting", { name, value: other });
    await call("set_setting", { name, value: current });
  }
  // Kelvin: WhiteBalance to color temperature, Colortemp to 4300 K and back, WhiteBalance back.
  const wb = parseSetting((await call("get_setting", { name: "WhiteBalance" })).content[0].text);
  if (wb.settable) {
    await call("set_setting", { name: "WhiteBalance", value: 256 });
    const ct = parseSetting((await call("get_setting", { name: "Colortemp" })).content[0].text);
    if (ct.current !== undefined) {
      await call("set_setting", { name: "Colortemp", value: ct.current === 4300 ? 5600 : 4300 });
      await call("set_setting", { name: "Colortemp", value: ct.current });
    }
    await call("set_setting", { name: "WhiteBalance", value: wb.current });
  }
  await call("set_setting", { name: "Colortemp", value: 4350 }, { expectError: true });
  await call("camera_status");
}

if (record) {
  await call("start_recording");
  await new Promise((r) => setTimeout(r, 5000));
  const during = await call("camera_status");
  if (!/Recording: RECORDING/.test(during.content[0].text)) {
    failures++;
    console.log("UNEXPECTED: status did not show RECORDING while recording.");
  }
  await call("stop_recording");
  const after = await call("camera_status");
  if (!/Recording: not recording/.test(after.content[0].text)) {
    failures++;
    console.log("UNEXPECTED: status did not show 'not recording' after stopping.");
  }
}

await client.close();
console.log(failures ? `\n${failures} unexpected result(s).` : "\nAll calls behaved as expected.");
process.exit(failures ? 1 : 0);
