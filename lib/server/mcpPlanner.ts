import type { SupabaseClient } from "@supabase/supabase-js";

import { clampMcpLimit } from "@/lib/mcpLimits";
import { redactSecrets } from "@/lib/mcpRedact";
import { parseAssignedUsers, serializeAssignedUsers } from "@/lib/plannerAssignees";
import { createStandardPlannerSubtasksJson } from "@/lib/plannerStandardSubtasks";
import { applyPlannerTimerOnUpdate } from "@/lib/plannerTimer";
import {
  assertPlannerStaffAssigneeIds,
  collectPlannerAssigneeIds,
  loadPlannerStaffAssignees,
} from "@/lib/server/plannerStaffDirectory";

function toNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeFileLocations(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const trimmed = typeof entry === "string" ? entry.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.length > 0 ? unique : null;
}

export async function plannerListAssignees(supabase: SupabaseClient) {
  const result = await loadPlannerStaffAssignees(supabase);
  if (!result.ok) return result;
  return { ok: true as const, data: redactSecrets({ assignees: result.data }) };
}

export async function plannerListTasks(
  supabase: SupabaseClient,
  input: {
    status?: string;
    assigneeId?: string;
    photoshootId?: string;
    includeTemplates?: boolean;
    includeCompleted?: boolean;
    search?: string;
    limit?: number;
  }
) {
  const limit = clampMcpLimit(input.limit);
  let query = supabase.from("studio_tasks").select("*").order("order_index", { ascending: true }).limit(limit);

  if (input.status?.trim()) {
    query = query.eq("status", input.status.trim());
  }
  if (input.photoshootId?.trim()) {
    query = query.eq("photoshoot_id", input.photoshootId.trim());
  }
  if (input.assigneeId?.trim()) {
    query = query.eq("assigned_to", input.assigneeId.trim());
  }

  const { data, error } = await query;
  if (error) return { ok: false as const, error: error.message };

  const includeTemplates = input.includeTemplates === true;
  const includeCompleted = input.includeCompleted !== false;
  const search = input.search?.trim().toLowerCase() ?? "";

  const tasks = ((data ?? []) as Array<Record<string, unknown>>).filter((row) => {
    const status = String(row.status ?? "").toLowerCase();
    if (!includeTemplates && status === "template") return false;
    if (!includeCompleted && status === "completed") return false;
    if (!search) return true;
    const haystack = `${row.title ?? ""} ${row.description ?? ""} ${row.client_name ?? ""}`.toLowerCase();
    return haystack.includes(search);
  });

  return { ok: true as const, data: redactSecrets({ tasks }) };
}

export async function plannerCreateTask(
  supabase: SupabaseClient,
  input: {
    title?: string;
    description?: string;
    status?: string;
    assignedTo?: string | null;
    assignedUsers?: unknown;
    dueDate?: string | null;
    label?: string | null;
    recurringType?: string | null;
    clientName?: string | null;
    photoshootId?: string | null;
    attachStandardSubtasks?: boolean;
  }
) {
  const assignedUsers = parseAssignedUsers(input.assignedUsers);
  const assigneeCheck = await assertPlannerStaffAssigneeIds(
    supabase,
    collectPlannerAssigneeIds({
      assignedTo: input.assignedTo,
      assignedUsers,
    })
  );
  if (!assigneeCheck.ok) return assigneeCheck;

  const title = toNullableString(input.title) ?? "Untitled Task";
  const subtasks = input.attachStandardSubtasks === true ? createStandardPlannerSubtasksJson(title) : [];

  const { data, error } = await supabase
    .from("studio_tasks")
    .insert({
      title,
      description: toNullableString(input.description) ?? "",
      status: toNullableString(input.status) ?? "master",
      assigned_to: toNullableString(input.assignedTo),
      assigned_users: serializeAssignedUsers(assignedUsers),
      due_date: input.dueDate === undefined ? null : toNullableString(input.dueDate),
      label: toNullableString(input.label),
      recurring_type: toNullableString(input.recurringType) ?? "none",
      client_name: toNullableString(input.clientName),
      photoshoot_id: toNullableString(input.photoshootId),
      elapsed_seconds: 0,
      started_at: null,
      total_time_label: null,
      completed_at: null,
      order_index: 999999,
      is_auto_generated: false,
      subtasks,
    })
    .select("*")
    .single();

  if (error) return { ok: false as const, error: error.message };
  return { ok: true as const, data: redactSecrets({ task: data }) };
}

export async function plannerUpdateTask(
  supabase: SupabaseClient,
  input: {
    id: string;
    title?: string;
    description?: string;
    status?: string;
    assignedTo?: string | null;
    assignedUsers?: unknown;
    dueDate?: string | null;
    label?: string | null;
    subtasks?: unknown;
    filePath?: string | null;
    fileLocations?: unknown;
    pauseReason?: string | null;
    recurringType?: string | null;
  }
) {
  const taskId = input.id.trim();
  if (!taskId) return { ok: false as const, error: "Task id is required." };

  const { data: current, error: loadError } = await supabase
    .from("studio_tasks")
    .select("id, status, started_at, elapsed_seconds, total_time_label, completed_at")
    .eq("id", taskId)
    .maybeSingle();
  if (loadError) return { ok: false as const, error: loadError.message };
  if (!current) return { ok: false as const, error: "Task not found." };

  if (input.assignedTo !== undefined || input.assignedUsers !== undefined) {
    const assigneeCheck = await assertPlannerStaffAssigneeIds(
      supabase,
      collectPlannerAssigneeIds({
        assignedTo: input.assignedTo,
        assignedUsers: input.assignedUsers,
      })
    );
    if (!assigneeCheck.ok) return assigneeCheck;
  }

  const payload: Record<string, unknown> = {};
  if (input.title !== undefined) payload.title = toNullableString(input.title) ?? "Untitled Task";
  if (input.description !== undefined) payload.description = toNullableString(input.description) ?? "";
  if (input.status !== undefined) payload.status = toNullableString(input.status) ?? "master";
  if (input.pauseReason !== undefined) payload.pause_reason = toNullableString(input.pauseReason);
  if (input.dueDate !== undefined) payload.due_date = input.dueDate === null ? null : toNullableString(input.dueDate);
  if (input.recurringType !== undefined) payload.recurring_type = toNullableString(input.recurringType) ?? "none";
  if (input.label !== undefined) payload.label = toNullableString(input.label);
  if (input.assignedTo !== undefined) payload.assigned_to = toNullableString(input.assignedTo);
  if (input.assignedUsers !== undefined) {
    payload.assigned_users = serializeAssignedUsers(parseAssignedUsers(input.assignedUsers));
  }
  if (input.subtasks !== undefined) payload.subtasks = Array.isArray(input.subtasks) ? input.subtasks : [];
  if (input.fileLocations !== undefined) payload.file_locations = normalizeFileLocations(input.fileLocations);
  if (input.filePath !== undefined) payload.file_path = toNullableString(input.filePath);

  if (input.status !== undefined) {
    Object.assign(
      payload,
      applyPlannerTimerOnUpdate({
        current: current as {
          status?: string | null;
          started_at?: string | null;
          elapsed_seconds?: number | null;
          total_time_label?: string | null;
          completed_at?: string | null;
        },
        nextStatus: input.status,
      })
    );
  }

  if (Object.keys(payload).length === 0) {
    return { ok: false as const, error: "No fields to update." };
  }

  const { data, error } = await supabase.from("studio_tasks").update(payload).eq("id", taskId).select("*").single();
  if (error) return { ok: false as const, error: error.message };
  return { ok: true as const, data: redactSecrets({ task: data }) };
}
