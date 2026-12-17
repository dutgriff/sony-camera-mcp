# sony-camera-mcp

An MCP server that lets an AI assistant (Claude Code first) control a Sony camera over USB, using Sony's official Camera Remote SDK. Version 1 focuses on video: it locks white balance and exposure so colour and brightness don't drift during long recordings.

Tested with the Sony A7 IV (ILCE-7M4) on an Apple silicon Mac running macOS 27, with Camera Remote SDK 2.02.00.

## Tools

| Tool | What it does |
|---|---|
| `camera_status` | Mode dial, recording state, battery, card time left, and white balance, ISO, aperture, shutter speed and exposure compensation. Each setting is marked settable or not, with what to change on the camera if not. |
| `camera_report` | Full settings readout in plain words, grouped by area (exposure, colour, focus, drive, movie, lens, status), with options for each settable value. Pass `groups` to read only some areas. Warns when the shutter speed is likely to cause flicker under mains lighting. Read-only. |
| `get_setting_options` | The values the camera accepts right now for one setting. |
| `set_white_balance` | Set a Kelvin value (2500–9900 K) or a preset (`auto`, `daylight`, `tungsten`, …). Read back to confirm. |
| `set_awb_lock` | Lock or unlock the white balance that auto white balance has chosen. |
| `set_exposure` | Set ISO, aperture, shutter speed and/or exposure compensation, as far as the mode dial allows. |
| `get_live_view_frame` | One live view JPEG, so the assistant can look at the scene. |
| `start_recording` / `stop_recording` | Movie recording. The tool description tells the assistant to start only when you explicitly ask. |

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

For long recordings, use **M** with a fixed ISO and a fixed Kelvin white balance.

Note on shutter speed: in movie mode the A7 IV lists 1/48 and 1/96 even when the frame rate doesn't use them, and it applies a change as a number of notches counted in that list. A direct jump can therefore overshoot. `set_exposure` corrects this by stepping one notch at a time until it reaches the requested value, and says so if the value isn't available in the current frame rate.

## Flicker

On M or S, a shutter speed that is not a whole number of light pulses (1/120 s with 60 Hz power, 1/100 s with 50 Hz) shows slow rolling dark bands under mains lighting. `camera_status` and `camera_report` warn about it. Use 1/60, 1/30 or 1/120 in 60 Hz countries (US); 1/50, 1/25 or 1/100 with 50 Hz. The A7 IV's own anti-flicker setting is not readable over USB in movie mode.

## How it works

Setting names in the readout come from a table built at build time from the SDK header (`scripts/gen-enums.mjs` → `native/build/sdk-enums.json`, not committed because it is derived from Sony's files). The bridge also has a `get_all` method that returns every property the camera reports.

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

It writes only JSON to stdout. SDK output and logs go to stderr.
