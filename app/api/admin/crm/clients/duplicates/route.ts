import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

import { groupDuplicateClients, type DuplicateClientRow } from "@/lib/crmClientContacts";
import { assertModuleAccess } from "@/lib/server/assertModuleAccess";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function serviceSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

export async function GET() {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const supabase = serviceSupabase();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const [clientsRes, tasksRes, contactsRes] = await Promise.all([
    supabase.from("clients").select("id, company_name, user_id, lexoffice_id, lexoffice_contact_id"),
    supabase.from("tasks").select("client_id"),
    supabase.from("contacts").select("company_id"),
  ]);
  if (clientsRes.error) {
    return NextResponse.json({ error: clientsRes.error.message }, { status: 400 });
  }
  if (tasksRes.error) {
    return NextResponse.json({ error: tasksRes.error.message }, { status: 400 });
  }
  if (contactsRes.error) {
    return NextResponse.json({ error: contactsRes.error.message }, { status: 400 });
  }

  const taskCounts = new Map<string, number>();
  for (const row of tasksRes.data ?? []) {
    const clientId = typeof row.client_id === "string" ? row.client_id : "";
    if (!clientId) {
      continue;
    }
    taskCounts.set(clientId, (taskCounts.get(clientId) ?? 0) + 1);
  }
  const contactCounts = new Map<string, number>();
  for (const row of contactsRes.data ?? []) {
    const companyId = typeof row.company_id === "string" ? row.company_id : "";
    if (!companyId) {
      continue;
    }
    contactCounts.set(companyId, (contactCounts.get(companyId) ?? 0) + 1);
  }

  const rows: DuplicateClientRow[] = (clientsRes.data ?? []).flatMap((row) => {
    const id = typeof row.id === "string" ? row.id : "";
    const companyName = typeof row.company_name === "string" ? row.company_name.trim() : "";
    if (!id || !companyName) {
      return [];
    }
    const lexofficeId =
      (typeof row.lexoffice_id === "string" && row.lexoffice_id.trim()) ||
      (typeof row.lexoffice_contact_id === "string" && row.lexoffice_contact_id.trim()) ||
      "";
    return [
      {
        id,
        companyName,
        taskCount: taskCounts.get(id) ?? 0,
        contactCount: contactCounts.get(id) ?? 0,
        hasLogin: typeof row.user_id === "string" && row.user_id.trim() !== "",
        hasLexofficeId: lexofficeId !== "",
      },
    ];
  });

  return NextResponse.json({ ok: true, groups: groupDuplicateClients(rows) });
}
