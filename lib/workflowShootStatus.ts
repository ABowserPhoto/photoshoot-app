const KANBAN_COMPLETION_STATUSES = new Set(["edited", "send email", "invoice sent", "completed"]);
const EDITING_LIKE_STATUSES = new Set(["editing", "processing"]);

export function isEditingLikeStatus(status: string): boolean {
  return EDITING_LIKE_STATUSES.has(status.trim().toLowerCase());
}

export function isKanbanCompletionStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return KANBAN_COMPLETION_STATUSES.has(normalized) || normalized === "send-email";
}

export type WorkflowShootTimerRow = {
  status?: string | null;
  editing_started_at?: string | null;
  total_editing_seconds?: number | null;
};

/**
 * Same editing-timer rules as `updateTaskStatus`:
 * entering Editing/Processing stamps `editing_started_at`;
 * leaving accumulates elapsed seconds into `total_editing_seconds`.
 */
export function buildWorkflowShootStatusPayload(params: {
  current: WorkflowShootTimerRow | null;
  newStatus: string;
  extra?: Record<string, unknown>;
  editorId?: string | null;
  nowMs?: number;
}): Record<string, unknown> {
  const status = params.newStatus.trim();
  const extra = params.extra ?? {};
  const nowMs = params.nowMs ?? Date.now();
  let payload: Record<string, unknown> = {
    status,
    ...extra,
  };

  if (isKanbanCompletionStatus(status) && params.editorId) {
    payload = { ...payload, editor_id: params.editorId };
  }

  if (status.trim().toLowerCase() === "completed" && payload.completed_at == null) {
    payload.completed_at = new Date(nowMs).toISOString();
  }

  const extraStartedRaw = extra && "editing_started_at" in extra ? extra.editing_started_at : undefined;
  const extraStarted =
    typeof extraStartedRaw === "string" && extraStartedRaw.trim() ? extraStartedRaw.trim() : null;

  const currentStatus = typeof params.current?.status === "string" ? params.current.status : "";
  const enteringEditing = isEditingLikeStatus(status) && !isEditingLikeStatus(currentStatus);
  const leavingEditing = !isEditingLikeStatus(status) && isEditingLikeStatus(currentStatus);

  if (enteringEditing) {
    const alreadyRunning =
      extraStarted ||
      (typeof params.current?.editing_started_at === "string" &&
        params.current.editing_started_at.trim());
    payload.editing_started_at = alreadyRunning || new Date(nowMs).toISOString();
    if (payload.total_editing_seconds == null) {
      payload.total_editing_seconds = Number(params.current?.total_editing_seconds ?? 0);
    }
  } else if (leavingEditing) {
    const startedAt =
      extraStarted ||
      (typeof params.current?.editing_started_at === "string"
        ? params.current.editing_started_at
        : null);
    const startedAtMs = startedAt ? new Date(startedAt).getTime() : NaN;
    const elapsed =
      !Number.isNaN(startedAtMs) ? Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)) : 0;
    const prevTotal = Number(
      extra && typeof extra.total_editing_seconds === "number"
        ? extra.total_editing_seconds
        : (params.current?.total_editing_seconds ?? 0)
    );
    const callerAlreadyAccumulated =
      extra != null && "total_editing_seconds" in extra && extraStartedRaw === null;
    payload.editing_started_at = null;
    payload.total_editing_seconds = callerAlreadyAccumulated ? prevTotal : prevTotal + elapsed;
  }

  return payload;
}

export function shouldSyncKanbanPlannerStatus(statusLabel: string): boolean {
  const trimmed = statusLabel.trim();
  return trimmed === "Ready for Review" || trimmed === "Completed";
}
