#!/usr/bin/env node
// Sony Camera MCP server (stdio). Exposes camera status, white balance, exposure,
// live view and movie recording for a USB-connected Sony camera.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BridgeClient, BridgeError } from "./bridge.js";
import { Camera, type SettingKey } from "./camera.js";
import { GROUPS, GROUP_IDS } from "./catalog.js";
import { settingsReport } from "./report.js";
import { halfPress } from "./focus.js";
import { getSetting, listSettings, setSetting } from "./settings.js";

const bridge = new BridgeClient();
const camera = new Camera(bridge);

const server = new McpServer({ name: "sony-camera", version: "0.1.0" });

type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError?: boolean };

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });

async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const msg =
      e instanceof BridgeError ? `${e.message}${e.code === "NO_CAMERA" ? "" : ` [${e.code}]`}` : e instanceof Error ? e.message : String(e);
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

server.registerTool(
  "camera_status",
  {
    title: "Camera status",
    description:
      "Connects to the Sony camera over USB if needed and reports its state: mode dial position, recording state, battery, " +
      "card time left, and the current white balance, color temperature, ISO, aperture, shutter speed and exposure " +
      "compensation, each marked settable or not as the camera reports it.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  () =>
    run(async () => {
      const s = await camera.status();
      return text(s.text);
    }),
);

server.registerTool(
  "camera_report",
  {
    title: "Full camera settings readout",
    description:
      "Reads the camera's settings in plain words, grouped by area: " +
      GROUPS.map((g) => `${g.id} (${g.title.toLowerCase()})`).join(", ") +
      ". Each value is marked [settable] with its options when the camera reports it can be changed. Read-only. " +
      "Pass groups to read only some areas; omit it for all.",
    inputSchema: {
      groups: z.array(z.enum(GROUP_IDS)).optional().describe("Areas to include; default all"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ groups }) => run(async () => text(await settingsReport(camera, groups))),
);

const settingKeys = ["white_balance", "color_temperature", "awb_lock", "iso", "aperture", "shutter_speed", "exposure_compensation"] as const;

server.registerTool(
  "get_setting_options",
  {
    title: "Allowed values for a setting",
    description:
      "Lists the values the camera accepts for one setting right now (they depend on the mode dial and other settings), " +
      "its current value, and whether it can be changed.",
    inputSchema: { setting: z.enum(settingKeys).describe("Which setting to inspect") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ setting }) => run(async () => text((await camera.options(setting as SettingKey)).text)),
);

server.registerTool(
  "set_awb_lock",
  {
    title: "Lock or unlock auto white balance",
    description:
      "Sets the auto white balance lock (AWBL): locked: true or false. The result is read back from the camera.",
    inputSchema: { locked: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ locked }) => run(async () => text(await camera.setAwbLock(locked))),
);

server.registerTool(
  "list_settings",
  {
    title: "List camera settings",
    description:
      "Lists every property the camera reports right now, by SDK name (e.g. IsoSensitivity, WhiteBalance, Colortemp, " +
      "FocusMode). This is how to discover setting names for get_setting and set_setting. Each line: name, current " +
      "value as label (raw), settable or not as the camera reports it, and allowed values or range. Pass filter (a " +
      "case-insensitive substring of the name) to list fewer; with 10 or fewer matches every allowed value is listed.",
    inputSchema: { filter: z.string().optional().describe("Substring of the SDK name, e.g. Focus") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ filter }) => run(async () => text(await listSettings(camera, filter))),
);

server.registerTool(
  "get_setting",
  {
    title: "Get one camera setting",
    description:
      "Reads one property by SDK name: current value as label (raw), settable or not as the camera reports it, and all " +
      "allowed values or the range.",
    inputSchema: { name: z.string().describe("SDK property name, as list_settings shows it") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ name }) => run(async () => text(await getSetting(camera, name))),
);

server.registerTool(
  "set_setting",
  {
    title: "Set one camera setting",
    description:
      "Sets one property by SDK name. value is a label or a raw number as list_settings / get_setting show them (range " +
      "properties take an integer). The value must be in the camera's allowed values; otherwise the error lists them. " +
      "The result is read back and reported as before → after. For a Kelvin white balance, set WhiteBalance to color " +
      "temperature, then Colortemp.",
    inputSchema: {
      name: z.string().describe("SDK property name, as list_settings shows it"),
      value: z.union([z.string(), z.number()]).describe("Label or raw value"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ name, value }) => run(async () => text(await setSetting(camera, name, value))),
);

server.registerTool(
  "half_press",
  {
    title: "Half-press the shutter button",
    description:
      "Sets S1 (shutter half-press) to locked, waits hold_ms, reads FocusIndication, sets S1 to unlocked. Returns the " +
      "camera's raw values with the SDK name for each. Takes no picture.",
    inputSchema: { hold_ms: z.number().int().min(0).max(5000).default(1000).describe("How long to hold, in ms") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ hold_ms }) => run(async () => text(await halfPress(camera, hold_ms))),
);

server.registerTool(
  "get_live_view_frame",
  {
    title: "Get a live view frame",
    description:
      "Returns the current live view image from the camera as a JPEG.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  () =>
    run(async () => {
      const frame = await camera.liveViewFrame();
      return {
        content: [
          { type: "image", data: frame.data, mimeType: frame.mimeType },
          { type: "text", text: `Live view frame (${Math.round(frame.bytes / 1024)} KB JPEG).` },
        ],
      };
    }),
);

server.registerTool(
  "start_recording",
  {
    title: "Start video recording",
    description:
      "Starts movie recording on the camera's memory card and reports the camera's recording state.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  () => run(async () => text(await camera.movieRecord("start"))),
);

server.registerTool(
  "stop_recording",
  {
    title: "Stop video recording",
    description: "Stops movie recording and reports the camera's recording state.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  () => run(async () => text(await camera.movieRecord("stop"))),
);

async function shutdown() {
  await bridge.stop();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);

await server.connect(new StdioServerTransport());
process.stderr.write("[sony-camera-mcp] server running on stdio\n");
