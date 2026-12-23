import assert from "node:assert/strict";
import test from "node:test";

import { applyComfyAuth, comfyAuthHeaders, isComfyRequestUrl } from "./comfy/comfyAuth.ts";
import { contentTypeForFilename, findHistoryMedia, mediaTypeForFilename } from "./comfy/deliverComfyOutput.ts";
import { comfyRunsRemotely, resolveComfyBaseUrl } from "./comfy/resolveComfyBaseUrl.ts";

test("ComfyUI auth header is omitted when COMFYUI_API_KEY is unset", () => {
  const headers = comfyAuthHeaders({ COMFYUI_URL: "https://funnel.example" });
  assert.deepEqual(headers, {});
  const init = applyComfyAuth("https://funnel.example/prompt", { method: "POST" }, { COMFYUI_URL: "https://funnel.example" });
  assert.equal(init.headers, undefined);
});

test("ComfyUI auth header is a bearer token only for ComfyUI requests", () => {
  const env = {
    COMFYUI_URL: "https://funnel.example/comfy/",
    COMFYUI_API_KEY: " studio-secret ",
  };
  assert.deepEqual(comfyAuthHeaders(env), { Authorization: "Bearer studio-secret" });
  assert.equal(isComfyRequestUrl("https://funnel.example/comfy/view?filename=a.mp4", env), true);
  assert.equal(isComfyRequestUrl("https://other.example/comfy/view", env), false);
  assert.equal(resolveComfyBaseUrl(env), "https://funnel.example/comfy");
  assert.equal(comfyRunsRemotely(env), true);
  assert.equal(comfyRunsRemotely({ COMFYUI_URL: "http://127.0.0.1:8188", COMFYUI_API_KEY: "studio-secret" }), false);

  const authed = applyComfyAuth("https://funnel.example/comfy/prompt", { method: "POST" }, env);
  const headers = new Headers(authed.headers);
  assert.equal(headers.get("authorization"), "Bearer studio-secret");

  const unrelated = applyComfyAuth("https://api.example/tasks", { method: "GET" }, env);
  assert.equal(unrelated.headers, undefined);
  assert.equal(JSON.stringify(unrelated).includes("studio-secret"), false);
});

test("history output prefers video files and keeps image results", () => {
  const imageOnly = findHistoryMedia({
    outputs: {
      "9": { images: [{ filename: "wf_0001.png", subfolder: "", type: "output" }] },
    },
  });
  assert.equal(imageOnly?.filename, "wf_0001.png");
  assert.equal(mediaTypeForFilename(imageOnly?.filename ?? ""), "image");
  assert.equal(contentTypeForFilename("wf_0001.png"), "image/png");

  const withVideo = findHistoryMedia({
    outputs: {
      "8": { images: [{ filename: "frame.png", type: "output" }] },
      "12": { gifs: [{ filename: "AnimateDiff_00001.mp4", subfolder: "video", type: "output" }] },
    },
  });
  assert.equal(withVideo?.filename, "AnimateDiff_00001.mp4");
  assert.equal(withVideo?.subfolder, "video");
  assert.equal(contentTypeForFilename(withVideo?.filename ?? ""), "video/mp4");
  assert.equal(mediaTypeForFilename("clip.webm"), "video");
});

test("history output rejects path traversal filenames", () => {
  const output = findHistoryMedia({
    outputs: {
      "1": {
        images: [{ filename: "../secret.png" }],
        videos: [{ filename: "walkthrough.webm", type: "output" }],
      },
    },
  });
  assert.equal(output?.filename, "walkthrough.webm");
});
