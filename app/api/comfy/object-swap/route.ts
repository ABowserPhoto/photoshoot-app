import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import sharp from "sharp";

import { readComfyUploadFilename } from "@/lib/comfy/comfyImageName";
import { resolveSourceImagePath } from "@/lib/comfy/resolveSourceImagePath";
import { stageComfyInputBytes } from "@/lib/comfy/stageComfyInput";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { assertPhotoEditStaff } from "@/lib/server/assertPhotoEditStaff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const VALID_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"]);
const MAX_FLUX_INPUT_SIZE = 1536;

type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
  _meta?: { title?: string };
};

function loadObjectSwapWorkflowTemplate(): Record<string, WorkflowNode> {
  const workflowPath = path.join(process.cwd(), "lib", "comfy", "flux_fill_inpaint.json");
  const raw = fs.readFileSync(workflowPath, "utf8");
  return JSON.parse(raw) as Record<string, WorkflowNode>;
}

function ensureImageExtension(name: string, fallback = ".png"): string {
  const ext = path.extname(name).toLowerCase();
  return VALID_IMAGE_EXTENSIONS.has(ext) ? ext : fallback;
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
    const maskFileEntry = formData.get("maskFile");
    const filename = typeof filenameEntry === "string" ? filenameEntry.trim() : "";
    const prompt = typeof promptEntry === "string" ? promptEntry.trim() : "";
    const taskId = typeof taskIdEntry === "string" ? taskIdEntry.trim() : "";
    const uploadedImageName = readComfyUploadFilename(formData.get("comfyImageName"));

    if (!filename && !uploadedImageName) {
      return NextResponse.json({ error: "filename or a ComfyUI image upload is required." }, { status: 400 });
    }
    if (!(maskFileEntry instanceof File)) {
      return NextResponse.json({ error: "maskFile is required." }, { status: 400 });
    }

    let mainFilename = uploadedImageName;
    if (!mainFilename) {
      const sourceImagePath = resolveSourceImagePath(filename, taskId);
      const mainExt = path.extname(sourceImagePath).toLowerCase() || ".png";
      const mainName = `temp_object_swap_main_${Date.now()}_${randomUUID().slice(0, 8)}${mainExt}`;
      const mainBytes = await sharp(sourceImagePath)
        .resize({
          width: MAX_FLUX_INPUT_SIZE,
          height: MAX_FLUX_INPUT_SIZE,
          fit: "inside",
          withoutEnlargement: true,
        })
        .toBuffer();
      mainFilename = await stageComfyInputBytes(mainBytes, mainName);
    }

    const maskExt = ensureImageExtension(maskFileEntry.name || "", ".png");
    const maskName = `mask_${Date.now()}_${randomUUID().slice(0, 8)}${maskExt}`;
    const maskBytes = Buffer.from(await maskFileEntry.arrayBuffer());
    const resizedMask = await sharp(maskBytes)
      .resize({
        width: MAX_FLUX_INPUT_SIZE,
        height: MAX_FLUX_INPUT_SIZE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .toBuffer();
    const maskFilename = await stageComfyInputBytes(resizedMask, maskName);

    const workflow = loadObjectSwapWorkflowTemplate();
    const mainLoadNode = workflow["17"];
    const promptNode = workflow["47:23"];
    const samplerNode = workflow["47:3"];
    const inpaintConditioningNode = workflow["47:38"];
    if (!mainLoadNode?.inputs || !promptNode?.inputs || !samplerNode?.inputs || !inpaintConditioningNode?.inputs) {
      return NextResponse.json(
        { error: "Object swap workflow template missing required nodes: 17, 47:23, 47:3, or 47:38." },
        { status: 500 }
      );
    }

    promptNode.inputs.text = prompt;
    samplerNode.inputs.seed = Math.floor(Math.random() * 1_000_000_000_000_000);
    mainLoadNode.inputs.image = mainFilename;

    workflow["999"] = {
      inputs: {
        image: maskFilename,
        channel: "red",
      },
      class_type: "LoadImageMask",
      _meta: { title: "Load Mask" },
    };
    inpaintConditioningNode.inputs.mask = ["999", 0];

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
    const message = error instanceof Error ? error.message : "Failed to trigger object-swap workflow.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
