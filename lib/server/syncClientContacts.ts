import type { SupabaseClient } from "@supabase/supabase-js";

import {
  contactDisplayName,
  planContactSync,
  type ContactDraft,
  type StoredContact,
  withSinglePrimary,
} from "@/lib/crmClientContacts";
import type { ContactPerson } from "@/lib/server/lexofficeContacts";

type EmailRow = {
  email?: string | null;
  is_primary?: boolean | null;
  is_cc?: boolean | null;
};

type ContactRow = {
  id?: string;
  company_id?: string;
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
  role?: string | null;
  is_primary?: boolean | null;
  instagram?: string | null;
  tiktok?: string | null;
  user_id?: string | null;
  login_disabled?: boolean | null;
  contact_emails?: EmailRow[] | null;
};

const CONTACT_SELECT =
  "id, company_id, first_name, last_name, phone, role, is_primary, instagram, tiktok, user_id, login_disabled, contact_emails(email, is_primary, is_cc)";

function primaryEmail(emails: EmailRow[] | null | undefined): string {
  const list = Array.isArray(emails) ? emails : [];
  const chosen =
    list.find((email) => email.is_primary && !email.is_cc) ??
    list.find((email) => !email.is_cc) ??
    list[0];
  return typeof chosen?.email === "string" ? chosen.email.trim() : "";
}

function toPerson(row: ContactRow): ContactPerson | null {
  const name = contactDisplayName(row.first_name ?? "", row.last_name ?? "");
  if (!name || typeof row.id !== "string") {
    return null;
  }
  return {
    id: row.id,
    name,
    email: primaryEmail(row.contact_emails),
    phone: row.phone?.trim() ?? "",
    role: row.role?.trim() ?? "",
    isPrimary: row.is_primary === true,
    instagram: row.instagram?.trim() ?? "",
    tiktok: row.tiktok?.trim() ?? "",
    userId: typeof row.user_id === "string" ? row.user_id : null,
    loginDisabled: row.login_disabled === true,
  };
}

export async function loadContactPersonsByCompany(
  supabase: SupabaseClient
): Promise<Map<string, ContactPerson[]>> {
  const { data, error } = await supabase.from("contacts").select(CONTACT_SELECT);
  const grouped = new Map<string, ContactPerson[]>();
  if (error || !Array.isArray(data)) {
    return grouped;
  }
  for (const raw of data as ContactRow[]) {
    const companyId = typeof raw.company_id === "string" ? raw.company_id : "";
    const person = toPerson(raw);
    if (!companyId || !person) {
      continue;
    }
    const list = grouped.get(companyId) ?? [];
    list.push(person);
    grouped.set(companyId, list);
  }
  for (const [companyId, people] of grouped) {
    grouped.set(
      companyId,
      withSinglePrimary(people.map((person) => ({ ...person, isPrimary: person.isPrimary === true })))
    );
  }
  return grouped;
}

function draftsFromPersons(persons: ContactPerson[]): ContactDraft[] {
  return persons
    .filter((person) => person.name.trim() !== "")
    .map((person) => ({
      id: person.id,
      name: person.name,
      email: person.email,
      phone: person.phone,
      role: person.role,
      isPrimary: person.isPrimary === true,
      instagram: person.instagram ?? "",
      tiktok: person.tiktok ?? "",
    }));
}

async function writePrimaryEmail(
  supabase: SupabaseClient,
  contactId: string,
  email: string | null
): Promise<string | null> {
  if (!email) {
    return null;
  }
  const { data, error } = await supabase
    .from("contact_emails")
    .select("id, email, is_primary, is_cc")
    .eq("contact_id", contactId);
  if (error) {
    return error.message;
  }
  const rows = (data ?? []) as Array<{ id?: string; email?: string | null; is_primary?: boolean; is_cc?: boolean }>;
  const current = rows.find((row) => row.is_primary && !row.is_cc) ?? rows.find((row) => !row.is_cc);
  if (typeof current?.id === "string") {
    if ((current.email ?? "").trim().toLowerCase() === email.toLowerCase() && current.is_primary && !current.is_cc) {
      return null;
    }
    const { error: updateError } = await supabase
      .from("contact_emails")
      .update({ email, is_primary: true, is_cc: false })
      .eq("id", current.id);
    return updateError?.message ?? null;
  }
  const { error: insertError } = await supabase.from("contact_emails").insert({
    contact_id: contactId,
    email,
    is_primary: true,
    is_cc: false,
  });
  return insertError?.message ?? null;
}

export async function syncClientContacts(
  supabase: SupabaseClient,
  companyId: string,
  persons: ContactPerson[]
): Promise<string | null> {
  const { data, error } = await supabase.from("contacts").select(CONTACT_SELECT).eq("company_id", companyId);
  if (error) {
    return error.message;
  }
  const existing: StoredContact[] = ((data ?? []) as ContactRow[]).flatMap((row) => {
    if (typeof row.id !== "string") {
      return [];
    }
    return [
      {
        id: row.id,
        firstName: row.first_name?.trim() ?? "",
        lastName: row.last_name?.trim() ?? "",
        phone: row.phone?.trim() ?? "",
        role: row.role?.trim() ?? "",
        email: primaryEmail(row.contact_emails),
        isPrimary: row.is_primary === true,
        instagram: row.instagram?.trim() ?? "",
        tiktok: row.tiktok?.trim() ?? "",
      },
    ];
  });

  const plan = planContactSync(existing, draftsFromPersons(persons));
  const { error: clearPrimaryError } = await supabase
    .from("contacts")
    .update({ is_primary: false })
    .eq("company_id", companyId)
    .eq("is_primary", true);
  if (clearPrimaryError) {
    return clearPrimaryError.message;
  }
  const orderedWrites = [
    ...plan.writes.filter((write) => !write.isPrimary),
    ...plan.writes.filter((write) => write.isPrimary),
  ];
  for (const write of orderedWrites) {
    const payload = {
      company_id: companyId,
      first_name: write.firstName,
      last_name: write.lastName,
      phone: write.phone,
      role: write.role,
      is_primary: write.isPrimary,
      instagram: write.instagram,
      tiktok: write.tiktok,
      updated_at: new Date().toISOString(),
    };
    let contactId = write.existingId;
    if (contactId) {
      const { error: updateError } = await supabase.from("contacts").update(payload).eq("id", contactId);
      if (updateError) {
        return updateError.message;
      }
    } else {
      const { data: inserted, error: insertError } = await supabase
        .from("contacts")
        .insert(payload)
        .select("id")
        .maybeSingle();
      if (insertError) {
        return insertError.message;
      }
      contactId = typeof inserted?.id === "string" ? inserted.id : "";
      if (!contactId) {
        return "Contact insert did not return an id.";
      }
    }
    const emailError = await writePrimaryEmail(supabase, contactId, write.email);
    if (emailError) {
      return emailError;
    }
  }

  if (plan.deleteIds.length > 0) {
    const { error: deleteError } = await supabase
      .from("contacts")
      .delete()
      .eq("company_id", companyId)
      .in("id", plan.deleteIds);
    if (deleteError) {
      return deleteError.message;
    }
  }
  return null;
}
