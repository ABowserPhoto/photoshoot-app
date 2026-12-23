import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  ComfyClientError,
  fetchComfyViewImage,
  usableLocalComfyOutputDir,
  type ComfyOutputImage,
} from "@/lib/comfy/comfyClient";
import { storeEditPreview, type EditPreviewMeta, type EditPreviewSource } from "@/lib/comfy/editPreviewStore";
import { comfyRunsRemotely } from "@/lib/comfy/resolveComfyBaseUrl";

/** Stay under Vercel's buffered serverless response limit. */
const BUFFERED_RESPONSE_LIMIT = 4 * 1024 * 1024;

export type ComfyHistoryFile = {
  filename?: string;
  subfolder?: string;
  type?: string;
};

export type ComfyHistoryNode = {
  images?: ComfyHistoryFile[];
  gifs?: ComfyHistoryFile[];
  videos?: ComfyHistoryFile[];
};

export type ComfyHistoryEntry = {
  outputs?: Record<string, ComfyHistoryNode>;
};

export type DeliveredComfyOutput = {
  previewUrl: string;
  downloadUrl: string;
  previewId: string | null;
  contentType: string;
  mediaType: "image" | "video";
};

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
};

export function contentTypeForFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export function mediaTypeForFilename(filename: string): "image" | "video" {
  const contentType = contentTypeForFilename(filename);
  return contentType.startsWith("video/") ? "video" : "image";
}

function normalizeFile(file: ComfyHistoryFile | undefined): ComfyOutputImage | null {
  const filename = file?.filename?.trim() ?? "";
  if (!filename || /[\\/]/.test(filename) || filename.includes("..")) {
    return null;
  }
  return {
    filename,
    subfolder: (file?.subfolder ?? "").trim(),
    type: (file?.type ?? "output").trim() || "output",
  };
}

function collectOutputs(entry: ComfyHistoryEntry): ComfyOutputImage[] {
  const found: ComfyOutputImage[] = [];
  for (const node of Object.values(entry.outputs ?? {})) {
    for (const bucket of [node.videos, node.gifs, node.images]) {
      for (const item of bucket ?? []) {
        const normalized = normalizeFile(item);
        if (normalized) {
          found.push(normalized);
        }
      }
    }
  }
  return found;
}

/** Prefer a video/gif file when the workflow produced one, otherwise the first image. */
export function findHistoryMedia(entry: ComfyHistoryEntry): ComfyOutputImage | null {
  const outputs = collectOutputs(entry);
  return outputs.find((item) => mediaTypeForFilename(item.filename) === "video") ?? outputs[0] ?? null;
}

export function comfyViewAppPath(output: ComfyOutputImage, download = false): string {
  const params = new URLSearchParams({
    filename: output.filename,
    subfolder: output.subfolder,
    type: output.type || "output",
  });
  if (download) {
    params.set("download", "1");
  }
  return `/api/comfy/view?${params.toString()}`;
}

function copyLocalOutput(promptId: string, output: ComfyOutputImage): string | null {
  const outputDir = usableLocalComfyOutputDir();
  if (!outputDir) {
    return null;
  }
  const subfolder = output.subfolder.replace(/\\/g, "/");
  if (subfolder.split("/").some((part) => !part || part === "." || part === "..")) {
    if (subfolder) {
      return null;
    }
  }
  const sourcePath = path.resolve(outputDir, subfolder, path.basename(output.filename));
  const rootPrefix = outputDir.toLowerCase() + path.sep;
  if (!sourcePath.toLowerCase().startsWith(rootPrefix)) {
    return null;
  }
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    return null;
  }
  try {
    const projectRoot = [process.cwd()].join("");
    const tempDir = path.join(projectRoot, "public", "temp_ai");
    fs.mkdirSync(tempDir, { recursive: true });
    const copiedName = `${promptId}_${path.basename(output.filename)}`.replace(/[^a-zA-Z0-9._-]/g, "_");
    const destinationPath = path.join(tempDir, copiedName);
    fs.copyFileSync(sourcePath, destinationPath);
    return `/temp_ai/${encodeURIComponent(copiedName)}`;
  } catch {
    return null;
  }
}

export type DeliverMetaInput = {
  filename?: string;
  storagePath?: string;
  localFolderName?: string;
  taskId?: string;
  source?: EditPreviewSource;
};

function buildMeta(output: ComfyOutputImage, contentType: string, meta: DeliverMetaInput | undefined): EditPreviewMeta {
  const filename = path.basename((meta?.filename || output.filename).trim()) || output.filename;
  const storagePath = meta?.storagePath?.trim() ?? "";
  const localFolderName = meta?.localFolderName?.trim() ?? "";
  const source: EditPreviewSource =
    meta?.source ?? (storagePath ? "storage" : localFolderName ? "local" : "upload");
  return {
    filename,
    storagePath,
    localFolderName,
    taskId: meta?.taskId?.trim() ?? "",
    source,
    mimeType: contentType,
  };
}

export async function deliverComfyOutput(options: {
  promptId: string;
  output: ComfyOutputImage;
  bytes?: Buffer;
  meta?: DeliverMetaInput;
}): Promise<DeliveredComfyOutput | null> {
  const contentType = contentTypeForFilename(options.output.filename);
  const mediaType = mediaTypeForFilename(options.output.filename);
  const streamUrl = comfyViewAppPath(options.output);
  const streamDownloadUrl = comfyViewAppPath(options.output, true);

  if (!comfyRunsRemotely() && usableLocalComfyOutputDir()) {
    const localUrl = copyLocalOutput(options.promptId, options.output);
    if (!localUrl) {
      return null;
    }
    return {
      previewUrl: localUrl,
      downloadUrl: localUrl,
      previewId: null,
      contentType,
      mediaType,
    };
  }

  const bytes = options.bytes ?? (await fetchComfyViewImage(options.output));
  const onVercel = process.env.VERCEL === "1";
  try {
    const stored = await storeEditPreview(randomUUID(), bytes, buildMeta(options.output, contentType, options.meta));
    const hosted = stored.previewUrl.startsWith("http://") || stored.previewUrl.startsWith("https://");
    const tooBigForFunction = bytes.length > BUFFERED_RESPONSE_LIMIT;
    if (hosted || (!onVercel && !tooBigForFunction)) {
      return {
        previewUrl: stored.previewUrl,
        downloadUrl: hosted ? stored.downloadUrl : streamDownloadUrl,
        previewId: stored.id,
        contentType,
        mediaType,
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "preview store failed";
    console.error("[comfy] preview store failed:", message);
  }

  return {
    previewUrl: streamUrl,
    downloadUrl: streamDownloadUrl,
    previewId: null,
    contentType,
    mediaType,
  };
}

export function isComfyNotReady(error: unknown): boolean {
  return error instanceof ComfyClientError && (error.failure.httpStatus === 404 || error.failure.httpStatus === 202);
}
