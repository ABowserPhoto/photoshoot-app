#!/usr/bin/env node
/**
 * Auth proxy in front of a local ComfyUI server.
 *
 * Tailscale Funnel should target this process, not ComfyUI itself.
 * Every request must send `Authorization: Bearer <COMFYUI_API_KEY>`.
 * Set the same COMFYUI_API_KEY on Vercel (server-only, never NEXT_PUBLIC_).
 * Point COMFYUI_URL at the Funnel https address.
 *
 *   COMFYUI_API_KEY=... node scripts/comfy-auth-proxy.mjs
 *
 * Env:
 *   COMFYUI_API_KEY       required shared secret
 *   COMFYUI_UPSTREAM      default http://127.0.0.1:8188
 *   COMFYUI_PROXY_HOST    default 127.0.0.1 (Funnel reaches localhost)
 *   COMFYUI_PROXY_PORT    default 8189
 *
 * Example Funnel:
 *   tailscale funnel 8189
 */

import http from "node:http";
import https from "node:https";
import { timingSafeEqual } from "node:crypto";

const apiKey = process.env.COMFYUI_API_KEY?.trim() ?? "";
if (!apiKey) {
  console.error("COMFYUI_API_KEY is required. Refusing to expose ComfyUI without a shared secret.");
  process.exit(1);
}

const upstreamRaw = (process.env.COMFYUI_UPSTREAM?.trim() || "http://127.0.0.1:8188").replace(/\/+$/, "");
let upstreamUrl;
try {
  upstreamUrl = new URL(upstreamRaw);
} catch {
  console.error("COMFYUI_UPSTREAM is not a valid URL.");
  process.exit(1);
}
if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
  console.error("COMFYUI_UPSTREAM must be http or https.");
  process.exit(1);
}

const host = process.env.COMFYUI_PROXY_HOST?.trim() || "127.0.0.1";
const port = Number(process.env.COMFYUI_PROXY_PORT?.trim() || "8189");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("COMFYUI_PROXY_PORT must be an integer between 1 and 65535.");
  process.exit(1);
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
]);

function authorized(header) {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return false;
  }
  const token = header.slice("Bearer ".length).trim();
  const provided = Buffer.from(token);
  const expected = Buffer.from(apiKey);
  if (provided.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(provided, expected);
}

function forwardHeaders(incoming) {
  const headers = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!value || HOP_BY_HOP.has(name.toLowerCase())) {
      continue;
    }
    headers[name] = value;
  }
  headers.host = upstreamUrl.host;
  return headers;
}

const transport = upstreamUrl.protocol === "https:" ? https : http;

const server = http.createServer((req, res) => {
  if (!authorized(req.headers.authorization)) {
    res.writeHead(401, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "www-authenticate": 'Bearer realm="comfyui"',
    });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  const target = new URL(req.url || "/", upstreamUrl);
  const upstreamReq = transport.request(
    {
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: forwardHeaders(req.headers),
    },
    (upstreamRes) => {
      const headers = { ...upstreamRes.headers };
      delete headers["proxy-authenticate"];
      delete headers["www-authenticate"];
      res.writeHead(upstreamRes.statusCode ?? 502, headers);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("error", () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "ComfyUI is not reachable from the auth proxy." }));
  });

  req.on("aborted", () => {
    upstreamReq.destroy();
  });
  req.pipe(upstreamReq);
});

server.listen(port, host, () => {
  console.log(`ComfyUI auth proxy listening on http://${host}:${port} -> ${upstreamUrl.origin}`);
});
