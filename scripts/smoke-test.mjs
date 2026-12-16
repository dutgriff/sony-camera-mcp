#!/usr/bin/env node
// End-to-end check through a real MCP client: starts the server over stdio, lists tools and
// calls them against the connected camera.
//
//   npm run smoke                      read-only: status, options, one live view frame
//   npm run smoke -- --write           also changes white balance, AWB lock, ISO and exposure
//                                      compensation, then puts every one back as it was
//   npm run smoke -- --frame out.jpg   save the live view frame to a file
//
// It never starts or stops recording.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const write = args.includes("--write");
const frameIdx = args.indexOf("--frame");
const framePath = frameIdx >= 0 ? args[frameIdx + 1] : undefined;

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

const status = await call("camera_status");
for (const s of ["white_balance", "color_temperature", "awb_lock", "iso", "aperture", "shutter_speed", "exposure_compensation"]) {
  await call("get_setting_options", { setting: s });
}
const frame = await call("get_live_view_frame");
const img = frame.content.find((c) => c.type === "image");
if (img && framePath) {
  writeFileSync(framePath, Buffer.from(img.data, "base64"));
  console.log(`Saved frame to ${framePath}`);
}

if (write) {
  const statusText = status.content[0].text;
  const wbWasAuto = /White balance: auto\b/.test(statusText);
  const isoWasAuto = /ISO: AUTO/.test(statusText);
  const ev = statusText.match(/Exposure compensation: ([+-]?[0-9.]+) EV/);
  const evBefore = ev ? Number(ev[1]) : 0;
  if (!wbWasAuto || !isoWasAuto) {
    console.log("\nSkipping write tests: they expect white balance and ISO to start on AUTO so they can be restored exactly.");
  } else {
    await call("set_white_balance", { kelvin: 5600 });
    await call("set_white_balance", { preset: "auto" });
    await call("set_awb_lock", { locked: true });
    await call("set_awb_lock", { locked: false });
    await call("set_exposure", { iso: 800 });
    await call("set_exposure", { iso: "AUTO" });
    await call("set_exposure", { exposure_compensation: -0.7 });
    await call("set_exposure", { exposure_compensation: evBefore });
    await call("camera_status");
  }
}

await client.close();
console.log(failures ? `\n${failures} unexpected result(s).` : "\nAll calls behaved as expected.");
process.exit(failures ? 1 : 0);
