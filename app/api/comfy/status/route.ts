import { NextResponse } from "next/server";

import {
  deliverComfyOutput,
  findHistoryMedia,
  isComfyNotReady,
  type ComfyHistoryEntry,
} from "@/lib/comfy/deliverComfyOutput";
import type { EditPreviewSource } from "@/lib/comfy/editPreviewStore";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function queryValue(searchParams: URLSearchParams, key: string): string {
  const value = searchParams.get(key);
  return typeof value === "string" ? value.trim() : "";
}

export async function GET(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }

  try {
    const { searchParams } = new URL(request.url);
    const promptId = queryValue(searchParams, "prompt_id");
    if (!promptId) {
      return NextResponse.json({ error: "prompt_id is required." }, { status: 400 });
    }

    const historyUrl = `${resolveComfyBaseUrl()}/history/${encodeURIComponent(promptId)}`;
    const historyResponse = await fetchWithTimeout(historyUrl, { cache: "no-store" }, 20_000);
    if (!historyResponse.ok) {
      if (historyResponse.status === 404) {
        return NextResponse.json({ status: "processing" });
      }
      return NextResponse.json(
        { error: `Failed to fetch ComfyUI history (${historyResponse.status}).` },
        { status: 502 }
      );
    }

    const historyPayload = (await historyResponse.json().catch(() => null)) as
      | Record<string, ComfyHistoryEntry>
      | null;
    const entry = historyPayload?.[promptId];
    if (!entry?.outputs || Object.keys(entry.outputs).length === 0) {
      return NextResponse.json({ status: "processing" });
    }

    const output = findHistoryMedia(entry);
    if (!output?.filename) {
      return NextResponse.json({ status: "processing" });
    }

    const storagePath = queryValue(searchParams, "storagePath");
    const localFolderName = queryValue(searchParams, "localFolderName");
    const source: EditPreviewSource = storagePath ? "storage" : localFolderName ? "local" : "upload";
    let delivered;
    try {
      delivered = await deliverComfyOutput({
        promptId,
        output,
        meta: {
          filename: queryValue(searchParams, "filename") || output.filename,
          storagePath,
          localFolderName,
          taskId: queryValue(searchParams, "taskId") || queryValue(searchParams, "task_id"),
          source,
        },
      });
    } catch (error) {
      if (isComfyNotReady(error)) {
        return NextResponse.json({ status: "processing" });
      }
      throw error;
    }
    if (!delivered) {
      return NextResponse.json({ status: "processing" });
    }

    return NextResponse.json({
      status: "completed",
      previewUrl: delivered.previewUrl,
      downloadUrl: delivered.downloadUrl,
      previewId: delivered.previewId,
      contentType: delivered.contentType,
      mediaType: delivered.mediaType,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to check ComfyUI job status.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
