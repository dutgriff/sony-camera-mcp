// Card files through the SDK's remote transfer APIs (CrSdkControlMode_RemoteTransfer).
// Downloads go only to ~/Downloads, the directory the owner designated for media transfers.
import { homedir } from "node:os";
import { join } from "node:path";
import type { BridgeClient } from "./bridge.js";
import type { Camera } from "./camera.js";
import { getEnums } from "./sdkdocs.js";

export const DOWNLOAD_DIR = join(homedir(), "Downloads");

type ContentFile = { fileId: number; path: string; format: number; size: number };
type Content = { contentId: number; created: string; groupType: number; protected: boolean; files: ContentFile[] };

export async function listContents(camera: Camera, bridge: BridgeClient, slot: number, offset = 0, limit = 100): Promise<string> {
  await camera.ensureConnected();
  const { contents } = await bridge.call<{ contents: Content[] }>("contents", { slot }, 60000);
  const formats = getEnums().CrContentsFile_FileFormat ?? {};
  const lines = contents.slice(offset, offset + limit).map((c) => {
    const files = c.files
      .map((f) => `fileId ${f.fileId} ${f.path} (${formats[String(f.format)] ?? f.format}, ${f.size} bytes)`)
      .join("; ");
    return `contentId ${c.contentId} | created ${c.created} (camera local time) | protected ${c.protected} | ${files}`;
  });
  const shown = lines.length ? `items ${offset + 1}-${offset + lines.length}` : "none in this page";
  return `Slot ${slot}: ${contents.length} content item(s), in the order the camera lists them; ${shown}\n${lines.join("\n")}`;
}

export async function downloadFile(camera: Camera, bridge: BridgeClient, slot: number, contentId: number, fileId: number): Promise<string> {
  await camera.ensureConnected();
  const r = await bridge.call<{ ok: boolean; notify: string; file: string }>(
    "download",
    { slot, contentId, fileId, dir: DOWNLOAD_DIR },
    15 * 60 * 1000,
  );
  return r.ok ? `Downloaded to ${r.file || DOWNLOAD_DIR}.` : `Download not completed. Camera reported: ${r.notify}.`;
}

export async function preview(
  camera: Camera,
  bridge: BridgeClient,
  slot: number,
  contentId: number,
  fileId: number,
  type: "thumbnail" | "screennail",
): Promise<{ data: string; mimeType: string; bytes: number }> {
  await camera.ensureConnected();
  return bridge.call("preview", { slot, contentId, fileId, type }, 60000);
}

export async function deleteContent(camera: Camera, bridge: BridgeClient, slot: number, contentId: number): Promise<string> {
  await camera.ensureConnected();
  await bridge.call("delete", { slot, contentId }, 60000);
  return `Deleted contentId ${contentId} from slot ${slot}.`;
}
