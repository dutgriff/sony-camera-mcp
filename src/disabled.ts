// Actions disabled for safety (Dustin, 2026-12-17). The code that runs them stays in the repo;
// these tools are simply not registered, and these properties are refused by set_setting.
// To turn one back on, remove its entry here and rebuild.

export const DISABLED_NOTE =
  "This is disabled on purpose in this MCP for safety, because it can cause irreversible data loss, lose camera settings, " +
  "or interrupt the camera. If the user wants it done, they must do it on the camera themselves.";

/** MCP tool names that are not registered, with the reason for each. */
export const DISABLED_TOOLS: Record<string, string> = {
  // Card data loss
  delete_card_content: "deletes files from the card; cannot be undone",
  control_SelectedMediaFormat: "formats a memory card (erases everything on it)",
  // Settings resets
  control_RECSettingsReset: "resets the camera settings and restarts the camera",
  control_ResetPictureProfile: "resets the picture profiles",
  control_ResetCreativeLook: "resets the Creative Looks",
  control_TimeCodePresetReset: "resets the timecode preset",
  control_UserBitPresetReset: "resets the user bit preset",
  control_ForcedFileNumberReset: "resets file numbering",
  // Camera interruption
  control_PowerOff: "turns the camera off; it cannot be turned back on over USB",
  control_PixelMapping: "runs pixel mapping (maintenance cycle)",
  control_SensorCleaning: "runs sensor cleaning (maintenance cycle)",
  // Physical button/dial presses: could reach delete or format through the camera's menus
  control_CameraButtonFunction: "presses any camera button (including Delete, Menu, Enter)",
  control_CameraButtonFunctionMulti: "presses any camera buttons (including Delete, Menu, Enter)",
  control_CameraDialFunction: "turns camera dials (menu navigation)",
  control_RemoteKeyUp: "menu navigation key",
  control_RemoteKeyDown: "menu navigation key",
  control_RemoteKeyLeft: "menu navigation key",
  control_RemoteKeyRight: "menu navigation key",
};

/** SDK property names set_setting refuses, with the reason for each. */
export const DISABLED_PROPERTIES: Record<string, string> = {
  DeleteUserBaseLook: "deletes a user base look",
  CameraButtonFunction: "camera button presses (menu access)",
  CameraButtonFunctionMulti: "camera button presses (menu access)",
  CameraDialFunction: "camera dial operation (menu access)",
  RemoteKeySLOTSelectButton: "camera button press (menu access)",
  RemoteKeyThumbnailButton: "camera button press (menu access)",
};

export function disabledSummary(): string {
  const list = (o: Record<string, string>) => Object.entries(o).map(([k, why]) => `${k} (${why})`).join("; ");
  return (
    "Some camera actions are disabled on purpose in this MCP for safety, because they can cause irreversible data loss, " +
    "lose camera settings, or interrupt the camera. If the user wants one done, they must do it on the camera themselves. " +
    `Disabled tools: ${list(DISABLED_TOOLS)}. Properties set_setting refuses: ${list(DISABLED_PROPERTIES)}.`
  );
}
