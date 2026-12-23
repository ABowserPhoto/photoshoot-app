import type { SupabaseClient } from "@supabase/supabase-js";

import { publishToInstagram } from "@/app/actions/publish-instagram";
import {
  canUseMetaNativeSchedule,
  normalizeInstagramPostType,
  validateMediaForPostType,
  type InstagramPostType,
} from "@/lib/instagramMedia";
import { validateScheduledAtOrError } from "@/lib/server/schedulerPostValidation";
import { getProfileInstagramCredentials } from "@/lib/server/socialPublisher";

export type ScheduleUpdateInput = {
  postId?: unknown;
  scheduledAt?: unknown;
  caption?: unknown;
  absoluteIndex?: unknown;
  isCustomSchedule?: unknown;
  postType?: unknown;
};

export type ScheduleOutcome = {
  postId: string;
  status: string;
  scheduledAt: string | null;
  postType: InstagramPostType;
  scheduleMode: "meta" | "local" | "none";
  metaCreationId?: string | null;
  metaScheduleError?: string | null;
  message?: string;
};

export type ScheduleSocialPostsResult =
  | { ok: true; updated: number; outcomes: ScheduleOutcome[] }
  | { ok: false; status: number; error: string };

function deriveLocalStatus(scheduledAt: Date | null): string {
  return scheduledAt ? "scheduled" : "pending";
}

type NormalizedScheduleUpdate = {
  postId: string;
  scheduledAt: Date | null;
  caption?: string | null;
  absoluteIndex?: number;
  isCustomSchedule?: boolean;
  postType?: InstagramPostType;
};

export function normalizeScheduleUpdates(
  updates: ScheduleUpdateInput[]
): { ok: true; updates: NormalizedScheduleUpdate[] } | { ok: false; error: string } {
  if (updates.length === 0) {
    return { ok: false, error: "No updates provided." };
  }

  const normalized: NormalizedScheduleUpdate[] = [];
  for (const update of updates) {
    const postId = typeof update.postId === "string" ? update.postId.trim() : "";
    if (!postId || postId.startsWith("temp-")) {
      return { ok: false, error: "Valid postId is required." };
    }

    const validated = validateScheduledAtOrError(update.scheduledAt);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }

    let caption: string | null | undefined;
    if (update.caption !== undefined) {
      caption = typeof update.caption === "string" ? update.caption.trim() || null : null;
    }

    let absoluteIndex: number | undefined;
    if (update.absoluteIndex !== undefined) {
      const parsed = Number(update.absoluteIndex);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false, error: "Invalid absoluteIndex." };
      }
      absoluteIndex = Math.round(parsed);
    }

    let isCustomSchedule: boolean | undefined;
    if (update.isCustomSchedule !== undefined) {
      isCustomSchedule = Boolean(update.isCustomSchedule);
    }

    let postType: InstagramPostType | undefined;
    if (update.postType !== undefined) {
      postType = normalizeInstagramPostType(update.postType);
    }

    normalized.push({
      postId,
      scheduledAt: validated.scheduledAt,
      caption,
      absoluteIndex,
      isCustomSchedule,
      postType,
    });
  }

  return { ok: true, updates: normalized };
}

/**
 * Shared schedule / reschedule / unschedule path used by the cookie-authed
 * `/api/social/schedule` route and the Bearer-authed MCP tool.
 * Local `scheduled` vs Meta native schedule matches the existing route.
 */
export async function scheduleSocialPosts(
  supabase: SupabaseClient,
  updates: ScheduleUpdateInput[]
): Promise<ScheduleSocialPostsResult> {
  const normalized = normalizeScheduleUpdates(updates);
  if (!normalized.ok) {
    return { ok: false, status: 400, error: normalized.error };
  }

  const outcomes: ScheduleOutcome[] = [];

  for (const item of normalized.updates) {
    type ExistingPost = {
      id: string;
      profile_id: string;
      file_url: string | null;
      caption: string | null;
      post_type?: string | null;
      status?: string | null;
      meta_creation_id?: string | null;
    };

    let existing: ExistingPost | null = null;
    {
      const { data, error: existingError } = await supabase
        .from("social_posts")
        .select("id, profile_id, file_url, caption, post_type, status, meta_creation_id")
        .eq("id", item.postId)
        .maybeSingle();

      if (existingError) {
        if (/post_type|meta_creation_id|column|schema|Could not find/i.test(existingError.message ?? "")) {
          const retry = await supabase
            .from("social_posts")
            .select("id, profile_id, file_url, caption, status")
            .eq("id", item.postId)
            .maybeSingle();
          if (retry.error || !retry.data) {
            return {
              ok: false,
              status: retry.error ? 400 : 404,
              error: retry.error?.message ?? `Post not found: ${item.postId}`,
            };
          }
          existing = retry.data as ExistingPost;
        } else {
          return { ok: false, status: 400, error: existingError.message };
        }
      } else {
        existing = data as ExistingPost | null;
      }
    }

    if (!existing) {
      return { ok: false, status: 404, error: `Post not found: ${item.postId}` };
    }

    const postType = item.postType ?? normalizeInstagramPostType(existing.post_type);
    const fileUrl = typeof existing.file_url === "string" ? existing.file_url.trim() : "";
    const caption =
      item.caption !== undefined
        ? item.caption
        : typeof existing.caption === "string"
          ? existing.caption
          : null;

    if (item.scheduledAt && fileUrl) {
      const mediaError = validateMediaForPostType(postType, fileUrl);
      if (mediaError) {
        return { ok: false, status: 400, error: mediaError };
      }
    }

    const payload: Record<string, unknown> = {
      scheduled_at: item.scheduledAt ? item.scheduledAt.toISOString() : null,
      status: deriveLocalStatus(item.scheduledAt),
      meta_creation_id: null,
      publish_error: null,
      post_type: postType,
    };
    if (item.caption !== undefined) {
      payload.caption = item.caption;
    }
    if (item.absoluteIndex !== undefined) {
      payload.absolute_index = item.absoluteIndex;
    }
    if (item.isCustomSchedule !== undefined) {
      payload.is_custom_schedule = item.isCustomSchedule;
    }

    let updatedRow: {
      id: string;
      status: string;
      scheduled_at: string | null;
      post_type?: string | null;
      meta_creation_id?: string | null;
      is_custom_schedule?: boolean | null;
    } | null = null;

    {
      const { data, error } = await supabase
        .from("social_posts")
        .update(payload)
        .eq("id", item.postId)
        .select("id, status, scheduled_at, post_type, meta_creation_id, is_custom_schedule")
        .maybeSingle();

      if (error) {
        const stripped = { ...payload };
        delete stripped.post_type;
        delete stripped.meta_creation_id;
        if (
          item.isCustomSchedule !== undefined &&
          /is_custom_schedule|column|schema|Could not find/i.test(error.message ?? "")
        ) {
          delete stripped.is_custom_schedule;
        }
        if (/post_type|meta_creation_id|is_custom_schedule|column|schema|Could not find/i.test(error.message ?? "")) {
          const retry = await supabase
            .from("social_posts")
            .update(stripped)
            .eq("id", item.postId)
            .select("id, status, scheduled_at")
            .maybeSingle();
          if (retry.error) {
            return { ok: false, status: 400, error: retry.error.message };
          }
          if (!retry.data) {
            return { ok: false, status: 404, error: `Post not found: ${item.postId}` };
          }
          updatedRow = retry.data;
        } else {
          return { ok: false, status: 400, error: error.message };
        }
      } else {
        if (!data) {
          return { ok: false, status: 404, error: `Post not found: ${item.postId}` };
        }
        updatedRow = data;
      }
    }

    let scheduleMode: ScheduleOutcome["scheduleMode"] = item.scheduledAt ? "local" : "none";
    let metaCreationId: string | null = null;
    let metaScheduleError: string | null = null;
    let message: string | undefined;

    if (item.scheduledAt) {
      const stillQueued = await supabase
        .from("social_posts")
        .select("id")
        .eq("id", item.postId)
        .maybeSingle();
      if (stillQueued.error) {
        return { ok: false, status: 400, error: stillQueued.error.message };
      }
      if (!stillQueued.data?.id) {
        return { ok: false, status: 404, error: `Post not found: ${item.postId}` };
      }

      const eligibility = canUseMetaNativeSchedule(item.scheduledAt, postType);
      if (!eligibility.ok) {
        scheduleMode = "local";
        message = eligibility.reason;
      } else {
        const credentials = await getProfileInstagramCredentials(
          supabase,
          String(existing.profile_id)
        );
        if (!credentials) {
          scheduleMode = "local";
          message = "No Instagram credentials on this profile; using local worker fallback.";
        } else {
          const metaResult = await publishToInstagram({
            igAccountId: credentials.igAccountId,
            accessToken: credentials.accessToken,
            mediaUrl: fileUrl,
            caption: caption ?? "",
            postType,
            scheduledPublishTimeUnix: eligibility.unixSeconds,
          });

          if (metaResult.ok && metaResult.scheduled) {
            const { error: metaUpdateError } = await supabase
              .from("social_posts")
              .update({
                status: "scheduled_with_meta",
                meta_creation_id: metaResult.creationId,
                publish_error: null,
              })
              .eq("id", item.postId);

            if (metaUpdateError) {
              scheduleMode = "local";
              metaScheduleError = metaUpdateError.message;
              message =
                "Meta accepted the schedule, but saving creation_id failed — keeping local worker fallback.";
            } else {
              scheduleMode = "meta";
              metaCreationId = metaResult.creationId;
              message = "Scheduled with Instagram (Meta). Local worker will ignore this post.";
              updatedRow = {
                ...(updatedRow as NonNullable<typeof updatedRow>),
                status: "scheduled_with_meta",
                meta_creation_id: metaResult.creationId,
              };
            }
          } else {
            scheduleMode = "local";
            metaScheduleError = metaResult.ok
              ? "Meta create did not return a scheduled container."
              : metaResult.error;
            message = `Meta native schedule unavailable (${metaScheduleError}). Using local worker fallback.`;
          }
        }
      }
    }

    outcomes.push({
      postId: item.postId,
      status: updatedRow?.status ?? deriveLocalStatus(item.scheduledAt),
      scheduledAt: updatedRow?.scheduled_at ?? (item.scheduledAt ? item.scheduledAt.toISOString() : null),
      postType,
      scheduleMode,
      metaCreationId,
      metaScheduleError,
      message,
    });
  }

  return { ok: true, updated: outcomes.length, outcomes };
}

export function isPublishedSocialPostStatus(status: unknown): boolean {
  return String(status ?? "")
    .trim()
    .toLowerCase() === "published";
}
