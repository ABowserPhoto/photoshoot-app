import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";

import {
  explainComfyResponse,
  explainMissingConfig,
  explainTransportError,
} from "./comfy/comfyErrors.ts";
import { editedSiblingName } from "./comfy/editedSiblingName.ts";
import { encodeEditedToMatch } from "./comfy/matchEditedImage.ts";
import {
  DEFAULT_FLUX_FILL_PROMPT,
  segmentPromptFromInstruction,
  validateObjectRemovalRequest,
} from "./comfy/objectRemovalOptions.ts";
import {
  buildObjectRemovalWorkflow,
  objectRemovalSeed,
  prepareObjectRemovalInputs,
  type WorkflowNode,
} from "./comfy/objectRemovalWorkflow.ts";
import { comfyUrlIsLoopback, resolveComfyBaseUrl } from "./comfy/resolveComfyBaseUrl.ts";

test("ComfyUI URL prefers COMFYUI_BASE_URL, then COMFYUI_URL", () => {
  assert.equal(
    resolveComfyBaseUrl({ COMFYUI_BASE_URL: "https://comfy.example/base/", COMFYUI_URL: "https://ignored.example" }),
    "https://comfy.example/base"
  );
  assert.equal(resolveComfyBaseUrl({ COMFYUI_URL: "https://funnel.example/comfy/" }), "https://funnel.example/comfy");
  assert.equal(resolveComfyBaseUrl({}), "http://127.0.0.1:8188");
  assert.equal(comfyUrlIsLoopback("http://127.0.0.1:8188"), true);
  assert.equal(comfyUrlIsLoopback("https://funnel.example"), false);
});

test("missing ComfyUI configuration explains what to set", () => {
  const failure = explainMissingConfig();
  assert.equal(failure.kind, "unconfigured");
  assert.match(failure.message, /COMFYUI_URL/);
  assert.match(failure.message, /Tailscale Funnel/);
});

test("connection refused becomes a reachable-server message", () => {
  const error = new TypeError("fetch failed");
  (error as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
  const failure = explainTransportError(error);
  assert.equal(failure?.kind, "unreachable");
  assert.match(failure?.message ?? "", /127\.0\.0\.1/);
  assert.match(failure?.message ?? "", /nothing was changed/);
});

test("a missing checkpoint is named in the error", () => {
  const failure = explainComfyResponse(400, {
    error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
    node_errors: {
      "17": {
        class_type: "CheckpointLoaderSimple",
        errors: [
          {
            type: "value_not_in_list",
            message: "Value not in list",
            details: "ckpt_name 'Realistic_Vision_V5.1-inpainting.safetensors' not in list",
          },
        ],
      },
    },
  });
  assert.equal(failure.kind, "missing-model");
  assert.match(failure.message, /Realistic_Vision_V5.1-inpainting.safetensors/);
  assert.match(failure.message, /not changed/);
});

test("a missing GroundingDINO node is named in the error", () => {
  const failure = explainComfyResponse(400, {
    error: { message: "Node not found" },
    node_errors: {
      "2": {
        class_type: "GroundingDinoSAMSegment (segment anything)",
        errors: [{ type: "invalid_prompt", message: "Custom node not found", details: "" }],
      },
    },
  });
  assert.equal(failure.kind, "missing-node");
  assert.match(failure.message, /GroundingDinoSAMSegment/);
  assert.match(failure.message, /Impact-Pack/);
});

test("text removal turns an instruction into a segment prompt", () => {
  assert.equal(segmentPromptFromInstruction("Remove the cars"), "cars");
  assert.equal(segmentPromptFromInstruction("trash bin"), "trash bin");
});

const FULL_FRAME_FORBIDDEN = [
  "CheckpointLoaderSimple",
  "VAEEncodeForInpaint",
  "ImageScale",
  "ImageScaleBy",
  "ImageCompositeMasked",
  "GrowMask",
];

function nodesOf(workflow: Record<string, WorkflowNode>, classType: string): WorkflowNode[] {
  return Object.values(workflow).filter((node) => node.class_type === classType);
}

function requireNode(workflow: Record<string, WorkflowNode>, id: string, classType: string): WorkflowNode {
  const node = workflow[id];
  assert.ok(node, `missing node ${id}`);
  assert.equal(node.class_type, classType);
  return node;
}

function assertFullResolutionCrop(workflow: Record<string, WorkflowNode>, maskLink: [string, number]) {
  const crop = requireNode(workflow, "40", "InpaintCropImproved");
  assert.deepEqual(crop.inputs?.image, ["1", 0]);
  assert.deepEqual(crop.inputs?.mask, maskLink);
  assert.equal(crop.inputs?.downscale_algorithm, "bilinear");
  assert.equal(crop.inputs?.upscale_algorithm, "bicubic");
  assert.equal(crop.inputs?.preresize, false);
  assert.equal(crop.inputs?.preresize_mode, "ensure minimum resolution");
  assert.equal(crop.inputs?.preresize_min_width, 1024);
  assert.equal(crop.inputs?.preresize_min_height, 1024);
  assert.equal(crop.inputs?.preresize_max_width, 16384);
  assert.equal(crop.inputs?.preresize_max_height, 16384);
  assert.equal(crop.inputs?.mask_fill_holes, true);
  assert.equal(crop.inputs?.mask_expand_pixels, 8);
  assert.equal(crop.inputs?.mask_invert, false);
  assert.equal(crop.inputs?.mask_blend_pixels, 24);
  assert.equal(crop.inputs?.mask_hipass_filter, 0.1);
  assert.equal(crop.inputs?.extend_for_outpainting, false);
  assert.equal(crop.inputs?.extend_up_factor, 1);
  assert.equal(crop.inputs?.extend_down_factor, 1);
  assert.equal(crop.inputs?.extend_left_factor, 1);
  assert.equal(crop.inputs?.extend_right_factor, 1);
  assert.equal(crop.inputs?.context_from_mask_extend_factor, 1.4);
  assert.equal(crop.inputs?.output_resize_to_target_size, true);
  assert.equal(crop.inputs?.output_target_width, 1024);
  assert.equal(crop.inputs?.output_target_height, 1024);
  assert.equal(crop.inputs?.output_padding, "32");
  assert.equal(crop.inputs?.device_mode, "cpu (compatible)");

  const stitch = requireNode(workflow, "42", "InpaintStitchImproved");
  assert.deepEqual(stitch.inputs?.stitcher, ["40", 0]);
  const save = requireNode(workflow, "9", "SaveImage");
  assert.equal(save.inputs?.filename_prefix, "wf_edit");
  assert.deepEqual(save.inputs?.images, ["42", 0]);
  assert.equal(workflow["1"]?.inputs?.image, "src.png");

  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes("2048"), false);
  assert.equal(serialized.includes("Realistic_Vision"), false);
  for (const classType of FULL_FRAME_FORBIDDEN) {
    assert.equal(nodesOf(workflow, classType).length, 0, classType);
  }
  return stitch;
}

test("object removal rejects an unknown quality and an empty request", () => {
  const lama = validateObjectRemovalRequest({
    mode: "mask",
    quality: "",
    prompt: "",
    fillPrompt: "",
    hasMask: true,
  });
  assert.equal(lama.ok, true);
  if (lama.ok) {
    assert.equal(lama.quality, "lama");
    assert.equal(lama.fillPrompt, "");
  }

  const flux = validateObjectRemovalRequest({
    mode: "prompt",
    quality: "FLUX_FILL",
    prompt: " cars ",
    fillPrompt: "  white plaster wall  ",
    hasMask: false,
  });
  assert.equal(flux.ok, true);
  if (flux.ok) {
    assert.equal(flux.mode, "prompt");
    assert.equal(flux.quality, "flux_fill");
    assert.equal(flux.prompt, "cars");
    assert.equal(flux.fillPrompt, "white plaster wall");
  }

  const defaultFill = validateObjectRemovalRequest({
    mode: "",
    quality: "flux_fill",
    prompt: "trash bin",
    fillPrompt: "   ",
    hasMask: false,
  });
  assert.equal(defaultFill.ok, true);
  if (defaultFill.ok) {
    assert.equal(defaultFill.mode, "prompt");
    assert.equal(defaultFill.fillPrompt, DEFAULT_FLUX_FILL_PROMPT);
  }

  const badQuality = validateObjectRemovalRequest({
    mode: "mask",
    quality: "sd15",
    prompt: "",
    fillPrompt: "",
    hasMask: true,
  });
  assert.equal(badQuality.ok, false);

  const missingPrompt = validateObjectRemovalRequest({
    mode: "prompt",
    quality: "lama",
    prompt: "  ",
    fillPrompt: "",
    hasMask: false,
  });
  assert.equal(missingPrompt.ok, false);
  if (!missingPrompt.ok) {
    assert.match(missingPrompt.message, /trash bin/);
  }

  const missingMask = validateObjectRemovalRequest({
    mode: "mask",
    quality: "flux_fill",
    prompt: "",
    fillPrompt: "",
    hasMask: false,
  });
  assert.equal(missingMask.ok, false);
  if (!missingMask.ok) {
    assert.match(missingMask.message, /Paint over/);
  }

  const badMode = validateObjectRemovalRequest({
    mode: "magic",
    quality: "lama",
    prompt: "cars",
    fillPrompt: "",
    hasMask: true,
  });
  assert.equal(badMode.ok, false);
  assert.throws(() => objectRemovalSeed(-1), /non-negative integer/);
  assert.throws(() => objectRemovalSeed(1.5), /non-negative integer/);
  assert.equal(objectRemovalSeed(12), 12);
});

test("lama mask mode crops, inpaints with big-lama, and stitches the original", () => {
  const workflow = buildObjectRemovalWorkflow({
    comfyImageName: "src.png",
    comfyMaskName: "mask.png",
    prompt: "cars",
    quality: "lama",
    seed: 7,
  });
  assert.equal(workflow["30"]?.inputs?.image, "mask.png");
  assert.equal(workflow["31"]?.class_type, "ImageToMask");
  assert.deepEqual(workflow["31"]?.inputs?.image, ["30", 0]);
  assert.equal(workflow["2"], undefined);
  assert.equal(workflow["10"], undefined);
  assert.equal(workflow["11"], undefined);
  assertFullResolutionCrop(workflow, ["31", 0]);
  assert.equal(workflow["50"]?.inputs?.model_name, "big-lama.pt");
  assert.equal(workflow["51"]?.class_type, "INPAINT_InpaintWithModel");
  assert.deepEqual(workflow["51"]?.inputs?.image, ["40", 1]);
  assert.deepEqual(workflow["51"]?.inputs?.mask, ["40", 2]);
  assert.equal(workflow["51"]?.inputs?.seed, 7);
  assert.deepEqual(workflow["42"]?.inputs?.inpainted_image, ["51", 0]);
  assert.equal(nodesOf(workflow, "UNETLoader").length, 0);
  assert.equal(nodesOf(workflow, "KSampler").length, 0);
  assert.equal(nodesOf(workflow, "CLIPTextEncode").length, 0);
});

test("lama text mode segments with GroundingDINO and SAM before the crop", () => {
  const workflow = buildObjectRemovalWorkflow({
    comfyImageName: "src.png",
    prompt: "Remove the trash bin",
    quality: "lama",
    seed: 3,
  });
  assert.equal(workflow["2"]?.class_type, "GroundingDinoSAMSegment (segment anything)");
  assert.equal(workflow["2"]?.inputs?.prompt, "trash bin");
  assert.equal(workflow["2"]?.inputs?.threshold, 0.3);
  assert.deepEqual(workflow["2"]?.inputs?.image, ["1", 0]);
  assert.deepEqual(workflow["2"]?.inputs?.sam_model, ["10", 0]);
  assert.deepEqual(workflow["2"]?.inputs?.grounding_dino_model, ["11", 0]);
  assert.equal(workflow["10"]?.inputs?.model_name, "sam_vit_b_01ec64.pth");
  assert.equal(workflow["10"]?.inputs?.device_mode, "AUTO");
  assert.equal(workflow["11"]?.class_type, "GroundingDinoModelLoader (segment anything)");
  assert.equal(workflow["11"]?.inputs?.model_name, "GroundingDINO_SwinT_OGC (694MB)");
  assert.equal(workflow["30"], undefined);
  assertFullResolutionCrop(workflow, ["2", 1]);
  assert.deepEqual(workflow["51"]?.inputs?.image, ["40", 1]);
  assert.deepEqual(workflow["42"]?.inputs?.inpainted_image, ["51", 0]);
});

test("flux fill mask mode conditions the 1024 crop and zeroes the negative", () => {
  const workflow = buildObjectRemovalWorkflow({
    comfyImageName: "src.png",
    comfyMaskName: "mask.png",
    quality: "flux_fill",
    fillPrompt: "",
    seed: 11,
  });
  assertFullResolutionCrop(workflow, ["31", 0]);
  assert.equal(workflow["60"]?.inputs?.unet_name, "flux1-fill-dev.safetensors");
  assert.equal(workflow["60"]?.inputs?.weight_dtype, "fp8_e4m3fn");
  assert.equal(workflow["61"]?.inputs?.clip_name1, "clip_l.safetensors");
  assert.equal(workflow["61"]?.inputs?.clip_name2, "t5xxl_fp16.safetensors");
  assert.equal(workflow["61"]?.inputs?.type, "flux");
  assert.equal(workflow["61"]?.inputs?.device, "default");
  assert.equal(workflow["62"]?.inputs?.vae_name, "ae.safetensors");
  assert.equal(nodesOf(workflow, "CLIPTextEncode").length, 1);
  assert.equal(workflow["63"]?.inputs?.text, DEFAULT_FLUX_FILL_PROMPT);
  assert.equal(workflow["64"]?.class_type, "FluxGuidance");
  assert.equal(workflow["64"]?.inputs?.guidance, 30);
  assert.deepEqual(workflow["64"]?.inputs?.conditioning, ["63", 0]);
  assert.equal(workflow["65"]?.class_type, "ConditioningZeroOut");
  assert.deepEqual(workflow["65"]?.inputs?.conditioning, ["63", 0]);
  assert.equal(workflow["66"]?.inputs?.strength, 1);
  assert.equal(workflow["67"]?.inputs?.noise_mask, true);
  assert.deepEqual(workflow["67"]?.inputs?.positive, ["64", 0]);
  assert.deepEqual(workflow["67"]?.inputs?.negative, ["65", 0]);
  assert.deepEqual(workflow["67"]?.inputs?.pixels, ["40", 1]);
  assert.deepEqual(workflow["67"]?.inputs?.mask, ["40", 2]);
  assert.equal(workflow["68"]?.inputs?.steps, 24);
  assert.equal(workflow["68"]?.inputs?.cfg, 1);
  assert.equal(workflow["68"]?.inputs?.sampler_name, "euler");
  assert.equal(workflow["68"]?.inputs?.scheduler, "normal");
  assert.equal(workflow["68"]?.inputs?.denoise, 1);
  assert.equal(workflow["68"]?.inputs?.seed, 11);
  assert.deepEqual(workflow["68"]?.inputs?.model, ["66", 0]);
  assert.deepEqual(workflow["68"]?.inputs?.positive, ["67", 0]);
  assert.deepEqual(workflow["68"]?.inputs?.negative, ["67", 1]);
  assert.deepEqual(workflow["68"]?.inputs?.latent_image, ["67", 2]);
  assert.deepEqual(workflow["69"]?.inputs?.samples, ["68", 0]);
  assert.deepEqual(workflow["42"]?.inputs?.inpainted_image, ["69", 0]);
  assert.equal(nodesOf(workflow, "INPAINT_LoadInpaintModel").length, 0);
  assert.equal(workflow["2"], undefined);
});

test("flux fill text mode keeps the removal prompt off the fill conditioning", () => {
  const workflow = buildObjectRemovalWorkflow({
    comfyImageName: "src.png",
    prompt: "please remove the cars",
    quality: "flux_fill",
    fillPrompt: "clean white plaster wall, soft daylight",
    seed: 21,
  });
  assert.equal(workflow["2"]?.inputs?.prompt, "cars");
  assert.equal(workflow["63"]?.inputs?.text, "clean white plaster wall, soft daylight");
  assert.notEqual(workflow["63"]?.inputs?.text, "cars");
  assert.equal(workflow["30"], undefined);
  assertFullResolutionCrop(workflow, ["2", 1]);
  assert.deepEqual(workflow["67"]?.inputs?.pixels, ["40", 1]);
  assert.deepEqual(workflow["42"]?.inputs?.inpainted_image, ["69", 0]);
  assert.equal(nodesOf(workflow, "CLIPTextEncode").length, 1);
});

test("prepared photos stay at the oriented full resolution", async () => {
  const wide = await sharp({
    create: { width: 2200, height: 1100, channels: 3, background: { r: 12, g: 24, b: 36 } },
  })
    .jpeg()
    .toBuffer();
  const smallMask = await sharp({
    create: { width: 22, height: 11, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();
  const prepared = await prepareObjectRemovalInputs(wide, smallMask);
  const imageMeta = await sharp(prepared.image).metadata();
  const maskMeta = await sharp(prepared.mask ?? Buffer.alloc(0)).metadata();
  assert.equal(imageMeta.width, 2200);
  assert.equal(imageMeta.height, 1100);
  assert.equal(maskMeta.width, 2200);
  assert.equal(maskMeta.height, 1100);

  const tagged = await sharp(wide).withMetadata({ orientation: 6 }).toBuffer();
  const rotated = await prepareObjectRemovalInputs(tagged, null);
  assert.equal(rotated.mask, null);
  assert.equal(rotated.width, 1100);
  assert.equal(rotated.height, 2200);
});

test("edited copies never reuse the original filename", () => {
  assert.equal(editedSiblingName("Kitchen.jpg", []), "Kitchen-edited.jpg");
  assert.equal(editedSiblingName("Kitchen.jpg", ["Kitchen-edited.jpg"]), "Kitchen-edited-2.jpg");
  assert.equal(editedSiblingName("Kitchen-edited.jpg", ["Kitchen-edited.jpg"]), "Kitchen-edited-2.jpg");
  assert.notEqual(editedSiblingName("photo.png", []).toLowerCase(), "photo.png");
});

test("encoded edits match the original format and pixel size", async () => {
  const original = await sharp({
    create: { width: 20, height: 10, channels: 3, background: { r: 20, g: 40, b: 60 } },
  })
    .jpeg()
    .toBuffer();
  const edited = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } },
  })
    .png()
    .toBuffer();
  const matched = await encodeEditedToMatch(original, edited, "room.jpeg");
  const meta = await sharp(matched.bytes).metadata();
  assert.equal(matched.format, "jpeg");
  assert.equal(matched.extension, ".jpeg");
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 20);
  assert.equal(meta.height, 10);
});
