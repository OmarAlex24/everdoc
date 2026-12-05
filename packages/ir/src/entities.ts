import type { Hash, Id, SourceRef } from "./core.js";
import type { CliFlag, Field, TypeShape } from "./shape.js";

export const REF_ENTITY_KINDS = [
  "cli-command",
  "env-var",
  "rpc",
  "http-route",
  "ipc-channel",
  "mcp-tool",
  "mcp-resource",
  "mcp-prompt",
  "event",
  "schema",
  "config-file",
  "route",
  "external-process",
] as const;
export type RefEntityKind = (typeof REF_ENTITY_KINDS)[number];

/** Singular and plural display labels per entity kind, e.g. `["RPC", "RPCs"]`. */
export const REF_ENTITY_KIND_LABELS: Record<RefEntityKind, readonly [singular: string, plural: string]> = {
  "cli-command": ["CLI command", "CLI commands"],
  "env-var": ["env var", "env vars"],
  rpc: ["RPC", "RPCs"],
  "http-route": ["HTTP route", "HTTP routes"],
  "ipc-channel": ["IPC channel", "IPC channels"],
  "mcp-tool": ["MCP tool", "MCP tools"],
  "mcp-resource": ["MCP resource", "MCP resources"],
  "mcp-prompt": ["MCP prompt", "MCP prompts"],
  event: ["event", "events"],
  schema: ["schema", "schemas"],
  "config-file": ["config file", "config files"],
  route: ["UI route", "UI routes"],
  "external-process": ["process", "processes"],
};

/** Display label of an entity kind for `count` items. */
export function refEntityKindLabel(kind: RefEntityKind, count = 1): string {
  return REF_ENTITY_KIND_LABELS[kind][count === 1 ? 0 : 1];
}

/** Scalar metadata extractors may attach without changing the schema. */
export type Attributes = Record<string, string | number | boolean>;

/** Fields shared by every reference entity. */
export interface RefEntityBase<K extends RefEntityKind> {
  id: Id;
  kind: K;
  /** Display name, e.g. `everdoc build`, `DATABASE_URL`, `GET /api/users/:id`. */
  name: string;
  /** Primary definition site. */
  source: SourceRef;
  /** Additional definition or usage sites. */
  usages?: SourceRef[];
  /** Owning workspace ID. */
  workspace?: Id;
  description?: string;
  deprecated?: boolean;
  tags?: string[];
  attributes?: Attributes;
}

export interface CliCommandEntity extends RefEntityBase<"cli-command"> {
  /** Full command path, e.g. `["everdoc", "build"]`. */
  command: string[];
  flags: CliFlag[];
  args: Field[];
}

export interface EnvVarEntity extends RefEntityBase<"env-var"> {
  required?: boolean;
  default?: string;
  type?: TypeShape;
  secret?: boolean;
}

export interface RpcEntity extends RefEntityBase<"rpc"> {
  method: string;
  namespace?: string;
  /** Transport name, e.g. `websocket`, `http`, `trpc`, `effect-rpc`. */
  transport?: string;
  stream?: boolean;
  input?: TypeShape;
  output?: TypeShape;
  error?: TypeShape;
}

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface HttpRouteEntity extends RefEntityBase<"http-route"> {
  method: HttpMethod;
  path: string;
  params?: Field[];
  query?: TypeShape;
  body?: TypeShape;
  response?: TypeShape;
}

export const IPC_DIRECTIONS = ["renderer-to-main", "main-to-renderer", "bidirectional"] as const;
export type IpcDirection = (typeof IPC_DIRECTIONS)[number];

export interface IpcChannelEntity extends RefEntityBase<"ipc-channel"> {
  channel: string;
  direction: IpcDirection;
  payload?: TypeShape;
  response?: TypeShape;
}

export interface McpToolEntity extends RefEntityBase<"mcp-tool"> {
  input?: TypeShape;
  output?: TypeShape;
}

export interface McpResourceEntity extends RefEntityBase<"mcp-resource"> {
  /** URI or URI template. */
  uri: string;
  mimeType?: string;
}

export interface McpPromptEntity extends RefEntityBase<"mcp-prompt"> {
  args: Field[];
}

export interface EventEntity extends RefEntityBase<"event"> {
  /** Bus, emitter, or topic the event travels on. */
  channel?: string;
  payload?: TypeShape;
  emitters?: SourceRef[];
  subscribers?: SourceRef[];
}

export interface SchemaEntity extends RefEntityBase<"schema"> {
  shape: TypeShape;
  /** Precomputed `computeShapeHash(shape)` for fast change detection. */
  shapeHash?: Hash;
}

export const CONFIG_FORMATS = ["json", "jsonc", "yaml", "toml", "ini", "env", "js", "ts", "other"] as const;
export type ConfigFormat = (typeof CONFIG_FORMATS)[number];

export interface ConfigFileEntity extends RefEntityBase<"config-file"> {
  path: string;
  format: ConfigFormat;
  shape?: TypeShape;
}

/** A UI route (page/screen), as opposed to an `http-route`. */
export interface RouteEntity extends RefEntityBase<"route"> {
  path: string;
  /** Router framework, e.g. `tanstack-router`, `next`, `expo-router`. */
  framework?: string;
  params?: Field[];
  layout?: boolean;
}

export const SPAWN_METHODS = ["spawn", "exec", "execFile", "fork", "other"] as const;
export type SpawnMethod = (typeof SPAWN_METHODS)[number];

export interface ExternalProcessEntity extends RefEntityBase<"external-process"> {
  command: string;
  args?: string[];
  via?: SpawnMethod;
}

/** Every documented thing a project exposes, discriminated by `kind`. */
export type RefEntity =
  | CliCommandEntity
  | EnvVarEntity
  | RpcEntity
  | HttpRouteEntity
  | IpcChannelEntity
  | McpToolEntity
  | McpResourceEntity
  | McpPromptEntity
  | EventEntity
  | SchemaEntity
  | ConfigFileEntity
  | RouteEntity
  | ExternalProcessEntity;

/** Narrows a {@link RefEntity} union member by kind. */
export type RefEntityOf<K extends RefEntityKind> = Extract<RefEntity, { kind: K }>;
