#!/usr/bin/env node
// Sony Camera MCP server (stdio). Exposes camera status, white balance, exposure,
// live view and movie recording for a USB-connected Sony camera.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BridgeClient, BridgeError } from "./bridge.js";
import { Camera } from "./camera.js";
import { GROUPS, GROUP_IDS } from "./catalog.js";
import { settingsReport } from "./report.js";
import { halfPress } from "./focus.js";
import { getSetting, listSettings, setSetting } from "./settings.js";
import { CONTROL_CODES, DESTRUCTIVE, controlDescription, runControlCode } from "./controls.js";
import { DOWNLOAD_DIR, deleteContent, downloadFile, listContents, preview } from "./files.js";

const bridge = new BridgeClient();
const camera = new Camera(bridge);

import { DISABLED_TOOLS, disabledSummary } from "./disabled.js";

const server = new McpServer(
  { name: "sony-camera", version: "0.1.0" },
  {
    instructions:
      "Controls a Sony camera over USB through Sony's Camera Remote SDK. " +
      "Connection: the first camera tool call connects (or call connect_camera). The connection stays open until " +
      "disconnect_camera is called or this server exits. While it is open, no other app or session can use the camera. " +
      "At the start of a session, ask the user when they want you to disconnect (for example when the task is done), " +
      "and call disconnect_camera then. " +
      disabledSummary(),
  },
);

// Tools in DISABLED_TOOLS are not registered (see src/disabled.ts).
const registerTool: typeof server.registerTool = ((name: string, ...rest: unknown[]) =>
  name in DISABLED_TOOLS ? undefined : (server.registerTool as (...a: unknown[]) => unknown)(name, ...rest)) as typeof server.registerTool;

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

registerTool(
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

registerTool(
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

registerTool(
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

registerTool(
  "set_setting",
  {
    title: "Set one camera setting",
    description:
      disabledSummary() + " " +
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

registerTool(
  "connect_camera",
  {
    title: "Connect to the camera",
    description:
      "Connects to the first camera found over USB (SDK Connect), in remote mode unless mode is given. Other camera tools " +
      "also connect on first use. The connection stays open until disconnect_camera is called or the server exits; " +
      "while it is open no other app or session can use the camera. If already connected, reports the connection.",
    inputSchema: { mode: z.enum(["remote", "remote_transfer"]).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ mode }) =>
    run(async () => {
      if (mode && mode !== camera.mode) {
        const r = await camera.setMode(mode);
        return text(`Connected to ${r.model} in ${mode} mode.`);
      }
      const r = await camera.ensureConnected();
      return text(`Connected to ${r.model} in ${camera.mode} mode.`);
    }),
);

registerTool(
  "disconnect_camera",
  {
    title: "Disconnect from the camera",
    description:
      "Disconnects from the camera (SDK Disconnect) so other apps and sessions can use it. A later camera tool call " +
      "connects again.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  () =>
    run(async () => {
      const r = await bridge.call<{ connected: boolean }>("disconnect");
      return text(r.connected ? "Still connected." : "Disconnected from the camera.");
    }),
);

registerTool(
  "set_connection_mode",
  {
    title: "Set the SDK connection mode",
    description:
      "Disconnects and reconnects with an SDK control mode. remote = CrSdkControlMode_Remote (live view available). " +
      "remote_transfer = CrSdkControlMode_RemoteTransfer (remote control plus card file access: list_card_contents, " +
      "get_card_preview, download_card_file; on the A7 IV live view reads LiveViewStatus Disable in " +
      "this mode). The current mode is the SdkControlMode property.",
    inputSchema: { mode: z.enum(["remote", "remote_transfer"]) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ mode }) =>
    run(async () => {
      const r = await camera.setMode(mode);
      return text(`Connected to ${r.model} in ${mode} mode.`);
    }),
);

const slotSchema = z.union([z.literal(1), z.literal(2)]).default(1).describe("Card slot");

registerTool(
  "list_card_contents",
  {
    title: "List card contents",
    description:
      "Lists the contents on a card slot (GetRemoteTransferContentsInfoList, type All): contentId, creation time, " +
      "protection, and each file's fileId, path on the card, format and size. Needs connection mode remote_transfer.",
    inputSchema: {
      slot: slotSchema,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(1000).default(100),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ slot, offset, limit }) => run(async () => text(await listContents(camera, bridge, slot, offset, limit))),
);

registerTool(
  "get_card_preview",
  {
    title: "Get a thumbnail or screennail from the card",
    description:
      "Returns the camera-generated JPEG preview of a file on the card (GetRemoteTransferContentsCompressedData): " +
      "thumbnail (small) or screennail (larger). Needs connection mode remote_transfer.",
    inputSchema: {
      slot: slotSchema,
      content_id: z.number().int(),
      file_id: z.number().int(),
      type: z.enum(["thumbnail", "screennail"]).default("screennail"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ slot, content_id, file_id, type }) =>
    run(async () => {
      const img = await preview(camera, bridge, slot, content_id, file_id, type);
      return {
        content: [
          { type: "image", data: img.data, mimeType: img.mimeType },
          { type: "text", text: `${type} of contentId ${content_id} fileId ${file_id} (${img.bytes} bytes JPEG).` },
        ],
      };
    }),
);

registerTool(
  "download_card_file",
  {
    title: "Download a file from the card",
    description:
      `Copies one file from the card to ${DOWNLOAD_DIR} (GetRemoteTransferContentsDataFile). The file stays on the card. ` +
      "Needs connection mode remote_transfer.",
    inputSchema: { slot: slotSchema, content_id: z.number().int(), file_id: z.number().int() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ slot, content_id, file_id }) => run(async () => text(await downloadFile(camera, bridge, slot, content_id, file_id))),
);

registerTool(
  "delete_card_content",
  {
    title: "Delete content from the card",
    description:
      "Deletes one content item (all its files) from the card (DeleteRemoteTransferContentsFile). This cannot be undone. " +
      "Needs connection mode remote_transfer.",
    inputSchema: { slot: slotSchema, content_id: z.number().int() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  ({ slot, content_id }) => run(async () => text(await deleteContent(camera, bridge, slot, content_id))),
);

registerTool(
  "get_post_view_image",
  {
    title: "Get the post-view image of the last shot",
    description:
      "Returns the post-view JPEG of the most recent still the SDK reported on this connection (OnNotifyPostViewImage + " +
      "PullPostViewImage), with the camera's file name. Per the SDK, the camera sends a post view only when " +
      "StillImageStoreDestination is HostPC or HostPCAndMemoryCard; in remote_transfer mode the SDK's EnablePostView " +
      "setting is turned on at connect. wait_ms waits for one if none has been reported yet.",
    inputSchema: { wait_ms: z.number().int().min(0).max(30000).default(0) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ wait_ms }) =>
    run(async () => {
      await camera.ensureConnected();
      const img = await bridge.call<{ data: string; mimeType: string; bytes: number; file: string }>(
        "post_view",
        { waitMs: wait_ms },
        wait_ms + 30000,
      );
      return {
        content: [
          { type: "image", data: img.data, mimeType: img.mimeType },
          { type: "text", text: `Post view ${img.file} (${img.bytes} bytes JPEG).` },
        ],
      };
    }),
);

for (const name of CONTROL_CODES) {
  registerTool(
    `control_${name}`,
    {
      title: `Control code ${name}`,
      description: controlDescription(name) + " Some control codes are disabled in this MCP for safety; see the server instructions.",
      inputSchema: {
        value: z
          .union([z.string(), z.number()])
          .describe("Value as the SDK reference describes it: an entry label (e.g. Down, Up) or a raw number; text for string codes"),
      },
      annotations: { readOnlyHint: false, destructiveHint: DESTRUCTIVE.has(name), idempotentHint: false, openWorldHint: false },
    },
    ({ value }) => run(async () => text(await runControlCode(camera, bridge, name, value))),
  );
}

registerTool(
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

registerTool(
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

registerTool(
  "start_recording",
  {
    title: "Start video recording",
    description:
      "Starts movie recording on the camera's memory card and reports the camera's recording state.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  () => run(async () => text(await camera.movieRecord("start"))),
);

registerTool(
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
