/**
 * Privacy-safe labels for MCP traffic (edge telemetry in the Cloudflare worker): the JSON-RPC method
 * of a request and, for `tools/call`, the tool name. Arguments, IDs, and anything else in the body
 * are never read into the result, and names outside a conservative pattern collapse to `other`.
 */

export interface McpRequestLabel {
  /** JSON-RPC method, with the tool for tool calls: `initialize`, `tools/list`, `tools/call:search`. */
  method?: string;
  /** Tool name of a `tools/call` request (`search`, `get_rules`). */
  tool?: string;
}

const NAME = /^[A-Za-z0-9_.\/:-]{1,64}$/;

function safe(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return NAME.test(value) ? value : "other";
}

/** Labels a parsed MCP request body (a JSON-RPC message or batch; the first request in a batch). */
export function describeMcpRequest(body: unknown): McpRequestLabel {
  const message = Array.isArray(body) ? body.find((item) => item && typeof item === "object" && "method" in item) : body;
  if (!message || typeof message !== "object") return {};
  const method = safe((message as { method?: unknown }).method);
  if (!method) return {};
  if (method !== "tools/call") return { method };
  const tool = safe((message as { params?: { name?: unknown } }).params?.name);
  return tool ? { method: `tools/call:${tool}`, tool } : { method };
}
