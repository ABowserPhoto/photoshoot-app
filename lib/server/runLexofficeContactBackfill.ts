import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { normalizeCompanyKey } from "@/lib/crmClientLtv";
import {
  backfillDisplayName,
  runLexofficeContactBackfill,
  type LexofficeBackfillClient,
  type LexofficeBackfillReport,
} from "@/lib/lexofficeContactBackfill";
import { createLexofficeCustomerContact, listLexofficeCustomerContacts } from "@/lib/lexoffice";
import { storeClientLexofficeId } from "@/lib/resolveTaskClientId";

const PACE_MS = 500;

type ClientRow = {
  id?: string;
  company_name?: string | null;
  email?: string | null;
  phone?: string | null;
  contact_name?: string | null;
  street?: string | null;
  zip_code?: string | null;
  city?: string | null;
  country?: string | null;
  address_supplement?: string | null;
  billing_street?: string | null;
  billing_postal_code?: string | null;
  billing_city?: string | null;
  billing_country?: string | null;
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

export type LexofficeBackfillSummary = {
  mode: "dry-run" | "apply";
  candidates: number;
  linkExisting: number;
  createCompany: number;
  createPerson: number;
  skipCounts: Record<string, number>;
  skippedClientIds: LexofficeBackfillReport["skip"];
  failures: LexofficeBackfillReport["failures"];
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function storedLexofficeId(row: ClientRow): string {
  return text(row.lexoffice_id) || text(row.lexoffice_contact_id);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function primaryContact(rows: ContactRow[]): { name: string; email: string; phone: string } {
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

export function summarizeLexofficeBackfill(report: LexofficeBackfillReport): LexofficeBackfillSummary {
  const skipCounts: Record<string, number> = {};
  for (const item of report.skip) {
    skipCounts[item.reason] = (skipCounts[item.reason] ?? 0) + 1;
  }
  return {
    mode: report.mode,
    candidates: report.candidates,
    linkExisting: report.linkExisting,
    createCompany: report.createCompany,
    createPerson: report.createPerson,
    skipCounts,
    skippedClientIds: report.skip,
    failures: report.failures,
  };
}

export async function executeLexofficeContactBackfill(options: {
  dryRun: boolean;
  supabase?: SupabaseClient;
}): Promise<LexofficeBackfillSummary> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";
  if ((!url || !serviceKey) && !options.supabase) {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
  }
  if (!process.env.LEXOFFICE_API_KEY?.trim()) {
    throw new Error("LEXOFFICE_API_KEY is required.");
  }

  const supabase =
    options.supabase ??
    createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await supabase
    .from("clients")
    .select(
      "id, company_name, email, phone, contact_name, street, zip_code, city, country, address_supplement, billing_street, billing_postal_code, billing_city, billing_country, lexoffice_id, lexoffice_contact_id"
    );
  if (error) {
    throw new Error(error.message);
  }

  const rows = (Array.isArray(data) ? data : []) as ClientRow[];
  const nameCounts = new Map<string, number>();
  for (const row of rows) {
    const key = normalizeCompanyKey(text(row.company_name) || text(row.contact_name));
    if (!key) {
      continue;
    }
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const missing = rows.filter((row) => text(row.id) && !storedLexofficeId(row));
  const missingIds = missing.map((row) => text(row.id));
  const contactsByCompany = new Map<string, ContactRow[]>();
  if (missingIds.length > 0) {
    const { data: contactData, error: contactError } = await supabase
      .from("contacts")
      .select("company_id, first_name, last_name, phone, is_primary, contact_emails(email, is_primary)")
      .in("company_id", missingIds);
    if (contactError) {
      throw new Error(contactError.message);
    }
    for (const contact of (Array.isArray(contactData) ? contactData : []) as ContactRow[]) {
      const companyId = text(contact.company_id);
      if (!companyId) {
        continue;
      }
      const list = contactsByCompany.get(companyId) ?? [];
      list.push(contact);
      contactsByCompany.set(companyId, list);
    }
  }

  const clients: LexofficeBackfillClient[] = missing.map((row) => {
    const id = text(row.id);
    const person = primaryContact(contactsByCompany.get(id) ?? []);
    const companyName = text(row.company_name);
    const personName = person.name || text(row.contact_name);
    const nameKey = normalizeCompanyKey(companyName || personName);
    return {
      id,
      companyName,
      personName,
      email: text(row.email) || person.email,
      phone: text(row.phone) || person.phone,
      street: text(row.billing_street) || text(row.street),
      zip: text(row.billing_postal_code) || text(row.zip_code),
      city: text(row.billing_city) || text(row.city),
      country: text(row.billing_country) || text(row.country),
      addressSupplement: text(row.address_supplement),
      sharesNameWithAnotherClient: nameKey ? (nameCounts.get(nameKey) ?? 0) > 1 : false,
    };
  });
  clients.sort((left, right) => left.id.localeCompare(right.id));

  const taken = new Set(rows.map(storedLexofficeId).filter(Boolean));
  let lastLexwareCall = 0;
  const pace = async () => {
    const wait = PACE_MS - (Date.now() - lastLexwareCall);
    if (wait > 0) {
      await sleep(wait);
    }
    lastLexwareCall = Date.now();
  };

  const report = await runLexofficeContactBackfill({
    dryRun: options.dryRun,
    clients,
    takenLexofficeIds: taken,
    lookup: async (client) => {
      const name = backfillDisplayName(client);
      const emailMatches =
        client.email.length >= 3
          ? await (async () => {
              await pace();
              return listLexofficeCustomerContacts({ email: client.email });
            })()
          : [];
      const activeEmailMatches = emailMatches.filter((match) => match.archived !== true);
      if (activeEmailMatches.length > 0 || !name) {
        return { emailMatches, nameMatches: [] };
      }
      await pace();
      return { emailMatches, nameMatches: await listLexofficeCustomerContacts({ name }) };
    },
    create: async (client) => {
      await pace();
      return createLexofficeCustomerContact({
        companyName: client.companyName,
        personName: client.personName,
        email: client.email,
        phone: client.phone,
        street: client.street,
        zip: client.zip,
        city: client.city,
        country: client.country,
        addressSupplement: client.addressSupplement,
      });
    },
    save: async (clientId, lexofficeId) => {
      const saved = await storeClientLexofficeId(supabase, clientId, lexofficeId);
      if (saved) {
        return "saved";
      }
      const { data: owner } = await supabase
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

  return summarizeLexofficeBackfill(report);
}
