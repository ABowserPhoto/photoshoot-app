import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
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

function loadTextToPhotoWorkflowTemplate(): Record<string, WorkflowNode> {
  const workflowPath = path.join(process.cwd(), "lib", "comfy", "Text_to_Image.json");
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
    const promptEntry = formData.get("prompt");
    const prompt = typeof promptEntry === "string" ? promptEntry.trim() : "";

    const workflow = loadTextToPhotoWorkflowTemplate();
    const promptNode = workflow["4"];
    const samplerNode = workflow["6"];
    if (!promptNode?.inputs || !samplerNode?.inputs) {
      return NextResponse.json(
        { error: "Text-to-photo workflow template missing required nodes: 4 or 6." },
        { status: 500 }
      );
    }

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
    const message = error instanceof Error ? error.message : "Failed to trigger text-to-photo workflow.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
