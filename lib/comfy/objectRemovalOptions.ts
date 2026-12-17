export const OBJECT_REMOVAL_QUALITIES = ["lama", "flux_fill"] as const;

export type ObjectRemovalQuality = (typeof OBJECT_REMOVAL_QUALITIES)[number];

export type ObjectRemovalMode = "mask" | "prompt";

export const DEFAULT_FLUX_FILL_PROMPT =
  "seamless natural background matching the surrounding lighting, color, grain, and texture, photorealistic photography";

export const OBJECT_REMOVAL_MODELS = {
  lama: "big-lama.pt",
  fluxUnet: "flux1-fill-dev.safetensors",
  fluxClipL: "clip_l.safetensors",
  fluxClipT5: "t5xxl_fp16.safetensors",
  fluxVae: "ae.safetensors",
  sam: "sam_vit_b_01ec64.pth",
  groundingDino: "GroundingDINO_SwinT_OGC (694MB)",
} as const;

export function segmentPromptFromInstruction(instruction: string): string {
  const trimmed = instruction.trim();
  const stripped = trimmed
    .replace(/^(please\s+)?(remove|erase|delete|get rid of)\s+(the\s+|a\s+|an\s+)?/i, "")
    .replace(/\s+from\s+the\s+(scene|photo|image|picture).*$/i, "")
    .replace(/[.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || trimmed;
}

export function parseObjectRemovalMode(value: string): ObjectRemovalMode | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "prompt") {
    return "prompt";
  }
  if (normalized === "mask") {
    return "mask";
  }
  return null;
}

export function parseObjectRemovalQuality(value: string): ObjectRemovalQuality | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "lama") {
    return "lama";
  }
  if (normalized === "flux_fill") {
    return "flux_fill";
  }
  return null;
}

export function resolveFluxFillPrompt(value: string): string {
  const trimmed = value.trim();
  return trimmed || DEFAULT_FLUX_FILL_PROMPT;
}

export type ObjectRemovalRequest =
  | {
      ok: true;
      mode: ObjectRemovalMode;
      quality: ObjectRemovalQuality;
      prompt: string;
      fillPrompt: string;
    }
  | {
      ok: false;
      status: number;
      message: string;
    };

export function validateObjectRemovalRequest(input: {
  mode: string;
  quality: string;
  prompt: string;
  fillPrompt: string;
  hasMask: boolean;
}): ObjectRemovalRequest {
  const mode = parseObjectRemovalMode(input.mode);
  if (!mode) {
    return { ok: false, status: 400, message: "Choose Paint mask or Describe." };
  }
  const quality = parseObjectRemovalQuality(input.quality);
  if (!quality) {
    return {
      ok: false,
      status: 400,
      message: "Choose Fast (Clean) or High Quality (FLUX Fill).",
    };
  }
  const prompt = input.prompt.trim();
  if (mode === "prompt" && !prompt) {
    return {
      ok: false,
      status: 400,
      message: "Describe what to remove, for example “cars” or “trash bin”.",
    };
  }
  if (mode === "mask" && !input.hasMask) {
    return {
      ok: false,
      status: 400,
      message: "Paint over the object you want to remove, then generate a preview.",
    };
  }

  switch (quality) {
    case "lama":
      return { ok: true, mode, quality, prompt, fillPrompt: "" };
    case "flux_fill":
      return {
        ok: true,
        mode,
        quality,
        prompt,
        fillPrompt: resolveFluxFillPrompt(input.fillPrompt),
      };
    default: {
      const exhaustive: never = quality;
      return {
        ok: false,
        status: 400,
        message: `Choose Fast (Clean) or High Quality (FLUX Fill). (${String(exhaustive)})`,
      };
    }
  }
}
