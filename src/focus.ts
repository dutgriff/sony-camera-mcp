// Focus settings: set by the same plain labels camera_report shows. Values must be in the
// camera's allowed list; camera errors pass through unchanged.
import { BridgeError } from "./bridge.js";
import type { Camera, Property, SetResult } from "./camera.js";
import { decodeValue } from "./report.js";

/** Tool parameter → camera property and decoder. */
export const FOCUS_SETTINGS = {
  mode: { prop: "FocusMode", decode: "enum:CrFocusMode", label: "Focus mode" },
  area: { prop: "FocusArea", decode: "enum:CrFocusArea", label: "Focus area" },
  subject_recognition: { prop: "SubjectRecognitionInAF", decode: "enum:CrSubjectRecognitionInAF", label: "Subject recognition in AF" },
  recognition_target: { prop: "RecognitionTarget", decode: "enum:CrRecognitionTarget", label: "Recognition target" },
  eye: { prop: "RightLeftEyeSelect", decode: "enum:CrRightLeftEyeSelect", label: "Right/left eye" },
  tracking_sensitivity: { prop: "AFTrackingSensitivity", decode: "enum:CrAFTrackingSensitivity", label: "AF tracking sensitivity (stills)" },
  af_transition_speed: { prop: "AFTransitionSpeed", decode: "number", label: "AF transition speed (movie)" },
  af_subject_shift_sensitivity: { prop: "AFSubjShiftSens", decode: "number", label: "AF subject shift sensitivity (movie)" },
} as const;

export type FocusKey = keyof typeof FOCUS_SETTINGS;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Raw camera value for a label (list settings) or number (range settings). */
function encode(key: FocusKey, p: Property, input: string | number): number {
  const { decode, label } = FOCUS_SETTINGS[key];
  if (p.kind === "range") {
    const n = Number(input);
    const [min, max, step] = p.values ?? [];
    if (!Number.isInteger(n) || (min !== undefined && (n < min || n > max)) || (step && (n - min) % step)) {
      throw new BridgeError("INVALID_VALUE", `${label}: ${input} is not in the camera's range ${min} to ${max}.`);
    }
    return n;
  }
  const allowed = p.setValues?.length ? p.setValues : (p.values ?? []);
  if (!allowed.length) throw new BridgeError("NOT_SETTABLE", `${label}: the camera lists no allowed values right now.`);
  const hit = allowed.find((v) => norm(decodeValue(decode, v, p)) === norm(String(input)));
  if (hit === undefined) {
    throw new BridgeError(
      "INVALID_VALUE",
      `${label}: "${input}" is not in the camera's allowed values: ${allowed.map((v) => decodeValue(decode, v, p)).join(", ")}.`,
    );
  }
  return hit;
}

export async function setFocus(camera: Camera, args: Partial<Record<FocusKey, string | number>>): Promise<string> {
  const keys = (Object.keys(FOCUS_SETTINGS) as FocusKey[]).filter((k) => args[k] !== undefined);
  if (!keys.length) throw new BridgeError("BAD_REQUEST", `Pass at least one of: ${Object.keys(FOCUS_SETTINGS).join(", ")}.`);
  const out: string[] = [];
  for (const key of keys) {
    const { prop, decode, label } = FOCUS_SETTINGS[key];
    try {
      const p = await camera.getProperty(prop);
      if (!p?.available) throw new BridgeError("NOT_AVAILABLE", "the camera does not report this property.");
      const r: SetResult = await camera.setProperty(prop, encode(key, p, args[key]!));
      const before = decodeValue(decode, r.before.current, r.before);
      const after = decodeValue(decode, r.after.current, r.after);
      out.push(
        !r.changed
          ? `${label}: already ${after}.`
          : r.confirmed
            ? `${label}: ${before} → ${after} (read back).`
            : `${label}: requested value not reached. Before: ${before}. Camera now reports: ${after}.`,
      );
    } catch (e) {
      out.push(`${label}: NOT CHANGED. ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out.join("\n");
}

/** Half-press (S1 locked), read FocusIndication, release (S1 unlocked). Returns the camera's values. */
export async function halfPress(camera: Camera, holdMs: number): Promise<string> {
  const LOCKED = 2;
  const UNLOCKED = 1;
  const raw = (decode: string, p: Property) => `${p.current} (${decodeValue(decode, p.current, p)})`;
  const press = await camera.setProperty("S1", LOCKED);
  let focus = "not read";
  try {
    await new Promise((r) => setTimeout(r, holdMs));
    focus = raw("enum:CrFocusIndicator", await camera.getProperty("FocusIndication"));
  } finally {
    const release = await camera.setProperty("S1", UNLOCKED);
    focus = `S1 after press: ${raw("enum:CrLockIndicator", press.after)}\nFocusIndication after ${holdMs} ms: ${focus}\nS1 after release: ${raw("enum:CrLockIndicator", release.after)}`;
  }
  return focus;
}
