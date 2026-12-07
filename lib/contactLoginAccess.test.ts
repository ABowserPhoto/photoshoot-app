import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CLIENT_RATE_COLUMNS,
  canSeeAgencyBooking,
  canSeeAgencyPrices,
  planAgencyLoginMerge,
} from "./contactLoginAccess.ts";

const AGENCY = "agency-1";
const OTHER = "agency-2";
const PRIMARY_USER = "user-primary";
const AGENT_A = "user-agent-a";
const AGENT_B = "user-agent-b";
const OUTSIDER = "user-other";

const contacts = [
  { id: "contact-a", userId: AGENT_A, isPrimary: false },
  { id: "contact-b", userId: AGENT_B, isPrimary: false },
  { id: "contact-primary", userId: null, isPrimary: true },
];

const ownBooking = { clientId: AGENCY, contactId: "contact-a" };
const siblingBooking = { clientId: AGENCY, contactId: "contact-b" };
const otherBooking = { clientId: OTHER, contactId: "contact-a" };

test("an agent sees only bookings where they are the contact", () => {
  const viewer = {
    userId: AGENT_A,
    clientUserId: PRIMARY_USER,
    contacts,
    agencyId: AGENCY,
  };
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: ownBooking }), true);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: siblingBooking }), false);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: otherBooking }), false);
});

test("the primary agency login sees every booking for that agency", () => {
  const viewer = {
    userId: PRIMARY_USER,
    clientUserId: PRIMARY_USER,
    contacts,
    agencyId: AGENCY,
  };
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: ownBooking }), true);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: siblingBooking }), true);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: { clientId: AGENCY, contactId: null } }), true);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: otherBooking }), false);
});

test("a primary contact login sees the whole agency even without clients.user_id", () => {
  const viewer = {
    userId: AGENT_A,
    clientUserId: null,
    contacts: [{ id: "contact-a", userId: AGENT_A, isPrimary: true }],
    agencyId: AGENCY,
  };
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: siblingBooking }), true);
});

test("another agency sees nothing", () => {
  const viewer = {
    userId: OUTSIDER,
    clientUserId: PRIMARY_USER,
    contacts,
    agencyId: AGENCY,
  };
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: ownBooking }), false);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: siblingBooking }), false);
  assert.equal(canSeeAgencyBooking({ ...viewer, booking: otherBooking }), false);
  assert.equal(
    canSeeAgencyPrices({ userId: OUTSIDER, clientUserId: PRIMARY_USER, contacts }),
    false
  );
});

test("every agency login can see prices and the rate list has no tier name", () => {
  assert.equal(
    canSeeAgencyPrices({ userId: AGENT_A, clientUserId: PRIMARY_USER, contacts }),
    true
  );
  assert.equal(
    canSeeAgencyPrices({ userId: PRIMARY_USER, clientUserId: PRIMARY_USER, contacts }),
    true
  );
  assert.equal(CLIENT_RATE_COLUMNS.includes("tier" as (typeof CLIENT_RATE_COLUMNS)[number]), false);
});

test("merging two client logins keeps both as contact or agency logins", () => {
  const plan = planAgencyLoginMerge({
    sourceClientUserId: "source-login",
    targetClientUserId: "target-login",
    contacts: [
      { id: "source-primary", userId: null, isPrimary: true, fromSource: true },
      { id: "target-agent", userId: "agent-login", isPrimary: false, fromSource: false },
    ],
  });
  assert.equal(plan.unplacedUserId, null);
  assert.equal(plan.agencyUserId, "target-login");
  assert.equal(plan.contactUserIds["source-primary"], "source-login");
  assert.equal(plan.contactUserIds["target-agent"], "agent-login");
});
