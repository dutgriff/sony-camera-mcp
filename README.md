# sony-camera-mcp

An MCP server that lets an AI assistant (Claude Code first) control a Sony camera over USB, using Sony's official Camera Remote SDK. Version 1 focuses on video: it locks white balance and exposure so colour and brightness don't drift during long recordings.

Tested with the Sony A7 IV (ILCE-7M4) on an Apple silicon Mac running macOS 27, with Camera Remote SDK 2.02.00.

## Tools

The server is a thin read/set layer: it returns camera state and errors as reported and gives no advice. Invalid values are rejected with the camera's allowed values.

| Tool | What it does |
|---|---|
| `camera_report` | Full settings readout in plain words, grouped by area (exposure, colour, focus, drive, movie, lens, status), with options for each settable value. Pass `groups` to read only some areas. Read-only. |
| `half_press` | Half-presses the shutter button (S1) for `hold_ms`, reads the focus state, releases. Takes no picture. |
| `list_settings` | Every property the camera reports, by SDK name (e.g. `IsoSensitivity`, `FocusMode`): value as label (raw), settable or not, allowed values or range. Optional `filter` (substring of the name). This is how to find names. |
| `get_setting` | One property by SDK name, with all allowed values. |
| `set_setting` | Set one property by SDK name to a label or raw value from the allowed list; read back as before → after. Kelvin: set `WhiteBalance` to color temperature, then `Colortemp`. |
| `get_live_view_frame` | One live view JPEG, so the assistant can look at the scene. |
| `start_recording` / `stop_recording` | Start or stop movie recording; reports the camera's recording state. |
| `control_<Name>` (24 tools enabled) | One per SDK control code the A7 IV supports (e.g. `control_Release`, `control_S1Button`, `control_NearFar`, `control_AFAreaPosition`, `control_AWBLButton`). Sends `ExecuteControlCodeValue` (or `...String`) with a label such as `Down`/`Up` or a raw number, checked against the list or range the camera reports. The description is Sony's reference text. |
| `set_connection_mode` | Reconnects in `remote` or `remote_transfer` SDK mode. Card file tools need `remote_transfer`; on the A7 IV live view is not available in that mode. |
| `list_card_contents` | Contents on card slot 1 or 2 (contentId, time, files with fileId, path, format, size), paged with `offset`/`limit`. |
| `get_card_preview` | Camera-made thumbnail or screennail JPEG of a file on the card (the camera does not provide screennails for movies). |
| `download_card_file` | Copies one file from the card to `~/Downloads`. |
| `get_post_view_image` | The post-view JPEG of the last still the SDK reported (needs `StillImageStoreDestination` to include the host PC). |

`list_settings` and `get_setting` include Sony's one-line description and the SDK enable flag (`True`, `False`, `DisplayOnly`, `SetOnly`, `NotSupported`) for each property; `get_setting` also includes Sony's full reference text (data type, value encoding, units). Recording uses `start_recording`/`stop_recording`, so there is no `control_MovieRecButton`.

## Disabled for safety

Card delete and format, all resets, power off, pixel mapping, sensor cleaning, and the camera button/dial/menu-key presses that could reach them are disabled on purpose. The code is kept; `src/disabled.ts` lists each with its reason. Those tools are not registered, `set_setting` refuses the listed properties, and the server's instructions tell the model they are disabled for safety and must be done on the camera. Re-enable one by removing its entry and rebuilding.

## When the camera won't connect

If connecting fails, the error also names any process that holds the camera's USB device, read with `ioreg`. When that process is macOS's `ptpcamerad`, the error also names the apps connected to it, read from the system log. Example: "held by another process: ptpcamerad (pid 17259), for Preview (pid 16317)". This runs only after a failed connect and changes nothing. Seen on 2026-12-17: an open Preview window makes `ptpcamerad` take the camera, and Sony's SDK then times out.

## Requirements

- macOS on Apple silicon or Intel, with the Xcode Command Line Tools (`xcode-select --install`). Full Xcode and CMake are not needed.
- Node.js 22 or later. `.nvmrc` pins 26.
- Sony Camera Remote SDK for macOS. Download it from Sony and unzip it. It is not included here because its license does not allow redistributing it.
- On the camera: the latest firmware, and the USB connection mode set to **Remote Shooting (PC Remote)**. Settings such as aperture and shutter speed also depend on the mode dial; see below.

## Build

```sh
npm install
npm run build      # copies the SDK into native/vendor, builds the C++ bridge with clang, compiles TypeScript
```

`npm run build` looks for the SDK in `../../sdk/CrSDK_v*_Mac`, which is the planning workspace layout. Set `SONY_CRSDK_DIR` to point somewhere else. Only a copy in `native/vendor/` is touched (quarantine flag removed, as Sony asks). Both `native/vendor/` and `native/build/` are git-ignored.

Other scripts:
- `npm start`: run the server on stdio.
- `npm run dev`: build the bridge, then watch and recompile the TypeScript.
- `npm run smoke`: end-to-end test through a real MCP client (read-only).
- `npm run smoke -- --write`: also changes white balance, AWB lock, ISO and exposure compensation, plus aperture and shutter speed when the dial allows them, then restores each one. Run this only with white balance and ISO on AUTO.
- `npm run smoke -- --record`: records a 5-second test clip to the card (start, check status, stop).

## Use with Claude Code

`.mcp.json` registers the server at project scope, so open Claude Code in this folder and approve the `sony-camera` server when asked. To use it from any folder:

```sh
claude mcp add --scope user sony-camera -- /absolute/path/to/projects/sony-camera-mcp/bin/sony-camera-mcp
```

`bin/sony-camera-mcp` loads nvm's Node if `node` isn't on PATH, which happens when the client was started from the Dock.

## The mode dial matters

Sony cameras only accept remote changes that the physical mode dial allows:

| Dial | ISO | Aperture | Shutter speed | White balance |
|---|---|---|---|---|
| Intelligent Auto | – | – | – | – |
| P | ✓ | – | – | ✓ |
| A | ✓ | ✓ | – | ✓ |
| S | ✓ | – | ✓ | ✓ |
| M | ✓ | ✓ | ✓ | ✓ |

Note on shutter speed: in movie mode the A7 IV lists 1/48 and 1/96 even when the frame rate doesn't use them, and it applies a change as a number of notches counted in that list. A direct jump can therefore overshoot. `set_setting` corrects this for `ShutterSpeed` by stepping one notch at a time until it reaches the requested value. If the value is not reached, it reports what the camera ended up at.

## How it works

Setting names in the readout come from a table built at build time from the SDK headers (`scripts/gen-enums.mjs` → `native/build/sdk-enums.json`). Sony's reference text for each property and control code is extracted from the SDK's API reference zip (`scripts/gen-docs.mjs` → `native/build/sdk-docs.json`). Neither is committed, because both are derived from Sony's files. The bridge also has a `get_all` method that returns every property the camera reports.

```
MCP client ⇄ (stdio, MCP) ⇄ dist/index.js (TypeScript)
          ⇄ (stdio, one JSON object per line) ⇄ native/build/sony-bridge (C++)
          ⇄ Sony Camera Remote SDK ⇄ USB ⇄ camera
```

The bridge stays connected to the camera for the life of the server. It handles one request at a time:
- `connect`, `disconnect`, `status`, `list_cameras`
- `get` (properties by Sony name)
- `set` (checks the value is settable and allowed, waits for the camera's change notification, then reads the value back)
- `live_view`, `movie_record`
- `control_codes`, `control_code` (GetSupportedControlCodes, ExecuteControlCodeValue/String)
- `contents`, `preview`, `download`, `delete` (remote transfer APIs, waiting for OnNotifyRemoteTransferResult)
- `post_view_setup`, `post_view` (SetSaveInfo, SetDeviceSetting for RAM post view, PullPostViewImage)

It writes only JSON to stdout. SDK output and logs go to stderr.
