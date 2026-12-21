import type { SupabaseClient } from "@supabase/supabase-js";

import {
  clientAccountIdSet,
  filterPlannerStaffProfiles,
  isSelectablePlannerStaffProfile,
} from "@/lib/plannerAssignees";

export type PlannerStaffAssignee = {
  id: string;
  email: string | null;
  full_name: string | null;
  role: string | null;
  is_archived: boolean;
};

type AssigneeProfileRow = {
  id: string;
  email: string | null;
  full_name: string | null;
  role?: string | null;
  is_archived?: boolean | null;
};

export async function loadClientAccountIds(sb: SupabaseClient): Promise<Set<string>> {
  const [clients, contacts] = await Promise.all([
    sb.from("clients").select("user_id"),
    sb.from("contacts").select("user_id"),
  ]);
  if (clients.error) {
    console.warn("[planner/assignees] clients lookup skipped:", clients.error.message);
  }
  if (contacts.error) {
    console.warn("[planner/assignees] contacts lookup skipped:", contacts.error.message);
  }
  return clientAccountIdSet([
    ...((clients.data ?? []) as { user_id?: unknown }[]),
    ...((contacts.data ?? []) as { user_id?: unknown }[]),
  ]);
}

async function loadStaffProfileRows(
  sb: SupabaseClient
): Promise<{ rows: AssigneeProfileRow[]; error: string | null }> {
  const primary = await sb
    .from("profiles")
    .select("id, email, full_name, role, is_archived")
    .or("is_archived.eq.false,is_archived.is.null")
    .not("role", "is", null)
    .not("role", "ilike", "client")
    .order("full_name");

  if (!primary.error) {
    return { rows: (primary.data ?? []) as AssigneeProfileRow[], error: null };
  }

  if (/is_archived|schema cache|Could not find/i.test(primary.error.message)) {
    const retry = await sb
      .from("profiles")
      .select("id, email, full_name, role")
      .not("role", "is", null)
      .not("role", "ilike", "client")
      .order("full_name");
    if (retry.error) {
      return { rows: [], error: retry.error.message };
    }
    return { rows: (retry.data ?? []) as AssigneeProfileRow[], error: null };
  }

  return { rows: [], error: primary.error.message };
}

export async function loadPlannerStaffAssignees(
  sb: SupabaseClient
): Promise<{ ok: true; data: PlannerStaffAssignee[] } | { ok: false; error: string }> {
  const [profilesResult, clientIds] = await Promise.all([
    loadStaffProfileRows(sb),
    loadClientAccountIds(sb),
  ]);

  if (profilesResult.error) {
    return { ok: false, error: profilesResult.error };
  }

  return {
    ok: true,
    data: filterPlannerStaffProfiles(profilesResult.rows, clientIds).map((row) => ({
      id: row.id,
      email: row.email ?? null,
      full_name: row.full_name ?? null,
      role: typeof row.role === "string" ? row.role : null,
      is_archived: row.is_archived === true,
    })),
  };
}

export async function assertPlannerStaffAssigneeIds(
  sb: SupabaseClient,
  ids: readonly string[]
): Promise<{ ok: true } | { ok: false; error: string }> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return { ok: true };
  }

  const [profilesResult, clientIds] = await Promise.all([
    sb.from("profiles").select("id, role, is_archived").in("id", unique),
    loadClientAccountIds(sb),
  ]);
  if (profilesResult.error) {
    return { ok: false, error: profilesResult.error.message };
  }

  const rows = (profilesResult.data ?? []) as Array<{
    id?: unknown;
    role?: unknown;
    is_archived?: boolean | null;
  }>;
  const byId = new Map(rows.map((row) => [String(row.id ?? ""), row]));

  for (const id of unique) {
    const row = byId.get(id);
    if (!row || !isSelectablePlannerStaffProfile(row, clientIds)) {
      return {
        ok: false,
        error: `Assignee ${id} is not an active staff account.`,
      };
    }
  }

  return { ok: true };
}

export function collectPlannerAssigneeIds(params: {
  assignedTo?: unknown;
  assignedUsers?: unknown;
}): string[] {
  const ids: string[] = [];
  if (typeof params.assignedTo === "string" && params.assignedTo.trim()) {
    ids.push(params.assignedTo.trim());
  }
  if (Array.isArray(params.assignedUsers)) {
    for (const item of params.assignedUsers) {
      if (!item || typeof item !== "object") continue;
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string" && id.trim()) {
        ids.push(id.trim());
      }
    }
  }
  return ids;
}
