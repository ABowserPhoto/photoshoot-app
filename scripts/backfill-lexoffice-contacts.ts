/**
 * Link or create Lexware contacts for clients that have no Lexware id.
 *
 * Dry run (no creates, no database writes):
 *   node --experimental-strip-types --import ./lib/registerTestAlias.mjs scripts/backfill-lexoffice-contacts.ts
 *
 * Live run:
 *   node --experimental-strip-types --import ./lib/registerTestAlias.mjs scripts/backfill-lexoffice-contacts.ts --apply
 *
 * Lookups and creates stay under about 2 Lexware requests per second.
 * Clients that already have an id are skipped, so the run can be repeated.
 */
import { executeLexofficeContactBackfill } from "@/lib/server/runLexofficeContactBackfill";

const APPLY = process.argv.includes("--apply");

executeLexofficeContactBackfill({ dryRun: !APPLY })
  .then((report) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.failures.length > 0) {
      process.exitCode = 1;
    }
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")}\n`);
    process.exitCode = 1;
  });
