import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizeInstagramPostType } from "@/lib/instagramMedia";
import { clampMcpLimit } from "@/lib/mcpLimits";
import { redactSecrets } from "@/lib/mcpRedact";
import { listCachedPostEngagement } from "@/lib/server/cachedPostMetrics";
import { isPublishedSocialPostStatus, scheduleSocialPosts } from "@/lib/server/socialSchedule";
import { queueDeliverablesToSocialGrid } from "@/lib/server/socialGridQueue";
import { isTaskSocialMediaFileUrl } from "@/lib/socialMediaStorage";
import { resolveSocialCategoryRoute } from "@/lib/socialCategoryRouting";

const SOCIAL_PROFILE_SAFE_COLUMNS =
  "id, client_id, platform, handle, ig_account_id, tiktok_username, tiktok_display_name, tiktok_open_id, linkedin_member_id, created_at";

export async function socialListClientsAndProfiles(supabase: SupabaseClient) {
  const [clientsRes, profilesRes, rulesRes, igRes, liRes] = await Promise.all([
    supabase.from("social_clients").select("id, name, created_at").order("name", { ascending: true }),
    supabase.from("social_profiles").select(SOCIAL_PROFILE_SAFE_COLUMNS).order("created_at", { ascending: true }),
    supabase.from("social_rules").select("*"),
    supabase
      .from("instagram_connected_accounts")
      .select("id, profile_id, ig_account_id, ig_username, page_name, page_id"),
    supabase
      .from("linkedin_connected_organizations")
      .select("profile_id, organization_id, organization_name, vanity_name"),
  ]);

  if (clientsRes.error) return { ok: false as const, error: clientsRes.error.message };
  if (profilesRes.error) return { ok: false as const, error: profilesRes.error.message };
  if (rulesRes.error) return { ok: false as const, error: rulesRes.error.message };

  const instagram = igRes.error
    ? []
    : ((igRes.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        id: row.id,
        profile_id: row.profile_id,
        ig_account_id: row.ig_account_id,
        ig_username: row.ig_username ?? null,
        page_name: row.page_name ?? null,
        page_id: row.page_id ?? null,
      }));

  const linkedin = liRes.error
    ? []
    : ((liRes.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        profile_id: row.profile_id,
        organization_id: row.organization_id,
        organization_name: row.organization_name ?? null,
        vanity_name: row.vanity_name ?? null,
      }));

  return {
    ok: true as const,
    data: redactSecrets({
      clients: clientsRes.data ?? [],
      profiles: profilesRes.data ?? [],
      rules: rulesRes.data ?? [],
      instagram_accounts: instagram,
      linkedin_organizations: linkedin,
    }),
  };
}

export async function socialListPosts(
  supabase: SupabaseClient,
  input: {
    clientId?: string;
    profileId?: string;
    status?: string;
    from?: string;
    to?: string;
    limit?: number;
  }
) {
  const limit = clampMcpLimit(input.limit);
  let profileIds: string[] | null = null;

  if (input.clientId?.trim()) {
    const { data, error } = await supabase
      .from("social_profiles")
      .select("id")
      .eq("client_id", input.clientId.trim());
    if (error) return { ok: false as const, error: error.message };
    profileIds = (data ?? []).map((row) => String((row as { id: string }).id));
    if (profileIds.length === 0) {
      return { ok: true as const, data: { posts: [] } };
    }
  }

  let query = supabase
    .from("social_posts")
    .select(
      "id, profile_id, file_url, caption, post_type, status, scheduled_at, absolute_index, is_custom_schedule, publish_error, created_at, meta_creation_id"
    )
    .order("absolute_index", { ascending: true })
    .limit(limit);

  if (input.profileId?.trim()) {
    query = query.eq("profile_id", input.profileId.trim());
  } else if (profileIds) {
    query = query.in("profile_id", profileIds);
  }
  if (input.status?.trim()) {
    query = query.eq("status", input.status.trim());
  }
  if (input.from?.trim()) {
    query = query.gte("scheduled_at", input.from.trim());
  }
  if (input.to?.trim()) {
    query = query.lte("scheduled_at", input.to.trim());
  }

  const { data, error } = await query;
  if (error) return { ok: false as const, error: error.message };
  return { ok: true as const, data: redactSecrets({ posts: data ?? [] }) };
}

export async function socialGetMetrics(
  supabase: SupabaseClient,
  input: { clientId: string; profileId?: string }
) {
  const clientId = input.clientId.trim();
  if (!clientId) return { ok: false as const, error: "clientId is required." };

  let query = supabase
    .from("social_metric_snapshots")
    .select(
      "client_id, profile_id, platform, account_key, account_label, kind, snapshot_date, range_start, range_end, metrics, series, top_posts, error, fetched_at"
    )
    .eq("client_id", clientId)
    .order("fetched_at", { ascending: false })
    .limit(80);

  if (input.profileId?.trim()) {
    query = query.eq("profile_id", input.profileId.trim());
  }

  const { data, error } = await query;
  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      const engagement = await listCachedPostEngagement(clientId);
      if (!engagement.ok) return engagement;
      return { ok: true as const, data: redactSecrets({ snapshots: [], posts: engagement.posts }) };
    }
    return { ok: false as const, error: error.message };
  }

  const engagement = await listCachedPostEngagement(clientId);
  if (!engagement.ok) return engagement;

  return {
    ok: true as const,
    data: redactSecrets({
      snapshots: data ?? [],
      posts: engagement.posts,
    }),
  };
}

export async function socialUpdatePost(
  supabase: SupabaseClient,
  input: {
    postId: string;
    caption?: string | null;
    postType?: string;
    absoluteIndex?: number;
    isCustomSchedule?: boolean;
  }
) {
  const postId = input.postId.trim();
  if (!postId) return { ok: false as const, error: "postId is required." };

  const { data: existing, error: loadError } = await supabase
    .from("social_posts")
    .select("id, status")
    .eq("id", postId)
    .maybeSingle();
  if (loadError) return { ok: false as const, error: loadError.message };
  if (!existing) return { ok: false as const, error: `Post not found: ${postId}` };
  if (isPublishedSocialPostStatus((existing as { status?: unknown }).status)) {
    return { ok: false as const, error: "Published posts cannot be updated." };
  }

  const payload: Record<string, unknown> = {};
  if (input.caption !== undefined) {
    payload.caption = typeof input.caption === "string" ? input.caption.trim() || null : null;
  }
  if (input.postType !== undefined) {
    payload.post_type = normalizeInstagramPostType(input.postType);
  }
  if (input.absoluteIndex !== undefined) {
    if (!Number.isFinite(input.absoluteIndex) || input.absoluteIndex < 0) {
      return { ok: false as const, error: "Invalid absoluteIndex." };
    }
    payload.absolute_index = Math.round(input.absoluteIndex);
  }
  if (input.isCustomSchedule !== undefined) {
    payload.is_custom_schedule = Boolean(input.isCustomSchedule);
  }
  if (Object.keys(payload).length === 0) {
    return { ok: false as const, error: "No fields to update." };
  }

  const { data, error } = await supabase
    .from("social_posts")
    .update(payload)
    .eq("id", postId)
    .select(
      "id, profile_id, caption, post_type, status, scheduled_at, absolute_index, is_custom_schedule"
    )
    .maybeSingle();
  if (error) return { ok: false as const, error: error.message };
  if (!data) return { ok: false as const, error: `Post not found: ${postId}` };
  return { ok: true as const, data: redactSecrets({ post: data }) };
}

export async function socialSchedulePost(
  supabase: SupabaseClient,
  input: {
    postId: string;
    scheduledAt: string | null;
    caption?: string | null;
    absoluteIndex?: number;
    isCustomSchedule?: boolean;
    postType?: string;
  }
) {
  const result = await scheduleSocialPosts(supabase, [
    {
      postId: input.postId,
      scheduledAt: input.scheduledAt,
      caption: input.caption,
      absoluteIndex: input.absoluteIndex,
      isCustomSchedule: input.isCustomSchedule,
      postType: input.postType,
    },
  ]);
  if (!result.ok) return { ok: false as const, error: result.error };
  return { ok: true as const, data: redactSecrets({ outcomes: result.outcomes }) };
}

export async function socialQueueFromDeliverables(
  supabase: SupabaseClient,
  input: {
    taskId: string;
    photoshootType: string;
    clientName: string;
    shootLocation: string;
    bookingTitle?: string;
    fileUrls: string[];
  }
) {
  const taskId = input.taskId.trim();
  if (!taskId) return { ok: false as const, error: "taskId is required." };

  const fileUrls = input.fileUrls.map((url) => url.trim()).filter(Boolean);
  const invalidUrl = fileUrls.find((url) => !isTaskSocialMediaFileUrl(url, taskId));
  if (invalidUrl) {
    return { ok: false as const, error: "Each fileUrl must be a social_media object URL for this task." };
  }

  const routePreview = resolveSocialCategoryRoute(input.photoshootType);
  if (fileUrls.length === 0) {
    return {
      ok: true as const,
      data: {
        skipped: true,
        message: "No social images selected.",
        posts: [],
        route: routePreview,
      },
    };
  }

  const result = await queueDeliverablesToSocialGrid({
    supabase,
    photoshootType: input.photoshootType,
    clientName: input.clientName,
    shootLocation: input.shootLocation,
    bookingTitle: input.bookingTitle,
    fileUrls,
    taskId,
  });
  if (!result.ok) return { ok: false as const, error: result.error };
  return {
    ok: true as const,
    data: redactSecrets({
      posts: result.posts,
      handle: result.handle,
      route: result.route,
    }),
  };
}
