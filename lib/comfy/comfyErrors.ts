export type ComfyFailureKind =
  | "unconfigured"
  | "unreachable"
  | "missing-node"
  | "missing-model"
  | "timeout"
  | "comfy"
  | "invalid";

export type ComfyFailure = {
  kind: ComfyFailureKind;
  message: string;
  httpStatus: number;
};

const UNCONFIGURED_MESSAGE =
  "Object removal needs ComfyUI, and Workflow does not have its address yet. On the computer that runs ComfyUI, start it so it accepts connections from outside that machine, then set the Vercel variable COMFYUI_URL to an https address Workflow can reach (Tailscale Funnel or another tunnel). COMFYUI_BASE_URL is accepted as well. 127.0.0.1 only works when the app itself is running on that computer.";

const UNREACHABLE_MESSAGE =
  "Workflow could not reach ComfyUI, so nothing was changed on the photo. Start ComfyUI and leave it running. The hosted site cannot use 127.0.0.1 or a private Tailscale address (100.x). Set COMFYUI_URL to a Tailscale Funnel or tunnel URL, and start ComfyUI listening beyond localhost (for example --listen 0.0.0.0). Then try the edit again.";

const TIMEOUT_MESSAGE =
  "ComfyUI did not finish this edit within 4 minutes. The original photo was not changed. Check that ComfyUI is still running, then try again.";

const SETUP_MODELS =
  "Object removal needs big-lama.pt in models/inpaint for Fast, or flux1-fill-dev.safetensors, clip_l.safetensors, t5xxl_fp16.safetensors, and ae.safetensors for High Quality. Text removal also needs sam_vit_b_01ec64.pth (SAM) and GroundingDINO_SwinT_OGC (694MB). Lightbox quick-remove still needs Realistic_Vision_V5.1-inpainting.safetensors in models/checkpoints. Restart ComfyUI after adding them.";

const SETUP_NODES =
  'Object removal needs ComfyUI-Inpaint-CropAndStitch (InpaintCropImproved and InpaintStitchImproved). Fast mode also needs comfyui-inpaint-nodes (INPAINT_LoadInpaintModel and INPAINT_InpaintWithModel). Text removal needs ComfyUI-Impact-Pack (it provides SAMLoader) and a Segment Anything pack that provides "GroundingDinoSAMSegment (segment anything)" and "GroundingDinoModelLoader (segment anything)", then restart ComfyUI. Painting a mask does not need the segmenters.';

type NodeErrorRecord = {
  classType: string;
  message: string;
  details: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function clip(value: string, max = 420): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= max) {
    return compact;
  }
  return `${compact.slice(0, max - 1)}…`;
}

function collectNodeErrors(payload: unknown): NodeErrorRecord[] {
  const root = asRecord(payload);
  const nodeErrors = asRecord(root?.node_errors);
  if (!nodeErrors) {
    return [];
  }
  const found: NodeErrorRecord[] = [];
  for (const node of Object.values(nodeErrors)) {
    const record = asRecord(node);
    if (!record) {
      continue;
    }
    const classType = readText(record.class_type);
    const errors = Array.isArray(record.errors) ? record.errors : [];
    if (errors.length === 0) {
      found.push({ classType, message: "", details: "" });
      continue;
    }
    for (const item of errors) {
      const errorRecord = asRecord(item);
      found.push({
        classType,
        message: readText(errorRecord?.message) || readText(errorRecord?.type),
        details: readText(errorRecord?.details) || readText(errorRecord?.extra_info),
      });
    }
  }
  return found;
}

function executionText(payload: unknown): string {
  const root = asRecord(payload);
  const status = asRecord(root?.status);
  const messages = Array.isArray(status?.messages) ? status.messages : [];
  const parts: string[] = [];
  for (const message of messages) {
    if (!Array.isArray(message)) {
      continue;
    }
    const body = asRecord(message[1]);
    const exceptionMessage = readText(body?.exception_message);
    const nodeType = readText(body?.node_type);
    if (exceptionMessage) {
      parts.push(nodeType ? `${nodeType}: ${exceptionMessage}` : exceptionMessage);
    }
  }
  return parts.join(" ");
}

function payloadText(payload: unknown, bodyText: string): string {
  const root = asRecord(payload);
  const errorRecord = asRecord(root?.error);
  const pieces = [
    readText(errorRecord?.message),
    readText(errorRecord?.details),
    readText(errorRecord?.type),
    readText(root?.message),
    readText(root?.detail),
    readText(root?.error),
    executionText(payload),
    bodyText.trim(),
  ].filter(Boolean);
  return pieces.join(" ");
}

function looksLikeMissingModel(text: string): string | null {
  const named = text.match(
    /([A-Za-z0-9_.-]+\.(?:safetensors|ckpt|pt|pth|bin)|GroundingDINO_SwinT_OGC(?:\s*\([^)]+\))?|sam_vit_[a-z0-9_]+\.pth)/i
  );
  if (named?.[1] && /not in list|not found|does not exist|missing|unable to find|failed to load|no such file/i.test(text)) {
    return named[1];
  }
  if (/value not in list/i.test(text) && named?.[1]) {
    return named[1];
  }
  return null;
}

function looksLikeMissingNode(classType: string, text: string): boolean {
  if (!classType && !text) {
    return false;
  }
  return /not found|unknown node|custom node|does not exist|failed to import|missing node/i.test(text) ||
    (/exception_during_validation|prompt_outputs_failed_validation/i.test(text) &&
      /segment anything|groundingdino|samloader|inpaintcrop|inpaintstitch|inpaint_load|inpaint_inpaint/i.test(
        `${classType} ${text}`
      ));
}

export function explainMissingConfig(): ComfyFailure {
  return { kind: "unconfigured", message: UNCONFIGURED_MESSAGE, httpStatus: 503 };
}

export function explainTimeout(): ComfyFailure {
  return { kind: "timeout", message: TIMEOUT_MESSAGE, httpStatus: 504 };
}

function networkCode(error: unknown): string {
  const cause =
    error && typeof error === "object" && "cause" in error
      ? (error as { cause?: unknown }).cause
      : undefined;
  const causeRecord = asRecord(cause);
  return readText(causeRecord?.code);
}

export function explainTransportError(error: unknown): ComfyFailure | null {
  if (!error || typeof error !== "object" && typeof error !== "string") {
    return null;
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : readText(error);
  const code = networkCode(error);
  const blob = `${name} ${message} ${code}`;
  if (/TimeoutError|AbortError|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|timed out/i.test(blob) &&
    !/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(blob)) {
    return explainTimeout();
  }
  if (
    /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|UND_ERR_CONNECT|fetch failed|network|socket/i.test(
      blob
    )
  ) {
    return { kind: "unreachable", message: UNREACHABLE_MESSAGE, httpStatus: 503 };
  }
  return null;
}

export function explainComfyResponse(status: number, payload: unknown, bodyText = ""): ComfyFailure {
  const text = payloadText(payload, bodyText);
  const nodeErrors = collectNodeErrors(payload);
  const modelName =
    looksLikeMissingModel(text) ||
    nodeErrors.map((item) => looksLikeMissingModel(`${item.message} ${item.details} ${item.classType}`)).find(Boolean) ||
    null;
  if (modelName) {
    return {
      kind: "missing-model",
      message: `ComfyUI is running, but it does not have the model "${modelName}". ${SETUP_MODELS} The original photo was not changed.`,
      httpStatus: 502,
    };
  }

  const missingNode = nodeErrors.find((item) => looksLikeMissingNode(item.classType, `${item.message} ${item.details} ${text}`));
  if (missingNode || looksLikeMissingNode("", text)) {
    const classType = missingNode?.classType || "a custom node";
    return {
      kind: "missing-node",
      message: `ComfyUI is running, but it rejected this edit because "${classType}" is not available. ${SETUP_NODES} The original photo was not changed.`,
      httpStatus: 502,
    };
  }

  if (/does not exist|invalid image file|cannot identify image/i.test(text)) {
    return {
      kind: "comfy",
      message:
        "ComfyUI did not receive the photo. Workflow sends the image to ComfyUI over its /upload/image API. Confirm COMFYUI_URL points at the running server, then try again. The original photo was not changed.",
      httpStatus: 502,
    };
  }

  if (status === 0 || /ECONNREFUSED|fetch failed/i.test(text)) {
    return { kind: "unreachable", message: UNREACHABLE_MESSAGE, httpStatus: 503 };
  }

  const detail = clip(text);
  return {
    kind: "comfy",
    message: detail
      ? `ComfyUI could not complete this edit. ${detail} The original photo was not changed.`
      : `ComfyUI could not complete this edit (HTTP ${status}). The original photo was not changed.`,
    httpStatus: status >= 400 && status < 600 ? status : 502,
  };
}

export function explainHistoryError(entry: unknown): ComfyFailure | null {
  const record = asRecord(entry);
  const status = asRecord(record?.status);
  const statusStr = readText(status?.status_str).toLowerCase();
  if (statusStr !== "error") {
    return null;
  }
  return explainComfyResponse(500, { status, error: { message: executionText(record) } });
}

export function explainComfyFailure(error: unknown): ComfyFailure {
  const transport = explainTransportError(error);
  if (transport) {
    return transport;
  }
  if (error instanceof Error && error.message.trim()) {
    return {
      kind: "comfy",
      message: `ComfyUI could not complete this edit. ${clip(error.message)} The original photo was not changed.`,
      httpStatus: 502,
    };
  }
  return {
    kind: "comfy",
    message: "ComfyUI could not complete this edit. The original photo was not changed.",
    httpStatus: 502,
  };
}
