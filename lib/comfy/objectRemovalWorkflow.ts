import sharp from "sharp";

import {
  OBJECT_REMOVAL_MODELS,
  resolveFluxFillPrompt,
  segmentPromptFromInstruction,
  type ObjectRemovalQuality,
} from "@/lib/comfy/objectRemovalOptions";

export type { ObjectRemovalQuality } from "@/lib/comfy/objectRemovalOptions";

export type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
  _meta?: { title?: string };
};

type NodeLink = [string, number];

/**
 * Full-resolution object removal.
 * InpaintCropImproved cuts a 1024 px tile around the mask on CPU, the chosen
 * model (LaMa or FLUX Fill) edits only that tile, and InpaintStitchImproved
 * writes the tile back onto the original pixels.
 */
const INPAINT_CROP_SETTINGS = {
  downscale_algorithm: "bilinear",
  upscale_algorithm: "bicubic",
  preresize: false,
  preresize_mode: "ensure minimum resolution",
  preresize_min_width: 1024,
  preresize_min_height: 1024,
  preresize_max_width: 16384,
  preresize_max_height: 16384,
  mask_fill_holes: true,
  mask_expand_pixels: 8,
  mask_invert: false,
  mask_blend_pixels: 24,
  mask_hipass_filter: 0.1,
  extend_for_outpainting: false,
  extend_up_factor: 1,
  extend_down_factor: 1,
  extend_left_factor: 1,
  extend_right_factor: 1,
  context_from_mask_extend_factor: 1.4,
  output_resize_to_target_size: true,
  output_target_width: 1024,
  output_target_height: 1024,
  output_padding: "32",
  device_mode: "cpu (compatible)",
} as const;

const SOURCE_NODE = "1";
const SEGMENT_NODE = "2";
const SAVE_NODE = "9";
const SAM_NODE = "10";
const DINO_NODE = "11";
const MASK_IMAGE_NODE = "30";
const MASK_CONVERT_NODE = "31";
const CROP_NODE = "40";
const STITCH_NODE = "42";
const LAMA_MODEL_NODE = "50";
const LAMA_INPAINT_NODE = "51";
const FLUX_UNET_NODE = "60";
const FLUX_CLIP_NODE = "61";
const FLUX_VAE_NODE = "62";
const FLUX_POSITIVE_NODE = "63";
const FLUX_GUIDANCE_NODE = "64";
const FLUX_NEGATIVE_NODE = "65";
const FLUX_DIFFUSION_NODE = "66";
const FLUX_CONDITION_NODE = "67";
const FLUX_SAMPLER_NODE = "68";
const FLUX_DECODE_NODE = "69";

export type BuildObjectRemovalWorkflowArgs = {
  comfyImageName: string;
  comfyMaskName?: string;
  prompt?: string;
  quality?: ObjectRemovalQuality;
  fillPrompt?: string;
  seed?: number;
};

function addNode(
  workflow: Record<string, WorkflowNode>,
  id: string,
  classType: string,
  inputs: Record<string, unknown>,
  title: string
): void {
  workflow[id] = {
    class_type: classType,
    inputs,
    _meta: { title },
  };
}

export function objectRemovalSeed(seed?: number): number {
  if (seed === undefined) {
    return Math.floor(Math.random() * 1_000_000_000_000_000);
  }
  if (!Number.isInteger(seed) || seed < 0) {
    throw new Error("Object removal seed must be a non-negative integer.");
  }
  return seed;
}

function appendMaskSource(
  workflow: Record<string, WorkflowNode>,
  comfyMaskName: string,
  prompt: string
): NodeLink {
  if (comfyMaskName) {
    addNode(workflow, MASK_IMAGE_NODE, "LoadImage", { image: comfyMaskName }, "Load Manual Mask");
    addNode(
      workflow,
      MASK_CONVERT_NODE,
      "ImageToMask",
      { image: [MASK_IMAGE_NODE, 0], channel: "red" },
      "Manual Mask"
    );
    return [MASK_CONVERT_NODE, 0];
  }

  const segmentPrompt = segmentPromptFromInstruction(prompt);
  if (!segmentPrompt) {
    throw new Error("Describe what to remove, for example “cars” or “trash bin”.");
  }
  addNode(
    workflow,
    SAM_NODE,
    "SAMLoader",
    { model_name: OBJECT_REMOVAL_MODELS.sam, device_mode: "AUTO" },
    "SAMLoader"
  );
  addNode(
    workflow,
    DINO_NODE,
    "GroundingDinoModelLoader (segment anything)",
    { model_name: OBJECT_REMOVAL_MODELS.groundingDino },
    "GroundingDinoModelLoader (segment anything)"
  );
  addNode(
    workflow,
    SEGMENT_NODE,
    "GroundingDinoSAMSegment (segment anything)",
    {
      sam_model: [SAM_NODE, 0],
      grounding_dino_model: [DINO_NODE, 0],
      image: [SOURCE_NODE, 0],
      prompt: segmentPrompt,
      threshold: 0.3,
    },
    "GroundingDinoSAMSegment (segment anything)"
  );
  return [SEGMENT_NODE, 1];
}

function appendLama(workflow: Record<string, WorkflowNode>, seed: number): NodeLink {
  addNode(
    workflow,
    LAMA_MODEL_NODE,
    "INPAINT_LoadInpaintModel",
    { model_name: OBJECT_REMOVAL_MODELS.lama },
    "Load LaMa"
  );
  addNode(
    workflow,
    LAMA_INPAINT_NODE,
    "INPAINT_InpaintWithModel",
    {
      inpaint_model: [LAMA_MODEL_NODE, 0],
      image: [CROP_NODE, 1],
      mask: [CROP_NODE, 2],
      seed,
    },
    "LaMa Inpaint"
  );
  return [LAMA_INPAINT_NODE, 0];
}

function appendFluxFill(workflow: Record<string, WorkflowNode>, fillPrompt: string, seed: number): NodeLink {
  const positive = resolveFluxFillPrompt(fillPrompt);
  addNode(
    workflow,
    FLUX_UNET_NODE,
    "UNETLoader",
    {
      unet_name: OBJECT_REMOVAL_MODELS.fluxUnet,
      weight_dtype: "fp8_e4m3fn",
    },
    "Load FLUX Fill"
  );
  addNode(
    workflow,
    FLUX_CLIP_NODE,
    "DualCLIPLoader",
    {
      clip_name1: OBJECT_REMOVAL_MODELS.fluxClipL,
      clip_name2: OBJECT_REMOVAL_MODELS.fluxClipT5,
      type: "flux",
      device: "default",
    },
    "DualCLIPLoader"
  );
  addNode(
    workflow,
    FLUX_VAE_NODE,
    "VAELoader",
    { vae_name: OBJECT_REMOVAL_MODELS.fluxVae },
    "Load VAE"
  );
  addNode(
    workflow,
    FLUX_POSITIVE_NODE,
    "CLIPTextEncode",
    { text: positive, clip: [FLUX_CLIP_NODE, 0] },
    "CLIP Text Encode (Positive Prompt)"
  );
  addNode(
    workflow,
    FLUX_GUIDANCE_NODE,
    "FluxGuidance",
    { conditioning: [FLUX_POSITIVE_NODE, 0], guidance: 30 },
    "FluxGuidance"
  );
  addNode(
    workflow,
    FLUX_NEGATIVE_NODE,
    "ConditioningZeroOut",
    { conditioning: [FLUX_POSITIVE_NODE, 0] },
    "ConditioningZeroOut"
  );
  addNode(
    workflow,
    FLUX_DIFFUSION_NODE,
    "DifferentialDiffusion",
    { model: [FLUX_UNET_NODE, 0], strength: 1 },
    "Differential Diffusion"
  );
  addNode(
    workflow,
    FLUX_CONDITION_NODE,
    "InpaintModelConditioning",
    {
      positive: [FLUX_GUIDANCE_NODE, 0],
      negative: [FLUX_NEGATIVE_NODE, 0],
      vae: [FLUX_VAE_NODE, 0],
      pixels: [CROP_NODE, 1],
      mask: [CROP_NODE, 2],
      noise_mask: true,
    },
    "InpaintModelConditioning"
  );
  addNode(
    workflow,
    FLUX_SAMPLER_NODE,
    "KSampler",
    {
      model: [FLUX_DIFFUSION_NODE, 0],
      seed,
      steps: 24,
      cfg: 1,
      sampler_name: "euler",
      scheduler: "normal",
      positive: [FLUX_CONDITION_NODE, 0],
      negative: [FLUX_CONDITION_NODE, 1],
      latent_image: [FLUX_CONDITION_NODE, 2],
      denoise: 1,
    },
    "KSampler"
  );
  addNode(
    workflow,
    FLUX_DECODE_NODE,
    "VAEDecode",
    { samples: [FLUX_SAMPLER_NODE, 0], vae: [FLUX_VAE_NODE, 0] },
    "VAE Decode"
  );
  return [FLUX_DECODE_NODE, 0];
}

function appendInpaintModel(
  workflow: Record<string, WorkflowNode>,
  quality: ObjectRemovalQuality,
  fillPrompt: string,
  seed: number
): NodeLink {
  switch (quality) {
    case "lama":
      return appendLama(workflow, seed);
    case "flux_fill":
      return appendFluxFill(workflow, fillPrompt, seed);
    default: {
      const exhaustive: never = quality;
      throw new Error(`Unsupported object removal quality: ${String(exhaustive)}`);
    }
  }
}

export function buildObjectRemovalWorkflow(
  args: BuildObjectRemovalWorkflowArgs
): Record<string, WorkflowNode> {
  const comfyImageName = args.comfyImageName.trim();
  if (!comfyImageName) {
    throw new Error("Object removal is missing the source image.");
  }
  const quality = args.quality ?? "lama";
  const seed = objectRemovalSeed(args.seed);
  const workflow: Record<string, WorkflowNode> = {};

  addNode(workflow, SOURCE_NODE, "LoadImage", { image: comfyImageName }, "Load Image");
  const mask = appendMaskSource(workflow, (args.comfyMaskName ?? "").trim(), args.prompt ?? "");
  addNode(
    workflow,
    CROP_NODE,
    "InpaintCropImproved",
    {
      image: [SOURCE_NODE, 0],
      mask,
      ...INPAINT_CROP_SETTINGS,
    },
    "Inpaint Crop"
  );
  const inpainted = appendInpaintModel(workflow, quality, args.fillPrompt ?? "", seed);
  addNode(
    workflow,
    STITCH_NODE,
    "InpaintStitchImproved",
    { stitcher: [CROP_NODE, 0], inpainted_image: inpainted },
    "Inpaint Stitch"
  );
  addNode(
    workflow,
    SAVE_NODE,
    "SaveImage",
    { filename_prefix: "wf_edit", images: [STITCH_NODE, 0] },
    "Save Image"
  );
  return workflow;
}

export async function prepareObjectRemovalInputs(
  original: Buffer,
  mask: Buffer | null
): Promise<{ image: Buffer; mask: Buffer | null; width: number; height: number }> {
  const oriented = await sharp(original, { failOn: "none" }).rotate().png().toBuffer();
  const meta = await sharp(oriented).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) {
    throw new Error("Could not read this photo's pixel size.");
  }
  if (!mask) {
    return { image: oriented, mask: null, width, height };
  }
  const resizedMask = await sharp(mask, { failOn: "none" })
    .resize(width, height, { fit: "fill", kernel: "nearest" })
    .ensureAlpha()
    .png()
    .toBuffer();
  return { image: oriented, mask: resizedMask, width, height };
}
