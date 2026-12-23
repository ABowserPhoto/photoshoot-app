import assert from "node:assert/strict";
import { test } from "node:test";

import {
  archiveShootMatchesQuery,
  filterArchivedShoots,
  tokenizeArchiveSearchQuery,
  type ArchiveSearchableShoot,
} from "./archiveShootSearch.ts";

const unnaShoot: ArchiveSearchableShoot = {
  id: "shoot-unna",
  taskTitle: "Winter portraits",
  companyName: "Lichtwerk GmbH",
  contactFirstName: "Mara",
  contactLastName: "Keller",
  email: "mara@lichtwerk.example",
  street: "Massener Str. 12",
  zipCode: "59423",
  city: "Unna",
  shootLocation: "Unna Innenstadt",
  localFolderName: "2026-12-15_Unna_Lichtwerk",
  photoshootType: "Business Portraits",
  photoshootDate: "2026-12-15",
  formattedPhotoshootDate: "Dec 15, 2026",
  invoiceEmailAddress: "rechnung@lichtwerk.example",
};

const dortmundShoot: ArchiveSearchableShoot = {
  id: "shoot-dortmund",
  taskTitle: "Office headshots",
  companyName: "Hafenkontor AG",
  contactFirstName: "Jonas",
  contactLastName: "Berg",
  email: "jonas@hafenkontor.example",
  city: "Dortmund",
  shootLocation: "Dortmund Hafen",
  localFolderName: "2025-03-02_Dortmund_Hafenkontor",
  photoshootType: "Business",
  photoshootDate: "2025-03-02",
  formattedPhotoshootDate: "Mar 2, 2025",
};

const shoots = [unnaShoot, dortmundShoot];

test("empty and whitespace queries keep every archived shoot", () => {
  assert.deepEqual(tokenizeArchiveSearchQuery(""), []);
  assert.deepEqual(tokenizeArchiveSearchQuery("   \t  "), []);
  assert.equal(archiveShootMatchesQuery(unnaShoot, ""), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "   "), true);
  assert.deepEqual(filterArchivedShoots(shoots, ""), shoots);
  assert.deepEqual(filterArchivedShoots(shoots, "  \n "), shoots);
});

test("matches title, client, contact, email, address, folder, and shoot type", () => {
  assert.equal(archiveShootMatchesQuery(unnaShoot, "winter"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "lichtwerk"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "keller"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "mara@lichtwerk"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Massener"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "59423"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "2026-12-15_Unna"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "portraits"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "rechnung@lichtwerk"), true);
});

test("matches ISO, German, year, and month date queries", () => {
  assert.equal(archiveShootMatchesQuery(unnaShoot, "2026"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "2026-12"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "12.2026"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "15.12.2026"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "2026-12-15"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Dec"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Dezember"), true);
  assert.equal(archiveShootMatchesQuery(dortmundShoot, "2026"), false);
});

test("requires every token to match across fields", () => {
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Unna 2026"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Keller Unna"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "Unna 2025"), false);
  assert.deepEqual(
    filterArchivedShoots(shoots, "Unna 2026").map((shoot) => shoot.id),
    ["shoot-unna"]
  );
});

test("is case-insensitive and returns no matches when nothing fits", () => {
  assert.equal(archiveShootMatchesQuery(unnaShoot, "UNNA"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "lichtWERK"), true);
  assert.equal(archiveShootMatchesQuery(unnaShoot, "München"), false);
  assert.deepEqual(filterArchivedShoots(shoots, "no-such-shoot"), []);
});
