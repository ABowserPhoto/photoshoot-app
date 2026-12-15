import fs from "node:fs";
import path from "node:path";

export type WorkflowNode = {
  inputs?: Record<string, unknown>;
  class_type?: string;
  _meta?: { title?: string };
};

/**
 * remove_objects.json, the graph already used for object removal:
 * - "1" LoadImage — source photo
 * - "2" GroundingDinoSAMSegment (segment anything) — text mode mask
 * - "10" SAMLoader (Impact) — sam_vit_b_01ec64.pth
 * - "11" GroundingDinoModelLoader (segment anything) — GroundingDINO_SwinT_OGC (694MB)
 * - "5" GrowMask
 * - "17" CheckpointLoaderSimple — Realistic_Vision_V5.1-inpainting.safetensors
 * - "20" / "21" CLIP positive / negative
 * - "23" VAEEncodeForInpaint, "24" KSampler, "25" VAEDecode
 * - "9" SaveImage
 *
 * Painted-mask mode swaps the segmenter for LoadImage + ImageToMask and drops
 * the GroundingDINO / SAM nodes so a server without those custom nodes can
 * still inpaint a mask.
 */
export const OBJECT_REMOVAL_REQUIREMENTS = {
  checkpoint: "Realistic_Vision_V5.1-inpainting.safetensors",
  sam: "sam_vit_b_01ec64.pth",
  groundingDino: "GroundingDINO_SwinT_OGC (694MB)",
  textNodes: [
    "GroundingDinoSAMSegment (segment anything)",
    "GroundingDinoModelLoader (segment anything)",
    "SAMLoader",
  ],
  maskNodes: ["LoadImage", "ImageToMask", "GrowMask", "VAEEncodeForInpaint", "KSampler"],
} as const;

export function loadObjectRemovalWorkflowTemplate(
  workflowPath = path.join(process.cwd(), "lib", "comfy", "remove_objects.json")
): Record<string, WorkflowNode> {
  const raw = fs.readFileSync(workflowPath, "utf8");
  return JSON.parse(raw) as Record<string, WorkflowNode>;
}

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

function selectPositivePrompt(removalTarget: string): string {
  const target = removalTarget.toLowerCase();
  if (target.includes("car") || target.includes("vehicle") || target.includes("trash") || target.includes("bin")) {
    return "empty street, bare concrete driveway, asphalt, empty space, highly detailed texture";
  }
  if (target.includes("cable") || target.includes("wire") || target.includes("line")) {
    return "background, wall texture, seamless, highly detailed";
  }
  return "background, wall texture, seamless, empty space, highly detailed texture";
}

function selectNegativePrompt(removalTarget: string): string {
  const target = removalTarget.trim() || "object";
  return `${target}, blurry, distorted, artifacts, low quality, watermark`;
}

function requireInputs(
  workflow: Record<string, WorkflowNode>,
  nodeId: string
): Record<string, unknown> {
  const inputs = workflow[nodeId]?.inputs;
  if (!inputs) {
    throw new Error(`Object removal workflow is missing node ${nodeId}.`);
  }
  return inputs;
}

export function buildObjectRemovalWorkflow(
  comfyImageName: string,
  comfyMaskName: string,
  prompt: string,
  template?: Record<string, WorkflowNode>
): Record<string, WorkflowNode> {
  const workflow = template ?? loadObjectRemovalWorkflowTemplate();
  const sourceInputs = requireInputs(workflow, "1");
  const growInputs = requireInputs(workflow, "5");
  const positiveInputs = requireInputs(workflow, "20");
  const negativeInputs = requireInputs(workflow, "21");
  const encodeInputs = requireInputs(workflow, "23");
  const samplerInputs = requireInputs(workflow, "24");
  const saveInputs = requireInputs(workflow, "9");

  sourceInputs.image = comfyImageName;
  saveInputs.filename_prefix = "wf_edit";
  samplerInputs.seed = Math.floor(Math.random() * 1_000_000_000_000_000);

  const removalTarget = prompt.trim() || "unwanted object";
  positiveInputs.text = selectPositivePrompt(removalTarget);
  negativeInputs.text = selectNegativePrompt(removalTarget);

  if (comfyMaskName) {
    workflow["30"] = {
      inputs: { image: comfyMaskName },
      class_type: "LoadImage",
      _meta: { title: "Load Manual Mask" },
    };
    workflow["31"] = {
      inputs: { image: ["30", 0], channel: "red" },
      class_type: "ImageToMask",
      _meta: { title: "Manual Mask" },
    };
    growInputs.mask = ["31", 0];
    encodeInputs.mask = ["5", 0];
    for (const nodeId of ["2", "3", "10", "11", "12", "13", "15"]) {
      delete workflow[nodeId];
    }
    return workflow;
  }

  const segmentInputs = requireInputs(workflow, "2");
  segmentInputs.prompt = segmentPromptFromInstruction(removalTarget);
  segmentInputs.image = ["1", 0];
  growInputs.mask = ["2", 1];
  encodeInputs.mask = ["5", 0];
  return workflow;
}
