export const MCP_DEFAULT_LIMIT = 50;
export const MCP_MAX_LIMIT = 200;

export function clampMcpLimit(value: unknown, fallback = MCP_DEFAULT_LIMIT): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(MCP_MAX_LIMIT, Math.max(1, Math.round(parsed)));
}
