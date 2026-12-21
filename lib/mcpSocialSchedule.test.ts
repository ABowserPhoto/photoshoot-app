import assert from "node:assert/strict";
import { test } from "node:test";

import { validateMediaForPostType } from "./instagramMedia.ts";
import { PAST_SCHEDULE_ERROR } from "./schedulerDateUtils.ts";
import { validateScheduledAtOrError } from "./server/schedulerPostValidation.ts";
import { isPublishedSocialPostStatus, normalizeScheduleUpdates } from "./server/socialSchedule.ts";

test("social schedule validation rejects invalid and past dates", () => {
  const invalid = validateScheduledAtOrError("not-a-date");
  assert.equal(invalid.ok, false);

  const past = validateScheduledAtOrError("2000-01-01T10:00:00.000Z");
  assert.equal(past.ok, false);
  if (!past.ok) {
    assert.equal(past.error, PAST_SCHEDULE_ERROR);
  }

  const unscheduling = validateScheduledAtOrError(null);
  assert.equal(unscheduling.ok, true);
  if (unscheduling.ok) {
    assert.equal(unscheduling.scheduledAt, null);
  }
});

test("social schedule validation rejects temp ids and bad media for post type", () => {
  const temp = normalizeScheduleUpdates([{ postId: "temp-1", scheduledAt: null }]);
  assert.equal(temp.ok, false);

  const reelError = validateMediaForPostType("REEL", "https://cdn.example/photo.jpg");
  assert.ok(reelError);
  const feedError = validateMediaForPostType("FEED", "https://cdn.example/clip.mp4");
  assert.ok(feedError);
  assert.equal(validateMediaForPostType("FEED", "https://cdn.example/photo.jpg"), null);
});

test("published social posts are detected for update guards", () => {
  assert.equal(isPublishedSocialPostStatus("published"), true);
  assert.equal(isPublishedSocialPostStatus("Published"), true);
  assert.equal(isPublishedSocialPostStatus("scheduled"), false);
});
