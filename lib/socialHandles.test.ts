import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  buildPortraitSocialCaption,
  buildQueuedSocialCaption,
  isPortraitSocialShoot,
  PORTRAIT_MODEL_PLACEHOLDER_LINE,
  PORTRAIT_PHOTOGRAPHER_LINE,
} from "./socialCategoryRouting.ts";
import { normalizeSocialHandle, resolveShootSocialHandles } from "./socialHandles.ts";
import { redactTaskRowForRole } from "./tasksRedact.ts";

test("normalizes handles and profile URLs to @handle", () => {
  assert.deepEqual(normalizeSocialHandle("  ", "instagram"), { ok: true, handle: null });
  assert.deepEqual(normalizeSocialHandle("@model.name", "instagram"), { ok: true, handle: "@model.name" });
  assert.deepEqual(normalizeSocialHandle("model_name", "tiktok"), { ok: true, handle: "@model_name" });
  assert.deepEqual(
    normalizeSocialHandle("https://www.instagram.com/the.model/?hl=en", "instagram"),
    { ok: true, handle: "@the.model" }
  );
  assert.deepEqual(
    normalizeSocialHandle("https://www.tiktok.com/@studio.model/video/123", "tiktok"),
    { ok: true, handle: "@studio.model" }
  );
  assert.equal(normalizeSocialHandle("https://www.instagram.com/p/ABC123/", "instagram").ok, false);
  assert.equal(normalizeSocialHandle("https://www.tiktok.com/@user", "instagram").ok, false);
  assert.equal(normalizeSocialHandle("not a handle", "instagram").ok, false);
});

test("the selected contact handle wins, then the booking, then the client", () => {
  const resolved = resolveShootSocialHandles({
    contactInstagram: "@agent",
    contactTiktok: "",
    bookingInstagram: "@shoot.model",
    bookingTiktok: "@shoottok",
    clientInstagram: "@client",
    clientTiktok: "@clienttok",
  });
  assert.deepEqual(resolved, { instagram: "@agent", tiktok: "@shoottok" });
});

test("booking handle overrides the client handle for that network only", () => {
  const resolved = resolveShootSocialHandles({
    bookingInstagram: "https://instagram.com/shoot.model/",
    bookingTiktok: "",
    clientInstagram: "@client",
    clientTiktok: "@clienttok",
  });
  assert.deepEqual(resolved, { instagram: "@shoot.model", tiktok: "@clienttok" });

  const clientOnly = resolveShootSocialHandles({
    bookingInstagram: null,
    bookingTiktok: null,
    clientInstagram: "client",
    clientTiktok: null,
  });
  assert.deepEqual(clientOnly, { instagram: "@client", tiktok: null });
});

test("portrait shoots are the social scheduler Portrait route", () => {
  assert.equal(isPortraitSocialShoot("Portrait Pro"), true);
  assert.equal(isPortraitSocialShoot("Business Portraits"), true);
  assert.equal(isPortraitSocialShoot("Studio Portrait"), true);
  assert.equal(isPortraitSocialShoot("Hochzeit"), true);
  assert.equal(isPortraitSocialShoot("Product"), true);
  assert.equal(isPortraitSocialShoot("Immobilien"), false);
  assert.equal(isPortraitSocialShoot("Real Estate"), false);
  assert.equal(isPortraitSocialShoot("Food"), false);
});

test("portrait captions use the photographer line and a model @handle", () => {
  const caption = buildPortraitSocialCaption("@model");
  assert.equal(caption, `${PORTRAIT_PHOTOGRAPHER_LINE}\nModel | @model`);
  assert.equal(caption.includes("@ model"), false);
  assert.equal(buildPortraitSocialCaption(null).split("\n")[1], PORTRAIT_MODEL_PLACEHOLDER_LINE);
  assert.equal(buildPortraitSocialCaption(null).includes("@aaron"), true);
});

test("queued portrait posts pick the handle for the scheduler platform", () => {
  const instagram = buildQueuedSocialCaption({
    platform: "instagram",
    photoshootType: "Studio Portrait",
    instagramHandle: "@model",
    tiktokHandle: "@modeltok",
    includeTikTokAlongside: false,
  });
  assert.equal(instagram, "Photographer | @aaronbowser_photography\nModel | @model");

  const tiktok = buildQueuedSocialCaption({
    platform: "tiktok",
    photoshootType: "Portrait Pro",
    instagramHandle: "@model",
    tiktokHandle: "@modeltok",
  });
  assert.equal(tiktok, "Photographer | @aaronbowser_photography\nModel | @modeltok");

  const missing = buildQueuedSocialCaption({
    platform: "instagram",
    photoshootType: "Business Portraits",
    instagramHandle: null,
    tiktokHandle: null,
  });
  assert.equal(missing, "Photographer | @aaronbowser_photography\nModel | @");

  const alongside = buildQueuedSocialCaption({
    platform: "instagram",
    photoshootType: "Mini Session",
    instagramHandle: "@model",
    tiktokHandle: "@modeltok",
    includeTikTokAlongside: true,
  });
  assert.equal(
    alongside,
    "Photographer | @aaronbowser_photography\nModel | @model\nTikTok | @modeltok"
  );
});

test("non-portrait captions keep their text and carry known handles", () => {
  const immobilien = buildQueuedSocialCaption({
    platform: "instagram",
    photoshootType: "Immobilien",
    bookingTitle: "Immobilien - NIC GmbH - Wittbräuckerstr 32, Dortmund",
    instagramHandle: "@agency",
    tiktokHandle: null,
  });
  assert.equal(immobilien, "New home in Dortmund\nInstagram | @agency");

  const food = buildQueuedSocialCaption({
    platform: "tiktok",
    photoshootType: "Food",
    clientName: "Cafe",
    instagramHandle: "@cafe",
    tiktokHandle: "@cafetok",
  });
  assert.match(food, /^Ready for AI caption — Client: Cafe/);
  assert.match(food, /TikTok \| @cafetok/);
  assert.match(food, /Instagram \| @cafe/);
});

test("non-admin task responses do not include booking social handles", () => {
  const row = redactTaskRowForRole(
    { instagram: "@secret", tiktok: "@secretok", company_name: "Hidden", photoshoot_type: "Portrait Pro" },
    "editor"
  );
  assert.equal(row.instagram, null);
  assert.equal(row.tiktok, null);
  assert.equal(row.photoshoot_type, "Portrait Pro");

  const admin = redactTaskRowForRole({ instagram: "@keep", tiktok: "@keepok" }, "admin");
  assert.equal(admin.instagram, "@keep");
  assert.equal(admin.tiktok, "@keepok");
});

test("social handle migration keeps the clients view as security invoker", () => {
  const sql = readFileSync(new URL("./sql/client-booking-social-handles.sql", import.meta.url), "utf8");
  assert.match(sql, /security_invoker = true/);
  assert.match(sql, /ALTER TABLE private\.clients/);
  assert.match(sql, /ALTER TABLE public\.tasks/);
  assert.match(sql, /ALTER TABLE public\.bookings/);
  assert.equal(sql.includes("GRANT "), false);
  assert.equal(sql.includes("CREATE POLICY"), false);
  assert.match(sql, /instagram = new\.instagram/);
  assert.match(sql, /tiktok = new\.tiktok/);
});
