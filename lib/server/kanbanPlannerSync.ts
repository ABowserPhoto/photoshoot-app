import type { SupabaseClient } from "@supabase/supabase-js";

export type SyncResult = { ok: true } | { ok: false; error: string };

const KANBAN_READY_FOR_REVIEW = "Ready for Review";
const KANBAN_COMPLETED = "Completed";

function createPhotoshootReviewSubtasksJson(): Array<{ title: string; completed: boolean }> {
  return [
    { title: "Review", completed: false },
    { title: "Editing", completed: false },
    { title: "Edited", completed: false },
    { title: "Send Email", completed: false },
    { title: "Completed", completed: false },
  ];
}

/**
 * After Kanban (`tasks`) status changes: auto-create a planner row or complete
 * the linked planner task. Auth stays in the caller.
 */
export async function syncKanbanPhotoshootStatusCore(
  supabase: SupabaseClient,
  input: {
    photoshootId: string;
    newStatusLabel: string;
    photoshootDisplayName: string;
  }
): Promise<SyncResult> {
  const id = input.photoshootId.trim();
  if (!id) {
    return { ok: false, error: "Missing photoshoot id." };
  }

  if (input.newStatusLabel === KANBAN_READY_FOR_REVIEW) {
    const { data: existing, error: selErr } = await supabase
      .from("studio_tasks")
      .select("id")
      .eq("photoshoot_id", id)
      .maybeSingle();

    if (selErr) {
      console.error("[agency-sync] studio_tasks select", selErr);
      return { ok: false, error: selErr.message };
    }

    if (!existing) {
      const name = input.photoshootDisplayName.trim() || "Photoshoot";
      const title = `Review Photoshoot: ${name}`;
      const subtasks = createPhotoshootReviewSubtasksJson();

      const { error: insErr } = await supabase.from("studio_tasks").insert({
        title,
        description: "",
        status: "planning",
        photoshoot_id: id,
        is_auto_generated: true,
        label: "Photoshoot",
        file_path: null,
        elapsed_seconds: 0,
        started_at: null,
        total_time_label: null,
        completed_at: null,
        due_date: null,
        recurring_type: "none",
        subtasks,
        assigned_users: [],
        assigned_to: null,
        order_index: 999999,
      });

      if (insErr) {
        console.error("[agency-sync] studio_tasks insert", insErr);
        return { ok: false, error: insErr.message };
      }
    }
  }

  if (input.newStatusLabel === KANBAN_COMPLETED) {
    const nowIso = new Date().toISOString();
    const { error: upErr } = await supabase
      .from("studio_tasks")
      .update({
        status: "completed",
        completed_at: nowIso,
      })
      .eq("photoshoot_id", id);

    if (upErr) {
      console.error("[agency-sync] studio_tasks complete from kanban", upErr);
      return { ok: false, error: upErr.message };
    }
  }

  return { ok: true };
}
