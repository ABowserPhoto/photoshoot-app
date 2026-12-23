import fs from "node:fs";
import path from "node:path";

import { editedSiblingName } from "@/lib/comfy/editedSiblingName";
import type { EditPreviewMeta } from "@/lib/comfy/editPreviewStore";
import { PHOTOS_ROOT } from "@/lib/photosPaths";
import { sanitizeStoragePath } from "@/lib/sanitizeStoragePath.mjs";
import { createServiceRoleClient } from "@/lib/server/supabaseServer";

const FINALS_BUCKET = process.env.SUPABASE_FINALS_BUCKET?.trim() || "finals";

export type SavedEdit = {
  newFilename: string;
  newPhotoUrl: string;
  location: "storage" | "local" | "studio";
};

function finalsBucket(): string {
  return process.env.SUPABASE_FINALS_BUCKET?.trim() || FINALS_BUCKET;
}

function isSafeFolder(folder: string): boolean {
  return Boolean(folder) && !folder.includes("..") && !/[<>:"|?*]/.test(folder);
}

export function localMergedFile(folder: string, filename: string): string | null {
  if (!isSafeFolder(folder)) {
    return null;
  }
  const safeFile = path.basename(filename.trim());
  if (!safeFile || safeFile === "." || safeFile === "..") {
    return null;
  }
  const root = path.resolve(PHOTOS_ROOT);
  const target = path.resolve(root, folder, "3_Merged", safeFile);
  if (!target.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
    return null;
  }
  return target;
}

function storageParent(storagePath: string): { prefix: string; filename: string } | null {
  const safe = sanitizeStoragePath(storagePath);
  if (!safe || safe.startsWith("_edit_previews/") || safe.startsWith("_studio_edits/")) {
    return null;
  }
  const filename = safe.split("/").at(-1) ?? "";
  const prefix = safe.split("/").slice(0, -1).join("/");
  if (!filename || !prefix) {
    return null;
  }
  return { prefix, filename };
}

async function listStorageNames(prefix: string): Promise<string[]> {
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return [];
  }
  const { data, error } = await supabase.storage.from(finalsBucket()).list(prefix, { limit: 1000 });
  if (error || !data) {
    return [];
  }
  return data.map((entry) => entry.name).filter((name): name is string => Boolean(name));
}

function listLocalNames(directory: string): string[] {
  if (!fs.existsSync(directory)) {
    return [];
  }
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

async function uploadStorageObject(objectPath: string, bytes: Buffer, mimeType: string): Promise<string> {
  const supabase = createServiceRoleClient();
  if (!supabase) {
    throw new Error("Photo storage is not configured, so the edit was not saved. The original was not changed.");
  }
  const safePath = sanitizeStoragePath(objectPath);
  const { error } = await supabase.storage.from(finalsBucket()).upload(safePath, bytes, {
    contentType: mimeType,
    upsert: false,
  });
  if (error) {
    throw new Error("The edited photo could not be saved. The original was not changed.");
  }
  const { data } = supabase.storage.from(finalsBucket()).getPublicUrl(safePath);
  return data.publicUrl;
}

function writeLocalFile(targetPath: string, bytes: Buffer): void {
  const directory = path.dirname(targetPath);
  const root = path.resolve(PHOTOS_ROOT);
  if (!targetPath.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
    throw new Error("Refusing to save outside the photo library.");
  }
  fs.mkdirSync(directory, { recursive: true });
  if (fs.existsSync(targetPath)) {
    throw new Error("Refusing to overwrite an existing photo.");
  }
  fs.writeFileSync(targetPath, bytes);
}

export async function saveEditedSibling(bytes: Buffer, meta: EditPreviewMeta): Promise<SavedEdit> {
  const originalName = path.basename(meta.filename.trim());
  if (!originalName) {
    throw new Error("The original filename is missing, so the edit was not saved.");
  }

  const storage = meta.storagePath ? storageParent(meta.storagePath) : null;
  const localOriginal = meta.localFolderName ? localMergedFile(meta.localFolderName, originalName) : null;
  const localExists = Boolean(localOriginal && fs.existsSync(localOriginal) && fs.statSync(localOriginal).isFile());

  if (meta.source === "storage" || (storage && meta.source !== "upload")) {
    if (!storage) {
      throw new Error("The original folder could not be found, so the edit was not saved. The original was not changed.");
    }
    const taken = await listStorageNames(storage.prefix);
    const sibling = editedSiblingName(storage.filename, taken);
    if (sibling.toLowerCase() === storage.filename.toLowerCase()) {
      throw new Error("Refusing to overwrite the original photo.");
    }
    const objectPath = sanitizeStoragePath(`${storage.prefix}/${sibling}`);
    const publicUrl = await uploadStorageObject(objectPath, bytes, meta.mimeType);
    if (localExists && localOriginal) {
      const localNames = listLocalNames(path.dirname(localOriginal));
      const localSibling = editedSiblingName(path.basename(localOriginal), localNames);
      const localTarget = path.join(path.dirname(localOriginal), localSibling);
      if (localTarget !== localOriginal && !fs.existsSync(localTarget)) {
        writeLocalFile(localTarget, bytes);
      }
    }
    return { newFilename: sibling, newPhotoUrl: publicUrl, location: "storage" };
  }

  if ((meta.source === "local" || localExists) && localOriginal) {
    const localNames = listLocalNames(path.dirname(localOriginal));
    const sibling = editedSiblingName(path.basename(localOriginal), localNames);
    const target = path.join(path.dirname(localOriginal), sibling);
    if (path.basename(target).toLowerCase() === path.basename(localOriginal).toLowerCase()) {
      throw new Error("Refusing to overwrite the original photo.");
    }
    writeLocalFile(target, bytes);
    return {
      newFilename: sibling,
      newPhotoUrl: `/api/local-image?path=${encodeURIComponent(target)}`,
      location: "local",
    };
  }

  const supabase = createServiceRoleClient();
  if (supabase) {
    const taken = await listStorageNames("_studio_edits");
    const studioName = editedSiblingName(originalName, taken);
    const objectPath = sanitizeStoragePath(`_studio_edits/${studioName}`);
    const publicUrl = await uploadStorageObject(objectPath, bytes, meta.mimeType);
    return { newFilename: studioName, newPhotoUrl: publicUrl, location: "studio" };
  }

  const configured = process.env.AI_PHOTOS_DIR?.trim();
  const aiDir =
    configured && !(process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(configured))
      ? path.resolve(configured)
      : path.resolve(process.cwd(), "AIPhotos");
  fs.mkdirSync(aiDir, { recursive: true });
  const taken = listLocalNames(aiDir);
  const sibling = editedSiblingName(originalName, taken);
  const target = path.join(aiDir, sibling);
  fs.writeFileSync(target, bytes);
  return {
    newFilename: sibling,
    newPhotoUrl: `/api/local-image?path=${encodeURIComponent(target)}`,
    location: "studio",
  };
}
