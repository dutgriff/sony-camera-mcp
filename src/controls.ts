// One MCP tool per SDK control code the A7 IV supports (Sony's support matrix, SDK v2.02.00),
// plus the four RemoteKey codes the camera reports through GetSupportedControlCodes.
// Each tool sends ExecuteControlCodeValue (or ExecuteControlCodeString for text codes) with the
// value given. Values must be in the list or range the camera reports for that code.
// MovieRecButton is left out: start_recording / stop_recording send the same SDK action.
import { BridgeError, type BridgeClient } from "./bridge.js";
import type { Camera } from "./camera.js";
import { controlCodeDoc, enumEntryValue, enumFromDoc, getEnums } from "./sdkdocs.js";

export const CONTROL_CODES = [
  "Release",
  "S1AndS2Button",
  "S1Button",
  "S2Button",
  "AELButton",
  "FELButton",
  "AWBLButton",
  "TrackingOnAndAFOnButton",
  "NearFar",
  "AFAreaPosition",
  "RemoteTouchOperation",
  "CancelRemoteTouchOperation",
  "CancelFocusPosition",
  "ZoomOperation",
  "CancelZoomPosition",
  "SaveZoomAndFocusPosition",
  "LoadZoomAndFocusPosition",
  "CustomWBCaptureStandby",
  "CustomWBCaptureStandbyCancel",
  "CustomWBCapture",
  "APS_C_or_Full_Switching",
  "CameraButtonFunction",
  "CameraButtonFunctionMulti",
  "CameraDialFunction",
  "RemoteKeyUp",
  "RemoteKeyDown",
  "RemoteKeyLeft",
  "RemoteKeyRight",
  "CreateNewFolder",
  "ForcedFileNumberReset",
  "TimeCodePresetReset",
  "UserBitPresetReset",
  "ResetPictureProfile",
  "ResetCreativeLook",
  "RECSettingsReset",
  "SelectedMediaFormat",
  "CancelMediaFormat",
  "CancelContentsTransfer",
  "PixelMapping",
  "SensorCleaning",
  "PowerOff",
] as const;

/** Codes that erase data, reset settings, or power the camera off (SDK reference wording). */
export const DESTRUCTIVE = new Set<string>([
  "SelectedMediaFormat",
  "RECSettingsReset",
  "ResetPictureProfile",
  "ResetCreativeLook",
  "TimeCodePresetReset",
  "UserBitPresetReset",
  "ForcedFileNumberReset",
  "PixelMapping",
  "SensorCleaning",
  "PowerOff",
]);

type CodeInfo = { code: number; name: string; kind: "list" | "range" | "string"; values?: number[] };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "");

export function controlDescription(name: string): string {
  const doc = controlCodeDoc(name) ?? "(no SDK reference text found)";
  return `SDK control code CrControlCode_${name}. SDK reference: ${doc}`;
}

export async function runControlCode(camera: Camera, bridge: BridgeClient, name: string, input: string | number): Promise<string> {
  await camera.ensureConnected();
  const code = enumEntryValue(`CrControlCode_${name}`);
  if (code === undefined) throw new BridgeError("UNKNOWN", `CrControlCode_${name} is not in the SDK headers.`);
  const { controlCodes } = await bridge.call<{ controlCodes: CodeInfo[] }>("control_codes");
  const info = controlCodes.find((c) => c.code === code);
  if (!info) throw new BridgeError("NOT_SUPPORTED", `The camera does not list CrControlCode_${name} as supported right now.`);

  if (info.kind === "string") {
    await bridge.call("control_code", { code, text: String(input) });
    return `CrControlCode_${name}: sent "${input}".`;
  }
  const enumName = enumFromDoc(controlCodeDoc(name));
  const table = enumName ? getEnums()[enumName] : undefined;
  const label = (v: number) => (table?.[String(v)] ? `${table[String(v)]} (${v})` : String(v));
  let value: number | undefined;
  if (typeof input === "number" || /^-?(0x[0-9a-f]+|\d+)$/i.test(String(input).trim())) value = Number(input);
  else if (table) {
    const hit = Object.entries(table).find(([, l]) => norm(l) === norm(String(input)));
    if (hit) value = Number(hit[0]);
  }
  const values = info.values ?? [];
  if (value === undefined) {
    throw new BridgeError("INVALID_VALUE", `CrControlCode_${name}: "${input}" is not a value or label. Camera reports: ${describeValues(info, label)}.`);
  }
  if (info.kind === "list" && values.length && !values.includes(value)) {
    throw new BridgeError("INVALID_VALUE", `CrControlCode_${name}: ${label(value)} is not in the camera's allowed values: ${describeValues(info, label)}.`);
  }
  if (info.kind === "range" && values.length >= 2 && values[1] >= values[0] && (value < values[0] || value > values[1])) {
    throw new BridgeError("INVALID_VALUE", `CrControlCode_${name}: ${value} is outside the camera's range ${values[0]} to ${values[1]}.`);
  }
  await bridge.call("control_code", { code, value });
  return `CrControlCode_${name}: sent ${label(value)}. The camera accepted the command.`;
}

function describeValues(info: CodeInfo, label: (v: number) => string): string {
  const v = info.values ?? [];
  if (info.kind === "range" && v.length >= 2) return `range ${v[0]} to ${v[1]} step ${v[2] ?? 1}`;
  return v.length ? v.map(label).join(", ") : "no values listed";
}
