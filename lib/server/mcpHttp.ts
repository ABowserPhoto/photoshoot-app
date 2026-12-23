import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { authorizeMcpRequest } from "@/lib/mcpAuth";
import { createWorkflowMcpServer } from "@/lib/server/mcpServer";

function jsonError(status: number, error: string, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * Stateless Streamable HTTP MCP handler. Auth runs before any JSON-RPC work.
 * Query-string tokens are never accepted.
 */
export async function handleMcpHttpRequest(request: Request): Promise<Response> {
  const auth = authorizeMcpRequest(request);
  if (!auth.ok) {
    return jsonError(auth.status, auth.error);
  }

  if (request.method !== "POST") {
    return jsonError(405, "Method not allowed. Stateless MCP accepts POST only.", {
      Allow: "POST",
    });
  }

  const server = createWorkflowMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
