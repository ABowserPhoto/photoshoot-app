export type PlannerTimerFields = {
  status?: string | null;
  started_at?: string | null;
  elapsed_seconds?: number | null;
  total_time_label?: string | null;
  completed_at?: string | null;
};

export function plannerElapsedSeconds(
  startedAt: string | null | undefined,
  elapsedSeconds: number | null | undefined,
  nowMs = Date.now()
): number {
  const base = Math.max(0, Number(elapsedSeconds ?? 0) || 0);
  if (!startedAt || !startedAt.trim()) {
    return base;
  }
  const startedAtMs = new Date(startedAt).getTime();
  if (Number.isNaN(startedAtMs)) {
    return base;
  }
  return base + Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
}

export function formatPlannerTotalTimeLabel(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

function normalizedStatus(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Accumulate a running Studio Planner timer when pausing or completing.
 * Matches the planner board: leaving Processing freezes elapsed time;
 * completing writes `completed_at` and `total_time_label`.
 */
export function applyPlannerTimerOnUpdate(params: {
  current: PlannerTimerFields;
  nextStatus?: string | null;
  nowMs?: number;
}): Partial<PlannerTimerFields> {
  const nowMs = params.nowMs ?? Date.now();
  const currentStatus = normalizedStatus(params.current.status);
  const nextStatus = params.nextStatus != null ? normalizedStatus(params.nextStatus) : currentStatus;
  const running = Boolean(params.current.started_at && String(params.current.started_at).trim());
  const leavingProcessing = currentStatus === "processing" && nextStatus !== "processing";
  const pausing = nextStatus === "planning" && running;
  const completing = nextStatus === "completed";
  const starting = nextStatus === "processing" && currentStatus !== "processing";

  if (starting) {
    return {
      started_at: new Date(nowMs).toISOString(),
      total_time_label: null,
      completed_at: null,
    };
  }

  if (!running && !completing) {
    return {};
  }

  if (completing || pausing || leavingProcessing) {
    const elapsed = plannerElapsedSeconds(
      params.current.started_at,
      params.current.elapsed_seconds,
      nowMs
    );
    const patch: Partial<PlannerTimerFields> = {
      elapsed_seconds: elapsed,
      started_at: null,
    };
    if (completing) {
      patch.completed_at = params.current.completed_at?.trim()
        ? params.current.completed_at
        : new Date(nowMs).toISOString();
      patch.total_time_label = formatPlannerTotalTimeLabel(elapsed);
    }
    return patch;
  }

  return {};
}
