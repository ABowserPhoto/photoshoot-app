import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

import { readComfyUploadFilename } from "@/lib/comfy/comfyImageName";
import { resolveSourceImagePath } from "@/lib/comfy/resolveSourceImagePath";
import { stageComfyInputBytes, stageComfyInputFile } from "@/lib/comfy/stageComfyInput";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
  _meta?: { title?: string };
};

function loadImageToVideoWorkflowTemplate(): Record<string, WorkflowNode> {
  const workflowPath = path.join(process.cwd(), "lib", "comfy", "image2VideoWorkflow.json");
  const raw = fs.readFileSync(workflowPath, "utf8");
  return JSON.parse(raw) as Record<string, WorkflowNode>;
}

function random15DigitInteger(): number {
  return Math.floor(100_000_000_000_000 + Math.random() * 900_000_000_000_000);
}

export async function POST(request: Request) {
  const staff = await assertPhotoEditStaff();
  if (!staff.ok) {
    return NextResponse.json({ error: staff.error }, { status: staff.status });
  }

  try {
    const formData = await request.formData();
    const filenameEntry = formData.get("filename");
    const promptEntry = formData.get("prompt");
    const taskIdEntry = formData.get("taskId") ?? formData.get("task_id");
    const imageEntry = formData.get("image") ?? formData.get("imageFile");
    const filename = typeof filenameEntry === "string" ? filenameEntry.trim() : "";
    const prompt = typeof promptEntry === "string" ? promptEntry.trim() : "";
    const taskId = typeof taskIdEntry === "string" ? taskIdEntry.trim() : "";
    const uploadedImageName = readComfyUploadFilename(formData.get("comfyImageName"));

    let comfyInputFilename = uploadedImageName;
    if (!comfyInputFilename && imageEntry instanceof File && imageEntry.size > 0) {
      const bytes = Buffer.from(await imageEntry.arrayBuffer());
      const uploadName = imageEntry.name?.trim() || `temp_image_to_video_${Date.now()}.png`;
      comfyInputFilename = await stageComfyInputBytes(bytes, uploadName);
    }
    if (!comfyInputFilename && filename) {
      try {
        const sourceImagePath = resolveSourceImagePath(filename, taskId);
        const sourceExt = path.extname(sourceImagePath).toLowerCase() || ".jpg";
        const stagedName = `temp_image_to_video_${Date.now()}_${randomUUID().slice(0, 8)}${sourceExt}`;
        comfyInputFilename = await stageComfyInputFile(sourceImagePath, stagedName);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "The source image is not on this server.";
        console.error("[comfy/image-to-video] local source unavailable:", detail);
        return NextResponse.json(
          {
            error: "Upload a source image for Image to Video. Local photo folders are not available on this server.",
          },
          { status: 400 }
        );
      }
    }
    if (!comfyInputFilename) {
      return NextResponse.json(
        { error: "Upload a source image for Image to Video. filename alone is only available on the studio computer." },
        { status: 400 }
      );
    }

    const workflow = loadImageToVideoWorkflowTemplate();
    const loadImageNode = workflow["52"];
    const promptNode = workflow["6"];
    const samplerNode = workflow["3"];
    if (!loadImageNode?.inputs || !promptNode?.inputs || !samplerNode?.inputs) {
      return NextResponse.json(
        { error: "Image-to-video workflow template missing required nodes: 52, 6, or 3." },
        { status: 500 }
      );
    }

    loadImageNode.inputs.image = comfyInputFilename;
    promptNode.inputs.text = prompt;
    samplerNode.inputs.seed = random15DigitInteger();

    const response = await fetchWithTimeout(
      `${resolveComfyBaseUrl()}/prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: workflow,
          client_id: randomUUID(),
        }),
      },
      15_000
    );
    const payload = (await response.json().catch(() => null)) as
      | {
          prompt_id?: string;
          error?: unknown;
          detail?: unknown;
        }
      | null;

    if (!response.ok) {
      return NextResponse.json(
        {
          error:
            (typeof payload?.detail === "string" && payload.detail) ||
            (typeof payload?.error === "string" && payload.error) ||
            `ComfyUI request failed (${response.status}).`,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      prompt_id: payload?.prompt_id ?? null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to trigger image-to-video workflow.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
