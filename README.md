# sony-camera-mcp

Let an AI assistant control your Sony camera over USB. sony-camera-mcp is an [MCP](https://modelcontextprotocol.io) server for macOS that uses Sony's official Camera Remote SDK. Once it's set up, you can ask an assistant such as Claude to read and change camera settings, look through the live view, take photos, start and stop recordings, and copy files off the card.

It was built and tested with a Sony A7 IV (ILCE-7M4) on an Apple silicon Mac. Other cameras that Sony's SDK supports should work too, but haven't been tested.

> **Camera warranty:** Sony's SDK license says that using a camera with an app built on its SDK puts the camera outside Sony's manufacturer warranty, as Sony specifies for that camera. Only use this with a camera if you accept that. See [NOTICE.md](NOTICE.md).

This project is not made or endorsed by Sony.

## What you need

- A Mac with Apple silicon or Intel, running macOS 14 or later (Sony tests its SDK on macOS 14, 15 and 26).
- Apple's Command Line Tools. Run `xcode-select --install` in Terminal if you don't have them. Full Xcode is not needed.
- Node.js 22 or later. [nvm](https://github.com/nvm-sh/nvm) is an easy way to install it: `nvm install 22`.
- Sony's Camera Remote SDK for macOS (free, see step 1).
- A supported Sony camera and a USB cable that carries data.

## Setup

### 1. Get Sony's SDK

Sony doesn't allow the SDK to be shared, so you have to download it yourself.

1. Go to https://www.sony.net/CameraRemoteSDK/ and use the "Apply for Camera Remote SDK" link for your region. Sony asks you to fill in a short form and agree to its license.
2. Download the **macOS** package. It is a zip named like `CrSDK_v2.02.00_..._Mac.zip`.
3. Unzip it. You get a folder named like `CrSDK_v2.02.00_20260610a_Mac`.

### 2. Download and build this project

```sh
git clone https://github.com/dutgriff/sony-camera-mcp.git
cd sony-camera-mcp
npm install
SONY_CRSDK_DIR="/path/to/CrSDK_v2.02.00_20260610a_Mac" npm run build
```

Replace the path with the folder you unzipped in step 1. The build copies the parts of the SDK it needs into `native/vendor/`, compiles a small helper program, and compiles the server. It changes nothing in your SDK folder.

Instead of setting `SONY_CRSDK_DIR`, you can put the unzipped SDK folder in a folder named `sdk` next to this project's folder (`../sdk/CrSDK_v…_Mac`).

### 3. Set up the camera

1. Update the camera to its latest firmware.
2. In the camera's menu, set **USB Connection Mode** to **Remote Shooting (PC Remote)**. On the A7 IV it's under Setup → USB. If it's set to "Select When Connect", choose Remote Shooting when the camera asks.
3. Connect the camera to the Mac with USB and turn it on.

### 4. Add it to your AI assistant

**Claude Code:**

```sh
claude mcp add --scope user sony-camera -- "$(pwd)/bin/sony-camera-mcp"
```

Run that inside the project folder. Then start Claude Code and ask something like "What are my camera's current settings?"

**Other MCP clients** (Claude Desktop, Cursor and others) take a JSON entry like this one. Use the full path to the project folder:

```json
{
  "mcpServers": {
    "sony-camera": {
      "command": "/full/path/to/sony-camera-mcp/bin/sony-camera-mcp"
    }
  }
}
```

The `bin/sony-camera-mcp` launcher finds Node through nvm if your client doesn't have it on its PATH.

## Connecting and disconnecting

Only one program can use the camera at a time. The server connects when the assistant first uses a camera tool, and **stays connected until the assistant calls `disconnect_camera` or the server stops**. The server tells the assistant this, and asks it to check with you at the start about when to disconnect. If another session or app can't reach the camera, ask the assistant that has it to disconnect, or quit that assistant.

## Tools

The server is a thin layer over Sony's SDK. It reads and sets what the camera offers, returns the camera's answers and errors as they are, and leaves the reasoning to the assistant.

| Tool | What it does |
|---|---|
| `connect_camera` / `disconnect_camera` | Open or close the connection to the camera. |
| `camera_report` | A readable summary of the main settings, grouped by area. |
| `list_settings` / `get_setting` / `set_setting` | Read or change any of the camera's settings by Sony's name (e.g. `IsoSensitivity`, `FNumber`, `WhiteBalance`). Each comes with Sony's description of the setting and its allowed values. |
| `get_live_view_frame` | One frame from the live view, so the assistant can see the scene. |
| `half_press` | Half-presses the shutter to focus and reports the focus state. |
| `start_recording` / `stop_recording` | Start or stop movie recording. |
| `control_<Name>` | One tool per camera action Sony's SDK offers, such as `control_Release` (take a photo), `control_S1Button`, `control_NearFar` (move focus), `control_AFAreaPosition` and `control_ZoomOperation`. |
| `get_post_view_image` | The image of the last photo taken (needs `StillImageStoreDestination` to include the computer). |
| `set_connection_mode` | Switch between normal remote control and "remote transfer" mode, which also gives access to the card. Live view isn't available in remote transfer mode on the A7 IV. |
| `list_card_contents` / `get_card_preview` / `download_card_file` | Browse the memory card, see thumbnails, and copy files to `~/Downloads`. |

## Turned off for safety

These actions are disabled on purpose, so an assistant can't erase or reset anything by mistake: deleting files, formatting a card, all resets, power off, pixel mapping, sensor cleaning, and the camera button and menu-key presses that could reach them. The assistant is told they are disabled and that you have to do them on the camera. The code is still there: `src/disabled.ts` lists each one with the reason. To turn one back on, remove its line and rebuild.

## Troubleshooting

- **"No camera found"**: check the camera is on, the cable carries data, and USB Connection Mode is Remote Shooting. Tap the shutter button to wake the camera.
- **"Connect_TimeOut" or "held by another process"**: another program has the camera. The error names it.
  - `sony-bridge`: another sony-camera-mcp session is still connected. Ask it to disconnect, or quit it.
  - `ptpcamerad` for Preview (or Photos, Image Capture): macOS has claimed the camera for that app. Quit that app (Cmd-Q), then try again. Preview does this whenever it's open while the camera is plugged in.
- **A setting won't change**: many settings depend on the camera's mode dial and photo/movie switch. `get_setting` shows whether the camera currently allows a change.

## For developers

- `npm run smoke` checks the server against a connected camera without changing anything. `npm run smoke -- --write` also changes a few settings and puts them back. `npm run smoke -- --record` records a 5-second test clip.
- How it works: the MCP server (TypeScript, `src/`) talks to a small C++ helper (`native/src/bridge.cpp`) over stdin/stdout, one JSON message per line, and the helper calls Sony's SDK. When the server stops, the helper disconnects from the camera.

## License

MIT, see [LICENSE](LICENSE). Sony's SDK is covered by Sony's own license, and is not included here. See [NOTICE.md](NOTICE.md).
