import assert from "node:assert/strict";
import { test } from "node:test";

import { authorizeMcpRequest, timingSafeEqualUtf8 } from "./mcpAuth.ts";
import { handleMcpHttpRequest } from "./server/mcpHttp.ts";

function requestWithAuth(authorization?: string, url = "https://example.test/api/mcp"): Request {
  const headers = new Headers();
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return new Request(url, { method: "POST", headers });
}

test("timingSafeEqualUtf8 matches equal secrets and rejects length or value mismatches", () => {
  assert.equal(timingSafeEqualUtf8("same-secret", "same-secret"), true);
  assert.equal(timingSafeEqualUtf8("same-secret", "other-secret"), false);
  assert.equal(timingSafeEqualUtf8("short", "much-longer-secret"), false);
});

test("MCP auth returns 503 when WORKFLOW_MCP_API_KEY is unset or empty", () => {
  const unset = authorizeMcpRequest(requestWithAuth("Bearer anything"), {});
  assert.equal(unset.ok, false);
  if (!unset.ok) {
    assert.equal(unset.status, 503);
  }

  const empty = authorizeMcpRequest(requestWithAuth("Bearer anything"), {
    WORKFLOW_MCP_API_KEY: "   ",
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.status, 503);
  }
});

test("MCP auth returns 401 for missing, malformed, or invalid Bearer tokens", () => {
  const env = { WORKFLOW_MCP_API_KEY: "correct-horse-battery" };

  const missing = authorizeMcpRequest(requestWithAuth(), env);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 401);

  const malformed = authorizeMcpRequest(requestWithAuth("Token correct-horse-battery"), env);
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.status, 401);

  const invalid = authorizeMcpRequest(requestWithAuth("Bearer wrong-token"), env);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.status, 401);
});

test("MCP auth accepts a valid Bearer token and ignores query-string tokens", () => {
  const env = { WORKFLOW_MCP_API_KEY: "correct-horse-battery" };
  const valid = authorizeMcpRequest(requestWithAuth("Bearer correct-horse-battery"), env);
  assert.equal(valid.ok, true);

  const queryOnly = authorizeMcpRequest(
    requestWithAuth(undefined, "https://example.test/api/mcp?token=correct-horse-battery"),
    env
  );
  assert.equal(queryOnly.ok, false);
  if (!queryOnly.ok) assert.equal(queryOnly.status, 401);
});

test("MCP HTTP handler returns 503/401 before JSON-RPC and 405 for GET", async () => {
  const previous = process.env.WORKFLOW_MCP_API_KEY;
  try {
    delete process.env.WORKFLOW_MCP_API_KEY;
    const unconfigured = await handleMcpHttpRequest(
      new Request("https://example.test/api/mcp", { method: "POST" })
    );
    assert.equal(unconfigured.status, 503);

    process.env.WORKFLOW_MCP_API_KEY = "mcp-test-key";
    const unauthorized = await handleMcpHttpRequest(
      new Request("https://example.test/api/mcp", { method: "POST" })
    );
    assert.equal(unauthorized.status, 401);

    const getDenied = await handleMcpHttpRequest(
      new Request("https://example.test/api/mcp", {
        method: "GET",
        headers: { authorization: "Bearer mcp-test-key" },
      })
    );
    assert.equal(getDenied.status, 405);
    assert.equal(getDenied.headers.get("Allow"), "POST");
  } finally {
    if (previous === undefined) {
      delete process.env.WORKFLOW_MCP_API_KEY;
    } else {
      process.env.WORKFLOW_MCP_API_KEY = previous;
    }
  }
});
