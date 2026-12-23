/**
 * Shared social publishing utility.
 *
 * Used by both:
 *  - The manual "Publish Now" button in app/scheduler/page.tsx
 *  - The cloud cron job at app/api/cron/publish-social/route.ts
 *  - The local worker at app/api/worker/publish-due-social/route.ts
 *
 * Posts with status `scheduled_with_meta` are owned by Instagram/Meta and are
 * never picked up by the local/cron worker.
 *
 * Each candidate is re-read immediately before the Graph API call. A missing
 * row or any status other than `scheduled` is skipped. This publisher never
 * deletes media on Instagram, Meta, or TikTok.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { publishToInstagram } from "@/app/actions/publish-instagram";
import { normalizeInstagramPostType, type InstagramPostType } from "@/lib/instagramMedia";
import { SCHEDULER_TIMEZONE, schedulerDueCutoffIso } from "@/lib/schedulerTimezone";
import { decideQueuedPublish } from "@/lib/socialPublishGuard";

const GRAPH_VERSION = "v19.0";
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const META_FETCH_TIMEOUT_MS = Number(process.env.META_FETCH_TIMEOUT_MS ?? "15000");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DuePost = {
  id: string;
  profile_id: string;
  file_url: string;
  caption: string | null;
  scheduled_at: string;
  post_type?: string | null;
};

export type PostPublishOutcome =
  | { postId: string; status: "published"; mediaId: string }
  | { postId: string; status: "failed"; error: string }
  | { postId: string; status: "skipped"; reason: string };

export type PublishDuePostsResult = {
  processed: number;
  successful: number;
  failed: number;
  skipped: number;
  outcomes: PostPublishOutcome[];
};

// ---------------------------------------------------------------------------
// Supabase helpers
// ---------------------------------------------------------------------------

export function makeServiceSupabase(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !key) {
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

// ---------------------------------------------------------------------------
// Fetch due posts
// ---------------------------------------------------------------------------

/**
 * Returns social_posts with status = 'scheduled' whose scheduled_at is due.
 * Intentionally excludes `scheduled_with_meta` (Meta owns those).
 */
export async function fetchDuePosts(supabase: SupabaseClient): Promise<DuePost[]> {
  const now = schedulerDueCutoffIso();

  const { data, error } = await supabase
    .from("social_posts")
    .select("id, profile_id, file_url, caption, scheduled_at, post_type")
    .eq("status", "scheduled")
    .lte("scheduled_at", now)
    .order("scheduled_at", { ascending: true });

  if (error) {
    // Older DBs without post_type: retry without that column.
    if (/post_type|column|schema|Could not find/i.test(error.message ?? "")) {
      const retry = await supabase
        .from("social_posts")
        .select("id, profile_id, file_url, caption, scheduled_at")
        .eq("status", "scheduled")
        .lte("scheduled_at", now)
        .order("scheduled_at", { ascending: true });
      if (retry.error) {
        console.error("[socialPublisher] Failed to fetch due posts:", retry.error.message, { now });
        throw new Error(`Failed to fetch due posts: ${retry.error.message}`);
      }
      const due = (retry.data ?? []) as DuePost[];
      console.info(
        `[socialPublisher] Due posts at ${now} (${SCHEDULER_TIMEZONE} cutoff): ${due.length} (without post_type)`
      );
      return due;
    }
    console.error("[socialPublisher] Failed to fetch due posts:", error.message, { now });
    throw new Error(`Failed to fetch due posts: ${error.message}`);
  }

  const due = (data ?? []) as DuePost[];
  console.info(
    `[socialPublisher] Due posts at ${now} (${SCHEDULER_TIMEZONE} cutoff): ${due.length}`
  );
  return due;
}

// ---------------------------------------------------------------------------
// Mark helpers
// ---------------------------------------------------------------------------

async function markPublished(supabase: SupabaseClient, postId: string): Promise<void> {
  const { data, error } = await supabase
    .from("social_posts")
    .update({ status: "published", publish_error: null })
    .eq("id", postId)
    .eq("status", "scheduled")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(`[socialPublisher] Failed to mark post ${postId} published:`, error.message);
    return;
  }
  if (!data?.id) {
    console.warn(
      `[socialPublisher] Instagram publish finished for ${postId}, but the scheduler row is missing or no longer queued. No platform delete was sent.`
    );
  }
}

async function markFailed(
  supabase: SupabaseClient,
  postId: string,
  errorMessage: string
): Promise<void> {
  const { data, error } = await supabase
    .from("social_posts")
    .update({ status: "failed", publish_error: errorMessage.slice(0, 500) })
    .eq("id", postId)
    .eq("status", "scheduled")
    .select("id")
    .maybeSingle();
  if (error) {
    console.error(`[socialPublisher] Failed to mark post ${postId} failed:`, error.message);
    return;
  }
  if (!data?.id) {
    console.warn(
      `[socialPublisher] Post ${postId} failed to publish, but the scheduler row is missing or no longer queued. Left it unchanged.`
    );
  }
}

type PublishablePost = DuePost & { status: string | null };

/**
 * Re-read the scheduler row immediately before any Instagram call.
 * A deleted post is absent; anything no longer `scheduled` is not ours to publish.
 */
async function loadQueuedPost(
  supabase: SupabaseClient,
  postId: string
): Promise<PublishablePost | null> {
  const full = await supabase
    .from("social_posts")
    .select("id, profile_id, file_url, caption, scheduled_at, post_type, status")
    .eq("id", postId)
    .maybeSingle();

  if (full.error) {
    if (/post_type|column|schema|Could not find/i.test(full.error.message ?? "")) {
      const retry = await supabase
        .from("social_posts")
        .select("id, profile_id, file_url, caption, scheduled_at, status")
        .eq("id", postId)
        .maybeSingle();
      if (retry.error) {
        throw new Error(`Failed to re-check post ${postId}: ${retry.error.message}`);
      }
      return (retry.data as PublishablePost | null) ?? null;
    }
    throw new Error(`Failed to re-check post ${postId}: ${full.error.message}`);
  }

  return (full.data as PublishablePost | null) ?? null;
}

function skipReason(row: PublishablePost | null): string {
  if (!row?.id) {
    return "Post is no longer in the scheduler.";
  }
  return `Post is no longer queued (status ${row.status ?? "unknown"}).`;
}

// ---------------------------------------------------------------------------
// Credential lookup
// ---------------------------------------------------------------------------

type ProfileCredentials = {
  igAccountId: string;
  accessToken: string;
};

export async function getProfileInstagramCredentials(
  supabase: SupabaseClient,
  profileId: string
): Promise<ProfileCredentials | null> {
  const { data, error } = await supabase
    .from("social_profiles")
    .select("ig_account_id, access_token")
    .eq("id", profileId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  const igAccountId =
    typeof data.ig_account_id === "string" ? data.ig_account_id.trim() : "";
  const accessToken =
    typeof data.access_token === "string" ? data.access_token.trim() : "";

  if (!igAccountId || !accessToken) {
    return null;
  }

  return { igAccountId, accessToken };
}

// ---------------------------------------------------------------------------
// Publish a single post
// ---------------------------------------------------------------------------

async function publishSinglePost(
  supabase: SupabaseClient,
  post: DuePost
): Promise<PostPublishOutcome> {
  const queued = await loadQueuedPost(supabase, post.id);
  if (decideQueuedPublish(queued) === "skip") {
    const reason = skipReason(queued);
    console.info(`[socialPublisher] Skipping post ${post.id}: ${reason}`);
    return { postId: post.id, status: "skipped", reason };
  }

  const fileUrl = queued?.file_url?.trim() ?? "";
  if (!fileUrl || fileUrl.startsWith("blob:")) {
    const error = "Post has no public media URL.";
    await markFailed(supabase, post.id, error);
    return { postId: post.id, status: "failed", error };
  }

  const profileId = queued?.profile_id?.trim() ?? "";
  const credentials = profileId
    ? await getProfileInstagramCredentials(supabase, profileId)
    : null;
  if (!credentials) {
    const error = "Profile has no Instagram credentials configured.";
    await markFailed(supabase, post.id, error);
    return { postId: post.id, status: "failed", error };
  }

  const stillQueued = await loadQueuedPost(supabase, post.id);
  if (decideQueuedPublish(stillQueued) === "skip") {
    const reason = skipReason(stillQueued);
    console.info(`[socialPublisher] Skipping post ${post.id}: ${reason}`);
    return { postId: post.id, status: "skipped", reason };
  }

  const postType: InstagramPostType = normalizeInstagramPostType(stillQueued?.post_type);
  const result = await publishToInstagram({
    igAccountId: credentials.igAccountId,
    accessToken: credentials.accessToken,
    mediaUrl: stillQueued?.file_url?.trim() || fileUrl,
    caption: stillQueued?.caption?.trim() ?? "",
    postType,
  });

  if (!result.ok) {
    await markFailed(supabase, post.id, result.error);
    return { postId: post.id, status: "failed", error: result.error };
  }

  await markPublished(supabase, post.id);
  return { postId: post.id, status: "published", mediaId: result.mediaId };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Fetches due scheduled posts and publishes each one that is still queued.
 * Deleted posts and posts that left `scheduled` are skipped and are not sent
 * to Instagram. Safe to call from the cron route and the local worker.
 */
export async function publishDuePosts(
  supabase: SupabaseClient
): Promise<PublishDuePostsResult> {
  const duePosts = await fetchDuePosts(supabase);

  const outcomes: PostPublishOutcome[] = [];

  for (const post of duePosts) {
    console.info(
      `[socialPublisher] Checking post ${post.id} (profile ${post.profile_id}) type=${post.post_type ?? "FEED"} scheduled at ${post.scheduled_at}`
    );
    const outcome = await publishSinglePost(supabase, post);
    outcomes.push(outcome);
    console.info(`[socialPublisher] Post ${post.id} → ${outcome.status}`);
  }

  const successful = outcomes.filter((o) => o.status === "published").length;
  const failed = outcomes.filter((o) => o.status === "failed").length;
  const skipped = outcomes.filter((o) => o.status === "skipped").length;

  return {
    processed: duePosts.length,
    successful,
    failed,
    skipped,
    outcomes,
  };
}

// ---------------------------------------------------------------------------
// Video publishing via TikTok-style direct URL (future extension point)
// ---------------------------------------------------------------------------

export type VideoPublishParams = {
  igAccountId: string;
  accessToken: string;
  videoUrl: string;
  caption: string;
};

/**
 * Publishes a Reel / video container via the Instagram Graph API.
 * Uses media_type=REELS for public .mp4 URLs.
 */
export async function publishVideoToInstagram(
  params: VideoPublishParams
): Promise<{ ok: true; mediaId: string } | { ok: false; error: string }> {
  const { igAccountId, accessToken, videoUrl, caption } = params;

  const createParams = new URLSearchParams({
    media_type: "REELS",
    video_url: videoUrl,
    caption,
    access_token: accessToken,
  });

  let createRes: Response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), META_FETCH_TIMEOUT_MS);
    createRes = await fetch(`${GRAPH_BASE}/${igAccountId}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: createParams.toString(),
      signal: controller.signal,
    });
    clearTimeout(timeout);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Network error (create container)" };
  }

  const createJson = (await createRes.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string };
  };
  if (!createRes.ok || createJson.error) {
    return { ok: false, error: createJson.error?.message ?? "Failed to create video container." };
  }

  const creationId = createJson.id?.trim();
  if (!creationId) {
    return { ok: false, error: "No creation_id returned from Instagram." };
  }

  // Poll status until FINISHED (up to 60 s)
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const statusRes = await fetch(
      `${GRAPH_BASE}/${creationId}?fields=status_code&access_token=${encodeURIComponent(accessToken)}`
    ).catch(() => null);
    if (!statusRes?.ok) continue;
    const statusJson = (await statusRes.json().catch(() => ({}))) as { status_code?: string };
    if (statusJson.status_code === "FINISHED") break;
    if (statusJson.status_code === "ERROR") {
      return { ok: false, error: "Instagram reported an error processing the video." };
    }
  }

  const publishParams = new URLSearchParams({
    creation_id: creationId,
    access_token: accessToken,
  });

  const publishRes = await fetch(`${GRAPH_BASE}/${igAccountId}/media_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: publishParams.toString(),
  }).catch((e) => {
    throw new Error(e instanceof Error ? e.message : "Network error (publish)");
  });

  const publishJson = (await publishRes.json().catch(() => ({}))) as {
    id?: string;
    error?: { message?: string };
  };
  if (!publishRes.ok || publishJson.error) {
    return { ok: false, error: publishJson.error?.message ?? "Failed to publish video." };
  }

  return { ok: true, mediaId: publishJson.id?.trim() ?? creationId };
}
