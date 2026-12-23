import assert from "node:assert/strict";
import { test } from "node:test";

import { createMemorySupabase, type MemoryRow } from "./mcpMemorySupabase.ts";
import {
  notesCreateNote,
  notesCreateNotebook,
  notesListNotebooks,
  notesListNotes,
  notesUpdateNote,
  notesUpdateNotebook,
} from "./server/mcpNotes.ts";

const OLD = "2020-01-01T00:00:00.000Z";

function notebook(id: string, overrides: MemoryRow = {}): MemoryRow {
  return {
    id,
    name: "Ideas",
    created_at: OLD,
    updated_at: OLD,
    creator_id: null,
    access_level: "all",
    assigned_user_ids: [],
    is_system: false,
    ...overrides,
  };
}

function note(overrides: MemoryRow = {}): MemoryRow {
  return {
    id: "note-1",
    notebook_id: "nb-1",
    title: "Hello",
    content: "<p>Hello</p>",
    visibility: "user",
    moodboard_id: null,
    creator_id: null,
    access_level: "all",
    assigned_user_ids: [],
    created_at: OLD,
    updated_at: "2026-11-20T13:00:00.000Z",
    ...overrides,
  };
}

test("Studio Chats is ensured, pinned first, and cannot be created or renamed", async () => {
  const memory = createMemorySupabase({
    notebooks: [notebook("nb-ideas", { name: "Ideas", updated_at: "2099-01-01T00:00:00.000Z" })],
    notes: [note({ id: "note-ideas", notebook_id: "nb-ideas", title: "Pinned summary", content: "<p>Body</p>" })],
  });

  const listed = await notesListNotebooks(memory.supabase, {});
  if (!listed.ok) assert.fail(listed.error);
  assert.equal(listed.data.notebooks[0]?.name, "Studio Chats");
  assert.equal(listed.data.notebooks[0]?.isSystem, true);
  assert.equal(listed.data.notebooks[0]?.canEdit, false);
  assert.equal(listed.data.notebooks[1]?.name, "Ideas");
  assert.equal("notes" in listed.data.notebooks[0], false);

  const withNotes = await notesListNotebooks(memory.supabase, { includeNotes: true });
  if (!withNotes.ok) assert.fail(withNotes.error);
  const ideas = withNotes.data.notebooks.find((row) => row.name === "Ideas");
  assert.ok(ideas && "notes" in ideas);
  if (!ideas || !("notes" in ideas)) assert.fail("missing note summaries");
  assert.equal(ideas.notes[0]?.title, "Pinned summary");
  assert.equal("content" in ideas.notes[0], false);

  const reserved = await notesCreateNotebook(memory.supabase, { name: "  STUDIO CHATS  " });
  assert.equal(reserved.ok, false);
  if (!reserved.ok) assert.equal(reserved.error, "Studio Chats is a reserved system notebook.");

  const systemId = listed.data.notebooks[0]?.id;
  assert.ok(systemId);
  const modified = await notesUpdateNotebook(memory.supabase, { id: systemId, name: "Renamed" });
  assert.equal(modified.ok, false);
  if (!modified.ok) assert.equal(modified.error, "Studio Chats cannot be renamed or modified.");
  assert.equal(memory.rows("notebooks").find((row) => row.id === systemId)?.name, "Studio Chats");

  const renamed = await notesUpdateNotebook(memory.supabase, { id: "nb-ideas", name: "studio chats" });
  assert.equal(renamed.ok, false);
  if (!renamed.ok) assert.equal(renamed.error, "Studio Chats is a reserved system notebook name.");
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-ideas")?.name, "Ideas");
});

test("specific note and notebook access requires users and other levels clear them", async () => {
  const memory = createMemorySupabase({ notebooks: [notebook("nb-1")] });

  const missingNotebookUsers = await notesCreateNotebook(memory.supabase, {
    name: "Private",
    accessLevel: "specific",
  });
  assert.equal(missingNotebookUsers.ok, false);
  if (!missingNotebookUsers.ok) assert.match(missingNotebookUsers.error, /Specific Users/);

  const createdNotebook = await notesCreateNotebook(memory.supabase, {
    name: "Private",
    accessLevel: "specific",
    assignedUserIds: ["user-1"],
  });
  if (!createdNotebook.ok) assert.fail(createdNotebook.error);
  assert.equal(createdNotebook.data.notebook.accessLevel, "specific");
  assert.deepEqual(createdNotebook.data.notebook.assignedUserIds, ["user-1"]);

  const clearedNotebook = await notesCreateNotebook(memory.supabase, {
    name: "Everyone",
    accessLevel: "all",
    assignedUserIds: ["user-1"],
  });
  if (!clearedNotebook.ok) assert.fail(clearedNotebook.error);
  assert.deepEqual(clearedNotebook.data.notebook.assignedUserIds, []);

  const missingNoteUsers = await notesCreateNote(memory.supabase, {
    notebookId: "nb-1",
    title: "Hidden",
    accessLevel: "specific",
  });
  assert.equal(missingNoteUsers.ok, false);
  if (!missingNoteUsers.ok) assert.match(missingNoteUsers.error, /Specific Users/);

  const specific = await notesCreateNote(memory.supabase, {
    notebookId: "nb-1",
    title: "Hidden",
    content: "<p>Hi</p>",
    accessLevel: "specific",
    assignedUserIds: ["user-1", " "],
  });
  if (!specific.ok) assert.fail(specific.error);
  assert.equal(specific.data.note.accessLevel, "specific");
  assert.deepEqual(specific.data.note.assignedUserIds, ["user-1"]);
  assert.equal(specific.data.note.visibility, "user");
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-1")?.updated_at, specific.data.note.updatedAt);

  const listed = await notesListNotes(memory.supabase, { notebookId: "nb-1", search: "hi" });
  if (!listed.ok) assert.fail(listed.error);
  assert.equal(listed.data.notes.length, 1);
  assert.equal("content" in listed.data.notes[0], false);
  const withContent = await notesListNotes(memory.supabase, { notebookId: "nb-1", includeContent: true });
  if (!withContent.ok) assert.fail(withContent.error);
  assert.equal(withContent.data.notes[0]?.content, "<p>Hi</p>");

  const cleared = await notesCreateNote(memory.supabase, {
    notebookId: "nb-1",
    title: "Open",
    accessLevel: "all",
    assignedUserIds: ["user-1"],
  });
  if (!cleared.ok) assert.fail(cleared.error);
  assert.deepEqual(cleared.data.note.assignedUserIds, []);
  assert.equal(cleared.data.note.visibility, "user");

  const adminOnly = await notesCreateNote(memory.supabase, {
    notebookId: "nb-1",
    title: "Admins",
    accessLevel: "admin_only",
    assignedUserIds: ["user-1"],
  });
  if (!adminOnly.ok) assert.fail(adminOnly.error);
  assert.equal(adminOnly.data.note.accessLevel, "admin_only");
  assert.equal(adminOnly.data.note.visibility, "admin_only");
  assert.deepEqual(adminOnly.data.note.assignedUserIds, []);
});

test("expectedUpdatedAt blocks stale content writes and successful writes bump notebooks", async () => {
  const memory = createMemorySupabase({
    notebooks: [notebook("nb-1"), notebook("nb-2", { name: "Archive" })],
    notes: [note()],
  });

  const conflict = await notesUpdateNote(memory.supabase, {
    id: "note-1",
    title: "Local",
    content: "<p>Local</p>",
    expectedUpdatedAt: "2026-11-20T12:00:00.000Z",
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.error, "Note was updated somewhere else.");
  assert.equal(memory.rows("notes")[0]?.title, "Hello");
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-1")?.updated_at, OLD);

  const saved = await notesUpdateNote(memory.supabase, {
    id: "note-1",
    title: "Edited",
    expectedUpdatedAt: "2026-11-20T13:00:00.000Z",
  });
  if (!saved.ok) assert.fail(saved.error);
  assert.equal(saved.data.note.title, "Edited");
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-1")?.updated_at, saved.data.note.updatedAt);
  assert.notEqual(saved.data.note.updatedAt, OLD);

  const moved = await notesUpdateNote(memory.supabase, { id: "note-1", notebookId: "nb-2" });
  if (!moved.ok) assert.fail(moved.error);
  assert.equal(moved.data.note.notebookId, "nb-2");
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-1")?.updated_at, moved.data.note.updatedAt);
  assert.equal(memory.rows("notebooks").find((row) => row.id === "nb-2")?.updated_at, moved.data.note.updatedAt);
});

test("a moodboard can belong to only one note", async () => {
  const memory = createMemorySupabase({
    notebooks: [notebook("nb-1")],
    moodboards: [{ id: "mb-1", title: "Board", created_at: OLD }],
    notes: [note({ moodboard_id: "mb-1" })],
  });

  const taken = await notesCreateNote(memory.supabase, {
    notebookId: "nb-1",
    title: "Second",
    moodboardId: "mb-1",
  });
  assert.equal(taken.ok, false);
  if (!taken.ok) assert.equal(taken.error, "This moodboard is already linked to another note.");
  assert.equal(memory.rows("notes").length, 1);
  assert.equal(memory.rows("notebooks")[0]?.updated_at, OLD);

  const race = createMemorySupabase({
    notebooks: [notebook("nb-1")],
    moodboards: [{ id: "mb-1", title: "Board", created_at: OLD }],
  });
  race.failNextInsert("notes", {
    code: "23505",
    message: 'duplicate key value violates unique constraint "notes_moodboard_id_unique"',
  });
  const raced = await notesCreateNote(race.supabase, {
    notebookId: "nb-1",
    title: "Race",
    moodboardId: "mb-1",
  });
  assert.equal(raced.ok, false);
  if (!raced.ok) assert.equal(raced.error, "This moodboard is already linked to another note.");
  assert.equal(race.rows("notes").length, 0);
  assert.equal(race.rows("notebooks")[0]?.updated_at, OLD);
});
