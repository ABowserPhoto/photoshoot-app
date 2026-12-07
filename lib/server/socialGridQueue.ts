import type { SupabaseClient } from "@supabase/supabase-js";

import {
  addDaysBerlin,
  berlinTimeOnDay,
  parseDateOnlyInSchedulerTimezone,
  schedulerNow,
  startOfTodayInSchedulerTimezone,
  startOfWeekMondayBerlin,
} from "@/lib/schedulerTimezone";
import {
  buildQueuedSocialCaption,
  profileMatchesRoute,
  resolveSocialCategoryRoute,
  type SocialCaptionPlatform,
  type SocialCategoryRoute,
} from "@/lib/socialCategoryRouting";
import { resolveShootSocialHandles } from "@/lib/socialHandles";

export type QueuedSocialPost = {
  id: string;
  profileId: string;
  handle: string;
  platform: SocialCaptionPlatform;
  fileUrl: string;
  absoluteIndex: number;
  scheduledAt: string | null;
  status: string;
};

type SocialRuleRow = {
  start_date: string | null;
  posts_per_week: number | null;
  valid_days: unknown;
  start_time: string | null;
  end_time: string | null;
  min_interval_hours: number | null;
};

type SocialProfileMatch = {
  id: string;
  handle: string;
  clientName: string;
  platform: SocialCaptionPlatform;
};

function asDayNumbers(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    return [1, 2, 3, 4, 5];
  }
  return raw
    .map((value) => {
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.round(value);
      }
      if (typeof value !== "string") {
        return null;
      }
      const token = value.trim().toLowerCase();
      const map: Record<string, number> = {
        m: 1,
        mon: 1,
        monday: 1,
        t: 2,
        tue: 2,
        tuesday: 2,
        w: 3,
        wed: 3,
        wednesday: 3,
        th: 4,
        thu: 4,
        thursday: 4,
        f: 5,
        fri: 5,
        friday: 5,
        sa: 6,
        sat: 6,
        saturday: 6,
        su: 0,
        sun: 0,
        sunday: 0,
      };
      if (token in map) {
        return map[token];
      }
      const asNum = Number(token);
      return Number.isFinite(asNum) ? Math.round(asNum) : null;
    })
    .filter((value): value is number => value != null && value >= 0 && value <= 6);
}

function toMinutes(hhmm: string): number {
  const [hRaw, mRaw] = hhmm.split(":");
  const h = Number(hRaw);
  const m = Number(mRaw);
  if (!Number.isFinite(h) || !Number.isFinite(m)) {
    return 10 * 60;
  }
  return Math.max(0, Math.min(23 * 60 + 59, h * 60 + m));
}

/** Assign future scheduled times for newly appended grid slots using profile rules. */
export function computeScheduledAtsForNewSlots(
  count: number,
  rule: SocialRuleRow | null,
  existingScheduledAts: Array<string | null>
): Array<string | null> {
  if (count <= 0) {
    return [];
  }

  const validDays = asDayNumbers(rule?.valid_days);
  const startMinutes = toMinutes(rule?.start_time ?? "10:00");
  const endMinutes = Math.max(toMinutes(rule?.end_time ?? "19:00"), startMinutes + 1);
  const intervalMs = Math.max(1, rule?.min_interval_hours ?? 24) * 60 * 60 * 1000;
  const postsPerWeek = Math.min(Math.max(1, rule?.posts_per_week ?? 3), Math.max(1, validDays.length));

  const now = schedulerNow();
  let startAnchor = rule?.start_date
    ? parseDateOnlyInSchedulerTimezone(String(rule.start_date).trim())
    : now;
  if (!startAnchor || Number.isNaN(startAnchor.getTime())) {
    startAnchor = now;
  }

  const firstWeekStart = startOfWeekMondayBerlin(startAnchor);
  const todayStart = startOfTodayInSchedulerTimezone(now);

  const previousTimes = existingScheduledAts
    .map((value) => (value ? new Date(value) : null))
    .filter((value): value is Date => Boolean(value && !Number.isNaN(value.getTime())))
    .sort((a, b) => a.getTime() - b.getTime());
  let previousScheduled = previousTimes.length > 0 ? previousTimes[previousTimes.length - 1] : null;

  const weekdayOffsets = validDays.map((day) => (day + 6) % 7);
  const results: Array<string | null> = [];
  let weekOffset = 0;
  let pickedThisWeek = 0;

  while (results.length < count && weekOffset < 104) {
    const weekStart = addDaysBerlin(firstWeekStart, weekOffset * 7);

    const weekCandidates = weekdayOffsets
      .map((offset) => addDaysBerlin(weekStart, offset))
      .filter((date) => date.getTime() >= Math.max(startAnchor.getTime(), todayStart.getTime()))
      .sort((a, b) => a.getTime() - b.getTime());

    for (const day of weekCandidates) {
      if (pickedThisWeek >= postsPerWeek) {
        break;
      }
      if (results.length >= count) {
        break;
      }

      let dayStart = berlinTimeOnDay(day, startMinutes);
      const dayEnd = berlinTimeOnDay(day, endMinutes);

      if (previousScheduled) {
        const minNext = new Date(previousScheduled.getTime() + intervalMs);
        if (dayStart.getTime() < minNext.getTime()) {
          dayStart = minNext;
        }
      }

      if (dayStart.getTime() > dayEnd.getTime()) {
        continue;
      }

      results.push(dayStart.toISOString());
      previousScheduled = dayStart;
      pickedThisWeek += 1;
    }

    weekOffset += 1;
    pickedThisWeek = 0;
  }

  while (results.length < count) {
    results.push(null);
  }
  return results;
}

function captionPlatform(value: unknown): SocialCaptionPlatform | null {
  if (typeof value !== "string") {
    return "instagram";
  }
  const platform = value.trim().toLowerCase();
  if (!platform || platform === "instagram") {
    return "instagram";
  }
  if (platform === "tiktok" || platform === "tik tok") {
    return "tiktok";
  }
  return null;
}

function isMissingSocialColumn(message: string): boolean {
  return /instagram|tiktok/i.test(message) && /column|schema|Could not find/i.test(message);
}

async function loadCategoryProfiles(
  supabase: SupabaseClient,
  photoshootType: string
): Promise<
  | { route: SocialCategoryRoute; instagram: SocialProfileMatch; tiktok: SocialProfileMatch | null }
  | { route: SocialCategoryRoute; error: string }
> {
  const route = resolveSocialCategoryRoute(photoshootType);

  const { data, error } = await supabase
    .from("social_profiles")
    .select("id, handle, platform, client_id, social_clients(name)")
    .order("created_at", { ascending: true });

  if (error) {
    return { route, error: `Could not load social profiles: ${error.message}` };
  }

  const profiles: SocialProfileMatch[] = [];
  for (const row of data ?? []) {
    const platform = captionPlatform(row.platform);
    if (!platform) {
      continue;
    }
    const clientJoin = row.social_clients as { name?: string } | { name?: string }[] | null;
    const clientName = Array.isArray(clientJoin)
      ? (clientJoin[0]?.name ?? "")
      : (clientJoin?.name ?? "");
    profiles.push({
      id: String(row.id),
      handle: typeof row.handle === "string" ? row.handle : "",
      clientName,
      platform,
    });
  }

  const matchFor = (platform: SocialCaptionPlatform): SocialProfileMatch | null => {
    const candidates = profiles.filter((profile) => profile.platform === platform);
    return (
      candidates.find((profile) => profileMatchesRoute(route, profile) && Boolean(profile.handle)) ??
      candidates.find((profile) => profileMatchesRoute(route, profile)) ??
      null
    );
  };

  const instagram = matchFor("instagram");
  if (!instagram) {
    return {
      route,
      error: `No social profile matched category "${route.categoryLabel}". Link a profile handle such as ${route.handleTokens[0]}.`,
    };
  }

  return { route, instagram, tiktok: matchFor("tiktok") };
}

export async function resolveProfileForCategory(
  supabase: SupabaseClient,
  photoshootType: string
): Promise<{ route: SocialCategoryRoute; profile: SocialProfileMatch } | { route: SocialCategoryRoute; error: string }> {
  const resolved = await loadCategoryProfiles(supabase, photoshootType);
  if ("error" in resolved) {
    return resolved;
  }
  return { route: resolved.route, profile: resolved.instagram };
}

type ShootHandleRow = {
  instagram?: string | null;
  tiktok?: string | null;
};

async function loadShootHandles(
  supabase: SupabaseClient,
  taskId: string,
  clientName: string
): Promise<{ instagram: string | null; tiktok: string | null } | { error: string }> {
  const taskResult = await supabase
    .from("tasks")
    .select("client_id, contact_id, company_name, instagram, tiktok")
    .eq("id", taskId)
    .maybeSingle();

  if (taskResult.error) {
    if (isMissingSocialColumn(taskResult.error.message)) {
      return { instagram: null, tiktok: null };
    }
    return { error: `Could not load booking social handles: ${taskResult.error.message}` };
  }

  const task = (taskResult.data ?? null) as (ShootHandleRow & {
    client_id?: string | null;
    contact_id?: string | null;
    company_name?: string | null;
  }) | null;

  let contact: ShootHandleRow | null = null;
  const contactId = typeof task?.contact_id === "string" ? task.contact_id : "";
  if (contactId) {
    const contactResult = await supabase
      .from("contacts")
      .select("instagram, tiktok")
      .eq("id", contactId)
      .maybeSingle();
    if (contactResult.error) {
      if (!isMissingSocialColumn(contactResult.error.message)) {
        return { error: `Could not load contact social handles: ${contactResult.error.message}` };
      }
    } else {
      contact = (contactResult.data as ShootHandleRow | null) ?? null;
    }
  }

  let client: ShootHandleRow | null = null;
  const clientId = typeof task?.client_id === "string" ? task.client_id : "";
  const companyName =
    (typeof task?.company_name === "string" ? task.company_name.trim() : "") || clientName.trim();

  if (clientId || companyName) {
    const clientQuery = supabase.from("clients").select("instagram, tiktok");
    const clientResult = clientId
      ? await clientQuery.eq("id", clientId).maybeSingle()
      : await clientQuery.eq("company_name", companyName).limit(1);
    if (clientResult.error) {
      if (!isMissingSocialColumn(clientResult.error.message)) {
        return { error: `Could not load client social handles: ${clientResult.error.message}` };
      }
    } else if (Array.isArray(clientResult.data)) {
      client = (clientResult.data[0] as ShootHandleRow | undefined) ?? null;
    } else {
      client = (clientResult.data as ShootHandleRow | null) ?? null;
    }
  }

  return resolveShootSocialHandles({
    contactInstagram: contact?.instagram,
    contactTiktok: contact?.tiktok,
    bookingInstagram: task?.instagram,
    bookingTiktok: task?.tiktok,
    clientInstagram: client?.instagram,
    clientTiktok: client?.tiktok,
  });
}

async function queueProfilePosts(input: {
  supabase: SupabaseClient;
  profile: SocialProfileMatch;
  fileUrls: string[];
  caption: string;
  route: SocialCategoryRoute;
}): Promise<{ ok: true; posts: QueuedSocialPost[] } | { ok: false; error: string; route: SocialCategoryRoute }> {
  const { data: existingPosts, error: postsError } = await input.supabase
    .from("social_posts")
    .select("absolute_index, scheduled_at")
    .eq("profile_id", input.profile.id)
    .order("absolute_index", { ascending: true });

  if (postsError) {
    return { ok: false, error: `Could not load existing social grid: ${postsError.message}`, route: input.route };
  }

  const occupied = new Set(
    (existingPosts ?? [])
      .map((row) => Number(row.absolute_index))
      .filter((value) => Number.isInteger(value) && value >= 0)
  );
  const existingScheduledAts = (existingPosts ?? []).map((row) =>
    typeof row.scheduled_at === "string" ? row.scheduled_at : null
  );

  const { data: ruleRow } = await input.supabase
    .from("social_rules")
    .select("start_date, posts_per_week, valid_days, start_time, end_time, min_interval_hours")
    .eq("profile_id", input.profile.id)
    .maybeSingle();

  const scheduledAts = computeScheduledAtsForNewSlots(
    input.fileUrls.length,
    (ruleRow as SocialRuleRow | null) ?? null,
    existingScheduledAts
  );

  const nextIndexes: number[] = [];
  let cursor = 0;
  while (nextIndexes.length < input.fileUrls.length) {
    if (!occupied.has(cursor)) {
      nextIndexes.push(cursor);
    }
    cursor += 1;
  }

  const queued: QueuedSocialPost[] = [];

  for (let i = 0; i < input.fileUrls.length; i += 1) {
    const fileUrl = input.fileUrls[i].trim();
    const absoluteIndex = nextIndexes[i];
    const scheduledAt = scheduledAts[i];
    const status = scheduledAt ? "scheduled" : "pending";

    const insertPayload = {
      profile_id: input.profile.id,
      absolute_index: absoluteIndex,
      file_url: fileUrl,
      caption: input.caption,
      scheduled_at: scheduledAt,
      status,
      is_custom_schedule: false,
      post_type: "FEED",
    };

    let inserted = await input.supabase.from("social_posts").insert(insertPayload).select("id").single();
    if (inserted.error && /post_type|column|schema|Could not find/i.test(inserted.error.message)) {
      const withoutPostType = { ...insertPayload };
      delete withoutPostType.post_type;
      inserted = await input.supabase.from("social_posts").insert(withoutPostType).select("id").single();
    }

    if (inserted.error || !inserted.data) {
      return {
        ok: false,
        error: `Could not create social_posts row: ${inserted.error?.message ?? "empty response"}`,
        route: input.route,
      };
    }

    queued.push({
      id: String(inserted.data.id),
      profileId: input.profile.id,
      handle: input.profile.handle,
      platform: input.profile.platform,
      fileUrl,
      absoluteIndex,
      scheduledAt,
      status,
    });
  }

  return { ok: true, posts: queued };
}

export async function queueDeliverablesToSocialGrid(input: {
  supabase: SupabaseClient;
  photoshootType: string;
  clientName: string;
  shootLocation: string;
  /** Stored booking title (`Category - Client - Street, City`). Used for Immobilien city captions. */
  bookingTitle?: string;
  /** Public URLs in the social_media bucket (uploaded client-side). */
  fileUrls: string[];
  taskId: string;
}): Promise<{ ok: true; posts: QueuedSocialPost[]; route: SocialCategoryRoute; handle: string } | { ok: false; error: string; route: SocialCategoryRoute }> {
  const resolved = await loadCategoryProfiles(input.supabase, input.photoshootType);
  if ("error" in resolved) {
    return { ok: false, error: resolved.error, route: resolved.route };
  }

  const { route, instagram, tiktok } = resolved;
  if (input.fileUrls.length === 0) {
    return { ok: true, posts: [], route, handle: instagram.handle };
  }

  const handles = await loadShootHandles(input.supabase, input.taskId, input.clientName);
  if ("error" in handles) {
    return { ok: false, error: handles.error, route };
  }

  const bookingTitle =
    input.bookingTitle?.trim() ||
    [input.photoshootType, input.clientName, input.shootLocation]
      .map((part) => part.trim())
      .filter(Boolean)
      .join(" - ");

  const targets = [instagram, ...(tiktok ? [tiktok] : [])];
  const queued: QueuedSocialPost[] = [];

  for (const profile of targets) {
    const caption = buildQueuedSocialCaption({
      platform: profile.platform,
      photoshootType: input.photoshootType,
      clientName: input.clientName,
      shootLocation: input.shootLocation,
      bookingTitle,
      instagramHandle: handles.instagram,
      tiktokHandle: handles.tiktok,
      includeTikTokAlongside: profile.platform === "instagram" && !tiktok,
    });
    const inserted = await queueProfilePosts({
      supabase: input.supabase,
      profile,
      fileUrls: input.fileUrls,
      caption,
      route,
    });
    if (!inserted.ok) {
      return inserted;
    }
    queued.push(...inserted.posts);
  }

  return { ok: true, posts: queued, route, handle: instagram.handle };
}
