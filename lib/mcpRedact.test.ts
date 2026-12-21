import assert from "node:assert/strict";
import { test } from "node:test";

import { isSecretFieldName, jsonContainsSecret, redactSecrets } from "./mcpRedact.ts";

test("OAuth token field names are treated as secrets", () => {
  assert.equal(isSecretFieldName("access_token"), true);
  assert.equal(isSecretFieldName("tiktok_access_token"), true);
  assert.equal(isSecretFieldName("tiktok_refresh_token"), true);
  assert.equal(isSecretFieldName("linkedin_access_token"), true);
  assert.equal(isSecretFieldName("linkedin_refresh_token"), true);
  assert.equal(isSecretFieldName("tiktok_username"), false);
  assert.equal(isSecretFieldName("tiktok_display_name"), false);
  assert.equal(isSecretFieldName("handle"), false);
});

test("redactSecrets strips nested OAuth tokens and keeps public handles", () => {
  const cleaned = redactSecrets({
    profiles: [
      {
        id: "p1",
        handle: "@studio",
        access_token: "ig-secret",
        tiktok_access_token: "tt-secret",
        tiktok_refresh_token: "tt-refresh",
        tiktok_username: "studio.tt",
        linkedin_access_token: "li-secret",
        linkedin_member_id: "member-1",
      },
    ],
    instagram_connected_accounts: [{ ig_username: "studio", access_token: "page-secret" }],
  });

  assert.equal(jsonContainsSecret(cleaned), false);
  assert.deepEqual(cleaned, {
    profiles: [
      {
        id: "p1",
        handle: "@studio",
        tiktok_username: "studio.tt",
        linkedin_member_id: "member-1",
      },
    ],
    instagram_connected_accounts: [{ ig_username: "studio" }],
  });
});
