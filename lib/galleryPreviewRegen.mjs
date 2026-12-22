import fs from "node:fs";
import path from "node:path";

/** RAW extensions that arm the local processing-worker folder watcher. */
export const RAW_PREVIEW_EXTENSIONS = new Set([
  ".nef",
  ".cr2",
  ".cr3",
  ".arw",
  ".dng",
  ".raf",
  ".rw2",
  ".orf",
]);

export const PREVIEW_STORAGE_LIST_PAGE_SIZE = 100;

export function isRawPreviewExtension(fileName) {
  return RAW_PREVIEW_EXTENSIONS.has(path.extname(String(fileName || "")).toLowerCase());
}

export function readNaturallySortedRawPreviewFiles(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }

  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isRawPreviewExtension(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

export function findFirstRawPreviewFileForWorkerTouch(dir) {
  const files = readNaturallySortedRawPreviewFiles(dir);
  return files[0] ?? null;
}

export function readRegenerateRequestedAt(galleryPreviews) {
  if (!galleryPreviews || typeof galleryPreviews !== "object") {
    return null;
  }
  const raw = galleryPreviews.regenerate_requested_at;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed || null;
}

export function isPreviewRegenSuperseded(startedToken, latestToken) {
  const started = typeof startedToken === "string" && startedToken.trim() ? startedToken.trim() : null;
  const latest = typeof latestToken === "string" && latestToken.trim() ? latestToken.trim() : null;
  if (!latest) {
    return false;
  }
  if (!started) {
    return true;
  }
  return latest !== started;
}

export function shouldPersistGalleryPreviews(startedToken, latestToken) {
  return !isPreviewRegenSuperseded(startedToken, latestToken);
}

function normalizeStorageObjectKey(value) {
  return String(value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

function storageObjectBasename(value) {
  const normalized = normalizeStorageObjectKey(value);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

export function previewStorageObjectIsPresent(storagePath, objectNames) {
  const wantedPath = normalizeStorageObjectKey(storagePath);
  const wantedName = storageObjectBasename(storagePath);
  if (!wantedPath || !wantedName) {
    return false;
  }
  const names = objectNames instanceof Set ? objectNames : new Set(objectNames ?? []);
  for (const name of names) {
    const normalized = normalizeStorageObjectKey(name);
    if (!normalized) {
      continue;
    }
    if (normalized === wantedPath || normalized === wantedName || storageObjectBasename(normalized) === wantedName) {
      return true;
    }
  }
  return false;
}

export function shouldReuseExistingPreviewItem(existing, storageObjectNames) {
  if (!existing || typeof existing !== "object") {
    return false;
  }
  if (!existing.previewUrl || !existing.storagePath) {
    return false;
  }
  return previewStorageObjectIsPresent(existing.storagePath, storageObjectNames);
}

export async function listPreviewStorageObjectNames(supabase, bucket, folderPrefix, pageSize = PREVIEW_STORAGE_LIST_PAGE_SIZE) {
  const prefix = String(folderPrefix ?? "").trim();
  const names = [];
  let offset = 0;
  const limit = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : PREVIEW_STORAGE_LIST_PAGE_SIZE;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit,
      offset,
    });
    if (error) {
      throw new Error(error.message || "Failed to list preview storage objects.");
    }
    const page = Array.isArray(data) ? data : [];
    for (const entry of page) {
      const name = typeof entry?.name === "string" ? entry.name.trim() : "";
      if (name) {
        names.push(name);
      }
    }
    if (page.length < limit) {
      break;
    }
    offset += page.length;
  }

  return names;
}

function generateGalleryEnabled(value) {
  return value !== false;
}

/**
 * Decide whether a tasks UPDATE should wake preview sync.
 * `previous` may be incomplete when replica identity is DEFAULT; callers should
 * fill generate_gallery / gallery_previews from the last seen row when needed.
 */
export function shouldQueuePreviewSyncFromTaskUpdate({ previous, next } = {}) {
  if (!next || typeof next !== "object") {
    return { queue: false, reason: null, localFolderName: "" };
  }

  const localFolderName = typeof next.local_folder_name === "string" ? next.local_folder_name.trim() : "";
  if (!localFolderName) {
    return { queue: false, reason: null, localFolderName: "" };
  }

  const nextToken = readRegenerateRequestedAt(next.gallery_previews);
  const previousToken = previous ? readRegenerateRequestedAt(previous.gallery_previews) : null;
  if (nextToken && nextToken !== previousToken) {
    return { queue: true, reason: "regenerate_requested_at", localFolderName };
  }

  if (previous && typeof previous === "object") {
    const previousEnabled = generateGalleryEnabled(previous.generate_gallery);
    const nextEnabled = generateGalleryEnabled(next.generate_gallery);
    if (!previousEnabled && nextEnabled) {
      return { queue: true, reason: "generate_gallery", localFolderName };
    }
  }

  return { queue: false, reason: null, localFolderName };
}

export function mergeTaskPreviewSignal(previous, incoming) {
  const next = incoming && typeof incoming === "object" ? incoming : {};
  const prev = previous && typeof previous === "object" ? previous : {};
  return {
    id: next.id ?? prev.id ?? null,
    local_folder_name:
      typeof next.local_folder_name === "string" && next.local_folder_name.trim()
        ? next.local_folder_name
        : prev.local_folder_name ?? null,
    generate_gallery:
      typeof next.generate_gallery === "boolean" ? next.generate_gallery : prev.generate_gallery,
    gallery_previews:
      next.gallery_previews !== undefined ? next.gallery_previews : prev.gallery_previews,
  };
}
