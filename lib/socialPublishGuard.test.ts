import assert from "node:assert/strict";
import { test } from "node:test";

import { decideQueuedPublish } from "./socialPublishGuard.ts";

test("publishes only a row that still exists and is locally queued", () => {
  assert.equal(decideQueuedPublish({ id: "post-1", status: "scheduled" }), "publish");
  assert.equal(decideQueuedPublish({ id: "  post-1  ", status: " scheduled " }), "publish");
});

test("skips a missing, deleted, or no-longer-queued post", () => {
  assert.equal(decideQueuedPublish(null), "skip");
  assert.equal(decideQueuedPublish(undefined), "skip");
  assert.equal(decideQueuedPublish({}), "skip");
  assert.equal(decideQueuedPublish({ id: "   ", status: "scheduled" }), "skip");
  assert.equal(decideQueuedPublish({ id: "post-1", status: null }), "skip");
  assert.equal(decideQueuedPublish({ id: "post-1", status: "" }), "skip");
  for (const status of ["pending", "published", "failed", "scheduled_with_meta", "publishing"]) {
    assert.equal(decideQueuedPublish({ id: "post-1", status }), "skip");
  }
});
