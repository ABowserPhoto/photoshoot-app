import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  explainComfyFailure,
  explainComfyResponse,
  explainHistoryError,
  explainMissingConfig,
  explainTimeout,
  type ComfyFailure,
} from "@/lib/comfy/comfyErrors";
import { comfyUrlIsConfigured, resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";
import { fetchWithTimeout } from "@/lib/server/fetchWithTimeout";

const POLL_INTERVAL_MS = 2500;
const POLL_TIMEOUT_MS = 240_000;

export type ComfyOutputImage = {
  filename: string;
  subfolder: string;
  type: string;
};

type HistoryEntry = {
  outputs?: Record<string, { images?: Array<{ filename?: string; subfolder?: string; type?: string }> }>;
  status?: { status_str?: string; completed?: boolean; messages?: unknown[] };
};

export class ComfyClientError extends Error {
  readonly failure: ComfyFailure;

  constructor(failure: ComfyFailure) {
    super(failure.message);
    this.name = "ComfyClientError";
    this.failure = failure;
  }
}

function failureError(failure: ComfyFailure): ComfyClientError {
  return new ComfyClientError(failure);
}

export function comfyBaseUrl(): string {
  if (!comfyUrlIsConfigured()) {
    throw failureError(explainMissingConfig());
  }
  return resolveComfyBaseUrl();
}

function usableLocalDirectory(dir: string | undefined): string | null {
  const trimmed = dir?.trim() ?? "";
  if (!trimmed) {
    return null;
  }
  if (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return null;
  }
  try {
    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function usableLocalComfyInputDir(): string | null {
  return usableLocalDirectory(process.env.COMFYUI_INPUT_DIR);
}

export function usableLocalComfyOutputDir(): string | null {
  const fromEnv = usableLocalDirectory(process.env.COMFYUI_OUTPUT_DIR);
  if (fromEnv) {
    return fromEnv;
  }
  if (process.env.COMFYUI_OUTPUT_DIR?.trim()) {
    return null;
  }
  if (process.platform !== "win32") {
    return null;
  }
  const root = process.env.COMFYUI_PATH?.trim() || "C:/ComfyUI_windows_portable/ComfyUI";
  return usableLocalDirectory(path.join(root, "output"));
}

function safeUploadName(filename: string): string {
  const base = filename.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "upload.png";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  if (cleaned && /\.[a-z0-9]+$/i.test(cleaned) && !cleaned.includes("..")) {
    return cleaned;
  }
  return `upload_${Date.now()}.png`;
}

export async function uploadBufferToComfy(bytes: Buffer, filename: string): Promise<string> {
  if (!bytes.length) {
    throw failureError({
      kind: "invalid",
      message: "The photo sent to ComfyUI was empty. The original was not changed.",
      httpStatus: 400,
    });
  }
  const uploadName = safeUploadName(filename);
  const baseUrl = comfyBaseUrl();
  const form = new FormData();
  const blob = new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" });
  form.append("image", blob, uploadName);
  form.append("overwrite", "true");
  form.append("type", "input");

  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${baseUrl}/upload/image`,
      { method: "POST", body: form },
      60_000
    );
  } catch (error) {
    throw failureError(explainComfyFailure(error));
  }

  const bodyText = await response.text();
  let payload: { name?: string; error?: unknown } | null = null;
  try {
    payload = JSON.parse(bodyText) as { name?: string; error?: unknown };
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw failureError(explainComfyResponse(response.status, payload, bodyText));
  }
  const name = payload?.name?.trim() ?? "";
  if (!name || /[\\/]/.test(name) || /^[a-zA-Z]:/.test(name)) {
    throw failureError({
      kind: "comfy",
      message: "ComfyUI accepted the upload but did not return a filename. The original photo was not changed.",
      httpStatus: 502,
    });
  }
  return name;
}

export async function queueComfyPrompt(workflow: unknown): Promise<string> {
  const baseUrl = comfyBaseUrl();
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${baseUrl}/prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: workflow, client_id: randomUUID() }),
      },
      30_000
    );
  } catch (error) {
    throw failureError(explainComfyFailure(error));
  }

  const bodyText = await response.text();
  let payload: { prompt_id?: string; node_errors?: unknown; error?: unknown } | null = null;
  try {
    payload = JSON.parse(bodyText) as { prompt_id?: string; node_errors?: unknown; error?: unknown };
  } catch {
    payload = null;
  }
  if (!response.ok || (payload?.node_errors && Object.keys(payload.node_errors as object).length > 0 && !payload.prompt_id)) {
    throw failureError(explainComfyResponse(response.status || 400, payload, bodyText));
  }
  const promptId = payload?.prompt_id?.trim() ?? "";
  if (!promptId) {
    throw failureError(explainComfyResponse(response.status || 502, payload, bodyText || "ComfyUI did not return a prompt id."));
  }
  if (payload?.node_errors && Object.keys(payload.node_errors as object).length > 0) {
    throw failureError(explainComfyResponse(400, payload, bodyText));
  }
  return promptId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findOutputImage(entry: HistoryEntry): ComfyOutputImage | null {
  const preferred = entry.outputs?.["9"]?.images?.find((item) => item.filename?.trim());
  const image =
    preferred ??
    Object.values(entry.outputs ?? {})
      .flatMap((node) => node.images ?? [])
      .find((item) => item.filename?.trim());
  if (!image?.filename) {
    return null;
  }
  return {
    filename: image.filename,
    subfolder: image.subfolder ?? "",
    type: image.type ?? "output",
  };
}

export async function waitForComfyOutput(promptId: string): Promise<ComfyOutputImage> {
  const baseUrl = comfyBaseUrl();
  const historyUrl = `${baseUrl}/history/${encodeURIComponent(promptId)}`;
  const deadline = Date.now() + POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    let response: Response;
    try {
      response = await fetchWithTimeout(historyUrl, { cache: "no-store" }, 20_000);
    } catch (error) {
      throw failureError(explainComfyFailure(error));
    }
    if (response.ok) {
      const payload = (await response.json().catch(() => null)) as Record<string, HistoryEntry> | null;
      const entry = payload?.[promptId];
      const historyError = entry ? explainHistoryError(entry) : null;
      if (historyError) {
        throw failureError(historyError);
      }
      const output = entry ? findOutputImage(entry) : null;
      if (output) {
        return output;
      }
      if (entry?.status?.completed && entry.status.status_str?.toLowerCase() === "success") {
        throw failureError({
          kind: "comfy",
          message: "ComfyUI finished without producing an image. The original photo was not changed.",
          httpStatus: 502,
        });
      }
    } else if (response.status !== 404) {
      const bodyText = await response.text();
      throw failureError(explainComfyResponse(response.status, null, bodyText));
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw failureError(explainTimeout());
}

export async function fetchComfyViewImage(output: ComfyOutputImage): Promise<Buffer> {
  const baseUrl = comfyBaseUrl();
  const params = new URLSearchParams({
    filename: output.filename,
    subfolder: output.subfolder,
    type: output.type || "output",
  });
  let response: Response;
  try {
    response = await fetchWithTimeout(`${baseUrl}/view?${params.toString()}`, { cache: "no-store" }, 120_000);
  } catch (error) {
    throw failureError(explainComfyFailure(error));
  }
  if (!response.ok) {
    const bodyText = await response.text();
    throw failureError(explainComfyResponse(response.status, null, bodyText));
  }
  return Buffer.from(await response.arrayBuffer());
}
