import assert from "node:assert/strict";
import { test } from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import { createMemorySupabase } from "./mcpMemorySupabase.ts";
import { MOODBOARD_ELEMENT_DEFAULTS, MOODBOARD_PLACEMENT_ORIGIN } from "./moodboardElementDefaults.ts";
import { getSafePosition } from "./moodboardPlacement.ts";
import {
  moodboardCreateElement,
  moodboardGetBoard,
  moodboardListBoards,
  moodboardUpdateBoard,
  moodboardUpdateElement,
} from "./server/mcpMoodboard.ts";

const CREATED = "2026-05-01T00:00:00.000Z";

function board(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: "Campaign",
    studio_task_id: "task-1",
    photoshoot_id: "shoot-1",
    created_at: CREATED,
    ...overrides,
  };
}

test("board list and get return links, element order, and the linked note summary", async () => {
  const memory = createMemorySupabase({
    moodboards: [
      board("board-1"),
      board("board-2", {
        title: "Other",
        studio_task_id: null,
        photoshoot_id: null,
        created_at: "2026-06-01T00:00:00.000Z",
      }),
    ],
    moodboard_elements: [
      {
        id: "e-b",
        moodboard_id: "board-1",
        type: "note",
        x: 1,
        y: 2,
        width: 10,
        height: 10,
        z_index: 2,
        content: { text: "second" },
      },
      {
        id: "e-c",
        moodboard_id: "board-1",
        type: "shape",
        x: 5,
        y: 6,
        width: 10,
        height: 10,
        z_index: 1,
        content: { shapeType: "rectangle" },
      },
      {
        id: "e-a",
        moodboard_id: "board-1",
        type: "color",
        x: 3,
        y: 4,
        width: 10,
        height: 10,
        z_index: 1,
        content: { hex: "#ffffff" },
      },
    ],
    notes: [
      {
        id: "note-1",
        notebook_id: "nb-1",
        title: "Board note",
        content: "<p>Secret</p>",
        visibility: "user",
        moodboard_id: "board-1",
        creator_id: null,
        access_level: "all",
        assigned_user_ids: [],
        created_at: CREATED,
        updated_at: "2026-05-02T00:00:00.000Z",
      },
    ],
  });

  const listed = await moodboardListBoards(memory.supabase, { studioTaskId: "task-1", search: "camp" });
  if (!listed.ok) assert.fail(listed.error);
  assert.deepEqual(
    listed.data.moodboards.map((row) => row.id),
    ["board-1"]
  );
  assert.equal(listed.data.moodboards[0]?.photoshoot_id, "shoot-1");

  const loaded = await moodboardGetBoard(memory.supabase, { id: "board-1" });
  if (!loaded.ok) assert.fail(loaded.error);
  assert.deepEqual(
    loaded.data.elements.map((element) => element.id),
    ["e-a", "e-c", "e-b"]
  );
  assert.equal(loaded.data.note?.title, "Board note");
  assert.equal(loaded.data.note?.moodboardId, "board-1");
  assert.equal(loaded.data.note != null && "content" in loaded.data.note, false);

  const renamed = await moodboardUpdateBoard(memory.supabase, {
    id: "board-1",
    title: "Campaign 2",
    photoshootId: null,
  });
  if (!renamed.ok) assert.fail(renamed.error);
  assert.equal(renamed.data.moodboard.title, "Campaign 2");
  assert.equal(renamed.data.moodboard.photoshoot_id, null);
  assert.equal(renamed.data.moodboard.studio_task_id, "task-1");
});

test("omitted element coordinates use getSafePosition and explicit coordinates are kept", async () => {
  const size = MOODBOARD_ELEMENT_DEFAULTS.note;
  const open = getSafePosition({ width: size.w, height: size.h }, [], MOODBOARD_PLACEMENT_ORIGIN.x, MOODBOARD_PLACEMENT_ORIGIN.y);
  const blocked = { x: open.x, y: open.y, width: size.w, height: size.h };
  const expected = getSafePosition(
    { width: size.w, height: size.h },
    [blocked],
    MOODBOARD_PLACEMENT_ORIGIN.x,
    MOODBOARD_PLACEMENT_ORIGIN.y
  );
  assert.notDeepEqual(expected, open);

  const memory = createMemorySupabase({
    moodboards: [board("board-1", { studio_task_id: null, photoshoot_id: null })],
    moodboard_elements: [
      {
        id: "blocker",
        moodboard_id: "board-1",
        type: "note",
        ...blocked,
        z_index: 0,
        content: { text: "" },
      },
    ],
  });

  const placed = await moodboardCreateElement(memory.supabase, { moodboardId: "board-1", type: "note" });
  if (!placed.ok) assert.fail(placed.error);
  assert.equal(placed.data.element.x, expected.x);
  assert.equal(placed.data.element.y, expected.y);
  assert.equal(placed.data.element.width, size.w);
  assert.equal(placed.data.element.height, size.h);
  assert.equal(placed.data.element.content.bgHex, "#fef9c3");

  const pinned = await moodboardCreateElement(memory.supabase, {
    moodboardId: "board-1",
    type: "color",
    x: 20,
    y: 30,
  });
  if (!pinned.ok) assert.fail(pinned.error);
  assert.equal(pinned.data.element.x, 20);
  assert.equal(pinned.data.element.y, 30);

  const existing = memory.rows("moodboard_elements").map((row) => ({
    x: Number(row.x),
    y: Number(row.y),
    width: Number(row.width),
    height: Number(row.height),
  }));
  const linkSize = MOODBOARD_ELEMENT_DEFAULTS.link;
  const safe = getSafePosition(
    { width: linkSize.w, height: linkSize.h },
    existing,
    MOODBOARD_PLACEMENT_ORIGIN.x,
    MOODBOARD_PLACEMENT_ORIGIN.y
  );
  const partial = await moodboardCreateElement(memory.supabase, {
    moodboardId: "board-1",
    type: "link",
    y: 64,
  });
  if (!partial.ok) assert.fail(partial.error);
  assert.equal(partial.data.element.x, safe.x);
  assert.equal(partial.data.element.y, 64);
});

test("element content merges by default and replaces when asked", async () => {
  const memory = createMemorySupabase({
    moodboards: [board("board-1", { studio_task_id: null, photoshoot_id: null })],
    moodboard_elements: [
      {
        id: "el-1",
        moodboard_id: "board-1",
        type: "note",
        x: 10,
        y: 12,
        width: 240,
        height: 180,
        z_index: 0,
        content: { text: "keep", bgHex: "#111111" },
      },
    ],
  });

  const merged = await moodboardUpdateElement(memory.supabase, {
    id: "el-1",
    content: { text: "next" },
  });
  if (!merged.ok) assert.fail(merged.error);
  assert.deepEqual(merged.data.element.content, { text: "next", bgHex: "#111111" });

  const replaced = await moodboardUpdateElement(memory.supabase, {
    id: "el-1",
    content: { text: "only" },
    replaceContent: true,
  });
  if (!replaced.ok) assert.fail(replaced.error);
  assert.deepEqual(replaced.data.element.content, { text: "only" });
});

test("element writes surface postgres constraints and reject raw uploads", async () => {
  const supabase = {
    from(table: string) {
      if (table === "moodboards") {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle: async () => ({ data: { id: "board-1" }, error: null }),
        };
      }
      return {
        select() {
          return this;
        },
        insert() {
          return this;
        },
        eq() {
          return this;
        },
        single: async () => ({
          data: null,
          error: {
            code: "23514",
            message: 'new row for relation "moodboard_elements" violates check constraint "moodboard_elements_type_check"',
          },
        }),
      };
    },
  } as unknown as SupabaseClient;

  const constrained = await moodboardCreateElement(supabase, {
    moodboardId: "board-1",
    type: "shape",
    x: 10,
    y: 10,
  });
  assert.equal(constrained.ok, false);
  if (!constrained.ok) assert.match(constrained.error, /moodboard_elements_type_check/);

  const memory = createMemorySupabase({
    moodboards: [board("board-1", { studio_task_id: null, photoshoot_id: null })],
  });
  const raw = await moodboardCreateElement(memory.supabase, {
    moodboardId: "board-1",
    type: "image",
    x: 10,
    y: 10,
    content: { url: "data:image/png;base64,aaaa" },
  });
  assert.equal(raw.ok, false);
  if (!raw.ok) assert.match(raw.error, /URL/);
  assert.equal(memory.rows("moodboard_elements").length, 0);

  const linked = await moodboardCreateElement(memory.supabase, {
    moodboardId: "board-1",
    type: "file",
    x: 12,
    y: 14,
    content: { url: "https://cdn.example/spec.pdf", fileName: "spec.pdf" },
  });
  if (!linked.ok) assert.fail(linked.error);
  assert.equal(linked.data.element.content.url, "https://cdn.example/spec.pdf");
});
