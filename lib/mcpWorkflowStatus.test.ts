import assert from "node:assert/strict";
import { test } from "node:test";

import { applyPlannerTimerOnUpdate } from "./plannerTimer.ts";
import {
  buildWorkflowShootStatusPayload,
  shouldSyncKanbanPlannerStatus,
} from "./workflowShootStatus.ts";

test("shoot status timer stamps editing_started_at when entering Editing", () => {
  const nowMs = Date.parse("2026-04-01T12:00:00.000Z");
  const payload = buildWorkflowShootStatusPayload({
    current: { status: "Inbox", editing_started_at: null, total_editing_seconds: 40 },
    newStatus: "Editing",
    nowMs,
  });
  assert.equal(payload.status, "Editing");
  assert.equal(payload.editing_started_at, "2026-04-01T12:00:00.000Z");
  assert.equal(payload.total_editing_seconds, 40);
});

test("shoot status timer accumulates elapsed seconds when leaving Editing", () => {
  const nowMs = Date.parse("2026-04-01T12:00:30.000Z");
  const payload = buildWorkflowShootStatusPayload({
    current: {
      status: "Editing",
      editing_started_at: "2026-04-01T12:00:00.000Z",
      total_editing_seconds: 10,
    },
    newStatus: "Ready for Review",
    nowMs,
  });
  assert.equal(payload.editing_started_at, null);
  assert.equal(payload.total_editing_seconds, 40);
});

test("Ready for Review and Completed sync to studio_tasks", () => {
  assert.equal(shouldSyncKanbanPlannerStatus("Ready for Review"), true);
  assert.equal(shouldSyncKanbanPlannerStatus("Completed"), true);
  assert.equal(shouldSyncKanbanPlannerStatus("Editing"), false);
});

test("planner timer accumulates when pausing or completing a running task", () => {
  const nowMs = Date.parse("2026-04-01T12:01:00.000Z");
  const paused = applyPlannerTimerOnUpdate({
    current: {
      status: "processing",
      started_at: "2026-04-01T12:00:00.000Z",
      elapsed_seconds: 15,
    },
    nextStatus: "planning",
    nowMs,
  });
  assert.equal(paused.elapsed_seconds, 75);
  assert.equal(paused.started_at, null);

  const completed = applyPlannerTimerOnUpdate({
    current: {
      status: "processing",
      started_at: "2026-04-01T12:00:00.000Z",
      elapsed_seconds: 15,
    },
    nextStatus: "completed",
    nowMs,
  });
  assert.equal(completed.elapsed_seconds, 75);
  assert.equal(completed.started_at, null);
  assert.equal(completed.total_time_label, "0h 1m");
  assert.equal(completed.completed_at, "2026-04-01T12:01:00.000Z");
});
