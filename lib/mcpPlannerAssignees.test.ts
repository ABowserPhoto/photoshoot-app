import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clientAccountIdSet,
  filterPlannerStaffProfiles,
  isSelectablePlannerStaffProfile,
} from "./plannerAssignees.ts";
import { collectPlannerAssigneeIds } from "./server/plannerStaffDirectory.ts";

test("staff-only planner lists drop client roles and clients.user_id links", () => {
  const clientIds = clientAccountIdSet([{ user_id: "client-login" }, { user_id: "  " }]);
  const rows = [
    { id: "admin-1", role: "admin", is_archived: false },
    { id: "editor-1", role: "editor", is_archived: false },
    { id: "client-role", role: "client", is_archived: false },
    { id: "client-login", role: "editor", is_archived: false },
    { id: "archived-staff", role: "staff", is_archived: true },
  ];

  assert.deepEqual(
    filterPlannerStaffProfiles(rows, clientIds).map((row) => row.id),
    ["admin-1", "editor-1"]
  );
  assert.equal(isSelectablePlannerStaffProfile(rows[2]!, clientIds), false);
  assert.equal(isSelectablePlannerStaffProfile(rows[3]!, clientIds), false);
});

test("planner assignee id collection includes primary and collaborator ids", () => {
  assert.deepEqual(
    collectPlannerAssigneeIds({
      assignedTo: " staff-1 ",
      assignedUsers: [{ id: "staff-2", name: "Sam" }, { name: "missing-id" }],
    }),
    ["staff-1", "staff-2"]
  );
});
