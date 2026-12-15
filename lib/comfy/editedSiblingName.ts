import path from "node:path";

const EDITED_TAIL = /-edited(?:-\d+)?$/i;

export function extensionMatchingOriginal(format: "jpeg" | "png" | "webp" | "tiff", originalFilename: string): string {
  const ext = path.extname(originalFilename).toLowerCase();
  switch (format) {
    case "jpeg":
      return ext === ".jpeg" || ext === ".jpg" ? ext : ".jpg";
    case "png":
      return ".png";
    case "webp":
      return ".webp";
    case "tiff":
      return ext === ".tiff" || ext === ".tif" ? ext : ".tif";
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}

/**
 * Next to the original, never the original's own name.
 * photo.jpg → photo-edited.jpg, then photo-edited-2.jpg, and so on.
 */
export function editedSiblingName(originalFilename: string, taken: readonly string[]): string {
  const safe = path.basename(originalFilename.trim());
  const ext = path.extname(safe);
  const stem = path.basename(safe, ext);
  if (!stem || !ext) {
    throw new Error("The original filename needs a name and an extension.");
  }
  const baseStem = stem.replace(EDITED_TAIL, "") || stem;
  const takenSet = new Set(taken.map((name) => name.toLowerCase()));
  const originalKey = safe.toLowerCase();
  const first = `${baseStem}-edited${ext}`;
  if (first.toLowerCase() !== originalKey && !takenSet.has(first.toLowerCase())) {
    return first;
  }
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${baseStem}-edited-${index}${ext}`;
    if (candidate.toLowerCase() !== originalKey && !takenSet.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  throw new Error("Could not find a free filename next to the original.");
}
