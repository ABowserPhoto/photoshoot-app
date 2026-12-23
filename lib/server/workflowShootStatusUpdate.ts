import type { SupabaseClient } from "@supabase/supabase-js";

import { buildWorkflowShootStatusPayload } from "@/lib/workflowShootStatus";

/**
 * Cookie-authed `updateTaskStatus` and Bearer-authed MCP share this timer +
 * status write. Planner sync stays in the caller so Kanban can keep its
 * existing `syncKanbanPhotoshootStatus` sequence.
 */
export async function applyWorkflowShootStatusUpdate(params: {
  supabase: SupabaseClient;
  taskId: string;
  newStatus: string;
  extra?: Record<string, unknown>;
  editorId?: string | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const id = params.taskId.trim();
  if (!id) {
    return { ok: false, error: "Missing task id." };
  }

  const status = params.newStatus.trim();
  if (!status) {
    return { ok: false, error: "Missing status." };
  }

  const { data: currentTask } = await params.supabase
    .from("tasks")
    .select("status, editing_started_at, total_editing_seconds")
    .eq("id", id)
    .maybeSingle();

  const payload = buildWorkflowShootStatusPayload({
    current: (currentTask as {
      status?: string | null;
      editing_started_at?: string | null;
      total_editing_seconds?: number | null;
    } | null) ?? null,
    newStatus: status,
    extra: params.extra,
    editorId: params.editorId,
  });

  try {
    const { error } = await params.supabase.from("tasks").update(payload).eq("id", id);
    if (error) {
      console.error("[updateTaskStatus]", error);
      return { ok: false, error: error.message };
    }
    return { ok: true };
  } catch (error) {
    console.error("[updateTaskStatus]", error);
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to update task status.",
    };
  }
}
