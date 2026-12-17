#!/usr/bin/env node
// Sony Camera MCP server (stdio). Exposes camera status, white balance, exposure,
// live view and movie recording for a USB-connected Sony camera.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BridgeClient, BridgeError } from "./bridge.js";
import { Camera, WHITE_BALANCE_PRESETS, type SettingKey } from "./camera.js";
import { GROUPS, GROUP_IDS } from "./catalog.js";
import { settingsReport } from "./report.js";
import { halfPress, setFocus } from "./focus.js";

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
  "set_white_balance",
  {
    title: "Set white balance",
    description:
      "Sets white balance to a Kelvin color temperature (2500 to 9900 K, rounded to 100 K; switches white balance to " +
      "color temperature mode first) or to a preset. The result is read back from the camera.",
    inputSchema: {
      kelvin: z.number().int().min(2500).max(9900).optional().describe("Color temperature in Kelvin"),
      preset: z
        .enum(Object.keys(WHITE_BALANCE_PRESETS) as [string, ...string[]])
        .optional()
        .describe("White balance preset (ignored if kelvin is given)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ kelvin, preset }) => run(async () => text(await camera.setWhiteBalance({ kelvin, preset }))),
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
  "set_exposure",
  {
    title: "Set exposure",
    description:
      "Sets any of ISO, aperture, shutter speed and exposure compensation. Values must be in the camera's allowed list; " +
      "camera errors are returned as reported. Each change is read back.",
    inputSchema: {
      iso: z.union([z.literal("AUTO"), z.number().int().positive()]).optional().describe('ISO number, or "AUTO"'),
      aperture: z.number().positive().optional().describe("f-number, e.g. 2.8"),
      shutter_speed: z.string().optional().describe('Shutter speed such as "1/50" or "1/100"'),
      exposure_compensation: z.number().min(-5).max(5).optional().describe("Exposure compensation in EV, e.g. -0.7"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (args) => run(async () => text(await camera.setExposure(args))),
);

const focusValue = z.union([z.string(), z.number()]);

server.registerTool(
  "set_focus",
  {
    title: "Set focus settings",
    description:
      "Sets one or more focus settings. List settings take the label camera_report shows (e.g. mode \"AF-C\" or \"MF\", " +
      "area \"Wide\"); range settings take an integer. Values must be in the camera's allowed list. Each change is read back.",
    inputSchema: {
      mode: focusValue.optional().describe("Focus mode, e.g. AF-S, AF-C, DMF, MF"),
      area: focusValue.optional().describe("Focus area, e.g. Wide, Zone, Center, Flexible Spot M"),
      subject_recognition: focusValue.optional().describe("Subject recognition in AF: On or Off"),
      recognition_target: focusValue.optional().describe("Person, Animal or Bird"),
      eye: focusValue.optional().describe("Auto, Right Eye or Left Eye"),
      tracking_sensitivity: focusValue.optional().describe("AF tracking sensitivity (stills mode)"),
      af_transition_speed: focusValue.optional().describe("Movie AF transition speed, integer 1 to 7"),
      af_subject_shift_sensitivity: focusValue.optional().describe("Movie AF subject shift sensitivity, integer 1 to 5"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (args) => run(async () => text(await setFocus(camera, args))),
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
