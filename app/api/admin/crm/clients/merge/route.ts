import { NextResponse } from "next/server";

import { planAgencyLoginMerge } from "@/lib/contactLoginAccess";
import { assertModuleAccess } from "@/lib/server/assertModuleAccess";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type MergeClientsBody = {
  sourceId?: unknown;
  targetId?: unknown;
};

export async function POST(request: Request) {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  let body: MergeClientsBody;
  try {
    body = (await request.json()) as MergeClientsBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : "";
  const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";

  if (!sourceId || !targetId) {
    return NextResponse.json({ error: "sourceId and targetId are required." }, { status: 400 });
  }
  if (sourceId === targetId) {
    return NextResponse.json({ error: "sourceId and targetId must be different." }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const [sourceRes, targetRes] = await Promise.all([
    supabase
      .from("clients")
      .select("id, company_name, user_id, lexoffice_id, lexoffice_contact_id")
      .eq("id", sourceId)
      .maybeSingle(),
    supabase
      .from("clients")
      .select("id, company_name, user_id, lexoffice_id, lexoffice_contact_id")
      .eq("id", targetId)
      .maybeSingle(),
  ]);

  if (sourceRes.error) {
    return NextResponse.json({ error: sourceRes.error.message }, { status: 400 });
  }
  if (targetRes.error) {
    return NextResponse.json({ error: targetRes.error.message }, { status: 400 });
  }
  if (!sourceRes.data) {
    return NextResponse.json({ error: "Source client not found." }, { status: 404 });
  }
  if (!targetRes.data) {
    return NextResponse.json({ error: "Target client not found." }, { status: 404 });
  }

  const resolvedTargetCompanyName = targetRes.data.company_name?.trim() ?? "";
  if (!resolvedTargetCompanyName) {
    return NextResponse.json({ error: "Target client must have a company name." }, { status: 400 });
  }

  const sourceLogin = typeof sourceRes.data.user_id === "string" ? sourceRes.data.user_id.trim() : "";
  const targetLogin = typeof targetRes.data.user_id === "string" ? targetRes.data.user_id.trim() : "";
  const { data: loginContacts, error: loginContactsError } = await supabase
    .from("contacts")
    .select("id, company_id, user_id, is_primary")
    .in("company_id", [sourceId, targetId]);
  if (loginContactsError) {
    return NextResponse.json({ error: loginContactsError.message }, { status: 400 });
  }
  const loginPlan = planAgencyLoginMerge({
    sourceClientUserId: sourceLogin || null,
    targetClientUserId: targetLogin || null,
    contacts: (loginContacts ?? []).map((row) => ({
      id: String(row.id),
      userId: typeof row.user_id === "string" ? row.user_id : null,
      isPrimary: row.is_primary === true,
      fromSource: row.company_id === sourceId,
    })),
  });
  if (loginPlan.unplacedUserId) {
    return NextResponse.json(
      {
        error:
          "Both clients have logins and every contact already has one. Disable a contact login, then merge again.",
      },
      { status: 409 }
    );
  }

  const { count: targetPrimary } = await supabase
    .from("contacts")
    .select("id", { count: "exact", head: true })
    .eq("company_id", targetId)
    .eq("is_primary", true);
  if ((targetPrimary ?? 0) > 0) {
    const { error: clearPrimaryError } = await supabase
      .from("contacts")
      .update({ is_primary: false })
      .eq("company_id", sourceId)
      .eq("is_primary", true);
    if (clearPrimaryError) {
      return NextResponse.json({ error: clearPrimaryError.message }, { status: 400 });
    }
  }

  const { error: moveContactsError } = await supabase
    .from("contacts")
    .update({ company_id: targetId })
    .eq("company_id", sourceId);
  if (moveContactsError) {
    return NextResponse.json({ error: moveContactsError.message }, { status: 400 });
  }

  const { error: tasksError } = await supabase
    .from("tasks")
    .update({
      client_id: targetId,
      company_name: resolvedTargetCompanyName,
      updated_at: new Date().toISOString(),
    })
    .eq("client_id", sourceId);

  if (tasksError) {
    return NextResponse.json({ error: tasksError.message }, { status: 400 });
  }

  const sourceCompanyName = sourceRes.data.company_name?.trim() ?? "";
  if (sourceCompanyName) {
    const { error: legacyTasksError } = await supabase
      .from("tasks")
      .update({
        client_id: targetId,
        company_name: resolvedTargetCompanyName,
        updated_at: new Date().toISOString(),
      })
      .eq("company_name", sourceCompanyName)
      .is("client_id", null);

    if (legacyTasksError) {
      return NextResponse.json({ error: legacyTasksError.message }, { status: 400 });
    }
  }

  if (sourceLogin) {
    const { error: clearLoginError } = await supabase.from("clients").update({ user_id: null }).eq("id", sourceId);
    if (clearLoginError) {
      return NextResponse.json({ error: clearLoginError.message }, { status: 400 });
    }
  }
  if (loginPlan.agencyUserId && loginPlan.agencyUserId !== targetLogin) {
    const { error: moveLoginError } = await supabase
      .from("clients")
      .update({ user_id: loginPlan.agencyUserId })
      .eq("id", targetId);
    if (moveLoginError) {
      return NextResponse.json({ error: moveLoginError.message }, { status: 400 });
    }
  }
  for (const [contactId, userId] of Object.entries(loginPlan.contactUserIds)) {
    const { error: contactLoginError } = await supabase
      .from("contacts")
      .update({ user_id: userId })
      .eq("id", contactId);
    if (contactLoginError) {
      return NextResponse.json({ error: contactLoginError.message }, { status: 400 });
    }
  }

  const targetLexofficeId =
    (typeof targetRes.data.lexoffice_id === "string" && targetRes.data.lexoffice_id.trim()) ||
    (typeof targetRes.data.lexoffice_contact_id === "string" && targetRes.data.lexoffice_contact_id.trim()) ||
    "";
  const sourceLexofficeId =
    (typeof sourceRes.data.lexoffice_id === "string" && sourceRes.data.lexoffice_id.trim()) ||
    (typeof sourceRes.data.lexoffice_contact_id === "string" && sourceRes.data.lexoffice_contact_id.trim()) ||
    "";
  if (!targetLexofficeId && sourceLexofficeId) {
    const { error: clearLexError } = await supabase
      .from("clients")
      .update({ lexoffice_id: null, lexoffice_contact_id: null })
      .eq("id", sourceId);
    if (clearLexError) {
      return NextResponse.json({ error: clearLexError.message }, { status: 400 });
    }
    const { error: lexError } = await supabase
      .from("clients")
      .update({ lexoffice_id: sourceLexofficeId, lexoffice_contact_id: sourceLexofficeId })
      .eq("id", targetId);
    if (lexError) {
      return NextResponse.json({ error: lexError.message }, { status: 400 });
    }
  }

  const { error: deleteError } = await supabase.from("clients").delete().eq("id", sourceId);
  if (deleteError) {
    return NextResponse.json({ error: deleteError.message }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}
