import assert from "node:assert/strict";
import test from "node:test";

import {
  emailCandidatesFor,
  explicitLexofficeCreateData,
  resolveExplicitLexofficeLink,
  runExplicitLexofficeLinks,
  type ExplicitLexofficeClient,
} from "./explicitLexofficeLink.ts";

const TAKEN = new Set(["taken-portrait"]);

test("email match links, and a second email match does not create", () => {
  assert.deepEqual(
    resolveExplicitLexofficeLink({
      kind: "person",
      emailMatches: [{ id: "email-hit", name: "Netta Dicso" }],
      companyName: "Netta Dicso",
      companyNameMatches: [],
      personName: "Netta Dicso",
      personNameMatches: [],
      takenLexofficeIds: TAKEN,
    }),
    { action: "link", lexofficeId: "email-hit", via: "email" }
  );

  const ambiguous = resolveExplicitLexofficeLink({
    kind: "person",
    emailMatches: [
      { id: "a", name: "Netta Dicso" },
      { id: "b", name: "Netta Dicso" },
    ],
    companyName: "Netta Dicso",
    companyNameMatches: [],
    personName: "Netta Dicso",
    personNameMatches: [],
    takenLexofficeIds: TAKEN,
  });
  assert.equal(ambiguous.action, "ambiguous");
});

test("an email search hit that does not contain the email is ignored", () => {
  assert.deepEqual(
    emailCandidatesFor("person@example.com", [
      { id: "other", name: "Marvin Klingebeil", emails: ["studio@example.com"] },
      { id: "same", name: "Netta Dicso", emails: ["Person@Example.com"] },
    ]),
    [{ id: "same", name: "Netta Dicso", archived: false, emails: ["Person@Example.com"] }]
  );
});

test("a shared company title already linked does not block the person's own contact", () => {
  assert.deepEqual(
    resolveExplicitLexofficeLink({
      kind: "person",
      emailMatches: [],
      companyName: "Business portrait",
      companyNameMatches: [{ id: "taken-portrait", name: "Business portrait" }],
      personName: "Thomas Kwiatkowski",
      personNameMatches: [],
      takenLexofficeIds: TAKEN,
    }),
    { action: "create", kind: "person" }
  );

  assert.deepEqual(
    resolveExplicitLexofficeLink({
      kind: "person",
      emailMatches: [],
      companyName: "Business portrait",
      companyNameMatches: [{ id: "taken-portrait", name: "Business portrait" }],
      personName: "Thomas Kwiatkowski",
      personNameMatches: [{ id: "thomas", name: "Thomas Kwiatkowski" }],
      takenLexofficeIds: TAKEN,
    }),
    { action: "link", lexofficeId: "thomas", via: "person-name" }
  );
});

test("an agency with no email match is created as a company, and a person is not", () => {
  const agency = explicitLexofficeCreateData({
    id: "agency",
    kind: "company",
    companyName: "Engel & Völkers | Witten",
    personName: "",
    email: "",
    phone: "",
    street: "Ruhrstr. 37",
    zip: "58452",
    city: "Witten",
    country: "",
    addressSupplement: "",
    existingLexofficeId: null,
  });
  assert.equal(agency.companyName, "Engel & Völkers | Witten");
  assert.equal(agency.country, "DE");
  assert.equal("personName" in agency, false);

  const person = explicitLexofficeCreateData({
    id: "person",
    kind: "person",
    companyName: "Netta Dicso",
    personName: "Netta Dicso",
    email: "person@example.com",
    phone: "",
    street: "",
    zip: "",
    city: "",
    country: "",
    addressSupplement: "",
    existingLexofficeId: null,
  });
  assert.equal("companyName" in person, false);
  assert.equal(person.personName, "Netta Dicso");
});

function client(overrides: Partial<ExplicitLexofficeClient> = {}): ExplicitLexofficeClient {
  return {
    id: "client-1",
    kind: "person",
    companyName: "Netta Dicso",
    personName: "Netta Dicso",
    email: "person@example.com",
    phone: "",
    street: "",
    zip: "",
    city: "",
    country: "",
    addressSupplement: "",
    existingLexofficeId: null,
    ...overrides,
  };
}

test("dry run does not create or save, and apply creates a person only after no match", async () => {
  const creates: string[] = [];
  const saves: string[] = [];
  const dry = await runExplicitLexofficeLinks({
    dryRun: true,
    clients: [client()],
    takenLexofficeIds: new Set(),
    lookupEmail: async () => [],
    lookupName: async () => [],
    create: async () => {
      creates.push("dry");
      return "new";
    },
    save: async () => {
      saves.push("dry");
      return "saved";
    },
  });
  assert.equal(dry[0]?.action, "created");
  assert.equal(dry[0]?.reason, "dry-run");
  assert.deepEqual(creates, []);
  assert.deepEqual(saves, []);

  const live = await runExplicitLexofficeLinks({
    dryRun: false,
    clients: [client({ id: "client-2" })],
    takenLexofficeIds: new Set(),
    lookupEmail: async () => [],
    lookupName: async () => [],
    create: async (data) => {
      creates.push(data.companyName ?? "person");
      assert.equal(data.personName, "Netta Dicso");
      return "created-id";
    },
    save: async (_clientId, lexofficeId) => {
      saves.push(lexofficeId);
      return "saved";
    },
  });
  assert.deepEqual(live[0], {
    clientId: "client-2",
    kind: "person",
    action: "created",
    lexofficeId: "created-id",
  });
  assert.deepEqual(creates, ["person"]);
  assert.deepEqual(saves, ["created-id"]);
});
