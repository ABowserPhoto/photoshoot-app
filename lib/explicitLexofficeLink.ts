import { normalizeCompanyKey } from "@/lib/crmClientLtv";

import {
  activeLexofficeCandidates,
  exactLexofficeNameMatches,
  type LexofficeContactCandidate,
} from "@/lib/lexofficeContactMatch";
import type { CreateLexofficeCustomerData } from "@/lib/lexoffice";

export type ExplicitLexofficeKind = "company" | "person";

export type ExplicitLexofficeVia = "email" | "company-name" | "person-name";

export type ExplicitLexofficeDecision =
  | { action: "link"; lexofficeId: string; via: ExplicitLexofficeVia }
  | { action: "create"; kind: ExplicitLexofficeKind }
  | { action: "ambiguous"; via: ExplicitLexofficeVia; matchCount: number }
  | { action: "already-linked"; via: ExplicitLexofficeVia; lexofficeId: string }
  | { action: "skip"; reason: "already-has-id" | "no-name" };

export type ExplicitLexofficeClient = {
  id: string;
  kind: ExplicitLexofficeKind;
  companyName: string;
  personName: string;
  email: string;
  phone: string;
  street: string;
  zip: string;
  city: string;
  country: string;
  addressSupplement: string;
  existingLexofficeId: string | null;
};

export type ExplicitLexofficeResult = {
  clientId: string;
  kind: ExplicitLexofficeKind;
  action: "linked" | "created" | "skipped" | "failed";
  via?: ExplicitLexofficeVia;
  lexofficeId?: string;
  reason?: string;
};

type NameStep = {
  via: "company-name" | "person-name";
  matches: LexofficeContactCandidate[];
  /** A generic title already stored on another client should not block a distinct person. */
  continueWhenTaken: boolean;
};

export function emailCandidatesFor(
  email: string,
  candidates: LexofficeContactCandidate[]
): LexofficeContactCandidate[] {
  const target = email.trim().toLowerCase();
  return activeLexofficeCandidates(candidates).filter((candidate) => {
    if (!candidate.emails || candidate.emails.length === 0) {
      return true;
    }
    return candidate.emails.some((value) => value.trim().toLowerCase() === target);
  });
}

function oneMatch(
  matches: LexofficeContactCandidate[],
  via: ExplicitLexofficeVia,
  taken: ReadonlySet<string>,
  continueWhenTaken: boolean
): ExplicitLexofficeDecision | "continue" {
  if (matches.length > 1) {
    return { action: "ambiguous", via, matchCount: matches.length };
  }
  if (matches.length !== 1) {
    return "continue";
  }
  const lexofficeId = matches[0]?.id ?? "";
  if (taken.has(lexofficeId)) {
    if (continueWhenTaken) {
      return "continue";
    }
    return { action: "already-linked", via, lexofficeId };
  }
  return { action: "link", lexofficeId, via };
}

/**
 * Email first, then the company name, then a different person name.
 * More than one match stops the client. A company-name hit that already
 * belongs to another Workflow client is ignored when a distinct person name
 * remains, so a shared title does not attach the wrong Lexware contact.
 */
export function resolveExplicitLexofficeLink(input: {
  kind: ExplicitLexofficeKind;
  emailMatches: LexofficeContactCandidate[];
  companyName: string;
  companyNameMatches: LexofficeContactCandidate[];
  personName: string;
  personNameMatches: LexofficeContactCandidate[];
  takenLexofficeIds: ReadonlySet<string>;
}): ExplicitLexofficeDecision {
  const taken = input.takenLexofficeIds;
  const emailDecision = oneMatch(activeLexofficeCandidates(input.emailMatches), "email", taken, false);
  if (emailDecision !== "continue") {
    return emailDecision;
  }

  const companyName = input.companyName.trim();
  const personName = input.personName.trim();
  const personIsDistinct =
    personName.length > 0 && normalizeCompanyKey(personName) !== normalizeCompanyKey(companyName);
  const steps: NameStep[] = [];
  if (companyName) {
    steps.push({
      via: "company-name",
      matches: exactLexofficeNameMatches(input.companyNameMatches, companyName),
      continueWhenTaken: personIsDistinct,
    });
  }
  if (personIsDistinct) {
    steps.push({
      via: "person-name",
      matches: exactLexofficeNameMatches(input.personNameMatches, personName),
      continueWhenTaken: false,
    });
  }
  if (!companyName && !personName) {
    return { action: "skip", reason: "no-name" };
  }

  for (const step of steps) {
    const decision = oneMatch(step.matches, step.via, taken, step.continueWhenTaken);
    if (decision !== "continue") {
      return decision;
    }
  }

  return { action: "create", kind: input.kind };
}

export function explicitLexofficeCreateData(client: ExplicitLexofficeClient): CreateLexofficeCustomerData {
  const country = client.country.trim() || (/^\d{5}$/.test(client.zip.trim()) ? "DE" : "");
  const address = {
    street: client.street,
    zip: client.zip,
    city: client.city,
    country,
    addressSupplement: client.addressSupplement,
  };
  if (client.kind === "company") {
    return {
      companyName: client.companyName.trim(),
      ...(client.personName.trim() ? { personName: client.personName.trim() } : {}),
      email: client.email,
      phone: client.phone,
      ...address,
    };
  }
  return {
    personName: client.personName.trim() || client.companyName.trim(),
    email: client.email,
    phone: client.phone,
    ...address,
  };
}

export async function runExplicitLexofficeLinks(input: {
  dryRun: boolean;
  clients: ExplicitLexofficeClient[];
  takenLexofficeIds: Set<string>;
  lookupEmail: (email: string) => Promise<LexofficeContactCandidate[]>;
  lookupName: (name: string) => Promise<LexofficeContactCandidate[]>;
  create: (data: CreateLexofficeCustomerData) => Promise<string>;
  save: (clientId: string, lexofficeId: string) => Promise<"saved" | "already-linked" | "failed">;
}): Promise<ExplicitLexofficeResult[]> {
  const results: ExplicitLexofficeResult[] = [];

  for (const client of input.clients) {
    if (client.existingLexofficeId) {
      results.push({
        clientId: client.id,
        kind: client.kind,
        action: "skipped",
        lexofficeId: client.existingLexofficeId,
        reason: "already-has-id",
      });
      continue;
    }

    const companyName = client.companyName.trim();
    const personName = client.personName.trim();
    const personIsDistinct =
      personName.length > 0 && normalizeCompanyKey(personName) !== normalizeCompanyKey(companyName);
    let emailMatches: LexofficeContactCandidate[] = [];
    let companyNameMatches: LexofficeContactCandidate[] = [];
    let personNameMatches: LexofficeContactCandidate[] = [];
    try {
      if (client.email.trim().length >= 3) {
        emailMatches = emailCandidatesFor(client.email, await input.lookupEmail(client.email.trim()));
      }
      const emailActive = activeLexofficeCandidates(emailMatches);
      if (emailActive.length === 0 && companyName) {
        companyNameMatches = await input.lookupName(companyName);
      }
      const companyDecision = oneMatch(
        exactLexofficeNameMatches(companyNameMatches, companyName),
        "company-name",
        input.takenLexofficeIds,
        personIsDistinct
      );
      if (emailActive.length === 0 && companyDecision === "continue" && personIsDistinct) {
        personNameMatches = await input.lookupName(personName);
      }
    } catch (error) {
      results.push({
        clientId: client.id,
        kind: client.kind,
        action: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const decision = resolveExplicitLexofficeLink({
      kind: client.kind,
      emailMatches,
      companyName,
      companyNameMatches,
      personName,
      personNameMatches,
      takenLexofficeIds: input.takenLexofficeIds,
    });

    switch (decision.action) {
      case "skip":
        results.push({ clientId: client.id, kind: client.kind, action: "skipped", reason: decision.reason });
        break;
      case "ambiguous":
        results.push({
          clientId: client.id,
          kind: client.kind,
          action: "failed",
          via: decision.via,
          reason: `ambiguous ${decision.via} (${decision.matchCount})`,
        });
        break;
      case "already-linked":
        results.push({
          clientId: client.id,
          kind: client.kind,
          action: "failed",
          via: decision.via,
          lexofficeId: decision.lexofficeId,
          reason: "already-linked",
        });
        break;
      case "link":
      case "create": {
        const created = decision.action === "create";
        if (input.dryRun) {
          results.push({
            clientId: client.id,
            kind: client.kind,
            action: created ? "created" : "linked",
            ...(decision.action === "link" ? { via: decision.via, lexofficeId: decision.lexofficeId } : {}),
            ...(created ? { reason: "dry-run" } : {}),
          });
          break;
        }
        try {
          const lexofficeId =
            decision.action === "link" ? decision.lexofficeId : (await input.create(explicitLexofficeCreateData(client))).trim();
          if (!lexofficeId) {
            results.push({ clientId: client.id, kind: client.kind, action: "failed", reason: "no contact id returned" });
            break;
          }
          const saved = await input.save(client.id, lexofficeId);
          if (saved !== "saved") {
            results.push({
              clientId: client.id,
              kind: client.kind,
              action: "failed",
              lexofficeId,
              reason: saved === "already-linked" ? "already-linked" : "save-failed",
            });
            break;
          }
          input.takenLexofficeIds.add(lexofficeId);
          results.push({
            clientId: client.id,
            kind: client.kind,
            action: created ? "created" : "linked",
            ...(decision.action === "link" ? { via: decision.via } : {}),
            lexofficeId,
          });
        } catch (error) {
          results.push({
            clientId: client.id,
            kind: client.kind,
            action: "failed",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }
      default: {
        const _exhaustive: never = decision;
        return _exhaustive;
      }
    }
  }

  return results;
}
