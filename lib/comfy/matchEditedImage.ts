import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

import { extensionMatchingOriginal } from "@/lib/comfy/editedSiblingName";

export type MatchedImageFormat = "jpeg" | "png" | "webp" | "tiff";

export type MatchedEdit = {
  bytes: Buffer;
  width: number;
  height: number;
  format: MatchedImageFormat;
  extension: string;
  mimeType: string;
};

const MIME: Record<MatchedImageFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  tiff: "image/tiff",
};

export function formatFromOriginal(format: string | undefined, filename: string): MatchedImageFormat {
  const normalized = (format ?? "").toLowerCase();
  switch (normalized) {
    case "jpeg":
    case "jpg":
      return "jpeg";
    case "png":
      return "png";
    case "webp":
      return "webp";
    case "tiff":
    case "tif":
      return "tiff";
    default:
      break;
  }
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".png":
      return "png";
    case ".webp":
      return "webp";
    case ".tif":
    case ".tiff":
      return "tiff";
    case ".jpg":
    case ".jpeg":
      return "jpeg";
    default:
      return "jpeg";
  }
}

function mimeFor(format: MatchedImageFormat): string {
  switch (format) {
    case "jpeg":
    case "png":
    case "webp":
    case "tiff":
      return MIME[format];
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}

/**
 * Scale the ComfyUI result back to the original's oriented pixel size and
 * encode it in the original format. EXIF orientation is baked into the pixels
 * so viewers do not rotate the file a second time. ICC is reattached when the
 * original has a profile.
 */
export async function encodeEditedToMatch(original: Buffer, edited: Buffer, originalFilename: string): Promise<MatchedEdit> {
  const sourceMeta = await sharp(original, { failOn: "none" }).metadata();
  const oriented = await sharp(original, { failOn: "none" }).rotate().toBuffer();
  const orientedMeta = await sharp(oriented).metadata();
  const width = orientedMeta.width ?? sourceMeta.width ?? 0;
  const height = orientedMeta.height ?? sourceMeta.height ?? 0;
  if (!width || !height) {
    throw new Error("Could not read the original photo's pixel size.");
  }

  const format = formatFromOriginal(sourceMeta.format, originalFilename);
  const extension = extensionMatchingOriginal(format, originalFilename);
  let pipeline = sharp(edited, { failOn: "none" }).rotate().resize(width, height, {
    fit: "fill",
    kernel: "lanczos3",
  });

  const icc = sourceMeta.icc;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-icc-"));
  try {
    if (icc && icc.length > 0) {
      const iccPath = path.join(tempDir, "profile.icc");
      fs.writeFileSync(iccPath, icc);
      pipeline = pipeline.withIccProfile(iccPath);
    } else if (sourceMeta.density) {
      pipeline = pipeline.withMetadata({ density: sourceMeta.density });
    }

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality: 95, chromaSubsampling: "4:4:4" });
        break;
      case "png":
        pipeline = pipeline.png();
        break;
      case "webp":
        pipeline = pipeline.webp({ quality: 95 });
        break;
      case "tiff":
        pipeline = pipeline.tiff({ compression: "lzw" });
        break;
      default: {
        const exhaustive: never = format;
        throw new Error(`Unsupported image format ${String(exhaustive)}.`);
      }
    }

    const bytes = await pipeline.toBuffer();
    return { bytes, width, height, format, extension, mimeType: mimeFor(format) };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
