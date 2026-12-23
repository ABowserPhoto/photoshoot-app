import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizeBracketSize, parseBracketSizeForDb } from "@/lib/bracketSize";
import { attachClientIdToTaskPayload } from "@/lib/resolveTaskClientId";
import { assignSocialHandleColumns } from "@/lib/socialHandles";

function toBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean"
    ? value
    : typeof value === "string"
      ? ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
      : fallback;
}

export async function createWorkflowShoot(
  supabase: SupabaseClient,
  body: Record<string, unknown>
): Promise<{ ok: true; id: string } | { ok: false; status: number; error: string }> {
  const photoshootType = typeof body.photoshoot_type === "string" ? body.photoshoot_type : "";
  const bracket_size = parseBracketSizeForDb(body.bracket_size, {
    photoshootType,
    fallback: 5,
  });

  const insertRow = { ...body };
  delete insertRow.bracket_size;
  delete insertRow.id;

  if (bracket_size != null) {
    insertRow.bracket_size = bracket_size;
  } else {
    delete insertRow.bracket_size;
  }

  const socialError = assignSocialHandleColumns(insertRow);
  if (socialError) {
    return { ok: false, status: 400, error: socialError };
  }

  insertRow.status = "awaiting_folder_creation";
  insertRow.preview_preference =
    insertRow.preview_preference === "middle" || insertRow.preview_preference === "last"
      ? insertRow.preview_preference
      : "first";
  insertRow.skip_invoice = toBool(insertRow.skip_invoice);
  insertRow.generate_gallery = toBool(insertRow.generate_gallery, true);
  insertRow.is_credit_note = toBool(insertRow.is_credit_note);

  const parsedExpectedRevenue = Number(insertRow.expected_revenue);
  insertRow.expected_revenue =
    insertRow.is_credit_note && Number.isFinite(parsedExpectedRevenue) ? parsedExpectedRevenue : 0;
  insertRow.is_paid = toBool(insertRow.is_paid);

  let payloadWithClient: Record<string, unknown>;
  try {
    payloadWithClient = await attachClientIdToTaskPayload(insertRow, supabase);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : "Failed to resolve CRM client.",
    };
  }

  const { data, error } = await supabase.from("tasks").insert(payloadWithClient).select("id").single();
  if (error) {
    return { ok: false, status: 400, error: error.message };
  }
  if (!data?.id) {
    return { ok: false, status: 400, error: "Shoot insert did not return an id." };
  }
  return { ok: true, id: String(data.id) };
}

export async function updateWorkflowShoot(
  supabase: SupabaseClient,
  taskId: string,
  body: Record<string, unknown>
): Promise<{ ok: true; id: string } | { ok: false; status: number; error: string }> {
  const id = taskId.trim();
  if (!id) {
    return { ok: false, status: 400, error: "id is required." };
  }

  const updateRow = { ...body };
  delete updateRow.id;

  if (updateRow.is_credit_note !== undefined) {
    updateRow.is_credit_note = toBool(updateRow.is_credit_note);
  }

  if (updateRow.expected_revenue !== undefined) {
    const parsedExpectedRevenue = Number(updateRow.expected_revenue);
    updateRow.expected_revenue =
      updateRow.is_credit_note === true && Number.isFinite(parsedExpectedRevenue)
        ? parsedExpectedRevenue
        : 0;
  }

  if (updateRow.is_paid !== undefined) {
    updateRow.is_paid = toBool(updateRow.is_paid);
  }
  if (updateRow.credit_note_paid !== undefined) {
    updateRow.credit_note_paid = toBool(updateRow.credit_note_paid);
  }
  if (updateRow.credit_note_file_url !== undefined) {
    const rawUrl = updateRow.credit_note_file_url;
    updateRow.credit_note_file_url =
      typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : null;
  }
  if (updateRow.skip_invoice !== undefined) {
    updateRow.skip_invoice = toBool(updateRow.skip_invoice);
  }
  if (updateRow.generate_gallery !== undefined) {
    updateRow.generate_gallery = toBool(updateRow.generate_gallery, true);
  }
  if (updateRow.is_archived !== undefined) {
    updateRow.is_archived = toBool(updateRow.is_archived);
  }

  if (updateRow.bracket_size !== undefined) {
    const photoshootType =
      typeof updateRow.photoshoot_type === "string" ? updateRow.photoshoot_type : undefined;
    const parsed = parseBracketSizeForDb(updateRow.bracket_size, {
      photoshootType,
      fallback: 5,
    });
    if (parsed == null) {
      updateRow.bracket_size = null;
    } else {
      updateRow.bracket_size = normalizeBracketSize(parsed, 5);
    }
  }

  const socialError = assignSocialHandleColumns(updateRow);
  if (socialError) {
    return { ok: false, status: 400, error: socialError };
  }

  updateRow.updated_at = new Date().toISOString();

  const wantsCreditNotePaid =
    updateRow.is_credit_note === true &&
    (updateRow.credit_note_paid === true || updateRow.is_paid === true);
  if (wantsCreditNotePaid) {
    const { data: existing, error: existingError } = await supabase
      .from("tasks")
      .select("credit_note_paid, credit_note_file_url")
      .eq("id", id)
      .maybeSingle();
    if (existingError) {
      return { ok: false, status: 400, error: existingError.message };
    }
    if (!existing?.credit_note_paid || !existing?.credit_note_file_url) {
      return {
        ok: false,
        status: 400,
        error: "Upload the credit note PDF to mark this shoot as paid (Credit Note Paid checkbox).",
      };
    }
  }

  let payloadWithClient: Record<string, unknown>;
  try {
    payloadWithClient = await attachClientIdToTaskPayload(updateRow, supabase);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : "Failed to resolve CRM client.",
    };
  }

  const { error } = await supabase.from("tasks").update(payloadWithClient).eq("id", id);
  if (error) {
    return { ok: false, status: 400, error: error.message };
  }

  return { ok: true, id };
}
