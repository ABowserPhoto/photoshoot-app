import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { NextResponse } from "next/server";

import { ComfyClientError, fetchComfyViewImage, queueComfyPrompt, uploadBufferToComfy, waitForComfyOutput } from "@/lib/comfy/comfyClient";
import { copyOriginalMetadata } from "@/lib/comfy/copyOriginalMetadata";
import { storeEditPreview, type EditPreviewSource } from "@/lib/comfy/editPreviewStore";
import { encodeEditedToMatch } from "@/lib/comfy/matchEditedImage";
import { parseObjectRemovalMode, validateObjectRemovalRequest } from "@/lib/comfy/objectRemovalOptions";
import { buildObjectRemovalWorkflow, prepareObjectRemovalInputs } from "@/lib/comfy/objectRemovalWorkflow";
import { localMergedFile } from "@/lib/comfy/saveEditedSibling";
import { sanitizeStoragePath } from "@/lib/sanitizeStoragePath.mjs";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";
import { createServiceRoleClient } from "@/lib/server/supabaseServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const FINALS_BUCKET = process.env.SUPABASE_FINALS_BUCKET?.trim() || "finals";

function readField(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

async function readBlob(value: FormDataEntryValue | null): Promise<Buffer | null> {
  if (!value || typeof value === "string") {
    return null;
  }
  const bytes = Buffer.from(await value.arrayBuffer());
  return bytes.length > 0 ? bytes : null;
}

async function resolveFolder(folder: string, taskId: string): Promise<string> {
  if (folder) {
    return folder;
  }
  if (!taskId) {
    return "";
  }
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return "";
  }
  const { data } = await supabase.from("tasks").select("local_folder_name").eq("id", taskId).maybeSingle();
  const value = (data as { local_folder_name?: unknown } | null)?.local_folder_name;
  return typeof value === "string" ? value.trim() : "";
}

async function downloadStorage(storagePath: string): Promise<Buffer | null> {
  const safe = sanitizeStoragePath(storagePath);
  if (!safe || safe.startsWith("_edit_previews/") || safe.startsWith("_studio_edits/")) {
    return null;
  }
  const supabase = createServiceRoleClient();
  if (!supabase) {
    return null;
  }
  const { data, error } = await supabase.storage.from(FINALS_BUCKET).download(safe);
  if (error || !data) {
    return null;
  }
  return Buffer.from(await data.arrayBuffer());
}

function jsonError(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return jsonError(staff.error, staff.status);
  }

  try {
    const form = await request.formData();
    const modeField = readField(form, "mode");
    const prompt = readField(form, "prompt");
    const fillPrompt = readField(form, "fillPrompt");
    const filename = path.basename(readField(form, "filename") || "photo.jpg");
    const storagePath = readField(form, "storagePath");
    const taskId = readField(form, "taskId");
    const requestedFolder = readField(form, "localFolderName");
    const uploaded = await readBlob(form.get("image"));
    const mask = parseObjectRemovalMode(modeField) === "mask" ? await readBlob(form.get("mask")) : null;
    const validated = validateObjectRemovalRequest({
      mode: modeField,
      quality: readField(form, "quality"),
      prompt,
      fillPrompt,
      hasMask: Boolean(mask),
    });
    if (!validated.ok) {
      return jsonError(validated.message, validated.status);
    }
    const { mode, quality } = validated;

    const localFolderName = await resolveFolder(requestedFolder, taskId);
    let original: Buffer | null = null;
    let source: EditPreviewSource = "upload";
    let resolvedStoragePath = "";

    if (storagePath) {
      original = await downloadStorage(storagePath);
      if (original) {
        source = "storage";
        resolvedStoragePath = sanitizeStoragePath(storagePath);
      }
    }
    if (!original && localFolderName) {
      const localPath = localMergedFile(localFolderName, filename);
      if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
        original = fs.readFileSync(localPath);
        source = "local";
      }
    }
    if (!original && uploaded) {
      original = uploaded;
      source = "upload";
    }
    if (!original) {
      return jsonError(
        "Workflow could not read this photo, so nothing was changed. Open it from the shoot’s merged photos and try again.",
        404
      );
    }

    const prepared = await prepareObjectRemovalInputs(original, mask);
    const stamp = `${Date.now()}_${randomUUID().slice(0, 8)}`;
    const comfyImageName = await uploadBufferToComfy(prepared.image, `wf_src_${stamp}.png`);
    const comfyMaskName = prepared.mask
      ? await uploadBufferToComfy(prepared.mask, `wf_mask_${stamp}.png`)
      : "";
    const workflow = buildObjectRemovalWorkflow({
      comfyImageName,
      comfyMaskName,
      prompt: validated.prompt,
      quality,
      fillPrompt: validated.fillPrompt,
    });
    const promptId = await queueComfyPrompt(workflow);
    console.info(
      `[ai-inpaint] prompt_id=${promptId} mode=${mode} quality=${quality} ${prepared.width}x${prepared.height} source=${source} file=${filename}`
    );
    const output = await waitForComfyOutput(promptId);
    const outputBytes = await fetchComfyViewImage(output);
    const matched = await encodeEditedToMatch(original, outputBytes, filename);
    const withMetadata = await copyOriginalMetadata(original, matched.bytes, matched.extension);
    const preview = await storeEditPreview(randomUUID(), withMetadata, {
      filename,
      storagePath: resolvedStoragePath,
      localFolderName,
      taskId,
      source,
      mimeType: matched.mimeType,
    });

    return NextResponse.json({
      success: true,
      previewId: preview.id,
      previewUrl: preview.previewUrl,
      width: matched.width,
      height: matched.height,
      format: matched.format,
    });
  } catch (error) {
    if (error instanceof ComfyClientError) {
      console.error(`[ai-inpaint] ${error.failure.kind}`);
      return jsonError(error.failure.message, error.failure.httpStatus);
    }
    const message = error instanceof Error ? error.message : "Object removal failed. The original photo was not changed.";
    console.error("[ai-inpaint]", message);
    return jsonError(
      message.includes("not changed") ? message : `${message} The original photo was not changed.`,
      400
    );
  }
}
