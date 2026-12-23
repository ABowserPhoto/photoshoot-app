import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createServiceRoleClient } from "@/lib/server/supabaseServer";

const PREVIEW_PREFIX = "_edit_previews";
const PREVIEW_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EditPreviewSource = "storage" | "local" | "upload";

export type EditPreviewMeta = {
  filename: string;
  storagePath: string;
  localFolderName: string;
  taskId: string;
  source: EditPreviewSource;
  mimeType: string;
};

export type StoredEditPreview = {
  id: string;
  bytes: Buffer;
  meta: EditPreviewMeta;
  previewUrl: string;
  downloadUrl: string;
};

function assertPreviewId(id: string): string {
  const trimmed = id.trim();
  if (!PREVIEW_ID_RE.test(trimmed)) {
    throw new Error("That preview is no longer available.");
  }
  return trimmed;
}

function bucketName(): string {
  return process.env.SUPABASE_FINALS_BUCKET?.trim() || "finals";
}

function localPreviewDir(): string {
  const dir = path.join(os.tmpdir(), "workflow-edit-previews");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function localImagePath(id: string): string {
  return path.join(localPreviewDir(), id);
}

function localMetaPath(id: string): string {
  return path.join(localPreviewDir(), `${id}.json`);
}

function sameOriginPreviewUrl(id: string): string {
  return `/api/comfy/preview?id=${encodeURIComponent(id)}`;
}

async function signedUrls(
  bucket: string,
  imagePath: string,
  downloadName: string
): Promise<{ previewUrl: string; downloadUrl: string } | null> {
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return null;
  }
  const [inline, download] = await Promise.all([
    supabase.storage.from(bucket).createSignedUrl(imagePath, 60 * 60),
    supabase.storage.from(bucket).createSignedUrl(imagePath, 60 * 60, {
      download: downloadName || true,
    }),
  ]);
  const previewUrl = inline.data?.signedUrl?.trim() ?? "";
  const downloadUrl = download.data?.signedUrl?.trim() || previewUrl;
  if (!previewUrl) {
    return null;
  }
  return { previewUrl, downloadUrl };
}

function writeLocal(id: string, bytes: Buffer, meta: EditPreviewMeta): void {
  fs.writeFileSync(localImagePath(id), bytes);
  fs.writeFileSync(localMetaPath(id), JSON.stringify(meta));
}

function readLocal(id: string): { bytes: Buffer; meta: EditPreviewMeta } | null {
  const imagePath = localImagePath(id);
  const metaPath = localMetaPath(id);
  if (!fs.existsSync(imagePath) || !fs.existsSync(metaPath)) {
    return null;
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as EditPreviewMeta;
  return { bytes: fs.readFileSync(imagePath), meta };
}

function deleteLocal(id: string): void {
  for (const target of [localImagePath(id), localMetaPath(id)]) {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }
}

export async function storeEditPreview(
  id: string,
  bytes: Buffer,
  meta: EditPreviewMeta
): Promise<StoredEditPreview> {
  const previewId = assertPreviewId(id);
  const supabase = createServiceRoleClient();
  if (!supabase) {
    writeLocal(previewId, bytes, meta);
    const previewUrl = sameOriginPreviewUrl(previewId);
    return {
      id: previewId,
      bytes,
      meta,
      previewUrl,
      downloadUrl: previewUrl,
    };
  }

  const imagePath = `${PREVIEW_PREFIX}/${previewId}`;
  const metaPath = `${PREVIEW_PREFIX}/${previewId}.json`;
  const bucket = bucketName();
  const imageUpload = await supabase.storage.from(bucket).upload(imagePath, bytes, {
    contentType: meta.mimeType,
    upsert: true,
  });
  if (imageUpload.error) {
    throw new Error("The preview could not be stored. The original photo was not changed.");
  }
  const metaUpload = await supabase.storage.from(bucket).upload(metaPath, Buffer.from(JSON.stringify(meta)), {
    contentType: "application/json",
    upsert: true,
  });
  if (metaUpload.error) {
    await supabase.storage.from(bucket).remove([imagePath]);
    throw new Error("The preview could not be stored. The original photo was not changed.");
  }
  const signed = await signedUrls(bucket, imagePath, meta.filename);
  const previewUrl = signed?.previewUrl || sameOriginPreviewUrl(previewId);
  return {
    id: previewId,
    bytes,
    meta,
    previewUrl,
    downloadUrl: signed?.downloadUrl || previewUrl,
  };
}

export async function readEditPreview(id: string): Promise<StoredEditPreview | null> {
  const previewId = assertPreviewId(id);
  const local = readLocal(previewId);
  if (local) {
    const previewUrl = sameOriginPreviewUrl(previewId);
    return {
      id: previewId,
      bytes: local.bytes,
      meta: local.meta,
      previewUrl,
      downloadUrl: previewUrl,
    };
  }

  const supabase = createServiceRoleClient();
  if (!supabase) {
    return null;
  }
  const bucket = bucketName();
  const imagePath = `${PREVIEW_PREFIX}/${previewId}`;
  const metaPath = `${PREVIEW_PREFIX}/${previewId}.json`;
  const [imageResult, metaResult] = await Promise.all([
    supabase.storage.from(bucket).download(imagePath),
    supabase.storage.from(bucket).download(metaPath),
  ]);
  if (imageResult.error || !imageResult.data || metaResult.error || !metaResult.data) {
    return null;
  }
  const meta = JSON.parse(await metaResult.data.text()) as EditPreviewMeta;
  const bytes = Buffer.from(await imageResult.data.arrayBuffer());
  const signed = await signedUrls(bucket, imagePath, meta.filename);
  const previewUrl = signed?.previewUrl || sameOriginPreviewUrl(previewId);
  return {
    id: previewId,
    bytes,
    meta,
    previewUrl,
    downloadUrl: signed?.downloadUrl || previewUrl,
  };
}

export async function deleteEditPreview(id: string): Promise<void> {
  let previewId = "";
  try {
    previewId = assertPreviewId(id);
  } catch {
    return;
  }
  deleteLocal(previewId);
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return;
  }
  await supabase.storage
    .from(bucketName())
    .remove([`${PREVIEW_PREFIX}/${previewId}`, `${PREVIEW_PREFIX}/${previewId}.json`]);
}
