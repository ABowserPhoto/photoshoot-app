import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizeCompanyKey } from "@/lib/crmClientLtv";
import { storeClientLexofficeId } from "@/lib/resolveTaskClientId";

export type InvoiceLexofficeClient = {
  id: string;
  lexofficeId: string | null;
};

export function pickClientForInvoiceLink(input: {
  taskClient: InvoiceLexofficeClient | null;
  nameMatches: InvoiceLexofficeClient[];
}): InvoiceLexofficeClient | null {
  if (input.taskClient) {
    return input.taskClient;
  }
  if (input.nameMatches.length === 1) {
    return input.nameMatches[0] ?? null;
  }
  return null;
}

function readId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function lexofficeIdFromRow(row: { lexoffice_id?: unknown; lexoffice_contact_id?: unknown }): string | null {
  return readId(row.lexoffice_id) || readId(row.lexoffice_contact_id);
}

async function readClient(
  supabase: SupabaseClient,
  clientId: string
): Promise<InvoiceLexofficeClient | null> {
  const { data, error } = await supabase
    .from("clients")
    .select("id, lexoffice_id, lexoffice_contact_id")
    .eq("id", clientId)
    .maybeSingle();
  if (error || !data || typeof data.id !== "string") {
    if (error) {
      console.warn("[finalize-shoot] Could not read the client for the Lexware contact:", error.message);
    }
    return null;
  }
  return { id: data.id, lexofficeId: lexofficeIdFromRow(data) };
}

export async function loadClientForInvoiceLink(
  supabase: SupabaseClient,
  input: { taskId: string; billingName: string }
): Promise<InvoiceLexofficeClient | null> {
  const { data: task, error: taskError } = await supabase
    .from("tasks")
    .select("client_id")
    .eq("id", input.taskId)
    .maybeSingle();
  if (taskError) {
    console.warn("[finalize-shoot] Could not read the booking client:", taskError.message);
  }

  const taskClientId = readId((task as { client_id?: unknown } | null)?.client_id);
  if (taskClientId) {
    return readClient(supabase, taskClientId);
  }

  const nameKey = normalizeCompanyKey(input.billingName);
  if (!nameKey) {
    return null;
  }

  const { data, error } = await supabase
    .from("clients")
    .select("id, company_name, lexoffice_id, lexoffice_contact_id");
  if (error || !Array.isArray(data)) {
    if (error) {
      console.warn("[finalize-shoot] Could not match a client by company name:", error.message);
    }
    return null;
  }

  const nameMatches: InvoiceLexofficeClient[] = [];
  for (const row of data) {
    if (!row || typeof row.id !== "string") {
      continue;
    }
    const companyName = typeof row.company_name === "string" ? row.company_name : "";
    if (normalizeCompanyKey(companyName) !== nameKey) {
      continue;
    }
    nameMatches.push({ id: row.id, lexofficeId: lexofficeIdFromRow(row) });
  }

  return pickClientForInvoiceLink({ taskClient: null, nameMatches });
}

export async function saveInvoiceLexofficeContact(
  supabase: SupabaseClient,
  clientId: string,
  lexofficeId: string
): Promise<boolean> {
  return storeClientLexofficeId(supabase, clientId, lexofficeId);
}
