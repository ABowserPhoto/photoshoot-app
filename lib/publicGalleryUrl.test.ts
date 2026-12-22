import assert from "node:assert/strict";
import test from "node:test";

import { buildPublicGalleryUrl, PUBLIC_GALLERY_BASE_URL } from "./publicGalleryUrl.ts";

test("customer gallery URLs always use the hosted production origin", () => {
  assert.equal(PUBLIC_GALLERY_BASE_URL, "https://workflow.abowserphoto.com");
  assert.equal(
    buildPublicGalleryUrl("shoot-123"),
    "https://workflow.abowserphoto.com/gallery/shoot-123"
  );
  assert.equal(buildPublicGalleryUrl("  shoot-123  "), "https://workflow.abowserphoto.com/gallery/shoot-123");
  assert.equal(buildPublicGalleryUrl(""), "");
});
