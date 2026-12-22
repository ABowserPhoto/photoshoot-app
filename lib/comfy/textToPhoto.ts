import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { deliverComfyOutput, findHistoryMedia, isComfyNotReady } from "@/lib/comfy/deliverComfyOutput";
import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";

const COMFY_BASE_URL = resolveComfyBaseUrl();

type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
  _meta?: { title?: string };
};

type ComfyHistoryEntry = {
  outputs?: Record<string, { images?: Array<{ filename?: string }>; gifs?: Array<{ filename?: string }> }>;
};

function loadTextToPhotoWorkflowTemplate(): Record<string, WorkflowNode> {
  // [cwd].join("") keeps the path opaque to NFT so the project root isn't traced.
  const workflowPath = path.join([process.cwd()].join(""), "lib", "comfy", "Text_to_Image.json");
  const raw = fs.readFileSync(workflowPath, "utf8");
  return JSON.parse(raw) as Record<string, WorkflowNode>;
}

function random15DigitInteger(): number {
  return Math.floor(100_000_000_000_000 + Math.random() * 900_000_000_000_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function triggerTextToPhotoWorkflow(
  prompt: string
): Promise<{ ok: true; promptId: string } | { ok: false; error: string }> {
  const workflow = loadTextToPhotoWorkflowTemplate();
  const promptNode = workflow["4"];
  const samplerNode = workflow["6"];
  if (!promptNode?.inputs || !samplerNode?.inputs) {
    return { ok: false, error: "Text-to-photo workflow template missing required nodes: 4 or 6." };
  }

  promptNode.inputs.text = prompt;
  samplerNode.inputs.seed = random15DigitInteger();

  const response = await fetchWithTimeout(
    `${COMFY_BASE_URL.replace(/\/$/, "")}/prompt`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: workflow,
        client_id: randomUUID(),
      }),
    },
    20_000
  );
  const payload = (await response.json().catch(() => null)) as
    | {
        prompt_id?: string;
        error?: unknown;
        detail?: unknown;
      }
    | null;

  if (!response.ok) {
    return {
      ok: false,
      error:
        (typeof payload?.detail === "string" && payload.detail) ||
        (typeof payload?.error === "string" && payload.error) ||
        `ComfyUI request failed (${response.status}).`,
    };
  }

  const promptId = payload?.prompt_id?.trim() ?? "";
  if (!promptId) {
    return { ok: false, error: "ComfyUI did not return a prompt_id." };
  }

  return { ok: true, promptId };
}

async function resolveComfyPreviewUrl(promptId: string): Promise<
  | { status: "processing" }
  | { status: "completed"; previewUrl: string }
  | { status: "error"; error: string }
> {
  const historyUrl = `${COMFY_BASE_URL.replace(/\/$/, "")}/history/${encodeURIComponent(promptId)}`;
  const historyResponse = await fetchWithTimeout(
    historyUrl,
    { cache: "no-store" },
    20_000
  );
  if (!historyResponse.ok) {
    if (historyResponse.status === 404) {
      return { status: "processing" };
    }
    return { status: "error", error: `Failed to fetch ComfyUI history (${historyResponse.status}).` };
  }

  const historyPayload = (await historyResponse.json().catch(() => null)) as
    | Record<string, ComfyHistoryEntry>
    | null;
  const entry = historyPayload?.[promptId];
  if (!entry?.outputs || Object.keys(entry.outputs).length === 0) {
    return { status: "processing" };
  }

  const outputImage = findHistoryMedia(entry);
  if (!outputImage?.filename) {
    return { status: "processing" };
  }

  try {
    const delivered = await deliverComfyOutput({
      promptId,
      output: outputImage,
      meta: { source: "upload", filename: outputImage.filename },
    });
    if (!delivered) {
      return { status: "processing" };
    }
    return { status: "completed", previewUrl: delivered.previewUrl };
  } catch (error) {
    if (isComfyNotReady(error)) {
      return { status: "processing" };
    }
    const message = error instanceof Error ? error.message : "Could not retrieve the ComfyUI image.";
    return { status: "error", error: message };
  }
}

export async function waitForTextToPhotoPreview(
  promptId: string,
  options?: { intervalMs?: number; timeoutMs?: number }
): Promise<{ ok: true; previewUrl: string } | { ok: false; error: string }> {
  const intervalMs = options?.intervalMs ?? 2500;
  const timeoutMs = options?.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const result = await resolveComfyPreviewUrl(promptId);
    if (result.status === "completed") {
      return { ok: true, previewUrl: result.previewUrl };
    }
    if (result.status === "error") {
      return { ok: false, error: result.error };
    }
    await sleep(intervalMs);
  }

  return { ok: false, error: "Image generation timed out after 3 minutes." };
}
