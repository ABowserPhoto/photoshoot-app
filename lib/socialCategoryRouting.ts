/**
 * Maps Kanban photoshoot categories to Social Scheduler Instagram profiles
 * (handles under the studio social_clients account).
 */

export type SocialCategoryRoute = {
  categoryLabel: string;
  /** Tokens matched against social_profiles.handle (case-insensitive). */
  handleTokens: string[];
  /** Fallback tokens matched against social_clients.name. */
  clientNameTokens: string[];
  routingBadge: string;
};

const ROUTES: SocialCategoryRoute[] = [
  {
    categoryLabel: "Immobilien",
    handleTokens: ["immo", "immobilien", "realestate", "real-estate", "real estate"],
    clientNameTokens: ["immo", "immobilien", "real estate"],
    routingBadge: "Category: Immobilien → Routing to @Immo (Real Estate) account",
  },
  {
    categoryLabel: "Food",
    handleTokens: ["food"],
    clientNameTokens: ["food"],
    routingBadge: "Category: Food → Routing to @Food account",
  },
  {
    categoryLabel: "Portrait",
    handleTokens: ["portrait", "aaronbowser_photography", "photography"],
    clientNameTokens: ["aaron bowser", "portrait", "photography"],
    routingBadge: "Category: Portrait → Routing to @aaronbowser_photography account",
  },
];

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/[@_\s-]+/g, "");
}

export function resolveSocialCategoryRoute(photoshootType: string): SocialCategoryRoute {
  const type = photoshootType.trim().toLowerCase();

  if (
    type.includes("immobilien") ||
    type.includes("real estate") ||
    type === "real estate"
  ) {
    return ROUTES[0];
  }
  if (type.includes("food")) {
    return ROUTES[1];
  }
  // Business Portraits, Portrait Pro, Studio Portrait, Hochzeit, Mini Session, Product, etc.
  return ROUTES[2];
}

/**
 * Portrait shoots are whatever the Social Scheduler routes to the Portrait account.
 * Immobilien and Food have their own routes. Every other photoshoot type — including
 * Business Portraits, Portrait Pro, Studio Portrait, Hochzeit, Mini Session, Product,
 * Business, and Event — is Portrait.
 */
export function isPortraitSocialShoot(photoshootType: string): boolean {
  return resolveSocialCategoryRoute(photoshootType).categoryLabel === "Portrait";
}

export const PORTRAIT_PHOTOGRAPHER_HANDLE = "@aaronbowser_photography";
export const PORTRAIT_PHOTOGRAPHER_LINE = `Photographer | ${PORTRAIT_PHOTOGRAPHER_HANDLE}`;
export const PORTRAIT_MODEL_PLACEHOLDER_LINE = "Model | @";

export type SocialCaptionPlatform = "instagram" | "tiktok";

/** Two-line portrait credit. modelHandle is a normalized @handle, or null for the placeholder. */
export function buildPortraitSocialCaption(modelHandle: string | null): string {
  const modelLine = modelHandle ? `Model | ${modelHandle}` : PORTRAIT_MODEL_PLACEHOLDER_LINE;
  return `${PORTRAIT_PHOTOGRAPHER_LINE}\n${modelLine}`;
}

function modelHandleForPlatform(
  platform: SocialCaptionPlatform,
  handles: { instagram: string | null; tiktok: string | null }
): string | null {
  switch (platform) {
    case "instagram":
      return handles.instagram;
    case "tiktok":
      return handles.tiktok;
    default: {
      const exhaustive: never = platform;
      return exhaustive;
    }
  }
}

function handleCreditLines(
  platform: SocialCaptionPlatform,
  handles: { instagram: string | null; tiktok: string | null }
): string[] {
  const lines: string[] = [];
  switch (platform) {
    case "tiktok":
      if (handles.tiktok) {
        lines.push(`TikTok | ${handles.tiktok}`);
      }
      if (handles.instagram) {
        lines.push(`Instagram | ${handles.instagram}`);
      }
      return lines;
    case "instagram":
      if (handles.instagram) {
        lines.push(`Instagram | ${handles.instagram}`);
      }
      if (handles.tiktok) {
        lines.push(`TikTok | ${handles.tiktok}`);
      }
      return lines;
    default: {
      const exhaustive: never = platform;
      return exhaustive;
    }
  }
}

/**
 * Caption seeded when photoshoot deliverables are queued.
 * Portrait posts use the photographer/model template. TikTok posts credit the TikTok
 * handle. When no separate TikTok post is created, the TikTok handle is appended so
 * it stays available on the Instagram caption.
 */
export function buildQueuedSocialCaption(input: {
  platform: SocialCaptionPlatform;
  photoshootType: string;
  clientName?: string;
  shootLocation?: string;
  bookingTitle?: string;
  instagramHandle: string | null;
  tiktokHandle: string | null;
  includeTikTokAlongside?: boolean;
}): string {
  const handles = {
    instagram: input.instagramHandle,
    tiktok: input.tiktokHandle,
  };

  if (isPortraitSocialShoot(input.photoshootType)) {
    const caption = buildPortraitSocialCaption(modelHandleForPlatform(input.platform, handles));
    if (input.platform === "instagram" && input.includeTikTokAlongside && handles.tiktok) {
      return `${caption}\nTikTok | ${handles.tiktok}`;
    }
    return caption;
  }

  const route = resolveSocialCategoryRoute(input.photoshootType);
  const base =
    route.categoryLabel === "Immobilien"
      ? buildImmobilienSocialCaption(input.bookingTitle)
      : buildSocialCaptionSeed({
          clientName: input.clientName,
          shootLocation: input.shootLocation,
          photoshootType: input.photoshootType,
        });
  const lines = handleCreditLines(input.platform, handles);
  if (lines.length === 0) {
    return base;
  }
  return `${base}\n${lines.join("\n")}`;
}

export function profileMatchesRoute(
  route: SocialCategoryRoute,
  profile: { handle?: string | null; clientName?: string | null }
): boolean {
  const handle = normalize(profile.handle ?? "");
  if (!handle) {
    return false;
  }

  // Prefer handle matching — studio profiles often share one social_clients row.
  if (
    route.handleTokens.some((token) => {
      const n = normalize(token);
      return n.length > 0 && (handle === n || handle.includes(n));
    })
  ) {
    return true;
  }

  // Fallback only when the profile has no useful handle differentiation.
  const clientName = normalize(profile.clientName ?? "");
  if (!clientName) {
    return false;
  }
  return route.clientNameTokens.some((token) => {
    const n = normalize(token);
    return n.length > 0 && clientName === n;
  });
}

export function buildSocialCaptionSeed(input: {
  clientName?: string;
  shootLocation?: string;
  photoshootType?: string;
}): string {
  const parts = [
    input.clientName?.trim() ? `Client: ${input.clientName.trim()}` : null,
    input.shootLocation?.trim() ? `Location: ${input.shootLocation.trim()}` : null,
    input.photoshootType?.trim() ? `Type: ${input.photoshootType.trim()}` : null,
  ].filter(Boolean);
  if (parts.length === 0) {
    return "Ready for AI caption";
  }
  return `Ready for AI caption — ${parts.join(" · ")}`;
}

/**
 * Booking titles look like "Category - Client - Street, City"
 * (e.g. "Immobilien - NIC by Siebert Immobilien GmbH - Wittbräuckerstr 32, Dortmund").
 * The city is the text after the last comma. Hyphenated names such as
 * "Schwerte-Schwerterheide" stay intact.
 */
export function extractCityFromBookingTitle(title: string | null | undefined): string | null {
  const trimmed = (title ?? "").trim();
  if (!trimmed) {
    return null;
  }
  const commaIndex = trimmed.lastIndexOf(",");
  if (commaIndex < 0) {
    return null;
  }
  const city = trimmed.slice(commaIndex + 1).trim();
  return city.length > 0 ? city : null;
}

/** Immobilien social caption: "New home in Dortmund", or "New home!" when no city parses. */
export function buildImmobilienSocialCaption(bookingTitle: string | null | undefined): string {
  const city = extractCityFromBookingTitle(bookingTitle);
  return city ? `New home in ${city}` : "New home!";
}
