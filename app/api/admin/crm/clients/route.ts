import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

import { withSinglePrimary } from "@/lib/crmClientContacts";
import { buildCompanyLtvMap, normalizeCompanyKey } from "@/lib/crmClientLtv";
import {
  parsePricingTier,
  readPricingTierField,
  resolveClientPricingTier,
  type PricingTier,
} from "@/lib/pricingTiers";
import { assertModuleAccess } from "@/lib/server/assertModuleAccess";
import { loadReminderDatesByCompanyId } from "@/lib/server/contactReminderDates";
import { deleteCrmClient } from "@/lib/server/deleteCrmClient";
import { getAdminAreaAuth } from "@/lib/server/getAdminAreaAuth";
import { pushClientToLexoffice, type ContactPerson } from "@/lib/server/lexofficeContacts";
import { loadContactPersonsByCompany, syncClientContacts } from "@/lib/server/syncClientContacts";
import { readSocialHandleField, type SocialPlatform } from "@/lib/socialHandles";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type ClientRow = {
  id: string;
  company_name: string | null;
  contact_name?: string | null;
  email?: string | null;
  phone?: string | null;
  billing_address?: string | null;
  lexoffice_id?: string | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  lexoffice_contact_id?: string | null;
  contact_persons?: ContactPerson[] | null;
  is_approved?: boolean | null;
  user_id?: string | null;
  pricing_tier?: string | null;
  instagram?: string | null;
  tiktok?: string | null;
};

export type CrmClientRecord = {
  id: string;
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  billingAddress: string;
  lexofficeId: string;
  contactPersons: ContactPerson[];
  lifetimeRevenue: number;
  reminderDates: string[];
  isApproved: boolean;
  hasLogin: boolean;
  pricingTier: PricingTier | null;
  instagram: string;
  tiktok: string;
  staffNote: string;
};

function serviceSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

function composeBillingAddress(row: ClientRow): string {
  const explicit = row.billing_address?.trim();
  if (explicit) {
    return explicit;
  }
  const parts = [row.street?.trim(), [row.zip_code?.trim(), row.city?.trim()].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(", ");
  return parts;
}

function safeContactPersons(value: unknown): ContactPerson[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const people: ContactPerson[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const row = item as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name : "";
    if (!name.trim()) {
      continue;
    }
    people.push({
      id: typeof row.id === "string" ? row.id : String(Math.random()),
      name,
      email: typeof row.email === "string" ? row.email : "",
      phone: typeof row.phone === "string" ? row.phone : "",
      role: typeof row.role === "string" ? row.role : "",
      isPrimary: row.isPrimary === true || row.is_primary === true,
      instagram: typeof row.instagram === "string" ? row.instagram : "",
      tiktok: typeof row.tiktok === "string" ? row.tiktok : "",
      userId: typeof row.userId === "string" ? row.userId : typeof row.user_id === "string" ? row.user_id : null,
      loginDisabled: row.loginDisabled === true || row.login_disabled === true,
    });
  }
  return withSinglePrimary(people);
}

function mapClientRow(
  row: ClientRow,
  ltvByCompany: Map<string, number>,
  reminderDatesByCompany: Map<string, string[]> = new Map(),
  personsByCompany: Map<string, ContactPerson[]> = new Map(),
  staffNotesByClient: Map<string, string> = new Map()
): CrmClientRecord {
  const companyName = row.company_name?.trim() ?? "";
  const companyKey = normalizeCompanyKey(companyName);
  return {
    id: row.id,
    companyName,
    contactName: row.contact_name?.trim() ?? "",
    email: row.email?.trim() ?? "",
    phone: row.phone?.trim() ?? "",
    billingAddress: composeBillingAddress(row),
    lexofficeId: row.lexoffice_id?.trim() || row.lexoffice_contact_id?.trim() || "",
    contactPersons: personsByCompany.get(row.id) ?? safeContactPersons(row.contact_persons),
    lifetimeRevenue: companyKey ? (ltvByCompany.get(companyKey) ?? 0) : 0,
    reminderDates: reminderDatesByCompany.get(row.id) ?? [],
    isApproved: row.is_approved === true,
    hasLogin: Boolean(row.user_id?.trim()),
    pricingTier: parsePricingTier(row.pricing_tier),
    instagram: row.instagram?.trim() ?? "",
    tiktok: row.tiktok?.trim() ?? "",
    staffNote: staffNotesByClient.get(row.id)?.trim() ?? "",
  };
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

  const [clientsRes, tasksRes] = await Promise.all([
    supabase.from("clients").select("*").order("company_name", { ascending: true }),
    supabase
      .from("tasks")
      .select(
        "company_name, client, expected_revenue, is_paid, credit_note_paid, is_credit_note, status, services, products, discount, tax_percentage, amount_type"
      ),
  ]);

  if (clientsRes.error) {
    return NextResponse.json({ error: clientsRes.error.message }, { status: 400 });
  }
  if (tasksRes.error) {
    return NextResponse.json({ error: tasksRes.error.message }, { status: 400 });
  }

  const ltvByCompany = buildCompanyLtvMap((tasksRes.data ?? []) as Record<string, unknown>[]);
  const [reminderDatesByCompany, personsByCompany] = await Promise.all([
    loadReminderDatesByCompanyId(supabase),
    loadContactPersonsByCompany(supabase),
  ]);
  let staffNotesByClient: Map<string, string>;
  try {
    staffNotesByClient = await loadStaffNotesByClient(supabase);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load staff notes.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
  const clients = ((clientsRes.data ?? []) as ClientRow[])
    .map((row) => mapClientRow(row, ltvByCompany, reminderDatesByCompany, personsByCompany, staffNotesByClient))
    .sort((a, b) => a.companyName.localeCompare(b.companyName, "en"));

  return NextResponse.json({ ok: true, clients });
}

async function loadStaffNotesByClient(
  supabase: NonNullable<ReturnType<typeof serviceSupabase>>
): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  const { data, error } = await supabase.from("client_staff_notes").select("client_id, body");
  if (error) {
    if (/client_staff_notes|schema cache|Could not find/i.test(error.message)) {
      return notes;
    }
    throw new Error(error.message);
  }
  for (const row of data ?? []) {
    const clientId = typeof row.client_id === "string" ? row.client_id : "";
    const body = typeof row.body === "string" ? row.body.trim() : "";
    if (clientId && body) {
      notes.set(clientId, body);
    }
  }
  return notes;
}

const TASK_LTV_COLUMNS =
  "company_name, client, expected_revenue, is_paid, credit_note_paid, is_credit_note, status, services, products, discount, tax_percentage, amount_type";

async function finishClientWrite(
  supabase: NonNullable<ReturnType<typeof serviceSupabase>>,
  row: ClientRow,
  persons: ContactPerson[],
  status = 200
) {
  const syncError = await syncClientContacts(supabase, row.id, persons);
  if (syncError) {
    return NextResponse.json(
      { error: `Client saved, but the contact list was not: ${syncError}` },
      { status: 400 }
    );
  }
  const { data: tasks } = await supabase.from("tasks").select(TASK_LTV_COLUMNS);
  const ltvByCompany = buildCompanyLtvMap((tasks ?? []) as Record<string, unknown>[]);
  const client = mapClientRow(row, ltvByCompany);
  client.contactPersons = safeContactPersons(persons);
  return NextResponse.json({ ok: true, client }, { status });
}

type ClientUpsertBody = {
  id?: unknown;
  company_name?: unknown;
  contact_name?: unknown;
  email?: unknown;
  phone?: unknown;
  billing_address?: unknown;
  lexoffice_id?: unknown;
  contact_persons?: unknown;
  is_approved?: unknown;
  pricing_tier?: unknown;
  instagram?: unknown;
  tiktok?: unknown;
};

function readOptionalSocialHandle(
  body: ClientUpsertBody,
  platform: SocialPlatform
): { ok: true; present: false } | { ok: true; present: true; handle: string | null } | { ok: false; error: string } {
  if (!Object.prototype.hasOwnProperty.call(body, platform)) {
    return { ok: true, present: false };
  }
  const parsed = readSocialHandleField(body[platform], platform);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, present: true, handle: parsed.handle };
}

export async function POST(request: Request) {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  let body: ClientUpsertBody;
  try {
    body = (await request.json()) as ClientUpsertBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const companyName = typeof body.company_name === "string" ? body.company_name.trim() : "";
  if (!companyName) {
    return NextResponse.json({ error: "company_name is required." }, { status: 400 });
  }

  const supabase = serviceSupabase();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const instagramField = readOptionalSocialHandle(body, "instagram");
  if (!instagramField.ok) {
    return NextResponse.json({ error: instagramField.error }, { status: 400 });
  }
  const tiktokField = readOptionalSocialHandle(body, "tiktok");
  if (!tiktokField.ok) {
    return NextResponse.json({ error: tiktokField.error }, { status: 400 });
  }

  const lexofficeId =
    typeof body.lexoffice_id === "string" ? body.lexoffice_id.trim() || null : null;
  const contactPersons = safeContactPersons(body.contact_persons);

  const payload = {
    company_name: companyName,
    contact_name: typeof body.contact_name === "string" ? body.contact_name.trim() || null : null,
    email: typeof body.email === "string" ? body.email.trim() || null : null,
    phone: typeof body.phone === "string" ? body.phone.trim() || null : null,
    billing_address: typeof body.billing_address === "string" ? body.billing_address.trim() || null : null,
    lexoffice_id: lexofficeId,
    lexoffice_contact_id: lexofficeId,
    contact_persons: contactPersons,
    ...(instagramField.present ? { instagram: instagramField.handle } : {}),
    ...(tiktokField.present ? { tiktok: tiktokField.handle } : {}),
  };

  const clientId = typeof body.id === "string" ? body.id.trim() : "";
  const requestedApproval = typeof body.is_approved === "boolean" ? body.is_approved : null;
  let existingApproval: { is_approved?: boolean | null; pricing_tier?: string | null } | null = null;
  if (clientId) {
    const { data: existing, error: existingError } = await supabase
      .from("clients")
      .select("is_approved, pricing_tier")
      .eq("id", clientId)
      .maybeSingle();
    if (existingError) {
      return NextResponse.json({ error: existingError.message }, { status: 400 });
    }
    if (!existing) {
      return NextResponse.json({ error: "Client not found." }, { status: 404 });
    }
    existingApproval = existing;
  }

  const wasApproved = existingApproval?.is_approved === true;
  const nextApproved = requestedApproval ?? (clientId ? wasApproved : true);
  const tierField = readPricingTierField(body);
  const tierResult = resolveClientPricingTier({
    requiresTier: Boolean(clientId) && !wasApproved && nextApproved,
    field: tierField,
    existing: parsePricingTier(existingApproval?.pricing_tier),
  });
  if (!tierResult.ok) {
    return NextResponse.json({ error: tierResult.error }, { status: 400 });
  }

  // Omit the column on create/upsert unless a tier was chosen, so a Lexoffice
  // match cannot clear a tier that was already assigned.
  const record = {
    ...payload,
    is_approved: nextApproved,
    ...(clientId || tierField.status === "tier" ? { pricing_tier: tierResult.tier } : {}),
  };

  // Pending clients stay local until booking access is turned on.
  const lexofficePushPromise = !nextApproved
    ? Promise.resolve(null)
    : pushClientToLexoffice({
        lexofficeId,
        companyName,
        email: payload.email,
        phone: payload.phone,
        billingAddress: payload.billing_address,
        contactPersons,
      }).then((result) => {
        if (!result.ok) {
          console.warn("[crm/clients] Lexoffice push failed:", result.error);
        } else if (!lexofficeId) {
          // If a new Lexoffice contact was created, write its ID back to the DB record
          return result.lexofficeId;
        }
        return null;
      }).catch((err: unknown) => {
        console.warn("[crm/clients] Lexoffice push error:", err instanceof Error ? err.message : err);
        return null;
      });

  if (clientId) {
    const { data, error } = await supabase.from("clients").update(record).eq("id", clientId).select("*").single();
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    // If Lexoffice created a new contact (no prior ID), persist the ID
    const newLexId = await lexofficePushPromise;
    if (newLexId) {
      await supabase
        .from("clients")
        .update({ lexoffice_id: newLexId, lexoffice_contact_id: newLexId })
        .eq("id", clientId);
    }

    return finishClientWrite(supabase, data as ClientRow, contactPersons);
  }

  // Match on lexoffice_id when present so re-saves do not hit clients_lexoffice_id_key.
  if (lexofficeId) {
    const { data: upserted, error: upsertError } = await supabase
      .from("clients")
      .upsert(record, { onConflict: "lexoffice_id" })
      .select("*")
      .maybeSingle();

    if (!upsertError && upserted) {
      const insertedId = (upserted as { id: string }).id;
      const newLexId = await lexofficePushPromise;
      if (newLexId) {
        await supabase
          .from("clients")
          .update({ lexoffice_id: newLexId, lexoffice_contact_id: newLexId })
          .eq("id", insertedId);
      }

      return finishClientWrite(supabase, upserted as ClientRow, contactPersons, 201);
    }

    if (upsertError && /clients_lexoffice_id_key|duplicate key.*lexoffice_id/i.test(upsertError.message)) {
      const { data: existing } = await supabase
        .from("clients")
        .select("*")
        .eq("lexoffice_id", lexofficeId)
        .maybeSingle();
      if (existing) {
        const { data: updated, error: updateError } = await supabase
          .from("clients")
          .update(record)
          .eq("id", (existing as { id: string }).id)
          .select("*")
          .single();
        if (!updateError && updated) {
          return finishClientWrite(supabase, updated as ClientRow, contactPersons);
        }
      }
    }

    if (upsertError && !/onConflict|column|schema|Could not find/i.test(upsertError.message)) {
      return NextResponse.json({ error: upsertError.message }, { status: 400 });
    }
  }

  const { data, error } = await supabase.from("clients").insert(record).select("*").single();
  if (error) {
    if (/clients_lexoffice_id_key|duplicate key.*lexoffice_id/i.test(error.message) && lexofficeId) {
      const { data: existing } = await supabase
        .from("clients")
        .select("*")
        .eq("lexoffice_id", lexofficeId)
        .maybeSingle();
      if (existing) {
        const { data: updated, error: updateError } = await supabase
          .from("clients")
          .update(record)
          .eq("id", (existing as { id: string }).id)
          .select("*")
          .single();
        if (!updateError && updated) {
          return finishClientWrite(supabase, updated as ClientRow, contactPersons);
        }
      }
    }
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  const insertedId = (data as { id: string }).id;
  const newLexId = await lexofficePushPromise;
  if (newLexId) {
    await supabase
      .from("clients")
      .update({ lexoffice_id: newLexId, lexoffice_contact_id: newLexId })
      .eq("id", insertedId);
  }

  return finishClientWrite(supabase, data as ClientRow, contactPersons, 201);
}

export async function PATCH(request: Request) {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  let body: { id?: unknown; pricing_tier?: unknown };
  try {
    body = (await request.json()) as { id?: unknown; pricing_tier?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  const tier = parsePricingTier(body.pricing_tier);
  if (!id) {
    return NextResponse.json({ error: "id is required." }, { status: 400 });
  }
  if (!tier) {
    return NextResponse.json(
      { error: "pricing_tier must be standard, legacy, or corporate." },
      { status: 400 }
    );
  }

  const supabase = serviceSupabase();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const { data, error } = await supabase
    .from("clients")
    .update({ pricing_tier: tier })
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (!data) {
    return NextResponse.json({ error: "Client not found." }, { status: 404 });
  }

  const { data: tasks } = await supabase
    .from("tasks")
    .select(
      "company_name, client, expected_revenue, is_paid, credit_note_paid, is_credit_note, status, services, products, discount, tax_percentage, amount_type"
    );
  const ltvByCompany = buildCompanyLtvMap((tasks ?? []) as Record<string, unknown>[]);
  return NextResponse.json({ ok: true, client: mapClientRow(data as ClientRow, ltvByCompany) });
}

export async function DELETE(request: Request) {
  const access = await assertModuleAccess("crm");
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  if (!access.auth.isAdmin) {
    return NextResponse.json({ error: "Only an admin can delete a client." }, { status: 403 });
  }

  let body: { id?: unknown };
  try {
    body = (await request.json()) as { id?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) {
    return NextResponse.json({ error: "id is required." }, { status: 400 });
  }

  const supabase = serviceSupabase();
  if (!supabase) {
    return NextResponse.json(
      { error: "Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY." },
      { status: 503 }
    );
  }

  const caller = await getAdminAreaAuth();
  const result = await deleteCrmClient(supabase, id, caller.userId);
  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: result.error,
        clientDeleted: result.clientDeleted,
        loginDeleted: result.loginDeleted,
      },
      { status: result.status }
    );
  }

  return NextResponse.json({
    ok: true,
    clientDeleted: true,
    login: result.login,
    loginDeleted: result.loginDeleted,
    loginMessage: result.loginMessage,
  });
}
