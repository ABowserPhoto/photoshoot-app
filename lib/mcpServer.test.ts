import assert from "node:assert/strict";
import { test } from "node:test";

import { MCP_TOOL_NAMES } from "./mcpToolNames.ts";
import { handleMcpHttpRequest } from "./server/mcpHttp.ts";

const MCP_HEADERS = {
  authorization: "Bearer mcp-test-key",
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function mcpRpc(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handleMcpHttpRequest(
    new Request("https://example.test/api/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(body),
    })
  );
  const json = (await response.json()) as Record<string, unknown>;
  return { status: response.status, json };
}

test("tools/list returns all 15 MCP tools with input schemas", async () => {
  const previous = process.env.WORKFLOW_MCP_API_KEY;
  process.env.WORKFLOW_MCP_API_KEY = "mcp-test-key";
  try {
    const initialized = await mcpRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mcp-unit-test", version: "1.0.0" },
      },
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.json.jsonrpc, "2.0");

    const listed = await mcpRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    assert.equal(listed.status, 200);
    const result = listed.json.result as { tools?: Array<{ name?: string; inputSchema?: unknown }> };
    const tools = result.tools ?? [];
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [...MCP_TOOL_NAMES].sort());
    assert.equal(tools.length, 15);
    for (const tool of tools) {
      assert.ok(tool.inputSchema, `${tool.name} is missing an input schema`);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.WORKFLOW_MCP_API_KEY;
    } else {
      process.env.WORKFLOW_MCP_API_KEY = previous;
    }
  }
});
