import assert from "node:assert/strict";
import { test } from "node:test";

import { buildLexofficeCustomerRequest } from "./lexoffice.ts";
import { pickClientForInvoiceLink } from "./lexofficeClientLink.ts";
import { runLexofficeContactBackfill, type LexofficeBackfillClient } from "./lexofficeContactBackfill.ts";
import {
  AmbiguousLexofficeContactError,
  decideLexofficeContactMatch,
  exactLexofficeNameMatches,
} from "./lexofficeContactMatch.ts";
import { resolveInvoiceLexofficeContactId } from "./lexofficeInvoiceContact.ts";

const CANDIDATES = [
  { id: "one", name: "Northwind Studio", archived: false },
  { id: "two", name: "Northwind Studio", archived: false },
  { id: "old", name: "Northwind Studio", archived: true },
  { id: "other", name: "Other Studio", archived: false },
];

test("email match wins, and more than one email match is ambiguous", () => {
  assert.deepEqual(
    decideLexofficeContactMatch({
      name: "Northwind Studio",
      emailMatches: [{ id: "one", name: "Northwind Studio" }],
      nameMatches: CANDIDATES,
    }),
    { action: "link", lexofficeId: "one", via: "email" }
  );

  const ambiguous = decideLexofficeContactMatch({
    name: "Northwind Studio",
    emailMatches: [
      { id: "one", name: "Northwind Studio" },
      { id: "two", name: "Northwind" },
    ],
    nameMatches: [],
  });
  assert.equal(ambiguous.action, "ambiguous");
  if (ambiguous.action === "ambiguous") {
    assert.equal(ambiguous.via, "email");
    assert.equal(ambiguous.matchCount, 2);
  }
});

test("exact company name matches one contact and ignores a partial name", () => {
  assert.deepEqual(exactLexofficeNameMatches(CANDIDATES, "  northwind   studio "), [
    { id: "one", name: "Northwind Studio", archived: false },
    { id: "two", name: "Northwind Studio", archived: false },
  ]);

  assert.deepEqual(
    decideLexofficeContactMatch({
      name: "Other Studio",
      emailMatches: [],
      nameMatches: CANDIDATES,
    }),
    { action: "link", lexofficeId: "other", via: "name" }
  );

  const ambiguous = decideLexofficeContactMatch({
    name: "Northwind Studio",
    emailMatches: [],
    nameMatches: CANDIDATES,
  });
  assert.equal(ambiguous.action, "ambiguous");
});

test("a taken Lexware id and a shared local name do not create another contact", () => {
  assert.deepEqual(
    decideLexofficeContactMatch({
      name: "Other Studio",
      emailMatches: [],
      nameMatches: CANDIDATES,
      takenLexofficeIds: new Set(["other"]),
    }),
    { action: "skip", reason: "already-linked" }
  );

  assert.deepEqual(
    decideLexofficeContactMatch({
      name: "New Studio",
      emailMatches: [],
      nameMatches: [],
      sharesNameWithAnotherClient: true,
    }),
    { action: "skip", reason: "shared-company-name" }
  );

  assert.deepEqual(
    decideLexofficeContactMatch({
      name: "",
      emailMatches: [],
      nameMatches: [],
    }),
    { action: "skip", reason: "no-name" }
  );
});

test("invoice finalize does not create when the Lexware lookup is ambiguous", async () => {
  let created = 0;
  await assert.rejects(
    () =>
      resolveInvoiceLexofficeContactId(
        { invoiceName: "Northwind Studio", email: "billing@example.com" },
        {
          findExisting: async () => ({ status: "ambiguous", via: "email", matchCount: 2 }),
          create: async () => {
            created += 1;
            return "new-id";
          },
        }
      ),
    (error: unknown) => {
      assert.ok(error instanceof AmbiguousLexofficeContactError);
      assert.match(error.message, /2 contacts for this email/);
      assert.equal(error.message.includes("billing@example.com"), false);
      return true;
    }
  );
  assert.equal(created, 0);
});

test("invoice finalize links an existing contact and creates only a single miss", async () => {
  const linked = await resolveInvoiceLexofficeContactId(
    { invoiceName: "Northwind Studio", email: "billing@example.com", knownLexofficeId: "stored" },
    {
      findExisting: async () => {
        throw new Error("lookup should not run when the client already has an id");
      },
      create: async () => {
        throw new Error("create should not run");
      },
    }
  );
  assert.deepEqual(linked, { lexofficeId: "stored", created: false });

  let creates = 0;
  const created = await resolveInvoiceLexofficeContactId(
    {
      invoiceName: "Northwind Studio",
      email: "billing@example.com",
      contactPersonName: "Ada Lovelace",
    },
    {
      findExisting: async () => ({ status: "none" }),
      create: async (data) => {
        creates += 1;
        assert.equal(data.invoiceName, "Northwind Studio");
        assert.equal(data.email, "billing@example.com");
        return "created-id";
      },
    }
  );
  assert.deepEqual(created, { lexofficeId: "created-id", created: true });
  assert.equal(creates, 1);

  const blocked = await resolveInvoiceLexofficeContactId(
    { invoiceName: "Northwind Studio", email: "billing@example.com", allowCreate: false },
    {
      findExisting: async () => ({ status: "none" }),
      create: async () => {
        throw new Error("create should not run without a client to save");
      },
    }
  );
  assert.deepEqual(blocked, { lexofficeId: null, created: false });
});

test("the booking client wins, and a company name is used only when it matches one client", () => {
  assert.deepEqual(
    pickClientForInvoiceLink({
      taskClient: { id: "task-client", lexofficeId: null },
      nameMatches: [{ id: "other", lexofficeId: "lex-1" }],
    }),
    { id: "task-client", lexofficeId: null }
  );
  assert.equal(
    pickClientForInvoiceLink({
      taskClient: null,
      nameMatches: [
        { id: "a", lexofficeId: null },
        { id: "b", lexofficeId: null },
      ],
    }),
    null
  );
  assert.deepEqual(
    pickClientForInvoiceLink({
      taskClient: null,
      nameMatches: [{ id: "only", lexofficeId: "lex-9" }],
    }),
    { id: "only", lexofficeId: "lex-9" }
  );
});

function backfillClient(overrides: Partial<LexofficeBackfillClient> = {}): LexofficeBackfillClient {
  return {
    id: "client-1",
    companyName: "Northwind Studio",
    personName: "Ada Lovelace",
    email: "ada@example.com",
    phone: "",
    street: "",
    zip: "",
    city: "",
    country: "",
    addressSupplement: "",
    sharesNameWithAnotherClient: false,
    ...overrides,
  };
}

test("backfill dry run counts links and creates without writing", async () => {
  const saves: string[] = [];
  const creates: string[] = [];
  const report = await runLexofficeContactBackfill({
    dryRun: true,
    takenLexofficeIds: new Set(["taken"]),
    clients: [
      backfillClient({ id: "link-me" }),
      backfillClient({ id: "also-link", email: "other@example.com" }),
      backfillClient({ id: "ambiguous", email: "many@example.com" }),
      backfillClient({ id: "create-me", companyName: "Fresh Studio", email: "fresh@example.com", personName: "" }),
      backfillClient({
        id: "shared",
        companyName: "Shared Studio",
        email: "",
        sharesNameWithAnotherClient: true,
      }),
      backfillClient({ id: "unnamed", companyName: " ", personName: " " }),
    ],
    lookup: async (client) => {
      if (client.id === "ambiguous") {
        return {
          emailMatches: [
            { id: "a", name: "Northwind Studio" },
            { id: "b", name: "Northwind Studio" },
          ],
          nameMatches: [],
        };
      }
      if (client.id === "link-me") {
        return { emailMatches: [{ id: "found", name: "Northwind Studio" }], nameMatches: [] };
      }
      if (client.id === "also-link") {
        return { emailMatches: [{ id: "found", name: "Northwind Studio" }], nameMatches: [] };
      }
      return { emailMatches: [], nameMatches: [] };
    },
    create: async (client) => {
      creates.push(client.id);
      return "new";
    },
    save: async (clientId) => {
      saves.push(clientId);
      return "saved";
    },
  });

  assert.equal(report.mode, "dry-run");
  assert.equal(report.linkExisting, 1);
  assert.equal(report.createCompany, 1);
  assert.equal(report.createPerson, 0);
  assert.deepEqual(creates, []);
  assert.deepEqual(saves, []);
  assert.deepEqual(
    report.skip.map((item) => item.reason).sort(),
    ["already-linked", "ambiguous-email", "no-name", "shared-company-name"]
  );
});

test("a Lexware customer body sends one company person and one email", () => {
  const company = buildLexofficeCustomerRequest({
    companyName: "Northwind Studio",
    personName: "Ada Lovelace",
    email: "ada@example.com",
    phone: "123",
    city: "Berlin",
    country: "Germany",
  });
  const companyRecord = company.company as { name: string; contactPersons: unknown[] };
  assert.equal(companyRecord.name, "Northwind Studio");
  assert.equal(companyRecord.contactPersons.length, 1);
  assert.deepEqual((company.emailAddresses as { business: string[] }).business, ["ada@example.com"]);
  assert.equal("person" in company, false);

  const person = buildLexofficeCustomerRequest({
    personName: "Ada Lovelace",
    email: "ada@example.com",
  });
  assert.equal("company" in person, false);
  assert.deepEqual(person.person, { firstName: "Ada", lastName: "Lovelace" });
});
