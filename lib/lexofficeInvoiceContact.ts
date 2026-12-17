import {
  AmbiguousLexofficeContactError,
  type LexofficeContactCandidate,
  type LexofficeMatchVia,
} from "@/lib/lexofficeContactMatch";
import {
  createLexofficeContact,
  findExistingLexofficeContact,
  type CreateLexofficeContactData,
} from "@/lib/lexoffice";

export type InvoiceLexofficeLookup = {
  status: "existing";
  lexofficeId: string;
} | {
  status: "ambiguous";
  via: LexofficeMatchVia;
  matchCount: number;
} | {
  status: "none";
};

type FindExisting = (input: {
  email?: string;
  name?: string;
}) => Promise<InvoiceLexofficeLookup>;

type CreateContact = (data: CreateLexofficeContactData) => Promise<string>;

export type ResolveInvoiceLexofficeContactInput = {
  knownLexofficeId?: string | null;
  email?: string | null;
  invoiceName: string;
  contactPersonName?: string;
  street?: string;
  zip?: string;
  city?: string;
  country?: string;
  countryCode?: string;
  addressSupplement?: string;
  /** When false, an unmatched client is left uncreated so the id is never discarded. */
  allowCreate?: boolean;
};

export type ResolveInvoiceLexofficeContactResult = {
  lexofficeId: string | null;
  created: boolean;
};

/**
 * Looks up a Lexware customer by email, then by exact billing name.
 * Creates one only when neither lookup matches. An ambiguous lookup throws
 * before any create.
 */
export async function resolveInvoiceLexofficeContactId(
  input: ResolveInvoiceLexofficeContactInput,
  deps?: {
    findExisting?: FindExisting;
    create?: CreateContact;
  }
): Promise<ResolveInvoiceLexofficeContactResult> {
  const known = input.knownLexofficeId?.trim() ?? "";
  if (known) {
    return { lexofficeId: known, created: false };
  }

  const findExisting = deps?.findExisting ?? findExistingLexofficeContact;
  const create = deps?.create ?? createLexofficeContact;
  const email = input.email?.trim() ?? "";
  const invoiceName = input.invoiceName.trim();
  const found = await findExisting({
    ...(email.length >= 3 ? { email } : {}),
    ...(invoiceName ? { name: invoiceName } : {}),
  });

  switch (found.status) {
    case "existing":
      return { lexofficeId: found.lexofficeId, created: false };
    case "ambiguous":
      throw new AmbiguousLexofficeContactError(found.via, found.matchCount);
    case "none":
      break;
    default: {
      const _exhaustive: never = found;
      return _exhaustive;
    }
  }

  if (input.allowCreate === false || email.length < 3 || !invoiceName) {
    return { lexofficeId: null, created: false };
  }

  const lexofficeId = await create({
    email,
    invoiceName,
    contactPersonName: input.contactPersonName,
    street: input.street,
    zip: input.zip,
    city: input.city,
    country: input.country,
    countryCode: input.countryCode,
    addressSupplement: input.addressSupplement,
  });
  return { lexofficeId, created: true };
}

export type { LexofficeContactCandidate };
