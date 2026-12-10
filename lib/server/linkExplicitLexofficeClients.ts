import type { SupabaseClient } from "@supabase/supabase-js";

import {
  runExplicitLexofficeLinks,
  type ExplicitLexofficeClient,
  type ExplicitLexofficeKind,
  type ExplicitLexofficeResult,
} from "@/lib/explicitLexofficeLink";
import {
  createLexofficeCustomerContact,
  listLexofficeContactEmailAddresses,
  listLexofficeCustomerContacts,
} from "@/lib/lexoffice";
import { storeClientLexofficeId } from "@/lib/resolveTaskClientId";

const PACE_MS = 500;

const CLIENT_COLUMNS =
  "id, company_name, contact_name, email, phone, phone_number, street, zip_code, city, country, billing_street, billing_postal_code, billing_city, billing_country, address_supplement, lexoffice_id, lexoffice_contact_id";

type ClientRow = {
  id?: string;
  company_name?: string | null;
  contact_name?: string | null;
  email?: string | null;
  phone?: string | null;
  phone_number?: string | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  country?: string | null;
  billing_street?: string | null;
  billing_postal_code?: string | null;
  billing_city?: string | null;
  billing_country?: string | null;
  address_supplement?: string | null;
  lexoffice_id?: string | null;
  lexoffice_contact_id?: string | null;
};

type ContactRow = {
  company_id?: string;
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
  is_primary?: boolean;
  contact_emails?: Array<{ email?: string | null; is_primary?: boolean | null }>;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function storedLexofficeId(row: { lexoffice_id?: string | null; lexoffice_contact_id?: string | null }): string {
  return text(row.lexoffice_id) || text(row.lexoffice_contact_id);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function primaryPerson(rows: ContactRow[]): { name: string; email: string; phone: string } {
  const primary = rows.find((row) => row.is_primary === true) ?? rows[0];
  if (!primary) {
    return { name: "", email: "", phone: "" };
  }
  const emails = Array.isArray(primary.contact_emails) ? primary.contact_emails : [];
  const primaryEmail = emails.find((entry) => entry.is_primary === true && text(entry.email));
  const anyEmail = emails.find((entry) => text(entry.email));
  return {
    name: [text(primary.first_name), text(primary.last_name)].filter(Boolean).join(" "),
    email: text(primaryEmail?.email) || text(anyEmail?.email),
    phone: text(primary.phone),
  };
}

export async function linkExplicitLexofficeClients(options: {
  dryRun: boolean;
  requests: Array<{ id: string; kind: ExplicitLexofficeKind }>;
  supabase: SupabaseClient;
}): Promise<ExplicitLexofficeResult[]> {
  const requestedIds = options.requests.map((request) => request.id);
  const [{ data: idRows, error: idError }, { data: detailRows, error: detailError }, { data: contactRows, error: contactError }] =
    await Promise.all([
      options.supabase.from("clients").select("id, lexoffice_id, lexoffice_contact_id"),
      options.supabase.from("clients").select(CLIENT_COLUMNS).in("id", requestedIds),
      options.supabase
        .from("contacts")
        .select("company_id, first_name, last_name, phone, is_primary, contact_emails(email, is_primary)")
        .in("company_id", requestedIds),
    ]);
  if (idError) {
    throw new Error(idError.message);
  }
  if (detailError) {
    throw new Error(detailError.message);
  }
  if (contactError) {
    throw new Error(contactError.message);
  }

  const details = new Map<string, ClientRow>();
  for (const row of (detailRows ?? []) as ClientRow[]) {
    const id = text(row.id);
    if (id) {
      details.set(id, row);
    }
  }
  const contactsByCompany = new Map<string, ContactRow[]>();
  for (const contact of (contactRows ?? []) as ContactRow[]) {
    const companyId = text(contact.company_id);
    if (!companyId) {
      continue;
    }
    const list = contactsByCompany.get(companyId) ?? [];
    list.push(contact);
    contactsByCompany.set(companyId, list);
  }

  const missing: ExplicitLexofficeResult[] = [];
  const clients: ExplicitLexofficeClient[] = [];
  for (const request of options.requests) {
    const row = details.get(request.id);
    if (!row) {
      missing.push({
        clientId: request.id,
        kind: request.kind,
        action: "failed",
        reason: "client not found",
      });
      continue;
    }
    const person = primaryPerson(contactsByCompany.get(request.id) ?? []);
    clients.push({
      id: request.id,
      kind: request.kind,
      companyName: text(row.company_name),
      personName: person.name || text(row.contact_name),
      email: text(row.email) || person.email,
      phone: text(row.phone) || text(row.phone_number) || person.phone,
      street: text(row.billing_street) || text(row.street),
      zip: text(row.billing_postal_code) || text(row.zip_code),
      city: text(row.billing_city) || text(row.city),
      country: text(row.billing_country) || text(row.country),
      addressSupplement: text(row.address_supplement),
      existingLexofficeId: storedLexofficeId(row) || null,
    });
  }

  const taken = new Set<string>();
  for (const row of (idRows ?? []) as Array<{ lexoffice_id?: string | null; lexoffice_contact_id?: string | null }>) {
    const id = storedLexofficeId(row);
    if (id) {
      taken.add(id);
    }
  }

  let lastCall = 0;
  const pace = async () => {
    const wait = PACE_MS - (Date.now() - lastCall);
    if (wait > 0) {
      await sleep(wait);
    }
    lastCall = Date.now();
  };

  const linked = await runExplicitLexofficeLinks({
    dryRun: options.dryRun,
    clients,
    takenLexofficeIds: taken,
    lookupEmail: async (email) => {
      await pace();
      const listed = await listLexofficeCustomerContacts({ email });
      const confirmed = [];
      for (const candidate of listed) {
        if (candidate.emails && candidate.emails.length > 0) {
          confirmed.push(candidate);
          continue;
        }
        await pace();
        confirmed.push({ ...candidate, emails: await listLexofficeContactEmailAddresses(candidate.id) });
      }
      return confirmed;
    },
    lookupName: async (name) => {
      await pace();
      return listLexofficeCustomerContacts({ name });
    },
    create: async (data) => {
      await pace();
      return createLexofficeCustomerContact(data);
    },
    save: async (clientId, lexofficeId) => {
      const saved = await storeClientLexofficeId(options.supabase, clientId, lexofficeId);
      if (saved) {
        return "saved";
      }
      const { data: owner } = await options.supabase
        .from("clients")
        .select("id")
        .eq("lexoffice_id", lexofficeId)
        .maybeSingle();
      if (owner && typeof owner.id === "string" && owner.id !== clientId) {
        return "already-linked";
      }
      return "failed";
    },
  });

  return [...missing, ...linked];
}
