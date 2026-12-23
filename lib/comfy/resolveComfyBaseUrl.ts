/**
 * ComfyUI base URL for the hosted app and the local worker.
 * Vercel is configured with COMFYUI_URL. Older routes only read COMFYUI_BASE_URL
 * and therefore called 127.0.0.1 from the serverless function.
 */
export function resolveComfyBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.COMFYUI_BASE_URL?.trim() || env.COMFYUI_URL?.trim() || "";
  const raw = explicit || "http://127.0.0.1:8188";
  return raw.replace(/\/+$/, "");
}

export function comfyUrlIsConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.COMFYUI_BASE_URL?.trim() || env.COMFYUI_URL?.trim());
}

export function comfyUrlIsLoopback(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/** Hosted Workflow talks to ComfyUI over COMFYUI_URL (Tailscale Funnel), not a local disk. */
export function comfyRunsRemotely(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!comfyUrlIsConfigured(env)) {
    return false;
  }
  return !comfyUrlIsLoopback(resolveComfyBaseUrl(env));
}
