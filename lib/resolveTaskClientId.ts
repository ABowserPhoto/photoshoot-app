import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizeCompanyKey } from "@/lib/crmClientLtv";
import { findLexofficeContactByEmail } from "@/lib/lexoffice";
import { ensureCrmContactWithEmails } from "@/lib/server/ensureCrmContactWithEmails";
import {
  pushClientToLexoffice,
  type ContactPerson,
  type LexofficePushResult,
} from "@/lib/server/lexofficeContacts";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export type TaskClientLinkInput = {
  company_name?: string | null;
  client?: string | null;
  contact_first_name?: string | null;
  contact_last_name?: string | null;
  email?: string | null;
  phone?: string | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  country?: string | null;
  address_supplement?: string | null;
  lexoffice_contact_id?: string | null;
};

type ClientLookupRow = {
  id: string;
  company_name: string | null;
  lexoffice_id?: string | null;
  lexoffice_contact_id?: string | null;
  is_approved?: boolean | null;
};

const CLIENT_LOOKUP_COLUMNS =
  "id, company_name, lexoffice_id, lexoffice_contact_id, is_approved";

export type TaskClientLexofficeDeps = {
  findContactIdByEmail?: (email: string) => Promise<string | null>;
  pushClient?: (params: {
    lexofficeId?: string | null;
    companyName: string;
    email?: string | null;
    phone?: string | null;
    billingAddress?: string | null;
    contactPersons?: ContactPerson[];
  }) => Promise<LexofficePushResult>;
};

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Empty / whitespace-only Lexoffice IDs must be null so unique constraints are not hit. */
function sanitizeLexofficeId(value: unknown): string | null {
  const trimmed = trimString(value);
  return trimmed || null;
}

export function resolveTaskCompanyName(input: TaskClientLinkInput): string {
  return trimString(input.company_name) || trimString(input.client);
}

function composeContactName(input: TaskClientLinkInput): string | null {
  const contactName = [trimString(input.contact_first_name), trimString(input.contact_last_name)]
    .filter(Boolean)
    .join(" ");
  return contactName || null;
}

function composeBillingAddress(input: TaskClientLinkInput): string | null {
  const parts = [
    trimString(input.street),
    trimString(input.address_supplement),
    [trimString(input.zip_code), trimString(input.city)].filter(Boolean).join(" "),
    trimString(input.country),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}

function buildClientWritePayload(companyName: string, input: TaskClientLinkInput) {
  const lexofficeId = sanitizeLexofficeId(input.lexoffice_contact_id);
  const street = trimString(input.street) || null;
  const zipCode = trimString(input.zip_code) || null;
  const city = trimString(input.city) || null;
  const country = trimString(input.country) || null;
  const addressSupplement = trimString(input.address_supplement) || null;

  return {
    company_name: companyName,
    contact_name: composeContactName(input),
    email: trimString(input.email) || null,
    phone: trimString(input.phone) || null,
    street,
    zip_code: zipCode,
    city,
    country,
    address_supplement: addressSupplement,
    billing_street: street,
    billing_postal_code: zipCode,
    billing_city: city,
    billing_country: country,
    billing_address: composeBillingAddress(input),
    lexoffice_contact_id: lexofficeId,
    lexoffice_id: lexofficeId,
    is_approved: true,
  };
}

function isLexofficeIdUniqueViolation(message: string | undefined): boolean {
  const text = message ?? "";
  return /clients_lexoffice_id_key|duplicate key.*lexoffice_id|unique.*lexoffice_id/i.test(text);
}

function rowLexofficeId(row: ClientLookupRow | null | undefined): string | null {
  if (!row) {
    return null;
  }
  return sanitizeLexofficeId(row.lexoffice_id) || sanitizeLexofficeId(row.lexoffice_contact_id);
}

function contactPersonsFromTask(input: TaskClientLinkInput): ContactPerson[] {
  const name = composeContactName(input);
  if (!name) {
    return [];
  }
  return [
    {
      id: "0",
      name,
      email: trimString(input.email),
      phone: trimString(input.phone),
      role: "Primary",
    },
  ];
}

export async function storeClientLexofficeId(
  supabase: SupabaseClient,
  clientId: string,
  lexofficeId: string
): Promise<boolean> {
  // The clients view deletes pricing_tier when an update leaves it null.
  // Carry the current tier forward so linking a Lexware id cannot clear it.
  const { data: current } = await supabase
    .from("clients")
    .select("pricing_tier")
    .eq("id", clientId)
    .maybeSingle();
  const pricingTier =
    current && typeof (current as { pricing_tier?: unknown }).pricing_tier === "string"
      ? (current as { pricing_tier: string }).pricing_tier
      : null;

  const { error } = await supabase
    .from("clients")
    .update({
      lexoffice_id: lexofficeId,
      lexoffice_contact_id: lexofficeId,
      ...(pricingTier ? { pricing_tier: pricingTier } : {}),
    })
    .eq("id", clientId);
  if (!error) {
    return true;
  }
  if (isLexofficeIdUniqueViolation(error.message)) {
    console.warn(
      "[tasks] Lexoffice contact is already linked to another client; leaving this client unlinked."
    );
    return false;
  }
  console.warn("[tasks] Could not store Lexoffice contact id:", error.message);
  return false;
}

/**
 * Approved clients created or reused by a booking get a Lexware customer contact.
 * Pending portal signups stay local until staff approval. A failed Lexware call
 * does not fail the booking; the next save tries again while the id is missing.
 */
async function linkApprovedClientToLexoffice(
  supabase: SupabaseClient,
  clientId: string,
  companyName: string,
  input: TaskClientLinkInput,
  deps?: TaskClientLexofficeDeps
): Promise<void> {
  const findContactIdByEmail = deps?.findContactIdByEmail ?? findLexofficeContactByEmail;
  const pushClient = deps?.pushClient ?? pushClientToLexoffice;
  const email = trimString(input.email);

  if (email.length >= 3) {
    try {
      const existingId = sanitizeLexofficeId(await findContactIdByEmail(email));
      if (existingId) {
        await storeClientLexofficeId(supabase, clientId, existingId);
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[tasks] Lexoffice contact lookup failed:", message);
    }
  }

  let result: LexofficePushResult;
  try {
    result = await pushClient({
      companyName,
      email: email || null,
      phone: trimString(input.phone) || null,
      billingAddress: composeBillingAddress(input),
      contactPersons: contactPersonsFromTask(input),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[tasks] Lexoffice contact create failed:", message);
    return;
  }

  if (!result.ok) {
    console.warn("[tasks] Lexoffice contact create failed:", result.error);
    return;
  }

  await storeClientLexofficeId(supabase, clientId, result.lexofficeId);
}

async function readStoredLexofficeId(
  supabase: SupabaseClient,
  clientId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from("clients")
    .select("lexoffice_id, lexoffice_contact_id")
    .eq("id", clientId)
    .maybeSingle();
  if (error || !data) {
    return null;
  }
  return rowLexofficeId(data as ClientLookupRow);
}

async function findClientByLexofficeId(
  supabase: SupabaseClient,
  lexofficeId: string
): Promise<ClientLookupRow | null> {
  const id = sanitizeLexofficeId(lexofficeId);
  if (!id) {
    return null;
  }

  const { data, error } = await supabase
    .from("clients")
    .select(CLIENT_LOOKUP_COLUMNS)
    .eq("lexoffice_id", id)
    .maybeSingle();

  if (error) {
    // Older schemas may only have lexoffice_contact_id.
    if (/lexoffice_id|column|schema|Could not find/i.test(error.message)) {
      const retry = await supabase
        .from("clients")
        .select("id, company_name, lexoffice_contact_id, is_approved")
        .eq("lexoffice_contact_id", id)
        .maybeSingle();
      if (retry.error) {
        throw new Error(retry.error.message);
      }
      return (retry.data as ClientLookupRow | null) ?? null;
    }
    throw new Error(error.message);
  }

  return (data as ClientLookupRow | null) ?? null;
}

async function findClientByCompanyName(
  supabase: SupabaseClient,
  companyName: string
): Promise<ClientLookupRow | null> {
  const targetKey = normalizeCompanyKey(companyName);
  if (!targetKey) {
    return null;
  }

  const { data, error } = await supabase.from("clients").select(CLIENT_LOOKUP_COLUMNS);
  if (error) {
    throw new Error(error.message);
  }

  const match = ((data ?? []) as ClientLookupRow[]).find(
    (row) => normalizeCompanyKey(row.company_name) === targetKey
  );
  return match ?? null;
}

async function updateClientRow(
  supabase: SupabaseClient,
  clientId: string,
  writePayload: ReturnType<typeof buildClientWritePayload>
): Promise<void> {
  const updatePayload: Record<string, unknown> = {
    company_name: writePayload.company_name,
    street: writePayload.street,
    zip_code: writePayload.zip_code,
    city: writePayload.city,
    country: writePayload.country,
    address_supplement: writePayload.address_supplement,
    billing_street: writePayload.billing_street,
    billing_postal_code: writePayload.billing_postal_code,
    billing_city: writePayload.billing_city,
    billing_country: writePayload.billing_country,
    billing_address: writePayload.billing_address,
    contact_name: writePayload.contact_name,
    ...(writePayload.email ? { email: writePayload.email } : {}),
    ...(writePayload.phone ? { phone: writePayload.phone } : {}),
  };

  // Only write Lexoffice IDs when non-empty. Never persist "".
  if (writePayload.lexoffice_id) {
    updatePayload.lexoffice_contact_id = writePayload.lexoffice_id;
    updatePayload.lexoffice_id = writePayload.lexoffice_id;
  }

  const { error: updateError } = await supabase.from("clients").update(updatePayload).eq("id", clientId);
  if (updateError) {
    // Another client already owns this lexoffice_id — keep address sync, skip ID overwrite.
    if (isLexofficeIdUniqueViolation(updateError.message) && writePayload.lexoffice_id) {
      const withoutLex = { ...updatePayload };
      delete withoutLex.lexoffice_id;
      delete withoutLex.lexoffice_contact_id;
      const { error: retryError } = await supabase.from("clients").update(withoutLex).eq("id", clientId);
      if (retryError) {
        throw new Error(retryError.message);
      }
      return;
    }
    throw new Error(updateError.message);
  }
}

/**
 * Finds an existing CRM client by Lexoffice ID or company/client name, or creates one.
 * When an existing client is found, address/contact fields from the booking are written back
 * onto the `clients` row so Addresszusatz and moves persist for the next booking.
 * Returns null when no company/client label is available on the task.
 */
export async function resolveOrCreateClientIdForTask(
  input: TaskClientLinkInput,
  supabaseClient?: SupabaseClient | null,
  deps?: TaskClientLexofficeDeps
): Promise<string | null> {
  const companyName = resolveTaskCompanyName(input);
  if (!companyName) {
    return null;
  }

  const supabase = supabaseClient ?? createSupabaseAdminClient();
  if (!supabase) {
    throw new Error("Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY.");
  }

  const writePayload = buildClientWritePayload(companyName, input);

  // Prefer Lexoffice identity when present — avoids clients_lexoffice_id_key on insert.
  let existing: ClientLookupRow | null = null;
  if (writePayload.lexoffice_id) {
    existing = await findClientByLexofficeId(supabase, writePayload.lexoffice_id);
  }
  if (!existing) {
    existing = await findClientByCompanyName(supabase, companyName);
  }

  if (existing) {
    await updateClientRow(supabase, existing.id, writePayload);
    const linkedId = writePayload.lexoffice_id || rowLexofficeId(existing);
    if (!linkedId && existing.is_approved === true) {
      await linkApprovedClientToLexoffice(supabase, existing.id, companyName, input, deps);
    }
    return existing.id;
  }

  if (writePayload.lexoffice_id) {
    const { data: upserted, error: upsertError } = await supabase
      .from("clients")
      .upsert(writePayload, { onConflict: "lexoffice_id" })
      .select("id")
      .maybeSingle();

    if (!upsertError) {
      if (typeof upserted?.id === "string") {
        return upserted.id;
      }
      const byLex = await findClientByLexofficeId(supabase, writePayload.lexoffice_id);
      if (byLex) {
        return byLex.id;
      }
    }

    if (upsertError && isLexofficeIdUniqueViolation(upsertError.message)) {
      const byLex = await findClientByLexofficeId(supabase, writePayload.lexoffice_id);
      if (byLex) {
        await updateClientRow(supabase, byLex.id, writePayload);
        return byLex.id;
      }
    }

    if (upsertError) {
      // Fall through to plain insert without lexoffice_id if upsert unsupported / schema mismatch.
      if (!/onConflict|lexoffice_id|column|schema|Could not find/i.test(upsertError.message)) {
        throw new Error(upsertError.message);
      }
    }
  }

  const insertPayload: Record<string, unknown> = { ...writePayload };
  // Avoid inserting empty-string unique keys; keep null or omit when absent.
  if (!writePayload.lexoffice_id) {
    insertPayload.lexoffice_id = null;
    insertPayload.lexoffice_contact_id = null;
  }

  const { data, error } = await supabase.from("clients").insert(insertPayload).select("id").single();

  if (error) {
    if (isLexofficeIdUniqueViolation(error.message) && writePayload.lexoffice_id) {
      const byLex = await findClientByLexofficeId(supabase, writePayload.lexoffice_id);
      if (byLex) {
        await updateClientRow(supabase, byLex.id, writePayload);
        return byLex.id;
      }
    }
    throw new Error(error.message);
  }

  const createdId = typeof data?.id === "string" ? data.id : null;
  if (createdId && !writePayload.lexoffice_id) {
    await linkApprovedClientToLexoffice(supabase, createdId, companyName, input, deps);
  }
  return createdId;
}

export async function attachClientIdToTaskPayload(
  payload: Record<string, unknown>,
  supabaseClient?: SupabaseClient | null,
  deps?: TaskClientLexofficeDeps
): Promise<Record<string, unknown>> {
  const supabase = supabaseClient ?? createSupabaseAdminClient();
  if (!supabase) {
    throw new Error("Supabase admin client is not configured. Set SUPABASE_SERVICE_ROLE_KEY.");
  }

  const linkInput: TaskClientLinkInput = {
    company_name: trimString(payload.company_name) || null,
    client: trimString(payload.client) || null,
    contact_first_name: trimString(payload.contact_first_name) || null,
    contact_last_name: trimString(payload.contact_last_name) || null,
    email: trimString(payload.email) || null,
    phone: trimString(payload.phone) || null,
    street: trimString(payload.street) || null,
    zip_code: trimString(payload.zip_code) || null,
    city: trimString(payload.city) || null,
    country: trimString(payload.country) || null,
    address_supplement: trimString(payload.address_supplement) || null,
    lexoffice_contact_id: sanitizeLexofficeId(payload.lexoffice_contact_id),
  };

  // Also sanitize on the task payload itself so tasks never store "".
  const sanitizedLexofficeContactId = sanitizeLexofficeId(payload.lexoffice_contact_id);

  const clientId = await resolveOrCreateClientIdForTask(linkInput, supabase, deps);
  if (!clientId) {
    return {
      ...payload,
      lexoffice_contact_id: sanitizedLexofficeContactId,
    };
  }

  const storedLexofficeId = sanitizedLexofficeContactId || (await readStoredLexofficeId(supabase, clientId));

  const contactId = await ensureCrmContactWithEmails(supabase, {
    companyId: clientId,
    contactId: trimString(payload.contact_id) || null,
    firstName: linkInput.contact_first_name,
    lastName: linkInput.contact_last_name,
    phone: linkInput.phone,
    email: linkInput.email,
    emailCc: trimString(payload.email_cc) || null,
  });

  return {
    ...payload,
    client_id: clientId,
    lexoffice_contact_id: storedLexofficeId,
    ...(contactId ? { contact_id: contactId } : {}),
  };
}
