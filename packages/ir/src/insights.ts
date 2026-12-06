import type { Id, Role, Runtime } from "./core.js";
import type { LayerViolation } from "./diff.js";
import type { RefEntity, RefEntityKind } from "./entities.js";
import { isKeyFlow, rankFlows, type Flow, type GraphEdge, type Workspace } from "./graph.js";
import { makeEntityId } from "./ids.js";
import type { TypeShape } from "./shape.js";
import type { Snapshot } from "./snapshot.js";

/**
 * Deterministic codebase intelligence computed from the IR and git history (no LLM):
 * bug hotspots, temporal coupling, orphan contracts, layer violations, and a reading order.
 */

/** A commit cited as evidence. */
export interface CommitRef {
  sha: string;
  subject: string;
  /** ISO-8601 commit date. */
  date: string;
  pr?: number;
}

export const HOTSPOT_SCOPES = ["files", "workspaces", "entities"] as const;
export type HotspotScope = (typeof HOTSPOT_SCOPES)[number];

/** A file, workspace, or entity that keeps absorbing fixes and reverts. */
export interface Hotspot {
  /** Repository path (files), workspace ID, or entity ID. */
  id: string;
  /** Owning workspace (files and entities). */
  workspace?: Id;
  /** Commits in the analyzed window that touched it. */
  totalCommits: number;
  /** Fix commits (`fix:`, `hotfix`, "fix ...") that touched it. */
  fixCount: number;
  /** Revert commits (`revert:`, `Revert "..."`) that touched it. */
  revertCount: number;
  /** Fixes landing within 48 hours of an earlier fix or revert of the same target (fix-of-fix). */
  followUpFixes: number;
  /** `fixCount / totalCommits`, rounded to 3 decimals. */
  fixDensity: number;
  /** Up to five fix/revert commits, newest first. */
  samples: CommitRef[];
}

export const CO_CHANGE_SCOPES = ["file", "workspace"] as const;
export type CoChangeScope = (typeof CO_CHANGE_SCOPES)[number];

/** Two files or workspaces that repeatedly change in the same commits (temporal coupling). */
export interface CoChange {
  scope: CoChangeScope;
  /** Sorted pair (`a < b`): repository paths for files, workspace IDs for workspaces. */
  a: string;
  b: string;
  coChangeCount: number;
  commitsA: number;
  commitsB: number;
  /** `coChangeCount / min(commitsA, commitsB)`, rounded to 3 decimals. */
  confidence: number;
  /** True when neither side statically imports (files) or depends on (workspaces) the other. */
  hiddenCoupling: boolean;
  /** Up to five shared commits, newest first. */
  samples: CommitRef[];
}

export const ORPHAN_REASONS = ["no-handler", "no-callers"] as const;
export type OrphanReason = (typeof ORPHAN_REASONS)[number];

/** Contract kinds checked for orphans. */
export const ORPHAN_KINDS = ["rpc", "http-route", "ipc-channel", "mcp-tool"] as const satisfies readonly RefEntityKind[];

/** A contract with no implementation, or with no callers where internal callers are expected. */
export interface OrphanContract {
  entity: Id;
  kind: RefEntityKind;
  reason: OrphanReason;
  handlers: number;
  callers: number;
  workspace?: Id;
}

/** A workspaces-view edge pointing up the layer stack (see {@link ROLE_LAYERS}). */
export type LayerEdgeViolation = Omit<LayerViolation, "status">;

export const READING_STEP_KINDS = ["contracts", "core", "apps", "adapters", "flows"] as const;
export type ReadingStepKind = (typeof READING_STEP_KINDS)[number];

/** One step of the suggested onboarding tour. */
export interface ReadingStep {
  /** 1-based position. */
  order: number;
  kind: ReadingStepKind;
  title: string;
  summary: string;
  /** Workspaces to read, most central first. */
  workspaces: Id[];
  /** Key flows that show the step in motion. */
  flows: Id[];
}

/** The commit window hotspots and co-change pairs were computed over. */
export interface InsightsWindow {
  /** Non-merge commits analyzed (newest first from the snapshot commit). */
  commits: number;
  fixes: number;
  reverts: number;
  /** ISO-8601 date of the oldest analyzed commit. */
  from?: string;
  /** ISO-8601 date of the newest analyzed commit. */
  to?: string;
}

export interface Insights {
  window: InsightsWindow;
  hotspots: { files: Hotspot[]; workspaces: Hotspot[]; entities: Hotspot[] };
  coChanges: CoChange[];
  orphans: OrphanContract[];
  layerViolations: LayerEdgeViolation[];
  readingOrder: ReadingStep[];
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * Layer of each role, top (0) to bottom. Dependencies are expected to point down:
 * apps and CLIs → adapters → libraries → contracts. Tooling, tests, and docs sit
 * outside the stack and are never reported.
 */
export const ROLE_LAYERS: Partial<Record<Role, number>> = {
  app: 0,
  server: 0,
  client: 0,
  web: 0,
  desktop: 0,
  mobile: 0,
  cli: 0,
  adapter: 1,
  library: 2,
  shared: 2,
  contracts: 3,
};

/** Roles of deployable apps and entrypoints (layer 0). */
export const APP_ROLES: ReadonlySet<Role> = new Set(["app", "server", "client", "web", "desktop", "mobile", "cli"]);

const WORKSPACES_VIEW = makeEntityId("view", "workspaces");

/**
 * Workspace-to-workspace import edges whose endpoints both have a layered role. Uses uncollapsed
 * workspace edges (`edge.kind === "imports"` between two `workspace` nodes) so family collapsing
 * (which folds a family's `contracts`/`core` members into an `adapter` node) never invents false
 * upward edges. Falls back to `view:workspaces` edges for synthetic snapshots without direct
 * workspace edges.
 */
export function layeredWorkspaceEdges(snapshot: Snapshot): Array<{ edge: GraphEdge; fromRole: Role; toRole: Role }> {
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const workspaceEdges = snapshot.graph.edges.filter(
    (edge) => edge.kind === "imports" && nodes.get(edge.from)?.kind === "workspace" && nodes.get(edge.to)?.kind === "workspace",
  );
  let candidates: GraphEdge[];
  if (workspaceEdges.length > 0) {
    candidates = workspaceEdges;
  } else {
    const view = snapshot.graph.views.find((candidate) => candidate.id === WORKSPACES_VIEW);
    if (!view) return [];
    const byId = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
    candidates = view.edges.map((id) => byId.get(id)).filter((edge): edge is GraphEdge => edge !== undefined);
  }
  const out: Array<{ edge: GraphEdge; fromRole: Role; toRole: Role }> = [];
  for (const edge of candidates) {
    const fromRole = nodes.get(edge.from)?.role;
    const toRole = nodes.get(edge.to)?.role;
    if (!fromRole || !toRole) continue;
    if (ROLE_LAYERS[fromRole] === undefined || ROLE_LAYERS[toRole] === undefined) continue;
    out.push({ edge, fromRole, toRole });
  }
  return out.sort((a, b) => cmp(a.edge.id, b.edge.id));
}

/** Workspace import edges that point up the layer stack. */
export function layerViolations(snapshot: Snapshot): LayerEdgeViolation[] {
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const targetLayer = (id: Id, role: Role): number | undefined => {
    const workspace = workspaces.get(id);
    if (APP_ROLES.has(role) && workspace?.manifest.path.endsWith("Cargo.toml") && workspace.libraryEntrypoint) return ROLE_LAYERS.library;
    return ROLE_LAYERS[role];
  };
  const out: LayerEdgeViolation[] = [];
  for (const { edge, fromRole, toRole } of layeredWorkspaceEdges(snapshot)) {
    const fromLayer = ROLE_LAYERS[fromRole];
    const toLayer = targetLayer(edge.to, toRole);
    if (fromLayer === undefined || toLayer === undefined || fromLayer <= toLayer) continue;
    out.push({ edge: edge.id, from: edge.from, to: edge.to, fromRole, toRole });
  }
  return out.sort((a, b) => cmp(a.edge, b.edge));
}

// ---------------------------------------------------------------------------
// Orphan contracts
// ---------------------------------------------------------------------------

const numberAttr = (entity: RefEntity, key: string): number | undefined => {
  const value = entity.attributes?.[key];
  return typeof value === "number" ? value : undefined;
};

function rpcScopeKey(entity: RefEntity): string {
  const enumName = entity.attributes?.["enum"];
  if (typeof enumName === "string" && enumName.length > 0) return `enum:${entity.workspace ?? entity.source.path}:${enumName}`;
  const transport = entity.kind === "rpc" ? (entity.transport ?? "") : "";
  return `ws:${entity.workspace ?? entity.source.path}:${transport}`;
}

/**
 * RPC protocol scopes (by workspace+transport, or workspace+enum for Rust serde protocols) that
 * behave as one-sided external boundaries: at least two RPCs, none of which has both a handler and
 * a caller inside the repository. Active one-sided methods in such a scope talk to or are called by
 * an external process/service rather than another workspace in this repo.
 */
export function externalRpcScopes(snapshot: Snapshot): Set<string> {
  const stats = new Map<string, { total: number; paired: number }>();
  for (const entity of snapshot.entities) {
    if (entity.kind !== "rpc") continue;
    const handlers = numberAttr(entity, "handlers");
    const callers = numberAttr(entity, "callers");
    if (handlers === undefined || callers === undefined) continue;
    const scope = rpcScopeKey(entity);
    const entry = stats.get(scope) ?? { total: 0, paired: 0 };
    entry.total++;
    if (handlers > 0 && callers > 0) entry.paired++;
    stats.set(scope, entry);
  }
  const external = new Set<string>();
  for (const [scope, entry] of stats) if (entry.total >= 2 && entry.paired === 0) external.add(scope);
  return external;
}

const FFI_EXPORT_TRANSPORTS: ReadonlySet<string> = new Set(["wasm-bindgen", "uniffi", "c-abi"]);

/** True when `entity` is an RPC belonging to an external-boundary scope (see {@link externalRpcScopes}). */
export function isExternalRpcScope(entity: RefEntity, externalScopes: ReadonlySet<string>): boolean {
  return entity.kind === "rpc" && (FFI_EXPORT_TRANSPORTS.has(entity.transport ?? "") || externalScopes.has(rpcScopeKey(entity)));
}

/**
 * Contracts that are not wired end to end, from the handler/caller counts the engine pairs:
 * - `rpc`: no handler, or a handler with no caller for internal protocols; one-sided external
 *   protocol scopes (no method in the scope has both a handler and a caller in-repo) skip active
 *   client-only and server-only methods while still flagging dead (`handlers === 0 && callers === 0`) ones;
 * - `ipc-channel`: no handler, or a handler with no caller (main→renderer pushes skipped by design);
 * - `http-route`, `mcp-tool`: no handler (their callers are usually external clients).
 */
export function findOrphanContracts(snapshot: Snapshot): OrphanContract[] {
  const externalScopes = externalRpcScopes(snapshot);
  const out: OrphanContract[] = [];
  for (const entity of snapshot.entities) {
    if (!(ORPHAN_KINDS as readonly string[]).includes(entity.kind)) continue;
    if (entity.kind === "ipc-channel" && entity.direction === "main-to-renderer") continue;
    const handlers = numberAttr(entity, "handlers");
    const callers = numberAttr(entity, "callers");
    const definitions = numberAttr(entity, "definitions") ?? 0;
    if (handlers === undefined || callers === undefined) continue;
    let reason: OrphanReason | undefined;
    if (entity.kind === "rpc") {
      const external = isExternalRpcScope(entity, externalScopes);
      if (handlers === 0 && (!external || callers === 0)) reason = "no-handler";
      else if (handlers > 0 && callers === 0 && !external) reason = "no-callers";
    } else if (entity.kind === "ipc-channel") {
      if (handlers === 0) reason = "no-handler";
      else if (callers === 0) reason = "no-callers";
    } else if (entity.kind === "http-route") {
      if (handlers === 0 && definitions === 0) reason = "no-handler";
    } else if (handlers === 0 && definitions === 0) {
      reason = "no-handler";
    }
    if (reason) out.push({ entity: entity.id, kind: entity.kind, reason, handlers, callers, ...(entity.workspace ? { workspace: entity.workspace } : {}) });
  }
  return out.sort((a, b) => cmp(a.reason, b.reason) || cmp(a.entity, b.entity));
}

// ---------------------------------------------------------------------------
// Workspace dependency graph
// ---------------------------------------------------------------------------

/** Workspace → workspaces it depends on (manifest dependencies plus workspace import edges). */
export function workspaceDependencies(snapshot: Snapshot): Map<Id, Set<Id>> {
  const ids = new Set(snapshot.workspaces.map((workspace) => workspace.id));
  const deps = new Map<Id, Set<Id>>();
  for (const id of ids) deps.set(id, new Set());
  for (const workspace of snapshot.workspaces) for (const dep of workspace.dependencies) if (ids.has(dep) && dep !== workspace.id) deps.get(workspace.id)?.add(dep);
  for (const edge of snapshot.graph.edges) {
    if (edge.kind !== "imports" || !ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) continue;
    deps.get(edge.from)?.add(edge.to);
  }
  return deps;
}

/** Workspace → workspaces that depend on it (the reverse of {@link workspaceDependencies}). */
export function workspaceDependents(snapshot: Snapshot): Map<Id, Set<Id>> {
  const dependents = new Map<Id, Set<Id>>();
  for (const workspace of snapshot.workspaces) dependents.set(workspace.id, new Set());
  for (const [from, deps] of workspaceDependencies(snapshot)) for (const to of deps) dependents.get(to)?.add(from);
  return dependents;
}

// ---------------------------------------------------------------------------
// Reading order
// ---------------------------------------------------------------------------

const MAX_STEP_WORKSPACES = 4;
const MAX_STEP_FLOWS = 3;
const EXCLUDED_ROLES: ReadonlySet<Role> = new Set(["tooling", "test", "docs"]);
const SERVER_RUNTIMES: ReadonlySet<Runtime> = new Set(["node", "bun", "deno", "worker", "edge"]);

/**
 * A 3–5 step onboarding tour derived from the layer stack: leaf contracts and schemas, the core
 * hubs (servers and the most depended-on libraries), the apps and entrypoints, then adapter and
 * plugin families. Each step cites its most central workspaces and the key flows through them.
 * A "trace the key flows" step is appended while the tour is shorter than three steps.
 */
export function computeReadingOrder(snapshot: Snapshot): ReadingStep[] {
  const workspaces = snapshot.workspaces.filter((workspace) => !EXCLUDED_ROLES.has(workspace.role));
  const deps = workspaceDependencies(snapshot);
  const dependents = workspaceDependents(snapshot);
  const inDegree = (id: Id) => dependents.get(id)?.size ?? 0;
  const outDegree = (id: Id) => deps.get(id)?.size ?? 0;
  const entityCount = new Map<Id, number>();
  for (const entity of snapshot.entities) if (entity.workspace) entityCount.set(entity.workspace, (entityCount.get(entity.workspace) ?? 0) + 1);
  const byCentrality = (a: Workspace, b: Workspace) => inDegree(b.id) - inDegree(a.id) || (entityCount.get(b.id) ?? 0) - (entityCount.get(a.id) ?? 0) || cmp(a.name, b.name);
  const familyMembers = new Set(snapshot.graph.nodes.filter((node) => node.kind === "workspace" && node.parent).map((node) => node.id));

  const nodeWorkspace = new Map(snapshot.graph.nodes.map((node) => [node.id, node.workspace]));
  // Protocol traffic a workspace receives (RPC/HTTP/IPC/MCP edges pointing at it): servers receive the most.
  const inbound = new Map<Id, number>();
  for (const edge of snapshot.graph.edges) {
    if (edge.kind !== "rpc" && edge.kind !== "http" && edge.kind !== "ipc" && edge.kind !== "mcp") continue;
    const ws = nodeWorkspace.get(edge.to);
    if (ws && ws !== nodeWorkspace.get(edge.from)) inbound.set(ws, (inbound.get(ws) ?? 0) + (edge.weight ?? 1));
  }
  const serverLike = (workspace: Workspace) =>
    workspace.role === "server" || (workspace.role === "app" && workspace.runtimes.length > 0 && workspace.runtimes.every((runtime) => SERVER_RUNTIMES.has(runtime)) && (inbound.get(workspace.id) ?? 0) > 0);

  const used = new Set<Id>();
  const take = (ordered: Workspace[], max = MAX_STEP_WORKSPACES) => {
    const chosen = ordered.filter((workspace) => !used.has(workspace.id)).slice(0, max);
    for (const workspace of chosen) used.add(workspace.id);
    return chosen;
  };
  const pick = (candidates: Workspace[]) => take([...candidates].sort(byCentrality));

  const contracts = pick(workspaces.filter((workspace) => workspace.role === "contracts" || ((workspace.role === "shared" || workspace.role === "library") && outDegree(workspace.id) === 0 && inDegree(workspace.id) > 0 && !familyMembers.has(workspace.id))));
  const servers = take(workspaces.filter(serverLike).sort((a, b) => (inbound.get(b.id) ?? 0) - (inbound.get(a.id) ?? 0) || byCentrality(a, b)), 2);
  const hubs = take(
    workspaces.filter((workspace) => (workspace.role === "library" || workspace.role === "shared") && inDegree(workspace.id) >= 3 && outDegree(workspace.id) > 0 && !familyMembers.has(workspace.id)).sort(byCentrality),
    MAX_STEP_WORKSPACES - servers.length,
  );
  const core = [...servers, ...hubs];
  const apps = pick(workspaces.filter((workspace) => APP_ROLES.has(workspace.role)));
  const adapters = pick(workspaces.filter((workspace) => workspace.role === "adapter" || familyMembers.has(workspace.id)));

  const keyFlows = rankFlows(snapshot.flows).filter(isKeyFlow);
  const flowWorkspaces = (flow: Flow) => new Set(flow.steps.flatMap((step) => [nodeWorkspace.get(step.from), nodeWorkspace.get(step.to)]).filter((id): id is Id => id !== undefined));
  const citedFlows = new Set<Id>();
  const flowsThrough = (chosen: Workspace[]) => {
    const ids = new Set(chosen.map((workspace) => workspace.id));
    const flows = keyFlows.filter((flow) => !citedFlows.has(flow.id) && [...flowWorkspaces(flow)].some((id) => ids.has(id))).slice(0, MAX_STEP_FLOWS);
    for (const flow of flows) citedFlows.add(flow.id);
    return flows.map((flow) => flow.id);
  };
  const names = (chosen: Workspace[]) => chosen.map((workspace) => workspace.name).join(", ");

  const steps: Array<Omit<ReadingStep, "order">> = [];
  if (contracts.length > 0) {
    steps.push({ kind: "contracts", title: "Start with the contracts", summary: `Leaf packages that define the shared schemas and protocol contracts everything else imports: ${names(contracts)}.`, workspaces: contracts.map((workspace) => workspace.id), flows: [] });
  }
  if (core.length > 0) {
    steps.push({ kind: "core", title: "Read the core", summary: `${servers.length > 0 ? "The servers that handle the contracts and the most depended-on libraries" : "The most depended-on libraries"}: ${names(core)}.`, workspaces: core.map((workspace) => workspace.id), flows: flowsThrough(core) });
  }
  if (apps.length > 0) {
    steps.push({ kind: "apps", title: "Follow the apps and entrypoints", summary: `Deployable apps and CLIs that wire the core to users: ${names(apps)}.`, workspaces: apps.map((workspace) => workspace.id), flows: flowsThrough(apps) });
  }
  if (adapters.length > 0) {
    steps.push({ kind: "adapters", title: "Skim the adapters and plugin families", summary: `Interchangeable implementations behind shared interfaces: ${names(adapters)}.`, workspaces: adapters.map((workspace) => workspace.id), flows: flowsThrough(adapters) });
  }
  const remaining = keyFlows.filter((flow) => !citedFlows.has(flow.id)).slice(0, MAX_STEP_FLOWS);
  if (steps.length < 3 && remaining.length > 0) {
    steps.push({ kind: "flows", title: "Trace the key flows", summary: "End-to-end execution paths, hop by hop, with the source line of every step.", workspaces: [], flows: remaining.map((flow) => flow.id) });
  }
  return steps.slice(0, 5).map((step, index) => ({ order: index + 1, ...step }));
}

// ---------------------------------------------------------------------------
// Blast radius
// ---------------------------------------------------------------------------

export const CONTRACT_PROTOCOLS = ["rpc", "http", "ipc", "mcp", "cli"] as const;
export type ContractProtocol = (typeof CONTRACT_PROTOCOLS)[number];

const CONTRACT_PROTOCOL_OF: Partial<Record<RefEntityKind, ContractProtocol>> = {
  rpc: "rpc",
  "http-route": "http",
  "ipc-channel": "ipc",
  "mcp-tool": "mcp",
  "mcp-resource": "mcp",
  "mcp-prompt": "mcp",
  "cli-command": "cli",
};

/** What a change to a workspace or entity can reach, from the static dependency graph and usages. */
export interface BlastRadius {
  /** The requested IDs (workspaces and/or entities). */
  targets: Id[];
  /** Workspaces owning the targets (the workspaces themselves for workspace targets). */
  owners: Id[];
  /** Workspaces that depend on, import, call, or handle a target directly. */
  direct: Id[];
  /** Workspaces reached only through other dependents (excludes {@link direct} and owners). */
  transitive: Id[];
  /** App, server, and CLI workspaces among the owners and every dependent. */
  apps: Id[];
  runtimes: Runtime[];
  /** Contracts in the targets' surface: defined in or used from target workspaces, or referencing target entities. */
  contracts: Record<ContractProtocol, number>;
}

/**
 * Blast radius of changing a workspace or entity (or several). Workspace targets reach every
 * workspace that depends on or imports them, transitively. Entity targets reach the workspaces that
 * call, handle, or carry them over protocol edges (and, for schemas, own entities whose shapes
 * reference them), then everything depending on those workspaces.
 */
export function computeBlastRadius(snapshot: Snapshot, target: Id | readonly Id[]): BlastRadius {
  const targets = [...new Set(typeof target === "string" ? [target] : target)].sort(cmp);
  const workspaceIds = new Set(snapshot.workspaces.map((workspace) => workspace.id));
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const unknown = targets.filter((id) => !workspaceIds.has(id) && !entities.has(id));
  if (unknown.length > 0) throw new Error(`Unknown workspace or entity: ${unknown.join(", ")}`);
  const workspaceOf = workspaceOfPath(snapshot.workspaces);
  const nodeWorkspace = new Map(snapshot.graph.nodes.map((node) => [node.id, node.workspace]));
  const dependents = workspaceDependents(snapshot);

  const owners = new Set<Id>();
  const direct = new Set<Id>();
  const surface = new Set<Id>();
  for (const id of targets) {
    if (workspaceIds.has(id)) {
      owners.add(id);
      for (const dependent of dependents.get(id) ?? []) direct.add(dependent);
      for (const entity of snapshot.entities) {
        if (!CONTRACT_PROTOCOL_OF[entity.kind]) continue;
        if (entity.workspace === id || entity.usages?.some((ref) => workspaceOf(ref.path) === id)) surface.add(entity.id);
      }
      continue;
    }
    const entity = entities.get(id) as RefEntity;
    const owner = entity.workspace ?? workspaceOf(entity.source.path);
    if (owner) owners.add(owner);
    if (CONTRACT_PROTOCOL_OF[entity.kind]) surface.add(entity.id);
    for (const ref of entity.usages ?? []) {
      const ws = workspaceOf(ref.path);
      if (ws) direct.add(ws);
    }
    for (const edge of snapshot.graph.edges) {
      if (edge.via !== id && !edge.entities?.includes(id)) continue;
      for (const node of [edge.from, edge.to]) {
        const ws = nodeWorkspace.get(node);
        if (ws) direct.add(ws);
      }
    }
  }
  // Entities whose shapes reference an entity target (e.g. RPCs carrying a schema), in one pass.
  const entityTargets = new Set(targets.filter((id) => entities.has(id)));
  if (entityTargets.size > 0) {
    for (const other of snapshot.entities) {
      if (entityTargets.has(other.id) || !entityShapes(other).some((shape) => shapeReferencesAny(shape, entityTargets))) continue;
      if (CONTRACT_PROTOCOL_OF[other.kind]) surface.add(other.id);
      const ws = other.workspace ?? workspaceOf(other.source.path);
      if (ws) direct.add(ws);
      for (const ref of other.usages ?? []) {
        const usage = workspaceOf(ref.path);
        if (usage) direct.add(usage);
      }
    }
  }
  for (const owner of owners) direct.delete(owner);

  const transitive = new Set<Id>();
  const queue = [...direct];
  while (queue.length > 0) {
    const current = queue.shift() as Id;
    for (const next of dependents.get(current) ?? []) {
      if (owners.has(next) || direct.has(next) || transitive.has(next)) continue;
      transitive.add(next);
      queue.push(next);
    }
  }

  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const reached = [...owners, ...direct, ...transitive].map((id) => byId.get(id)).filter((workspace): workspace is Workspace => workspace !== undefined);
  const apps = reached.filter((workspace) => APP_ROLES.has(workspace.role)).map((workspace) => workspace.id);
  const runtimes = new Set<Runtime>();
  for (const workspace of reached) if (APP_ROLES.has(workspace.role)) for (const runtime of workspace.runtimes) if (runtime !== "unknown") runtimes.add(runtime);
  const contracts = Object.fromEntries(CONTRACT_PROTOCOLS.map((protocol) => [protocol, 0])) as Record<ContractProtocol, number>;
  for (const id of surface) {
    const protocol = CONTRACT_PROTOCOL_OF[(entities.get(id) as RefEntity).kind];
    if (protocol) contracts[protocol]++;
  }
  return {
    targets,
    owners: [...owners].sort(cmp),
    direct: [...direct].sort(cmp),
    transitive: [...transitive].sort(cmp),
    apps: [...new Set(apps)].sort(cmp),
    runtimes: [...runtimes].sort(cmp),
    contracts,
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Workspace owning a repository path: the longest matching workspace directory (`.` matches everything). */
export function workspaceOfPath(workspaces: readonly Workspace[]): (path: string) => Id | undefined {
  const sorted = [...workspaces].sort((a, b) => b.path.length - a.path.length || cmp(a.path, b.path));
  return (path) => sorted.find((workspace) => workspace.path === "." || path === workspace.path || path.startsWith(`${workspace.path}/`))?.id;
}

/** Every TypeShape an entity carries (payloads, inputs, outputs, schema bodies). */
export function entityShapes(entity: RefEntity): TypeShape[] {
  const shapes: Array<TypeShape | undefined> = [];
  switch (entity.kind) {
    case "rpc":
      shapes.push(entity.input, entity.output, entity.error);
      break;
    case "mcp-tool":
      shapes.push(entity.input, entity.output);
      break;
    case "http-route":
      shapes.push(entity.query, entity.body, entity.response);
      break;
    case "ipc-channel":
      shapes.push(entity.payload, entity.response);
      break;
    case "schema":
      shapes.push(entity.shape);
      break;
    case "event":
      shapes.push(entity.payload);
      break;
    case "config-file":
      shapes.push(entity.shape);
      break;
    default:
      break;
  }
  return shapes.filter((shape): shape is TypeShape => shape !== undefined);
}

/** True when `shape` contains a `ref` to the entity `target`. */
export function shapeReferences(shape: TypeShape, target: Id): boolean {
  return shapeReferencesAny(shape, new Set([target]));
}

/** True when `shape` contains a `ref` to any entity in `targets`. */
export function shapeReferencesAny(shape: TypeShape, targets: ReadonlySet<Id>): boolean {
  switch (shape.kind) {
    case "ref":
      return shape.target !== undefined && targets.has(shape.target);
    case "array":
      return shapeReferencesAny(shape.element, targets);
    case "tuple":
      return shape.elements.some((element) => shapeReferencesAny(element, targets));
    case "record":
      return shapeReferencesAny(shape.key, targets) || shapeReferencesAny(shape.value, targets);
    case "object":
      return shape.fields.some((field) => shapeReferencesAny(field.type, targets)) || (shape.additional !== undefined && shapeReferencesAny(shape.additional, targets));
    case "union":
    case "intersection":
      return shape.members.some((member) => shapeReferencesAny(member, targets));
    default:
      return false;
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
