import type { SupabaseClient } from "@supabase/supabase-js";

import { clampMcpLimit } from "@/lib/mcpLimits";
import { redactSecrets } from "@/lib/mcpRedact";
import { contentWriteConflicts } from "@/lib/notesPlace";
import {
  ensureStudioChatsNotebook,
  mapNote,
  mapNoteSummary,
  mapNotebook,
  NOTE_SELECT_COLUMNS,
  NOTEBOOK_ACCESS_LEVELS,
  NOTEBOOK_SELECT_COLUMNS,
  normalizeAccessLevel,
  normalizeUuidArray,
  parseNoteAccessBody,
  STUDIO_CHATS_NAME,
  visibilityFromAccessLevel,
  type NoteRow,
  type NotebookAccessLevel,
  type NotebookRow,
  type NoteSummary,
} from "@/lib/server/notesSupabase";

const MOODBOARD_LINK_ERROR = "This moodboard is already linked to another note.";
const SPECIFIC_ACCESS_ERROR = "Select at least one user for Specific Users access.";

type DbError = { message: string; code?: string; details?: string | null };

function isReservedNotebookName(name: string): boolean {
  return name.trim().toLowerCase() === STUDIO_CHATS_NAME.toLowerCase();
}

function noteWriteError(error: DbError, linkingMoodboard: boolean): string {
  const blob = `${error.message} ${error.details ?? ""}`;
  if (linkingMoodboard && (error.code === "23505" || /notes_moodboard_id_unique/i.test(blob))) {
    return MOODBOARD_LINK_ERROR;
  }
  return error.message;
}

async function touchNotebooks(
  supabase: SupabaseClient,
  ids: Array<string | null | undefined>,
  updatedAt: string
): Promise<string | null> {
  const unique = [...new Set(ids.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
  if (unique.length === 0) return null;
  const { error } = await supabase.from("notebooks").update({ updated_at: updatedAt }).in("id", unique);
  return error ? error.message : null;
}

async function requireNotebook(supabase: SupabaseClient, notebookId: string) {
  const { data, error } = await supabase
    .from("notebooks")
    .select(NOTEBOOK_SELECT_COLUMNS)
    .eq("id", notebookId)
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Notebook not found." };
  return { ok: true as const, notebook: data as NotebookRow };
}

async function requireMoodboard(supabase: SupabaseClient, moodboardId: string) {
  const { data, error } = await supabase.from("moodboards").select("id").eq("id", moodboardId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Moodboard not found." };
  return { ok: true as const };
}

async function assertMoodboardLinkAvailable(
  supabase: SupabaseClient,
  moodboardId: string,
  exceptNoteId?: string
) {
  const { data, error } = await supabase.from("notes").select("id").eq("moodboard_id", moodboardId).limit(5);
  if (error) return { ok: false as const, error: error.message };
  const taken = ((data ?? []) as Array<{ id?: string }>).some((row) => row.id !== exceptNoteId);
  if (taken) return { ok: false as const, error: MOODBOARD_LINK_ERROR };
  return { ok: true as const };
}

function notebookAccessUpdate(
  row: NotebookRow,
  input: { accessLevel?: string; assignedUserIds?: string[] }
): { ok: true; updates: Record<string, unknown> } | { ok: false; error: string } {
  const updates: Record<string, unknown> = {};
  if (input.accessLevel === undefined && input.assignedUserIds === undefined) {
    return { ok: true, updates };
  }

  if (
    input.accessLevel !== undefined &&
    !NOTEBOOK_ACCESS_LEVELS.includes(input.accessLevel as NotebookAccessLevel)
  ) {
    return { ok: false, error: "Invalid accessLevel." };
  }

  const nextLevel =
    input.accessLevel !== undefined
      ? (input.accessLevel as NotebookAccessLevel)
      : normalizeAccessLevel(row.access_level);

  if (input.accessLevel !== undefined) {
    updates.access_level = nextLevel;
    if (nextLevel !== "specific") updates.assigned_user_ids = [];
  }

  if (nextLevel === "specific" && (input.assignedUserIds !== undefined || input.accessLevel === "specific")) {
    const assigned = normalizeUuidArray(
      input.assignedUserIds !== undefined ? input.assignedUserIds : row.assigned_user_ids
    );
    if (assigned.length === 0) return { ok: false, error: SPECIFIC_ACCESS_ERROR };
    updates.assigned_user_ids = assigned;
  }

  return { ok: true, updates };
}

export async function notesListNotebooks(
  supabase: SupabaseClient,
  input: { includeNotes?: boolean; limit?: number }
) {
  const ensured = await ensureStudioChatsNotebook(supabase);
  if ("error" in ensured) return { ok: false as const, error: ensured.error };

  const limit = clampMcpLimit(input.limit);
  const { data, error } = await supabase
    .from("notebooks")
    .select(NOTEBOOK_SELECT_COLUMNS)
    .order("is_system", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) return { ok: false as const, error: error.message };

  const rows = [...((data ?? []) as NotebookRow[])].sort((left, right) => {
    const leftSystem = left.is_system === true ? 0 : 1;
    const rightSystem = right.is_system === true ? 0 : 1;
    if (leftSystem !== rightSystem) return leftSystem - rightSystem;
    return Date.parse(right.updated_at) - Date.parse(left.updated_at);
  });

  const includeNotes = input.includeNotes === true;
  const notesByNotebook = new Map<string, NoteSummary[]>();
  if (includeNotes && rows.length > 0) {
    const { data: noteRows, error: notesError } = await supabase
      .from("notes")
      .select(NOTE_SELECT_COLUMNS)
      .in(
        "notebook_id",
        rows.map((row) => row.id)
      )
      .order("updated_at", { ascending: false });
    if (notesError) return { ok: false as const, error: notesError.message };
    for (const note of (noteRows ?? []) as NoteRow[]) {
      const list = notesByNotebook.get(note.notebook_id) ?? [];
      list.push(mapNoteSummary(note));
      notesByNotebook.set(note.notebook_id, list);
    }
  }

  const notebooks = rows.map((row) => {
    const notebook = mapNotebook(row, { userId: null, isAdmin: true, creatorIsAdmin: false });
    if (!includeNotes) return notebook;
    return { ...notebook, notes: notesByNotebook.get(row.id) ?? [] };
  });

  return { ok: true as const, data: redactSecrets({ notebooks }) };
}

export async function notesCreateNotebook(
  supabase: SupabaseClient,
  input: { name: string; accessLevel?: string; assignedUserIds?: string[] }
) {
  const name = input.name.trim();
  if (!name) return { ok: false as const, error: "name is required." };
  if (isReservedNotebookName(name)) {
    return { ok: false as const, error: "Studio Chats is a reserved system notebook." };
  }
  if (
    input.accessLevel !== undefined &&
    !NOTEBOOK_ACCESS_LEVELS.includes(input.accessLevel as NotebookAccessLevel)
  ) {
    return { ok: false as const, error: "Invalid accessLevel." };
  }

  const accessLevel = (input.accessLevel ?? "all") as NotebookAccessLevel;
  const assignedUserIds = accessLevel === "specific" ? normalizeUuidArray(input.assignedUserIds) : [];
  if (accessLevel === "specific" && assignedUserIds.length === 0) {
    return { ok: false as const, error: SPECIFIC_ACCESS_ERROR };
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("notebooks")
    .insert({
      name,
      creator_id: null,
      access_level: accessLevel,
      assigned_user_ids: assignedUserIds,
      is_system: false,
      created_at: now,
      updated_at: now,
    })
    .select(NOTEBOOK_SELECT_COLUMNS)
    .single();
  if (error || !data) return { ok: false as const, error: error?.message ?? "Insert failed." };

  return {
    ok: true as const,
    data: redactSecrets({
      notebook: mapNotebook(data as NotebookRow, { userId: null, isAdmin: true, creatorIsAdmin: false }),
    }),
  };
}

export async function notesUpdateNotebook(
  supabase: SupabaseClient,
  input: { id: string; name?: string; accessLevel?: string; assignedUserIds?: string[] }
) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "id is required." };

  const existing = await requireNotebook(supabase, id);
  if (!existing.ok) return existing;
  if (existing.notebook.is_system === true) {
    return { ok: false as const, error: "Studio Chats cannot be renamed or modified." };
  }

  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { ok: false as const, error: "name cannot be empty." };
    if (isReservedNotebookName(name)) {
      return { ok: false as const, error: "Studio Chats is a reserved system notebook name." };
    }
    updates.name = name;
  }

  const access = notebookAccessUpdate(existing.notebook, input);
  if (!access.ok) return access;
  Object.assign(updates, access.updates);

  if (Object.keys(updates).length === 1) {
    return { ok: false as const, error: "No fields to update." };
  }

  const { data, error } = await supabase
    .from("notebooks")
    .update(updates)
    .eq("id", id)
    .select(NOTEBOOK_SELECT_COLUMNS)
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Notebook not found." };

  return {
    ok: true as const,
    data: redactSecrets({
      notebook: mapNotebook(data as NotebookRow, { userId: null, isAdmin: true, creatorIsAdmin: false }),
    }),
  };
}

export async function notesListNotes(
  supabase: SupabaseClient,
  input: {
    notebookId?: string;
    moodboardId?: string;
    accessLevel?: string;
    search?: string;
    includeContent?: boolean;
    limit?: number;
  }
) {
  const limit = clampMcpLimit(input.limit);
  let query = supabase.from("notes").select(NOTE_SELECT_COLUMNS).order("updated_at", { ascending: false }).limit(limit);
  if (input.notebookId?.trim()) query = query.eq("notebook_id", input.notebookId.trim());
  if (input.moodboardId?.trim()) query = query.eq("moodboard_id", input.moodboardId.trim());
  if (input.accessLevel?.trim()) query = query.eq("access_level", input.accessLevel.trim());

  const { data, error } = await query;
  if (error) return { ok: false as const, error: error.message };

  const search = input.search?.trim().toLowerCase() ?? "";
  const includeContent = input.includeContent === true;
  const notes = ((data ?? []) as NoteRow[])
    .filter((row) => {
      if (!search) return true;
      return `${row.title ?? ""}\n${row.content ?? ""}`.toLowerCase().includes(search);
    })
    .map((row) => {
      const summary = mapNoteSummary(row);
      if (!includeContent) return summary;
      return { ...summary, content: row.content ?? "" };
    });

  return { ok: true as const, data: redactSecrets({ notes }) };
}

export async function notesGetNote(supabase: SupabaseClient, input: { id: string }) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "id is required." };

  const { data, error } = await supabase.from("notes").select(NOTE_SELECT_COLUMNS).eq("id", id).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Note not found." };

  return { ok: true as const, data: redactSecrets({ note: mapNote(data as NoteRow) }) };
}

export async function notesCreateNote(
  supabase: SupabaseClient,
  input: {
    notebookId: string;
    title: string;
    content?: string;
    accessLevel?: string;
    assignedUserIds?: string[];
    moodboardId?: string | null;
  }
) {
  const notebookId = input.notebookId.trim();
  if (!notebookId) return { ok: false as const, error: "notebookId is required." };

  const notebook = await requireNotebook(supabase, notebookId);
  if (!notebook.ok) return notebook;

  const access = parseNoteAccessBody(
    { accessLevel: input.accessLevel, assignedUserIds: input.assignedUserIds },
    true
  );
  if (!access.ok) return { ok: false as const, error: access.error };

  let moodboardId: string | null = null;
  if (input.moodboardId !== undefined && input.moodboardId !== null) {
    moodboardId = input.moodboardId.trim();
    if (!moodboardId) return { ok: false as const, error: "moodboardId must be a string or null." };
    const board = await requireMoodboard(supabase, moodboardId);
    if (!board.ok) return board;
    const link = await assertMoodboardLinkAvailable(supabase, moodboardId);
    if (!link.ok) return link;
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("notes")
    .insert({
      notebook_id: notebookId,
      title: input.title.trim() || "Untitled",
      content: input.content ?? "",
      creator_id: null,
      access_level: access.accessLevel,
      assigned_user_ids: access.assignedUserIds,
      visibility: visibilityFromAccessLevel(access.accessLevel),
      moodboard_id: moodboardId,
      created_at: now,
      updated_at: now,
    })
    .select(NOTE_SELECT_COLUMNS)
    .single();
  if (error || !data) {
    return { ok: false as const, error: error ? noteWriteError(error, moodboardId !== null) : "Insert failed." };
  }

  const bumpError = await touchNotebooks(supabase, [notebookId], now);
  if (bumpError) return { ok: false as const, error: bumpError };

  return { ok: true as const, data: redactSecrets({ note: mapNote(data as NoteRow) }) };
}

export async function notesUpdateNote(
  supabase: SupabaseClient,
  input: {
    id: string;
    title?: string;
    content?: string;
    notebookId?: string;
    accessLevel?: string;
    assignedUserIds?: string[];
    moodboardId?: string | null;
    expectedUpdatedAt?: string;
  }
) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "id is required." };

  const hasChange =
    input.title !== undefined ||
    input.content !== undefined ||
    input.notebookId !== undefined ||
    input.accessLevel !== undefined ||
    input.assignedUserIds !== undefined ||
    input.moodboardId !== undefined;
  if (!hasChange) return { ok: false as const, error: "No fields to update." };

  const { data: existing, error: existingError } = await supabase
    .from("notes")
    .select(NOTE_SELECT_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (existingError) return { ok: false as const, error: existingError.message };
  if (!existing) return { ok: false as const, error: "Note not found." };

  const existingRow = existing as NoteRow;
  const titleInput = input.title;
  const contentInput = input.content;
  const writesTitle = typeof titleInput === "string";
  const writesBody = typeof contentInput === "string";
  const nextTitle = writesTitle ? titleInput.trim() || "Untitled" : existingRow.title;
  const nextContent = writesBody ? contentInput : existingRow.content;
  if (
    contentWriteConflicts({
      expectedUpdatedAt: typeof input.expectedUpdatedAt === "string" ? input.expectedUpdatedAt : null,
      serverUpdatedAt: existingRow.updated_at,
      serverTitle: existingRow.title,
      serverContent: existingRow.content,
      nextTitle,
      nextContent,
      writesContent: writesTitle || writesBody,
    })
  ) {
    return { ok: false as const, error: "Note was updated somewhere else." };
  }

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { updated_at: now };
  if (writesTitle) patch.title = nextTitle;
  if (writesBody) patch.content = nextContent;

  if (input.notebookId !== undefined) {
    const notebookId = input.notebookId.trim();
    if (!notebookId) return { ok: false as const, error: "notebookId cannot be empty." };
    if (notebookId !== existingRow.notebook_id) {
      const destination = await requireNotebook(supabase, notebookId);
      if (!destination.ok) return destination;
      patch.notebook_id = notebookId;
    }
  }

  if (input.accessLevel !== undefined || input.assignedUserIds !== undefined) {
    const access = parseNoteAccessBody(
      {
        accessLevel: input.accessLevel !== undefined ? input.accessLevel : existingRow.access_level,
        assignedUserIds:
          input.assignedUserIds !== undefined ? input.assignedUserIds : existingRow.assigned_user_ids,
      },
      true
    );
    if (!access.ok) return { ok: false as const, error: access.error };
    patch.access_level = access.accessLevel;
    patch.assigned_user_ids = access.assignedUserIds;
    patch.visibility = visibilityFromAccessLevel(access.accessLevel);
  }

  let linkingMoodboard = false;
  if (input.moodboardId !== undefined) {
    if (input.moodboardId === null || input.moodboardId.trim() === "") {
      patch.moodboard_id = null;
    } else {
      const moodboardId = input.moodboardId.trim();
      const board = await requireMoodboard(supabase, moodboardId);
      if (!board.ok) return board;
      if (moodboardId !== existingRow.moodboard_id) {
        const link = await assertMoodboardLinkAvailable(supabase, moodboardId, existingRow.id);
        if (!link.ok) return link;
      }
      patch.moodboard_id = moodboardId;
      linkingMoodboard = true;
    }
  }

  const { data, error } = await supabase
    .from("notes")
    .update(patch)
    .eq("id", id)
    .select(NOTE_SELECT_COLUMNS)
    .maybeSingle();
  if (error) return { ok: false as const, error: noteWriteError(error, linkingMoodboard) };
  if (!data) return { ok: false as const, error: "Note not found." };

  const note = data as NoteRow;
  const bumpError = await touchNotebooks(supabase, [existingRow.notebook_id, note.notebook_id], note.updated_at);
  if (bumpError) return { ok: false as const, error: bumpError };

  return { ok: true as const, data: redactSecrets({ note: mapNote(note) }) };
}
