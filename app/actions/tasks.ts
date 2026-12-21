"use server";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";

import { getAuthRole } from "@/lib/server/getAuthRole";
import { MAX_DURATION_SECONDS } from "@/lib/parseDuration";
import { applyWorkflowShootStatusUpdate } from "@/lib/server/workflowShootStatusUpdate";
import { isKanbanCompletionStatus } from "@/lib/workflowShootStatus";

function serviceSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const key = serviceKey || anonKey;
  if (!url || !key) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

async function getSessionUserId(): Promise<string | null> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!supabaseUrl || !supabaseAnonKey) {
    return null;
  }

  const cookieStore = await cookies();
  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => {
            cookieStore.set(name, value, options);
          });
        } catch {
          // Cookie writes can fail in non-mutable contexts; session read still works.
        }
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  return user?.id ?? null;
}

/**
 * Central status-update action.
 *
 * Timer auto-management:
 *
 * • Entering an editing-like status ("Editing", "Processing") from a
 *   non-editing status → stamps `editing_started_at = now` unless a timer
 *   is already running. Folder paths are irrelevant.
 *
 * • Leaving an editing-like status → calculates elapsed seconds since
 *   `editing_started_at`, adds them to `total_editing_seconds`, and
 *   resets `editing_started_at` to null.
 *
 * Explicit timer fields in `extra` are used when they contain real values.
 * Passing `editing_started_at: null` on enter no longer skips the start.
 */
export async function updateTaskStatus(
  taskId: string,
  newStatus: string,
  extra?: Record<string, unknown>
): Promise<{ ok: true } | { ok: false; error: string }> {
  const auth = await getAuthRole();
  if (!auth.authenticated) {
    return { ok: false, error: "Unauthorized" };
  }

  const sb = serviceSupabase();
  if (!sb) {
    return { ok: false, error: "Database is not configured." };
  }

  const id = taskId.trim();
  if (!id) {
    return { ok: false, error: "Missing task id." };
  }

  const status = newStatus.trim();
  if (!status) {
    return { ok: false, error: "Missing status." };
  }

  const editorId = isKanbanCompletionStatus(status) ? await getSessionUserId() : null;
  return applyWorkflowShootStatusUpdate({
    supabase: sb,
    taskId: id,
    newStatus: status,
    extra,
    editorId,
  });
}

/**
 * Admin-only: set workflow task editing duration (`total_editing_seconds`).
 * If editing timer is running, resets `editing_started_at` to now so the live
 * display continues from the adjusted base.
 */
export async function adjustTaskEditingDuration(
  taskId: string,
  totalEditingSeconds: number
): Promise<
  | { ok: true; totalEditingSeconds: number; editingStartedAt: string | null }
  | { ok: false; error: string }
> {
  const auth = await getAuthRole();
  if (!auth.authenticated) {
    return { ok: false, error: "Unauthorized" };
  }
  if (!auth.isAdmin) {
    return { ok: false, error: "Only admins can adjust task timers." };
  }

  const sb = serviceSupabase();
  if (!sb) {
    return { ok: false, error: "Database is not configured." };
  }

  const id = taskId.trim();
  if (!id) {
    return { ok: false, error: "Missing task id." };
  }

  const rawSeconds = Number(totalEditingSeconds);
  if (!Number.isFinite(rawSeconds)) {
    return { ok: false, error: "Invalid duration." };
  }
  const nextTotal = Math.max(0, Math.min(MAX_DURATION_SECONDS, Math.floor(rawSeconds)));

  const { data: row, error: fetchError } = await sb
    .from("tasks")
    .select("id, editing_started_at, total_editing_seconds")
    .eq("id", id)
    .maybeSingle();

  if (fetchError) {
    return { ok: false, error: fetchError.message };
  }
  if (!row) {
    return { ok: false, error: "Task not found." };
  }

  const wasRunning = Boolean(
    typeof (row as { editing_started_at?: unknown }).editing_started_at === "string" &&
      String((row as { editing_started_at: string }).editing_started_at).trim()
  );
  const editingStartedAt = wasRunning ? new Date().toISOString() : null;

  const { error } = await sb
    .from("tasks")
    .update({
      total_editing_seconds: nextTotal,
      editing_started_at: editingStartedAt,
    })
    .eq("id", id);

  if (error) {
    console.error("[adjustTaskEditingDuration]", error);
    return { ok: false, error: error.message };
  }

  return {
    ok: true,
    totalEditingSeconds: nextTotal,
    editingStartedAt,
  };
}

