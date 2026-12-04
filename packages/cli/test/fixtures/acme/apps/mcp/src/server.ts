import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const server = new McpServer({ name: "acme", version: "1.0.0" });

server.tool("search_users", "Search users by name", { query: z.string() }, async ({ query }) => ({
  content: [{ type: "text", text: query }],
}));

server.registerTool(
  "create_user",
  { description: "Create a user", inputSchema: { name: z.string(), email: z.string().optional() } },
  async ({ name }) => ({ content: [{ type: "text", text: name }] }),
);

server.registerPrompt("summarize_user", { description: "Summarize a user", argsSchema: { id: z.string() } }, ({ id }) => ({
  messages: [{ role: "user", content: { type: "text", text: id } }],
}));
