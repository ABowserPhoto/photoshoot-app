import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { uploadBufferToComfy, usableLocalComfyInputDir } from "@/lib/comfy/comfyClient";
import { comfyRunsRemotely } from "@/lib/comfy/resolveComfyBaseUrl";

function localInputDirForWrite(): string | null {
  if (comfyRunsRemotely()) {
    return null;
  }
  const existing = usableLocalComfyInputDir();
  if (existing) {
    return existing;
  }
  const configured = process.env.COMFYUI_INPUT_DIR?.trim();
  if (configured) {
    if (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(configured)) {
      return null;
    }
    return path.resolve(configured);
  }
  if (process.platform !== "win32") {
    return null;
  }
  const root = process.env.COMFYUI_PATH?.trim() || "C:/ComfyUI_windows_portable/ComfyUI";
  return path.resolve(root, "input");
}

function safeUploadName(filename: string): string {
  const base = filename.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "upload.png";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  if (cleaned && /\.[a-z0-9]+$/i.test(cleaned) && !cleaned.includes("..")) {
    return cleaned;
  }
  const ext = path.extname(base).toLowerCase();
  const fallbackExt = ext && /^\.[a-z0-9]+$/i.test(ext) ? ext : ".png";
  return `upload_${Date.now()}_${randomUUID().slice(0, 8)}${fallbackExt}`;
}

function writeLocalInput(bytes: Buffer, filename: string): string | null {
  const inputDir = localInputDirForWrite();
  if (!inputDir) {
    return null;
  }
  const safe = safeUploadName(filename);
  const destination = path.join(inputDir, safe);
  if (!destination.toLowerCase().startsWith(inputDir.toLowerCase() + path.sep)) {
    return null;
  }
  fs.mkdirSync(inputDir, { recursive: true });
  fs.writeFileSync(destination, bytes);
  return safe;
}

/**
 * Put image bytes where ComfyUI can load them.
 * Local Electron writes COMFYUI_INPUT_DIR. The hosted app uploads over HTTP /upload/image.
 */
export async function stageComfyInputBytes(bytes: Buffer, filename: string): Promise<string> {
  if (!bytes.length) {
    throw new Error("The image sent to ComfyUI was empty.");
  }
  if (!comfyRunsRemotely()) {
    const localName = writeLocalInput(bytes, filename);
    if (localName) {
      return localName;
    }
  }
  return uploadBufferToComfy(bytes, safeUploadName(filename));
}

export async function stageComfyInputFile(sourcePath: string, filename?: string): Promise<string> {
  const sourceExt = path.extname(sourcePath).toLowerCase() || ".jpg";
  const preferred =
    filename?.trim() ||
    `temp_${Date.now()}_${randomUUID().slice(0, 8)}${sourceExt}`;
  if (!comfyRunsRemotely()) {
    const inputDir = localInputDirForWrite();
    if (inputDir) {
      const safe = safeUploadName(preferred);
      const destination = path.join(inputDir, safe);
      if (!destination.toLowerCase().startsWith(inputDir.toLowerCase() + path.sep)) {
        throw new Error("Invalid ComfyUI input filename.");
      }
      fs.mkdirSync(inputDir, { recursive: true });
      fs.copyFileSync(sourcePath, destination);
      return safe;
    }
  }
  return stageComfyInputBytes(fs.readFileSync(sourcePath), preferred);
}
