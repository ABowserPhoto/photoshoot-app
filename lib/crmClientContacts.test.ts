import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canReplaceLexwareContactPersons,
  groupDuplicateClients,
  normalizeSocialHandle,
  pickDefaultBookingContact,
  planContactSync,
  withSinglePrimary,
} from "./crmClientContacts.ts";
import { lexwareWritableContactPersons } from "./server/lexofficeContacts.ts";

test("Lexware writes only the primary contact person", () => {
  const people = lexwareWritableContactPersons([
    { id: "1", name: "Ada", email: "ada@example.com", phone: "", role: "Agent", isPrimary: false },
    {
      id: "2",
      name: "Grace Hopper",
      email: "grace@example.com",
      phone: "555",
      role: "Lead",
      isPrimary: true,
    },
  ]);
  assert.equal(people.length, 1);
  assert.equal(people[0]?.lastName, "Hopper");
  assert.equal(people[0]?.firstName, "Grace");
  assert.equal(people[0]?.primary, true);
  assert.equal(people[0]?.emailAddress, "grace@example.com");
});

test("Lexware falls back to the first named person and skips an update that already has several", () => {
  const people = lexwareWritableContactPersons([
    { id: "1", name: "Ada", email: "", phone: "", role: "" },
    { id: "2", name: "Grace", email: "", phone: "", role: "" },
  ]);
  assert.equal(people.length, 1);
  assert.equal(people[0]?.lastName, "Ada");
  assert.equal(canReplaceLexwareContactPersons(0), true);
  assert.equal(canReplaceLexwareContactPersons(1), true);
  assert.equal(canReplaceLexwareContactPersons(2), false);
});

test("a booking defaults to the primary contact", () => {
  const chosen = pickDefaultBookingContact([
    { id: "a", isPrimary: false },
    { id: "b", isPrimary: true },
  ]);
  assert.equal(chosen?.id, "b");
  assert.equal(pickDefaultBookingContact([{ id: "only" }])?.id, "only");
  assert.equal(pickDefaultBookingContact([]), null);
});

test("contact sync keeps one primary, matches names, and removes people left off the form", () => {
  const plan = planContactSync(
    [
      {
        id: "11111111-1111-4111-8111-111111111111",
        firstName: "Ada",
        lastName: "Lovelace",
        phone: "",
        role: "",
        email: "ada@example.com",
        isPrimary: true,
        instagram: "",
        tiktok: "",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        firstName: "Grace",
        lastName: "Hopper",
        phone: "",
        role: "",
        email: "",
        isPrimary: false,
        instagram: "",
        tiktok: "",
      },
    ],
    [
      {
        id: "new",
        name: "Ada Lovelace",
        email: "ada@example.com",
        phone: "1",
        role: "Agent",
        isPrimary: false,
        instagram: "https://instagram.com/ada",
        tiktok: "@ada",
      },
      {
        id: "also-new",
        name: "Alan Turing",
        email: "",
        phone: "",
        role: "",
        isPrimary: true,
        instagram: "",
        tiktok: "",
      },
    ]
  );
  assert.deepEqual(plan.deleteIds, ["22222222-2222-4222-8222-222222222222"]);
  assert.equal(plan.writes.length, 2);
  assert.equal(plan.writes[0]?.existingId, "11111111-1111-4111-8111-111111111111");
  assert.equal(plan.writes[0]?.instagram, "@ada");
  assert.equal(plan.writes[0]?.isPrimary, false);
  assert.equal(plan.writes[1]?.existingId, null);
  assert.equal(plan.writes[1]?.isPrimary, true);
  assert.equal(normalizeSocialHandle("  "), null);
});

test("duplicate client groups are same-name rows only", () => {
  const groups = groupDuplicateClients([
    { id: "1", companyName: "Northwind", taskCount: 2, contactCount: 1, hasLogin: false, hasLexofficeId: true },
    { id: "2", companyName: " northwind ", taskCount: 0, contactCount: 0, hasLogin: true, hasLexofficeId: false },
    { id: "3", companyName: "Other", taskCount: 1, contactCount: 1, hasLogin: false, hasLexofficeId: false },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.length, 2);
  assert.equal(withSinglePrimary([{ isPrimary: false }, { isPrimary: false }])[0]?.isPrimary, true);
});
