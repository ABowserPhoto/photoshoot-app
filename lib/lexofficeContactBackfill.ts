import {
  decideLexofficeContactMatch,
  type LexofficeContactCandidate,
  type LexofficeContactSkipReason,
} from "@/lib/lexofficeContactMatch";

export type LexofficeBackfillClient = {
  id: string;
  companyName: string;
  personName: string;
  email: string;
  phone: string;
  street: string;
  zip: string;
  city: string;
  country: string;
  addressSupplement: string;
  sharesNameWithAnotherClient: boolean;
};

export type LexofficeBackfillSkip = {
  clientId: string;
  reason: LexofficeContactSkipReason | "ambiguous-email" | "ambiguous-name";
};

export type LexofficeBackfillFailure = {
  clientId: string;
  reason: string;
};

export type LexofficeBackfillReport = {
  mode: "dry-run" | "apply";
  candidates: number;
  linkExisting: number;
  createCompany: number;
  createPerson: number;
  skip: LexofficeBackfillSkip[];
  failures: LexofficeBackfillFailure[];
};

export function backfillDisplayName(client: LexofficeBackfillClient): string {
  return client.companyName.trim() || client.personName.trim();
}

export function publicBackfillFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\s+/g, " ").trim().slice(0, 300);
}

function bump(
  report: LexofficeBackfillReport,
  client: LexofficeBackfillClient,
  reason: LexofficeBackfillSkip["reason"]
) {
  report.skip.push({ clientId: client.id, reason });
}

/**
 * Idempotent: clients that already have a Lexware id are not passed in.
 * Dry run looks up and counts, and does not create or save.
 * A Lexware id already stored on another client is skipped instead of creating a second contact.
 * Clients that share a company name are not given a new Lexware contact.
 */
export async function runLexofficeContactBackfill(input: {
  dryRun: boolean;
  clients: LexofficeBackfillClient[];
  takenLexofficeIds: Set<string>;
  lookup: (
    client: LexofficeBackfillClient
  ) => Promise<{ emailMatches: LexofficeContactCandidate[]; nameMatches: LexofficeContactCandidate[] }>;
  create: (client: LexofficeBackfillClient) => Promise<string>;
  save: (clientId: string, lexofficeId: string) => Promise<"saved" | "already-linked" | "failed">;
}): Promise<LexofficeBackfillReport> {
  const report: LexofficeBackfillReport = {
    mode: input.dryRun ? "dry-run" : "apply",
    candidates: input.clients.length,
    linkExisting: 0,
    createCompany: 0,
    createPerson: 0,
    skip: [],
    failures: [],
  };

  for (const client of input.clients) {
    const name = backfillDisplayName(client);
    if (!name) {
      bump(report, client, "no-name");
      continue;
    }

    let matches: { emailMatches: LexofficeContactCandidate[]; nameMatches: LexofficeContactCandidate[] };
    try {
      matches = await input.lookup(client);
    } catch (error) {
      report.failures.push({ clientId: client.id, reason: publicBackfillFailure(error) });
      continue;
    }

    const decision = decideLexofficeContactMatch({
      name,
      emailMatches: matches.emailMatches,
      nameMatches: matches.nameMatches,
      takenLexofficeIds: input.takenLexofficeIds,
      sharesNameWithAnotherClient: client.sharesNameWithAnotherClient,
      createKind: client.companyName.trim() ? "company" : "person",
    });

    switch (decision.action) {
      case "skip":
        bump(report, client, decision.reason);
        break;
      case "ambiguous":
        bump(report, client, decision.via === "email" ? "ambiguous-email" : "ambiguous-name");
        break;
      case "link": {
        const linked = await persistBackfillLink(input, report, client, decision.lexofficeId);
        if (linked) {
          report.linkExisting += 1;
        }
        break;
      }
      case "create": {
        if (input.dryRun) {
          if (decision.kind === "person") {
            report.createPerson += 1;
          } else {
            report.createCompany += 1;
          }
          break;
        }
        try {
          const lexofficeId = (await input.create(client)).trim();
          if (!lexofficeId) {
            report.failures.push({ clientId: client.id, reason: "Lexware did not return a contact id." });
            break;
          }
          const saved = await input.save(client.id, lexofficeId);
          if (saved !== "saved") {
            report.failures.push({
              clientId: client.id,
              reason:
                saved === "already-linked"
                  ? "Created contact is already linked to another client."
                  : "Created contact could not be saved on the client.",
            });
            break;
          }
          input.takenLexofficeIds.add(lexofficeId);
          if (decision.kind === "person") {
            report.createPerson += 1;
          } else {
            report.createCompany += 1;
          }
        } catch (error) {
          report.failures.push({ clientId: client.id, reason: publicBackfillFailure(error) });
        }
        break;
      }
      default: {
        const _exhaustive: never = decision;
        return _exhaustive;
      }
    }
  }

  return report;
}

async function persistBackfillLink(
  input: {
    dryRun: boolean;
    takenLexofficeIds: Set<string>;
    save: (clientId: string, lexofficeId: string) => Promise<"saved" | "already-linked" | "failed">;
  },
  report: LexofficeBackfillReport,
  client: LexofficeBackfillClient,
  lexofficeId: string
): Promise<boolean> {
  if (input.takenLexofficeIds.has(lexofficeId)) {
    bump(report, client, "already-linked");
    return false;
  }
  if (!input.dryRun) {
    const saved = await input.save(client.id, lexofficeId);
    if (saved === "already-linked") {
      input.takenLexofficeIds.add(lexofficeId);
      bump(report, client, "already-linked");
      return false;
    }
    if (saved !== "saved") {
      report.failures.push({ clientId: client.id, reason: "Matched contact could not be saved on the client." });
      return false;
    }
  }
  input.takenLexofficeIds.add(lexofficeId);
  return true;
}
