import type { SupabaseClient } from "@supabase/supabase-js";

import { clampMcpLimit } from "@/lib/mcpLimits";
import { redactSecrets } from "@/lib/mcpRedact";
import { syncKanbanPhotoshootStatusCore } from "@/lib/server/kanbanPlannerSync";
import { applyWorkflowShootStatusUpdate } from "@/lib/server/workflowShootStatusUpdate";
import { createWorkflowShoot, updateWorkflowShoot } from "@/lib/server/workflowShootWrites";
import { shouldSyncKanbanPlannerStatus } from "@/lib/workflowShootStatus";

export async function workflowListShoots(
  supabase: SupabaseClient,
  input: {
    status?: string;
    isArchived?: boolean;
    photoshootType?: string;
    isPaid?: boolean;
    from?: string;
    to?: string;
    search?: string;
    limit?: number;
  }
) {
  const limit = clampMcpLimit(input.limit);
  let query = supabase.from("tasks").select("*").order("photoshoot_date", { ascending: false }).limit(limit);

  const archived = input.isArchived === true;
  query = query.eq("is_archived", archived);

  if (input.status?.trim()) query = query.eq("status", input.status.trim());
  if (input.photoshootType?.trim()) query = query.eq("photoshoot_type", input.photoshootType.trim());
  if (typeof input.isPaid === "boolean") query = query.eq("is_paid", input.isPaid);
  if (input.from?.trim()) query = query.gte("photoshoot_date", input.from.trim());
  if (input.to?.trim()) query = query.lte("photoshoot_date", input.to.trim());

  const { data, error } = await query;
  if (error) return { ok: false as const, error: error.message };

  const search = input.search?.trim().toLowerCase() ?? "";
  const shoots = ((data ?? []) as Array<Record<string, unknown>>).filter((row) => {
    if (!search) return true;
    const haystack = `${row.title ?? ""} ${row.company_name ?? ""} ${row.shoot_location ?? ""} ${row.photoshoot_type ?? ""}`.toLowerCase();
    return haystack.includes(search);
  });

  return { ok: true as const, data: redactSecrets({ shoots }) };
}

export async function workflowGetShoot(supabase: SupabaseClient, id: string) {
  const shootId = id.trim();
  if (!shootId) return { ok: false as const, error: "id is required." };

  const { data, error } = await supabase.from("tasks").select("*").eq("id", shootId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Shoot not found." };

  const linked = await supabase.from("studio_tasks").select("*").eq("photoshoot_id", shootId);
  if (linked.error) return { ok: false as const, error: linked.error.message };

  return {
    ok: true as const,
    data: redactSecrets({
      shoot: data,
      studio_tasks: linked.data ?? [],
    }),
  };
}

export async function workflowCreateShoot(supabase: SupabaseClient, body: Record<string, unknown>) {
  const result = await createWorkflowShoot(supabase, body);
  if (!result.ok) return { ok: false as const, error: result.error };
  return workflowGetShoot(supabase, result.id);
}

export async function workflowUpdateShoot(
  supabase: SupabaseClient,
  id: string,
  body: Record<string, unknown>
) {
  const result = await updateWorkflowShoot(supabase, id, body);
  if (!result.ok) return { ok: false as const, error: result.error };
  return workflowGetShoot(supabase, result.id);
}

export async function workflowUpdateShootStatus(
  supabase: SupabaseClient,
  input: { id: string; status: string }
) {
  const id = input.id.trim();
  const status = input.status.trim();
  if (!id) return { ok: false as const, error: "id is required." };
  if (!status) return { ok: false as const, error: "status is required." };

  const { data: current, error: loadError } = await supabase
    .from("tasks")
    .select("id, title, company_name")
    .eq("id", id)
    .maybeSingle();
  if (loadError) return { ok: false as const, error: loadError.message };
  if (!current) return { ok: false as const, error: "Shoot not found." };

  const updated = await applyWorkflowShootStatusUpdate({
    supabase,
    taskId: id,
    newStatus: status,
  });
  if (!updated.ok) return updated;

  if (shouldSyncKanbanPlannerStatus(status)) {
    const displayName =
      (typeof current.title === "string" && current.title.trim()) ||
      (typeof current.company_name === "string" && current.company_name.trim()) ||
      "Photoshoot";
    const sync = await syncKanbanPhotoshootStatusCore(supabase, {
      photoshootId: id,
      newStatusLabel: status,
      photoshootDisplayName: displayName,
    });
    if (!sync.ok) return sync;
  }

  return workflowGetShoot(supabase, id);
}
