import { normalizeCompanyKey } from "@/lib/crmClientLtv";

/** Lexware rejects create/update when a company has more than one contact person. */
export const LEXWARE_CONTACT_PERSON_WRITE_LIMIT = 1;

export type ContactDraft = {
  id: string;
  name: string;
  email: string;
  phone: string;
  role: string;
  isPrimary: boolean;
  instagram: string;
  tiktok: string;
};

export type StoredContact = {
  id: string;
  firstName: string;
  lastName: string;
  phone: string;
  role: string;
  email: string;
  isPrimary: boolean;
  instagram: string;
  tiktok: string;
};

export type ContactWrite = {
  existingId: string | null;
  firstName: string;
  lastName: string;
  phone: string | null;
  role: string | null;
  email: string | null;
  isPrimary: boolean;
  instagram: string | null;
  tiktok: string | null;
};

export type DuplicateClientRow = {
  id: string;
  companyName: string;
  taskCount: number;
  contactCount: number;
  hasLogin: boolean;
  hasLexofficeId: boolean;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function splitContactName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: "", lastName: "" };
  }
  if (parts.length === 1) {
    return { firstName: parts[0] ?? "", lastName: "" };
  }
  return {
    firstName: parts.slice(0, -1).join(" "),
    lastName: parts[parts.length - 1] ?? "",
  };
}

export function contactDisplayName(firstName: string, lastName: string): string {
  return [firstName.trim(), lastName.trim()].filter(Boolean).join(" ");
}

export function normalizeSocialHandle(value: string): string | null {
  let text = value.trim();
  if (!text) {
    return null;
  }
  if (text.includes("://")) {
    try {
      const path = new URL(text).pathname.split("/").filter(Boolean).pop() ?? "";
      text = path || text;
    } catch {
      text = value.trim();
    }
  }
  text = text.replace(/^@+/, "").split(/[?#]/)[0]?.trim() ?? "";
  if (!text) {
    return null;
  }
  return `@${text}`;
}

export function withSinglePrimary<T extends { isPrimary?: boolean }>(
  rows: T[]
): Array<T & { isPrimary: boolean }> {
  if (rows.length === 0) {
    return [];
  }
  const chosen = rows.findIndex((row) => row.isPrimary);
  const index = chosen >= 0 ? chosen : 0;
  return rows.map((row, rowIndex) => ({ ...row, isPrimary: rowIndex === index }));
}

export function canReplaceLexwareContactPersons(existingCount: number): boolean {
  return existingCount <= LEXWARE_CONTACT_PERSON_WRITE_LIMIT;
}

export function pickDefaultBookingContact<T extends { id: string; isPrimary?: boolean }>(
  contacts: T[]
): T | null {
  if (contacts.length === 0) {
    return null;
  }
  return contacts.find((contact) => contact.isPrimary) ?? contacts[0] ?? null;
}

function nameKey(firstName: string, lastName: string): string {
  return contactDisplayName(firstName, lastName).toLowerCase();
}

export function planContactSync(existing: StoredContact[], incoming: ContactDraft[]): {
  writes: ContactWrite[];
  deleteIds: string[];
} {
  const named = incoming.filter((person) => person.name.trim() !== "");
  const primaryList = withSinglePrimary(
    named.map((person) => ({
      ...person,
      isPrimary: person.isPrimary,
    }))
  );
  const unused = new Set(existing.map((row) => row.id));
  const writes: ContactWrite[] = [];

  for (const person of primaryList) {
    const byId =
      UUID_RE.test(person.id) && unused.has(person.id)
        ? existing.find((row) => row.id === person.id) ?? null
        : null;
    const { firstName, lastName } = splitContactName(person.name);
    const byName = byId
      ? null
      : existing.find((row) => unused.has(row.id) && nameKey(row.firstName, row.lastName) === person.name.trim().toLowerCase()) ??
        null;
    const match = byId ?? byName;
    if (match) {
      unused.delete(match.id);
    }
    writes.push({
      existingId: match?.id ?? null,
      firstName,
      lastName,
      phone: person.phone.trim() || null,
      role: person.role.trim() || null,
      email: person.email.trim() || null,
      isPrimary: person.isPrimary,
      instagram: normalizeSocialHandle(person.instagram),
      tiktok: normalizeSocialHandle(person.tiktok),
    });
  }

  return { writes, deleteIds: [...unused] };
}

export function groupDuplicateClients(rows: DuplicateClientRow[]): DuplicateClientRow[][] {
  const groups = new Map<string, DuplicateClientRow[]>();
  for (const row of rows) {
    const key = normalizeCompanyKey(row.companyName);
    if (!key) {
      continue;
    }
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .sort((left, right) => right.length - left.length || left[0]!.companyName.localeCompare(right[0]!.companyName));
}
