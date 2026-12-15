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
  buildObjectRemovalWorkflow,
  loadObjectRemovalWorkflowTemplate,
  segmentPromptFromInstruction,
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

test("mask mode drops the segmenter and text mode keeps it", () => {
  const template = loadObjectRemovalWorkflowTemplate();
  const masked = buildObjectRemovalWorkflow("src.png", "mask.png", "cars", structuredClone(template));
  assert.equal(masked["1"]?.inputs?.image, "src.png");
  assert.equal(masked["30"]?.inputs?.image, "mask.png");
  assert.deepEqual(masked["5"]?.inputs?.mask, ["31", 0]);
  assert.equal(masked["2"], undefined);
  assert.equal(masked["10"], undefined);
  assert.equal(masked["11"], undefined);

  const prompted = buildObjectRemovalWorkflow("src.png", "", "Remove the trash bin", structuredClone(template));
  assert.equal(prompted["2"]?.inputs?.prompt, "trash bin");
  assert.equal(prompted["30"], undefined);
  assert.equal(prompted["17"]?.inputs?.ckpt_name, "Realistic_Vision_V5.1-inpainting.safetensors");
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
