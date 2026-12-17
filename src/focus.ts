// Half-press: S1 lock, read FocusIndication, S1 unlock.
import type { Camera, Property } from "./camera.js";
import { decodeValue } from "./report.js";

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
