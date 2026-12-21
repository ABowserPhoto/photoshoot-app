import { timingSafeEqual } from "node:crypto";

export type McpAuthSuccess = { ok: true };
export type McpAuthFailure = { ok: false; status: 401 | 503; error: string };
export type McpAuthResult = McpAuthSuccess | McpAuthFailure;

const BEARER_PREFIX = /^Bearer\s+/i;

/**
 * Constant-time string compare that never throws on length mismatch.
 * Both sides are copied into equal-length buffers before `timingSafeEqual`.
 */
export function timingSafeEqualUtf8(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  const length = Math.max(leftBuf.length, rightBuf.length, 1);
  const paddedLeft = Buffer.alloc(length);
  const paddedRight = Buffer.alloc(length);
  leftBuf.copy(paddedLeft);
  rightBuf.copy(paddedRight);
  const equal = timingSafeEqual(paddedLeft, paddedRight);
  return equal && leftBuf.length === rightBuf.length;
}

export function readWorkflowMcpApiKey(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const value = env.WORKFLOW_MCP_API_KEY?.trim() ?? "";
  return value ? value : null;
}

/**
 * Bearer-only MCP auth. Query-string tokens are ignored even if present.
 */
export function authorizeMcpRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env
): McpAuthResult {
  const expected = readWorkflowMcpApiKey(env);
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: "MCP endpoint is not configured. Set WORKFLOW_MCP_API_KEY.",
    };
  }

  const header = request.headers.get("authorization") ?? "";
  if (!BEARER_PREFIX.test(header)) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const supplied = header.replace(BEARER_PREFIX, "").trim();
  if (!supplied || !timingSafeEqualUtf8(supplied, expected)) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  return { ok: true };
}
