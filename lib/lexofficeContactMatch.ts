import { normalizeCompanyKey } from "@/lib/crmClientLtv";

export type LexofficeContactCandidate = {
  id: string;
  name: string;
  archived?: boolean;
  /** Present when the Lexware list included addresses. Empty means the list did not say. */
  emails?: string[];
};

export type LexofficeMatchVia = "email" | "name";

export type LexofficeContactSkipReason = "no-name" | "shared-company-name" | "already-linked";

export type LexofficeContactDecision =
  | { action: "link"; lexofficeId: string; via: LexofficeMatchVia }
  | { action: "ambiguous"; via: LexofficeMatchVia; matchCount: number }
  | { action: "create"; kind: "company" | "person" }
  | { action: "skip"; reason: LexofficeContactSkipReason };

export function activeLexofficeCandidates(
  candidates: LexofficeContactCandidate[]
): LexofficeContactCandidate[] {
  const seen = new Set<string>();
  const active: LexofficeContactCandidate[] = [];
  for (const candidate of candidates) {
    const id = candidate.id.trim();
    if (!id || candidate.archived === true || seen.has(id)) {
      continue;
    }
    seen.add(id);
    active.push({
      id,
      name: candidate.name.trim(),
      archived: false,
      ...(candidate.emails ? { emails: candidate.emails } : {}),
    });
  }
  return active;
}

export function exactLexofficeNameMatches(
  candidates: LexofficeContactCandidate[],
  name: string
): LexofficeContactCandidate[] {
  const key = normalizeCompanyKey(name);
  if (!key) {
    return [];
  }
  return activeLexofficeCandidates(candidates).filter(
    (candidate) => normalizeCompanyKey(candidate.name) === key
  );
}

/**
 * Email first, then an exact company or person name.
 * More than one remaining match is ambiguous: callers must not create a contact.
 */
export function decideLexofficeContactMatch(input: {
  name: string;
  emailMatches: LexofficeContactCandidate[];
  nameMatches: LexofficeContactCandidate[];
  takenLexofficeIds?: ReadonlySet<string>;
  sharesNameWithAnotherClient?: boolean;
  createKind?: "company" | "person";
}): LexofficeContactDecision {
  const name = input.name.trim();
  const emailMatches = activeLexofficeCandidates(input.emailMatches);
  const taken = input.takenLexofficeIds;

  if (emailMatches.length > 1) {
    return { action: "ambiguous", via: "email", matchCount: emailMatches.length };
  }
  if (emailMatches.length === 1) {
    const lexofficeId = emailMatches[0]?.id ?? "";
    if (taken?.has(lexofficeId)) {
      return { action: "skip", reason: "already-linked" };
    }
    return { action: "link", lexofficeId, via: "email" };
  }

  if (!name) {
    return { action: "skip", reason: "no-name" };
  }

  const nameMatches = exactLexofficeNameMatches(input.nameMatches, name);
  if (nameMatches.length > 1) {
    return { action: "ambiguous", via: "name", matchCount: nameMatches.length };
  }
  if (nameMatches.length === 1) {
    const lexofficeId = nameMatches[0]?.id ?? "";
    if (taken?.has(lexofficeId)) {
      return { action: "skip", reason: "already-linked" };
    }
    return { action: "link", lexofficeId, via: "name" };
  }

  if (input.sharesNameWithAnotherClient) {
    return { action: "skip", reason: "shared-company-name" };
  }

  return { action: "create", kind: input.createKind === "person" ? "person" : "company" };
}

export function ambiguousLexofficeContactMessage(via: LexofficeMatchVia, matchCount: number): string {
  const subject = via === "email" ? "this email" : "this company name";
  return `Lexware already has ${matchCount} contacts for ${subject}. Choose the Lexware contact on the booking before finalizing so a duplicate is not created.`;
}

export class AmbiguousLexofficeContactError extends Error {
  readonly via: LexofficeMatchVia;
  readonly matchCount: number;

  constructor(via: LexofficeMatchVia, matchCount: number) {
    super(ambiguousLexofficeContactMessage(via, matchCount));
    this.name = "AmbiguousLexofficeContactError";
    this.via = via;
    this.matchCount = matchCount;
  }
}
