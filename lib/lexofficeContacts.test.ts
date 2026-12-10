import assert from "node:assert/strict";
import { test } from "node:test";

import { toLexofficeContactPersons } from "./server/lexofficeContacts.ts";

test("Lexware contact persons use lastName for a single-word name", () => {
  const persons = toLexofficeContactPersons([
    { id: "0", name: "  Ada  ", email: "ada@example.com", phone: "", role: "Primary" },
    { id: "1", name: "Ada Lovelace", email: "", phone: "123", role: "" },
    { id: "2", name: "   ", email: "skip@example.com", phone: "", role: "" },
  ]);

  assert.deepEqual(persons, [
    {
      salutation: "",
      lastName: "Ada",
      emailAddress: "ada@example.com",
      primary: true,
    },
    {
      salutation: "",
      firstName: "Ada",
      lastName: "Lovelace",
      phoneNumber: "123",
      primary: false,
    },
  ]);
});
