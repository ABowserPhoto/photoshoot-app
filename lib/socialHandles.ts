/**
 * Instagram and TikTok handles stored on clients and bookings.
 * Captions always receive a normalized @handle. Empty input stays empty.
 */

export type SocialPlatform = "instagram" | "tiktok";

export type NormalizedSocialHandle =
  | { ok: true; handle: string | null }
  | { ok: false; error: string };

const HANDLE_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

const INSTAGRAM_RESERVED_SEGMENTS = new Set([
  "p",
  "reel",
  "reels",
  "stories",
  "explore",
  "tv",
  "accounts",
  "direct",
  "about",
  "legal",
  "developer",
]);

const TIKTOK_RESERVED_SEGMENTS = new Set([
  "video",
  "t",
  "discover",
  "tag",
  "music",
  "search",
  "legal",
  "about",
  "foryou",
  "following",
  "live",
]);

function platformLabel(platform: SocialPlatform): string {
  switch (platform) {
    case "instagram":
      return "Instagram";
    case "tiktok":
      return "TikTok";
    default: {
      const exhaustive: never = platform;
      return exhaustive;
    }
  }
}

function handleError(platform: SocialPlatform): string {
  return `Enter an ${platformLabel(platform)} handle (@name) or a profile URL.`;
}

function isDotOnly(value: string): boolean {
  return /^[._]+$/.test(value);
}

function looksLikeProfileUrl(value: string): boolean {
  return (
    /:\/\//.test(value) ||
    /(^|\/\/|\.)instagram\.com\b/i.test(value) ||
    /(^|\/\/|\.)tiktok\.com\b/i.test(value) ||
    /^www\./i.test(value)
  );
}

type UrlExtract =
  | { status: "not-url" }
  | { status: "handle"; value: string }
  | { status: "invalid"; error: string };

function hostMatches(hostname: string, domain: string): boolean {
  const host = hostname.replace(/^www\./i, "").replace(/^m\./i, "").toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

function extractHandleFromProfileUrl(value: string, platform: SocialPlatform): UrlExtract {
  if (!looksLikeProfileUrl(value)) {
    return { status: "not-url" };
  }

  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { status: "invalid", error: handleError(platform) };
  }

  const instagram = hostMatches(url.hostname, "instagram.com");
  const tiktok = hostMatches(url.hostname, "tiktok.com");
  if (platform === "instagram" && tiktok && !instagram) {
    return { status: "invalid", error: "That link is a TikTok profile. Paste it in the TikTok field." };
  }
  if (platform === "tiktok" && instagram && !tiktok) {
    return { status: "invalid", error: "That link is an Instagram profile. Paste it in the Instagram field." };
  }
  if (platform === "instagram" && !instagram) {
    return { status: "invalid", error: handleError(platform) };
  }
  if (platform === "tiktok" && !tiktok) {
    return { status: "invalid", error: handleError(platform) };
  }

  const segments = url.pathname.split("/").filter(Boolean);
  if (platform === "tiktok") {
    const atSegment = segments.find((segment) => segment.startsWith("@"));
    const raw = (atSegment ?? segments[0] ?? "").replace(/^@+/, "");
    if (!raw || TIKTOK_RESERVED_SEGMENTS.has(raw.toLowerCase())) {
      return { status: "invalid", error: "Paste a TikTok profile URL (tiktok.com/@name), not a video link." };
    }
    return { status: "handle", value: raw };
  }

  const first = segments[0] ?? "";
  if (!first || INSTAGRAM_RESERVED_SEGMENTS.has(first.toLowerCase())) {
    return {
      status: "invalid",
      error: "Paste an Instagram profile URL (instagram.com/name), not a post or reel link.",
    };
  }
  return { status: "handle", value: first };
}

/** Empty input is valid and stores nothing. A handle or profile URL becomes @name. */
export function normalizeSocialHandle(raw: unknown, platform: SocialPlatform): NormalizedSocialHandle {
  if (raw == null) {
    return { ok: true, handle: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: handleError(platform) };
  }

  const value = raw.trim();
  if (!value) {
    return { ok: true, handle: null };
  }

  const extracted = extractHandleFromProfileUrl(value, platform);
  if (extracted.status === "invalid") {
    return { ok: false, error: extracted.error };
  }

  const candidate = extracted.status === "handle" ? extracted.value : value.replace(/^@+/, "");
  if (!HANDLE_PATTERN.test(candidate) || isDotOnly(candidate)) {
    return { ok: false, error: handleError(platform) };
  }

  return { ok: true, handle: `@${candidate}` };
}

function firstKnownHandle(platform: SocialPlatform, ...values: unknown[]): string | null {
  for (const value of values) {
    const parsed = normalizeSocialHandle(value, platform);
    if (parsed.ok && parsed.handle) {
      return parsed.handle;
    }
  }
  return null;
}

/**
 * Portrait and other captions prefer the booking's selected contact, then the
 * booking's own handle, then the client profile. Each network falls back on its own.
 */
export function resolveShootSocialHandles(input: {
  contactInstagram?: unknown;
  contactTiktok?: unknown;
  bookingInstagram?: unknown;
  bookingTiktok?: unknown;
  clientInstagram?: unknown;
  clientTiktok?: unknown;
}): { instagram: string | null; tiktok: string | null } {
  return {
    instagram: firstKnownHandle(
      "instagram",
      input.contactInstagram,
      input.bookingInstagram,
      input.clientInstagram
    ),
    tiktok: firstKnownHandle("tiktok", input.contactTiktok, input.bookingTiktok, input.clientTiktok),
  };
}

export function readSocialHandleField(
  value: unknown,
  platform: SocialPlatform
): NormalizedSocialHandle {
  return normalizeSocialHandle(value, platform);
}

/** Writes normalized handles onto a task insert/update row. Returns an error message when input is invalid. */
export function assignSocialHandleColumns(row: Record<string, unknown>): string | null {
  const platforms: SocialPlatform[] = ["instagram", "tiktok"];
  for (const platform of platforms) {
    if (!Object.prototype.hasOwnProperty.call(row, platform)) {
      continue;
    }
    const parsed = normalizeSocialHandle(row[platform], platform);
    if (!parsed.ok) {
      return parsed.error;
    }
    row[platform] = parsed.handle;
  }
  return null;
}
