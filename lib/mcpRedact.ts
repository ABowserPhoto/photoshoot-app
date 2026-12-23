const TOKEN_KEY_RE =
  /^(access_token|refresh_token|page_access_token|pageAccessToken|accessToken|refreshToken)$/i;

const TOKENISH_KEY_RE = /(^|_)(access_token|refresh_token|client_secret|app_secret)$/i;

const PLATFORM_SECRET_PREFIX_RE = /^(tiktok_|linkedin_)/i;

const PLATFORM_PUBLIC_KEYS = new Set([
  "tiktok_username",
  "tiktok_display_name",
  "tiktok_open_id",
  "tiktok_scope",
  "linkedin_member_id",
  "linkedin_scope",
]);

export function isSecretFieldName(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (PLATFORM_PUBLIC_KEYS.has(trimmed)) return false;
  if (TOKEN_KEY_RE.test(trimmed) || TOKENISH_KEY_RE.test(trimmed)) return true;
  if (PLATFORM_SECRET_PREFIX_RE.test(trimmed) && /token|secret|password/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Deep-clone JSON-like values while stripping OAuth/token fields.
 * Public handles and display names are preserved.
 */
export function redactSecrets<T>(value: T): T {
  return redactUnknown(value) as T;
}

function redactUnknown(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactUnknown(entry));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }

  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(input)) {
    if (isSecretFieldName(key)) {
      continue;
    }
    output[key] = redactUnknown(nested);
  }
  return output;
}

export function jsonContainsSecret(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => jsonContainsSecret(entry));
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretFieldName(key)) return true;
    if (jsonContainsSecret(nested)) return true;
  }
  return false;
}
