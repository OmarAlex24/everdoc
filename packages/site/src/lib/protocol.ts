import type { EdgeKind, FeatureFlagMaturity, RefEntityKind } from "@everdoc/ir";

/** The semantic protocol palette shared by maps, flow lifelines, reference badges, and filters. */
export const PROTOCOLS = ["rpc", "http", "ipc", "mcp", "cli", "event", "spawn", "route", "import"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export const PROTOCOL_COLORS: Record<Protocol, string> = {
  rpc: "#3B82F6",
  http: "#10B981",
  ipc: "#F59E0B",
  mcp: "#8B5CF6",
  cli: "#06B6D4",
  event: "#F43F5E",
  spawn: "#F97316",
  route: "#14B8A6",
  import: "#64748B",
};

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  rpc: "RPC",
  http: "HTTP",
  ipc: "IPC",
  mcp: "MCP",
  cli: "CLI",
  event: "Events",
  spawn: "Spawn",
  route: "Routes",
  import: "Imports",
};

/** Protocol of a graph edge or flow step. */
export function edgeProtocol(kind: EdgeKind | undefined): Protocol {
  switch (kind) {
    case "rpc":
    case "http":
    case "ipc":
    case "mcp":
      return kind;
    case "spawns":
      return "spawn";
    case "emits":
    case "subscribes":
      return "event";
    case "routes-to":
    case "renders":
      return "route";
    default:
      return "import";
  }
}

/** Protocol a reference entity travels over, when it has one. */
export function entityProtocol(kind: RefEntityKind | string): Protocol | undefined {
  switch (kind) {
    case "rpc":
      return "rpc";
    case "http-route":
      return "http";
    case "ipc-channel":
      return "ipc";
    case "mcp-tool":
    case "mcp-resource":
    case "mcp-prompt":
      return "mcp";
    case "cli-command":
      return "cli";
    case "event":
      return "event";
    case "external-process":
      return "spawn";
    case "route":
      return "route";
    default:
      return undefined;
  }
}

/** Short, uppercase badge text for an entity kind. */
export const KIND_BADGES: Record<RefEntityKind, string> = {
  "cli-command": "CLI",
  "env-var": "ENV",
  rpc: "RPC",
  "http-route": "HTTP",
  "ipc-channel": "IPC",
  "mcp-tool": "MCP",
  "mcp-resource": "MCP",
  "mcp-prompt": "MCP",
  event: "EVENT",
  schema: "SCHEMA",
  "config-file": "CONFIG",
  route: "ROUTE",
  "external-process": "PROC",
};

export const DIFF_GLYPHS = { added: "+", breaking: "!", changed: "~", removed: "−" } as const;
export type DiffMark = keyof typeof DIFF_GLYPHS;

/** Maturity a feature flag declares in source, as a pill label (shared by views and the command palette). */
export const FLAG_MATURITY_LABEL: Record<FeatureFlagMaturity, string> = { experimental: "Experimental", alpha: "Alpha", beta: "Beta" };
