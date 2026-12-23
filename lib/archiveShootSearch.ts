/**
 * Client-side archive search for workflow shoots.
 * All archived rows are already loaded with the board, so filtering stays local.
 */

export type ArchiveSearchableShoot = {
  id?: string | null;
  taskTitle?: string | null;
  companyName?: string | null;
  contactFirstName?: string | null;
  contactLastName?: string | null;
  email?: string | null;
  emailCc?: string | null;
  phone?: string | null;
  street?: string | null;
  zipCode?: string | null;
  city?: string | null;
  country?: string | null;
  addressSupplement?: string | null;
  shootLocation?: string | null;
  localFolderName?: string | null;
  localOpenPath?: string | null;
  photoshootType?: string | null;
  photoshootDate?: string | null;
  formattedPhotoshootDate?: string | null;
  dueDate?: string | null;
  completedAt?: string | null;
  galleryLink?: string | null;
  invoiceEmailAddress?: string | null;
  workflowStatus?: string | null;
};

const EN_MONTHS_SHORT = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;

const EN_MONTHS_LONG = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

const DE_MONTHS = [
  "januar",
  "februar",
  "märz",
  "april",
  "mai",
  "juni",
  "juli",
  "august",
  "september",
  "oktober",
  "november",
  "dezember",
] as const;

function pushText(parts: string[], value: string | null | undefined): void {
  if (typeof value !== "string") {
    return;
  }
  const trimmed = value.trim();
  if (trimmed) {
    parts.push(trimmed);
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function collectDateSearchParts(value: string | null | undefined): string[] {
  if (typeof value !== "string") {
    return [];
  }
  const raw = value.trim();
  if (!raw) {
    return [];
  }

  const parts = [raw];
  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;

  const isoMatch = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const germanMatch = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    if (germanMatch) {
      day = Number(germanMatch[1]);
      month = Number(germanMatch[2]);
      year = Number(germanMatch[3]);
    } else {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        year = parsed.getFullYear();
        month = parsed.getMonth() + 1;
        day = parsed.getDate();
      }
    }
  }

  if (
    year == null ||
    month == null ||
    day == null ||
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return parts;
  }

  const yearText = String(year);
  const monthPadded = pad2(month);
  const dayPadded = pad2(day);
  const monthPlain = String(month);
  const dayPlain = String(day);
  const monthIndex = month - 1;

  parts.push(
    yearText,
    `${yearText}-${monthPadded}`,
    `${yearText}-${monthPlain}`,
    `${monthPadded}.${yearText}`,
    `${monthPlain}.${yearText}`,
    `${dayPadded}.${monthPadded}.${yearText}`,
    `${dayPlain}.${monthPlain}.${yearText}`,
    `${dayPadded}.${monthPadded}.`,
    `${dayPlain}.${monthPlain}.`,
    `${yearText}${monthPadded}${dayPadded}`,
    `${yearText}-${monthPadded}-${dayPadded}`
  );

  if (monthIndex >= 0 && monthIndex < 12) {
    parts.push(EN_MONTHS_SHORT[monthIndex], EN_MONTHS_LONG[monthIndex], DE_MONTHS[monthIndex]);
    if (month === 3) {
      parts.push("mär", "maerz");
    }
  }

  return parts;
}

export function tokenizeArchiveSearchQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function buildArchiveSearchHaystack(shoot: ArchiveSearchableShoot): string {
  const parts: string[] = [];

  pushText(parts, shoot.id);
  pushText(parts, shoot.taskTitle);
  pushText(parts, shoot.companyName);
  pushText(parts, shoot.contactFirstName);
  pushText(parts, shoot.contactLastName);
  pushText(
    parts,
    [shoot.contactFirstName, shoot.contactLastName]
      .map((part) => (typeof part === "string" ? part.trim() : ""))
      .filter(Boolean)
      .join(" ")
  );
  pushText(parts, shoot.email);
  pushText(parts, shoot.emailCc);
  pushText(parts, shoot.invoiceEmailAddress);
  pushText(parts, shoot.phone);
  pushText(parts, shoot.street);
  pushText(parts, shoot.zipCode);
  pushText(parts, shoot.city);
  pushText(parts, shoot.country);
  pushText(parts, shoot.addressSupplement);
  pushText(parts, shoot.shootLocation);
  pushText(parts, shoot.localFolderName);
  pushText(parts, shoot.localOpenPath);
  pushText(parts, shoot.photoshootType);
  pushText(parts, shoot.galleryLink);
  pushText(parts, shoot.workflowStatus);
  pushText(parts, shoot.formattedPhotoshootDate);

  parts.push(
    ...collectDateSearchParts(shoot.photoshootDate),
    ...collectDateSearchParts(shoot.formattedPhotoshootDate),
    ...collectDateSearchParts(shoot.dueDate),
    ...collectDateSearchParts(shoot.completedAt)
  );

  return parts.join(" ").toLowerCase();
}

export function archiveShootMatchesQuery(shoot: ArchiveSearchableShoot, query: string): boolean {
  const tokens = tokenizeArchiveSearchQuery(query);
  if (tokens.length === 0) {
    return true;
  }
  const haystack = buildArchiveSearchHaystack(shoot);
  return tokens.every((token) => haystack.includes(token));
}

export function filterArchivedShoots<T extends ArchiveSearchableShoot>(
  shoots: readonly T[],
  query: string
): T[] {
  const tokens = tokenizeArchiveSearchQuery(query);
  if (tokens.length === 0) {
    return [...shoots];
  }
  return shoots.filter((shoot) => {
    const haystack = buildArchiveSearchHaystack(shoot);
    return tokens.every((token) => haystack.includes(token));
  });
}
