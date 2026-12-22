import type { SupabaseClient } from "@supabase/supabase-js";

import { clampMcpLimit } from "@/lib/mcpLimits";
import { redactSecrets } from "@/lib/mcpRedact";
import {
  freshMoodboardElementContent,
  MOODBOARD_ELEMENT_DEFAULTS,
  MOODBOARD_PLACEMENT_ORIGIN,
  normalizeMoodboardElement,
  type MoodboardElementType,
} from "@/lib/moodboardElementDefaults";
import { getSafePosition } from "@/lib/moodboardPlacement";
import { mapNoteSummary, NOTE_SELECT_COLUMNS, type NoteRow } from "@/lib/server/notesSupabase";

const URL_ELEMENT_TYPES = new Set<MoodboardElementType>(["image", "video", "file"]);
const RAW_UPLOAD_ERROR = "Image, video, and file elements take a URL. Raw base64 uploads are not supported.";

type BoardRow = {
  id: string;
  title: string;
  studio_task_id: string | null;
  photoshoot_id: string | null;
  created_at: string | null;
};

function nullableId(value: unknown): string | null {
  if (typeof value !== "string") return value == null ? null : String(value).trim() || null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function mapBoard(row: Record<string, unknown>): BoardRow {
  return {
    id: String(row.id),
    title: String(row.title ?? "Untitled Moodboard"),
    studio_task_id: nullableId(row.studio_task_id),
    photoshoot_id: nullableId(row.photoshoot_id),
    created_at: row.created_at ? String(row.created_at) : null,
  };
}

function num(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function sanitizeContent(
  content: Record<string, unknown>
): { ok: true; content: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const cloned = JSON.parse(JSON.stringify(content)) as unknown;
    if (!cloned || typeof cloned !== "object" || Array.isArray(cloned)) {
      return { ok: false, error: "Invalid content payload (must be a JSON object)." };
    }
    return { ok: true, content: cloned as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Invalid content payload (must be JSON-serializable)." };
  }
}

function contentHasRawUpload(value: unknown): boolean {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^data:/i.test(trimmed) || /;base64,/i.test(trimmed);
  }
  if (Array.isArray(value)) return value.some((entry) => contentHasRawUpload(entry));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) => contentHasRawUpload(entry));
  }
  return false;
}

function mediaUrlError(type: string, content: Record<string, unknown>): string | null {
  if (!URL_ELEMENT_TYPES.has(type as MoodboardElementType)) return null;
  if (contentHasRawUpload(content)) return RAW_UPLOAD_ERROR;
  return null;
}

async function requireBoard(supabase: SupabaseClient, moodboardId: string) {
  const { data, error } = await supabase.from("moodboards").select("id").eq("id", moodboardId).maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Moodboard not found." };
  return { ok: true as const };
}

async function resolvePosition(
  supabase: SupabaseClient,
  moodboardId: string,
  width: number,
  height: number,
  x: number | undefined,
  y: number | undefined
) {
  if (x !== undefined && y !== undefined) return { ok: true as const, x, y };

  const { data, error } = await supabase
    .from("moodboard_elements")
    .select("x, y, width, height")
    .eq("moodboard_id", moodboardId);
  if (error) return { ok: false as const, error: error.message };

  const existing = ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    x: num(row.x),
    y: num(row.y),
    width: num(row.width, 200),
    height: num(row.height, 160),
  }));
  const safe = getSafePosition(
    { width, height },
    existing,
    MOODBOARD_PLACEMENT_ORIGIN.x,
    MOODBOARD_PLACEMENT_ORIGIN.y
  );
  return { ok: true as const, x: x ?? safe.x, y: y ?? safe.y };
}

export async function moodboardListBoards(
  supabase: SupabaseClient,
  input: { studioTaskId?: string; photoshootId?: string; search?: string; limit?: number }
) {
  const limit = clampMcpLimit(input.limit);
  let query = supabase
    .from("moodboards")
    .select("id, title, studio_task_id, photoshoot_id, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (input.studioTaskId?.trim()) query = query.eq("studio_task_id", input.studioTaskId.trim());
  if (input.photoshootId?.trim()) query = query.eq("photoshoot_id", input.photoshootId.trim());

  const { data, error } = await query;
  if (error) return { ok: false as const, error: error.message };

  const search = input.search?.trim().toLowerCase() ?? "";
  const moodboards = ((data ?? []) as Array<Record<string, unknown>>)
    .filter((row) => {
      if (!search) return true;
      return String(row.title ?? "").toLowerCase().includes(search);
    })
    .map((row) => mapBoard(row));

  return { ok: true as const, data: redactSecrets({ moodboards }) };
}

export async function moodboardGetBoard(supabase: SupabaseClient, input: { id: string }) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "id is required." };

  const { data, error } = await supabase
    .from("moodboards")
    .select("id, title, studio_task_id, photoshoot_id, created_at")
    .eq("id", id)
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Moodboard not found." };

  const elementsResult = await supabase
    .from("moodboard_elements")
    .select("*")
    .eq("moodboard_id", id)
    .order("z_index", { ascending: true })
    .order("id", { ascending: true });
  if (elementsResult.error) return { ok: false as const, error: elementsResult.error.message };

  const elements = ((elementsResult.data ?? []) as Array<Record<string, unknown>>)
    .map((row) => normalizeMoodboardElement(row))
    .sort((left, right) => left.z_index - right.z_index || left.id.localeCompare(right.id));

  const noteResult = await supabase
    .from("notes")
    .select(NOTE_SELECT_COLUMNS)
    .eq("moodboard_id", id)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (noteResult.error) return { ok: false as const, error: noteResult.error.message };

  return {
    ok: true as const,
    data: redactSecrets({
      moodboard: mapBoard(data as Record<string, unknown>),
      elements,
      note: noteResult.data ? mapNoteSummary(noteResult.data as NoteRow) : null,
    }),
  };
}

export async function moodboardCreateBoard(
  supabase: SupabaseClient,
  input: { title?: string; studioTaskId?: string | null; photoshootId?: string | null }
) {
  const now = new Date().toISOString();
  const row: Record<string, unknown> = {
    title: input.title?.trim() || "Untitled Moodboard",
    created_at: now,
  };
  if (input.studioTaskId !== undefined) row.studio_task_id = nullableId(input.studioTaskId);
  if (input.photoshootId !== undefined) row.photoshoot_id = nullableId(input.photoshootId);

  const { data, error } = await supabase
    .from("moodboards")
    .insert(row)
    .select("id, title, studio_task_id, photoshoot_id, created_at")
    .single();
  if (error || !data) return { ok: false as const, error: error?.message ?? "Could not create moodboard." };

  return { ok: true as const, data: redactSecrets({ moodboard: mapBoard(data as Record<string, unknown>) }) };
}

export async function moodboardUpdateBoard(
  supabase: SupabaseClient,
  input: { id: string; title?: string; studioTaskId?: string | null; photoshootId?: string | null }
) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "id is required." };

  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch.title = input.title.trim() || "Untitled Moodboard";
  if (input.studioTaskId !== undefined) patch.studio_task_id = nullableId(input.studioTaskId);
  if (input.photoshootId !== undefined) patch.photoshoot_id = nullableId(input.photoshootId);
  if (Object.keys(patch).length === 0) return { ok: false as const, error: "No fields to update." };

  const { data, error } = await supabase
    .from("moodboards")
    .update(patch)
    .eq("id", id)
    .select("id, title, studio_task_id, photoshoot_id, created_at")
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Moodboard not found." };

  return { ok: true as const, data: redactSecrets({ moodboard: mapBoard(data as Record<string, unknown>) }) };
}

export async function moodboardCreateElement(
  supabase: SupabaseClient,
  input: {
    moodboardId: string;
    type: MoodboardElementType;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    zIndex?: number;
    content?: Record<string, unknown>;
  }
) {
  const moodboardId = input.moodboardId.trim();
  if (!moodboardId) return { ok: false as const, error: "Missing moodboard id." };

  const board = await requireBoard(supabase, moodboardId);
  if (!board.ok) return board;

  const defaults = MOODBOARD_ELEMENT_DEFAULTS[input.type];
  let extra: Record<string, unknown> = {};
  if (input.content !== undefined) {
    const sanitized = sanitizeContent(input.content);
    if (!sanitized.ok) return sanitized;
    extra = sanitized.content;
  }
  const content = { ...freshMoodboardElementContent(input.type), ...extra };
  const mediaError = mediaUrlError(input.type, content);
  if (mediaError) return { ok: false as const, error: mediaError };

  const width = input.width ?? defaults.w;
  const height = input.height ?? defaults.h;
  const placed = await resolvePosition(supabase, moodboardId, width, height, input.x, input.y);
  if (!placed.ok) return placed;

  const zIndex = input.zIndex === undefined ? 0 : Math.round(input.zIndex);
  if (!Number.isFinite(zIndex)) return { ok: false as const, error: "Invalid z_index." };

  const { data, error } = await supabase
    .from("moodboard_elements")
    .insert({
      moodboard_id: moodboardId,
      type: input.type,
      x: placed.x,
      y: placed.y,
      width,
      height,
      z_index: zIndex,
      content,
    })
    .select("*")
    .single();
  if (error || !data) return { ok: false as const, error: error?.message ?? "Could not create element." };

  return {
    ok: true as const,
    data: redactSecrets({ element: normalizeMoodboardElement(data as Record<string, unknown>) }),
  };
}

export async function moodboardUpdateElement(
  supabase: SupabaseClient,
  input: {
    id: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    zIndex?: number;
    content?: Record<string, unknown>;
    replaceContent?: boolean;
  }
) {
  const id = input.id.trim();
  if (!id) return { ok: false as const, error: "Missing element id." };

  const hasGeometry =
    input.x !== undefined ||
    input.y !== undefined ||
    input.width !== undefined ||
    input.height !== undefined ||
    input.zIndex !== undefined;
  if (!hasGeometry && input.content === undefined) {
    return { ok: false as const, error: "No fields to update." };
  }

  const existingResult = await supabase.from("moodboard_elements").select("*").eq("id", id).maybeSingle();
  if (existingResult.error) return { ok: false as const, error: existingResult.error.message };
  if (!existingResult.data) return { ok: false as const, error: "Element not found." };
  const existing = normalizeMoodboardElement(existingResult.data as Record<string, unknown>);

  const patch: Record<string, unknown> = {};
  if (input.x !== undefined || input.y !== undefined || input.width !== undefined || input.height !== undefined) {
    const x = input.x === undefined ? existing.x : Math.round(Number(input.x));
    const y = input.y === undefined ? existing.y : Math.round(Number(input.y));
    const width = input.width === undefined ? existing.width : Math.max(1, Math.round(Number(input.width)));
    const height = input.height === undefined ? existing.height : Math.max(1, Math.round(Number(input.height)));
    if (![x, y, width, height].every((value) => Number.isFinite(value))) {
      return { ok: false as const, error: "Invalid x/y/width/height payload." };
    }
    if (input.x !== undefined) patch.x = x;
    if (input.y !== undefined) patch.y = y;
    if (input.width !== undefined) patch.width = width;
    if (input.height !== undefined) patch.height = height;
  }
  if (input.zIndex !== undefined) {
    const zIndex = Math.round(Number(input.zIndex));
    if (!Number.isFinite(zIndex)) return { ok: false as const, error: "Invalid z_index." };
    patch.z_index = zIndex;
  }
  if (input.content !== undefined) {
    const sanitized = sanitizeContent(input.content);
    if (!sanitized.ok) return sanitized;
    const content = input.replaceContent === true ? sanitized.content : { ...existing.content, ...sanitized.content };
    const mediaError = mediaUrlError(existing.type, content);
    if (mediaError) return { ok: false as const, error: mediaError };
    patch.content = content;
  }

  const { data, error } = await supabase.from("moodboard_elements").update(patch).eq("id", id).select("*").maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: "Element not found." };

  return {
    ok: true as const,
    data: redactSecrets({ element: normalizeMoodboardElement(data as Record<string, unknown>) }),
  };
}
