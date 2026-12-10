import { NextResponse } from "next/server";

import { assertModuleAccess } from "@/lib/server/assertModuleAccess";
import { createCookieAuthServerClient } from "@/lib/server/supabaseServer";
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

  const cookieClient = await createCookieAuthServerClient();
  const staffUser = cookieClient ? (await cookieClient.auth.getUser()).data.user : null;

  const { data, error } = await supabase.rpc("merge_crm_clients", {
    p_source_id: sourceId,
    p_target_id: targetId,
    p_staff_user_id: staffUser?.id ?? null,
  });
  if (error) {
    const message = error.message || "Merge failed.";
    if (/merge_crm_clients|schema cache|Could not find the function/i.test(message)) {
      return NextResponse.json(
        { error: "Client merge is not available until the database migration is applied." },
        { status: 503 }
      );
    }
    const status = /every contact already has one/i.test(message)
      ? 409
      : /not found/i.test(message)
        ? 404
        : 400;
    return NextResponse.json({ error: message }, { status });
  }

  const discardedLexofficeId =
    data && typeof data === "object" && typeof (data as { discardedLexofficeId?: unknown }).discardedLexofficeId === "string"
      ? (data as { discardedLexofficeId: string }).discardedLexofficeId
      : null;

  return NextResponse.json({ ok: true, discardedLexofficeId });
}
