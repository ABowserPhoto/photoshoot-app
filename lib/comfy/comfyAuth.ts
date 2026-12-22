import { resolveComfyBaseUrl } from "@/lib/comfy/resolveComfyBaseUrl";

/**
 * Server-only bearer token for the ComfyUI auth proxy.
 * Read COMFYUI_API_KEY at request time. Never prefix it with NEXT_PUBLIC_.
 */
export function comfyApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return env.COMFYUI_API_KEY?.trim() ?? "";
}

export function comfyAuthHeaders(env: NodeJS.ProcessEnv = process.env): { Authorization: string } | Record<string, never> {
  const key = comfyApiKey(env);
  if (!key) {
    return {};
  }
  return { Authorization: `Bearer ${key}` };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

export function isComfyRequestUrl(input: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const base = resolveComfyBaseUrl(env);
  try {
    const target = new URL(input);
    const comfy = new URL(base);
    if (target.origin !== comfy.origin) {
      return false;
    }
    const basePath = comfy.pathname.replace(/\/+$/, "");
    if (!basePath) {
      return true;
    }
    return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
  } catch {
    return input.startsWith(base);
  }
}

/**
 * Attach the bearer token only when the request targets ComfyUI and the key is set.
 * Local Electron (no key, or 127.0.0.1 without a proxy) sends the request unchanged.
 */
export function applyComfyAuth(
  input: RequestInfo | URL,
  init: RequestInit = {},
  env: NodeJS.ProcessEnv = process.env
): RequestInit {
  const key = comfyApiKey(env);
  if (!key || !isComfyRequestUrl(requestUrl(input), env)) {
    return init;
  }
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) {
    headers.set("Authorization", `Bearer ${key}`);
  }
  return { ...init, headers };
}
