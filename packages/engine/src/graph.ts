import {
  makeEdgeId,
  makeEntityId,
  type EdgeKind,
  type GraphEdge,
  type GraphNode,
  type GraphView,
  type Id,
  type RefEntity,
  type Runtime,
  type SourceRef,
  type Workspace,
} from "@everdoc/ir";
import type { ResolvedConfig, TraceCall } from "@everdoc/sdk";
import picomatch from "picomatch";
import type { Family } from "./families.js";

/** A file-level import between two analyzed modules. */
export interface FileImport {
  from: string;
  to: string;
  line: number;
}

/** An entity link with its resolved workspace and file runtime. */
export interface ResolvedLink {
  entity: Id;
  kind: RefEntity["kind"];
  role: "define" | "handle" | "call" | "emit" | "subscribe" | "read" | "write" | "spawn";
  source: SourceRef;
  workspace?: Id;
  /** Target label for `spawn` links (the spawned command). */
  target?: string;
  /** RPC transport or HTTP framework of the linked entity, when known. */
  transport?: string;
  framework?: string;
  /** Calls made by the handler, pre-traced by the extractor (languages the engine does not evaluate). */
  calls?: TraceCall[];
}

export interface GraphInput {
  config: ResolvedConfig;
  workspaces: readonly Workspace[];
  families: readonly Family[];
  /** Workspace owning a path. */
  workspaceOf(path: string): Workspace | undefined;
  /** Runtime of a file, when its workspace hosts several runtimes. */
  fileRuntime(path: string): Runtime | undefined;
  /** Analyzed files per workspace id. */
  filesByWorkspace: ReadonlyMap<Id, readonly string[]>;
  imports: readonly FileImport[];
  links: readonly ResolvedLink[];
  entities: ReadonlyMap<Id, RefEntity>;
}

export interface BuiltGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  views: GraphView[];
  /** Module (directory) node of a file, for flows. */
  moduleNodeOf(path: string): Id | undefined;
  /** System-level host nodes of a source location, for flows. */
  hostNodesOf(path: string): Id[];
  externalNode(label: string): Id;
  /** Workspace a node belongs to (itself for workspace nodes). */
  workspaceOfNode(id: Id): Id | undefined;
  nodes_: Map<Id, GraphNode>;
}

/** Edge kind used for protocol edges of each entity kind. */
export const PROTOCOL_EDGE: Partial<Record<RefEntity["kind"], EdgeKind>> = {
  rpc: "rpc",
  "http-route": "http",
  "ipc-channel": "ipc",
  "mcp-tool": "mcp",
  "mcp-resource": "mcp",
  "mcp-prompt": "mcp",
  "external-process": "spawns",
  event: "emits",
};

const MAX_MODULE_NODES = 40;
const UBIQUITOUS_RATIO = 0.6;
const MAX_EXTERNAL_PROCESSES = 16;
const MODULE_ROOTS = new Set(["src", "lib", "app", "source", "packages"]);

export function moduleKey(workspace: Workspace, path: string): string {
  const rel = workspace.path === "." ? path : path.slice(workspace.path.length + 1);
  const parts = rel.split("/");
  if (parts.length > 2 && MODULE_ROOTS.has(parts[0] as string)) return `${parts[0]}/${parts[1]}`;
  if (parts.length > 1) return parts[0] as string;
  return "(root)";
}

export function buildGraph(input: GraphInput): BuiltGraph {
  const nodes = new Map<Id, GraphNode>();
  const edges = new Map<Id, GraphEdge>();
  const workspaceById = new Map(input.workspaces.map((workspace) => [workspace.id, workspace]));
  const groupMatchers = input.config.groups.map((group) => ({ name: group.name, match: picomatch(group.match, { dot: true }) }));
  const groupOf = (workspace: Workspace): string | undefined =>
    groupMatchers.find((group) => group.match(workspace.path) || group.match(workspace.name))?.name;

  const familyOf = new Map<Id, Family>();
  for (const family of input.families) for (const member of family.members) familyOf.set(member, family);
  const familyId = (family: Family) => makeEntityId("family", family.stem);

  // Workspace and family nodes.
  for (const workspace of input.workspaces) {
    const family = familyOf.get(workspace.id);
    const group = groupOf(workspace);
    const node: GraphNode = {
      id: workspace.id,
      kind: "workspace",
      label: workspace.name,
      workspace: workspace.id,
      role: workspace.role,
      weight: input.filesByWorkspace.get(workspace.id)?.length ?? 0,
      source: workspace.manifest,
    };
    if (group) node.group = group;
    if (workspace.runtimes[0]) node.runtime = workspace.runtimes[0];
    if (family) node.parent = familyId(family);
    nodes.set(node.id, node);
  }
  for (const family of input.families) {
    const members = family.members.map((id) => workspaceById.get(id)).filter((w): w is Workspace => w !== undefined);
    const groups = new Set(members.map(groupOf));
    const roles = new Map<string, number>();
    for (const member of members) roles.set(member.role, (roles.get(member.role) ?? 0) + 1);
    const role = [...roles.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
    const node: GraphNode = {
      id: familyId(family),
      kind: "family",
      label: `${family.stem}-*`,
      weight: members.reduce((sum, member) => sum + (input.filesByWorkspace.get(member.id)?.length ?? 0), 0),
    };
    const group = groups.size === 1 ? [...groups][0] : undefined;
    if (group) node.group = group;
    if (role) node.role = role as GraphNode["role"];
    nodes.set(node.id, node);
  }

  // Module (directory) nodes.
  const moduleOfFile = new Map<string, Id>();
  for (const workspace of input.workspaces) {
    const files = input.filesByWorkspace.get(workspace.id) ?? [];
    const counts = new Map<string, number>();
    for (const file of files) {
      const key = moduleKey(workspace, file);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const kept = new Set(ranked.slice(0, ranked.length > MAX_MODULE_NODES ? MAX_MODULE_NODES - 1 : MAX_MODULE_NODES).map(([key]) => key));
    for (const file of files) {
      const raw = moduleKey(workspace, file);
      const key = kept.has(raw) ? raw : "(other)";
      const id = makeEntityId("module", workspace.name, key);
      moduleOfFile.set(file, id);
      if (!nodes.has(id)) {
        nodes.set(id, { id, kind: "module", label: key, workspace: workspace.id, parent: workspace.id, weight: 0 });
      }
      (nodes.get(id) as GraphNode).weight = ((nodes.get(id) as GraphNode).weight ?? 0) + 1;
    }
  }

  const addEdge = (from: Id, kind: EdgeKind, to: Id, weight: number, extra: Partial<GraphEdge> = {}): Id => {
    const id = makeEdgeId(from, kind, to);
    const existing = edges.get(id);
    if (existing) {
      existing.weight = (existing.weight ?? 0) + weight;
    } else {
      edges.set(id, { id, from, to, kind, weight, ...extra });
    }
    return id;
  };

  // Import edges: workspace → workspace, module → module (same workspace), module → workspace.
  const wsImportEdges = new Set<Id>();
  const moduleEdgesByWorkspace = new Map<Id, Set<Id>>();
  for (const edge of input.imports) {
    const fromWs = input.workspaceOf(edge.from);
    const toWs = input.workspaceOf(edge.to);
    if (!fromWs || !toWs) continue;
    const fromModule = moduleOfFile.get(edge.from);
    const toModule = moduleOfFile.get(edge.to);
    if (fromWs.id !== toWs.id) {
      wsImportEdges.add(addEdge(fromWs.id, "imports", toWs.id, 1));
      if (fromModule) {
        const id = addEdge(fromModule, "imports", toWs.id, 1);
        let set = moduleEdgesByWorkspace.get(fromWs.id);
        if (!set) moduleEdgesByWorkspace.set(fromWs.id, (set = new Set()));
        set.add(id);
      }
    } else if (fromModule && toModule && fromModule !== toModule) {
      const id = addEdge(fromModule, "imports", toModule, 1);
      let set = moduleEdgesByWorkspace.get(fromWs.id);
      if (!set) moduleEdgesByWorkspace.set(fromWs.id, (set = new Set()));
      set.add(id);
    }
  }

  // Family-level (collapsed) import edges.
  const collapse = (id: Id): Id => {
    const family = familyOf.get(id);
    return family ? familyId(family) : id;
  };
  const collapsedEdges = new Set<Id>();
  for (const edgeId of [...wsImportEdges].sort()) {
    const edge = edges.get(edgeId) as GraphEdge;
    const from = collapse(edge.from);
    const to = collapse(edge.to);
    if (from === to) continue;
    if (from === edge.from && to === edge.to) collapsedEdges.add(edgeId);
    else collapsedEdges.add(addEdge(from, "imports", to, edge.weight ?? 1));
  }

  // Workspace dependency closure (for lifting library endpoints to their host apps).
  const dependents = new Map<Id, Set<Id>>();
  for (const edgeId of wsImportEdges) {
    const edge = edges.get(edgeId) as GraphEdge;
    let set = dependents.get(edge.to);
    if (!set) dependents.set(edge.to, (set = new Set()));
    set.add(edge.from);
  }
  for (const workspace of input.workspaces) {
    for (const dep of workspace.dependencies) {
      let set = dependents.get(dep);
      if (!set) dependents.set(dep, (set = new Set()));
      set.add(workspace.id);
    }
  }
  const isHostRole = (workspace: Workspace) => workspace.role === "app" || workspace.role === "cli";
  const hostCache = new Map<Id, Id[]>();
  const hostWorkspaces = (id: Id): Id[] => {
    const cached = hostCache.get(id);
    if (cached) return cached;
    const workspace = workspaceById.get(id);
    if (!workspace) return [];
    if (isHostRole(workspace)) {
      hostCache.set(id, [id]);
      return [id];
    }
    const seen = new Set<Id>([id]);
    const queue = [id];
    const hosts = new Set<Id>();
    while (queue.length > 0) {
      const current = queue.shift() as Id;
      for (const dependent of [...(dependents.get(current) ?? [])].sort()) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        const dependentWorkspace = workspaceById.get(dependent);
        if (!dependentWorkspace) continue;
        if (isHostRole(dependentWorkspace) && dependentWorkspace.role === "app") hosts.add(dependent);
        else queue.push(dependent);
      }
    }
    const result = hosts.size > 0 ? [...hosts].sort() : [id];
    hostCache.set(id, result);
    return result;
  };

  const splitRuntimes = (workspace: Workspace) =>
    workspace.runtimes.filter((runtime) => runtime === "electron-main" || runtime === "electron-preload").length >= 2;
  const runtimeNode = (workspace: Workspace, runtime: Runtime): Id => {
    const id = makeEntityId("module", workspace.name, `runtime:${runtime}`);
    if (!nodes.has(id)) {
      nodes.set(id, { id, kind: "module", label: `${workspace.name} (${runtime})`, workspace: workspace.id, parent: workspace.id, runtime, role: workspace.role });
    }
    return id;
  };
  const hostNodesOf = (path: string): Id[] => {
    const workspace = input.workspaceOf(path);
    if (!workspace) return [];
    if (isHostRole(workspace) && splitRuntimes(workspace)) {
      const runtime = input.fileRuntime(path) ?? (workspace.runtimes.includes("electron-main") ? "electron-main" : (workspace.runtimes[0] as Runtime));
      return [runtimeNode(workspace, runtime)];
    }
    return hostWorkspaces(workspace.id);
  };

  const externalNode = (label: string): Id => {
    const id = makeEntityId("external", label);
    if (!nodes.has(id)) nodes.set(id, { id, kind: "external", label });
    return id;
  };

  // Protocol edges between hosts, aggregated per (from, kind, to).
  const linksByEntity = new Map<Id, ResolvedLink[]>();
  for (const link of input.links) {
    let list = linksByEntity.get(link.entity);
    if (!list) linksByEntity.set(link.entity, (list = []));
    list.push(link);
  }
  const spawnCounts = new Map<string, number>();
  for (const link of input.links) if (link.role === "spawn" && link.target) spawnCounts.set(link.target, (spawnCounts.get(link.target) ?? 0) + 1);
  const topSpawns = new Set(
    [...spawnCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_EXTERNAL_PROCESSES).map(([name]) => name),
  );

  const protocol = new Map<Id, { from: Id; to: Id; kind: EdgeKind; entities: Map<Id, number>; sources: SourceRef[] }>();
  const addProtocol = (from: Id, kind: EdgeKind, to: Id, entity: Id, source: SourceRef) => {
    if (from === to) return;
    const id = makeEdgeId(from, kind, to);
    let entry = protocol.get(id);
    if (!entry) protocol.set(id, (entry = { from, to, kind, entities: new Map(), sources: [] }));
    entry.entities.set(entity, (entry.entities.get(entity) ?? 0) + 1);
    if (entry.sources.length < 8) entry.sources.push(source);
  };
  for (const [entityId, links] of [...linksByEntity.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const entity = input.entities.get(entityId);
    if (!entity) continue;
    const kind = PROTOCOL_EDGE[entity.kind];
    if (!kind) continue;
    if (entity.kind === "external-process") {
      for (const link of links) {
        if (link.role !== "spawn") continue;
        const target = externalNode(link.target && topSpawns.has(link.target) ? link.target : "processes");
        for (const host of hostNodesOf(link.source.path)) addProtocol(host, "spawns", target, entityId, link.source);
      }
      continue;
    }
    if (entity.kind === "event") continue;
    const handlerLinks = links.filter((link) => link.role === "handle");
    const servers = (handlerLinks.length > 0 ? handlerLinks : links.filter((link) => link.role === "define" && workspaceById.get(link.workspace ?? "")?.role !== "contracts"))
      .flatMap((link) => hostNodesOf(link.source.path));
    const callers = links.filter((link) => link.role === "call");
    const serverSet = [...new Set(servers)].sort();
    if (serverSet.length === 0) continue;
    if (callers.length === 0) {
      const external = entity.kind.startsWith("mcp-") ? externalNode("mcp-client") : entity.kind === "http-route" ? externalNode("http-client") : undefined;
      if (external) for (const server of serverSet) addProtocol(external, kind, server, entityId, entity.source);
      continue;
    }
    for (const caller of callers) {
      for (const host of hostNodesOf(caller.source.path)) for (const server of serverSet) addProtocol(host, kind, server, entityId, caller.source);
    }
  }
  const protocolEdges: Id[] = [];
  for (const [id, entry] of [...protocol.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // Representative entity: most used, preferring specific names over catch-alls (`*`).
    const catchAll = (id: Id) => (input.entities.get(id)?.name.includes("*") ? 1 : 0);
    const ranked = [...entry.entities.entries()].sort((a, b) => b[1] - a[1] || catchAll(a[0]) - catchAll(b[0]) || (a[0] < b[0] ? -1 : 1));
    const noun = entry.kind === "spawns" ? "process" : entry.kind === "http" ? "route" : entry.kind === "ipc" ? "channel" : entry.kind === "mcp" ? "tool" : "method";
    edges.set(id, {
      id,
      from: entry.from,
      to: entry.to,
      kind: entry.kind,
      via: (ranked[0] as [Id, number])[0],
      entities: [...entry.entities.keys()].sort(),
      weight: entry.entities.size,
      label: `${entry.entities.size} ${noun}${entry.entities.size === 1 ? "" : noun === "process" ? "es" : "s"}`,
      sources: entry.sources,
    });
    protocolEdges.push(id);
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------
  const views: GraphView[] = [];

  // System view: runtimes/apps connected by protocol edges plus app-level imports.
  const systemNodes = new Set<Id>();
  for (const workspace of input.workspaces) {
    if (!isHostRole(workspace)) continue;
    if (splitRuntimes(workspace)) {
      for (const runtime of workspace.runtimes) if (runtime === "electron-main" || runtime === "electron-preload") systemNodes.add(runtimeNode(workspace, runtime));
    } else {
      systemNodes.add(workspace.id);
    }
  }
  for (const id of protocolEdges) {
    const edge = edges.get(id) as GraphEdge;
    systemNodes.add(edge.from);
    systemNodes.add(edge.to);
  }
  const systemImportEdges: Id[] = [];
  for (const edgeId of [...wsImportEdges].sort()) {
    const edge = edges.get(edgeId) as GraphEdge;
    if (systemNodes.has(edge.from) && systemNodes.has(edge.to)) systemImportEdges.push(edgeId);
  }
  const reduced = transitiveReduction(systemImportEdges.map((id) => edges.get(id) as GraphEdge));
  const systemEdges = [...protocolEdges, ...systemImportEdges.filter((id) => !reduced.has(id))].sort();
  views.push({
    id: makeEntityId("view", "system"),
    title: "System",
    description: "Runtimes and apps connected by protocol edges (RPC, HTTP, IPC, MCP, process spawns).",
    nodes: [...systemNodes].sort(),
    edges: systemEdges,
    ...(reduced.size > 0 ? { hidden: { reduced: [...reduced].sort() } } : {}),
  });

  // Workspaces view: families collapsed, ubiquitous dependencies lifted out.
  const collapsedNodes = new Set<Id>();
  for (const workspace of input.workspaces) collapsedNodes.add(collapse(workspace.id));
  const ubiquitous = findUbiquitous([...collapsedEdges].map((id) => edges.get(id) as GraphEdge), collapsedNodes.size);
  views.push({
    id: makeEntityId("view", "workspaces"),
    title: "Workspaces",
    description: "Workspace dependency graph with package families collapsed.",
    nodes: [...collapsedNodes].sort(),
    edges: [...collapsedEdges].filter((id) => !ubiquitous.has((edges.get(id) as GraphEdge).to)).sort(),
    ...(ubiquitous.size > 0 ? { hidden: { ubiquitous: [...ubiquitous].sort() } } : {}),
  });

  // Packages view: every workspace, families as compound parents.
  const packageNodes = new Set<Id>([...input.workspaces.map((workspace) => workspace.id), ...input.families.map(familyId)]);
  const packageUbiquitous = findUbiquitous([...wsImportEdges].map((id) => edges.get(id) as GraphEdge), input.workspaces.length);
  views.push({
    id: makeEntityId("view", "packages"),
    title: "Packages",
    description: "Every workspace, grouped into package families.",
    nodes: [...packageNodes].sort(),
    edges: [...wsImportEdges].filter((id) => !packageUbiquitous.has((edges.get(id) as GraphEdge).to)).sort(),
    ...(packageUbiquitous.size > 0 ? { hidden: { ubiquitous: [...packageUbiquitous].sort() } } : {}),
  });

  // Per-workspace views: directory modules and the workspaces they import.
  for (const workspace of [...input.workspaces].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const moduleNodes = [...nodes.values()].filter((node) => node.kind === "module" && node.workspace === workspace.id && !node.id.includes("runtime%3A"));
    if (moduleNodes.length === 0) continue;
    const candidates = [...(moduleEdgesByWorkspace.get(workspace.id) ?? [])].map((id) => edges.get(id) as GraphEdge);
    // Edge hygiene: lift modules imported by most of the workspace out of the view,
    // then drop edges implied by longer paths.
    const moduleUbiquitous = findUbiquitous(candidates.filter((edge) => nodes.get(edge.to)?.kind === "module"), moduleNodes.length);
    const hiddenTargets = new Set([...packageUbiquitous, ...moduleUbiquitous]);
    const kept = candidates.filter((edge) => !hiddenTargets.has(edge.to));
    const reducedEdges = transitiveReduction(kept);
    const viewEdges = kept.filter((edge) => !reducedEdges.has(edge.id)).map((edge) => edge.id);
    const viewNodes = new Set(moduleNodes.map((node) => node.id));
    for (const id of viewEdges) viewNodes.add((edges.get(id) as GraphEdge).to);
    const ubiquitousHere = [...hiddenTargets].filter((id) => id !== workspace.id).sort();
    const hidden = {
      ...(ubiquitousHere.length > 0 ? { ubiquitous: ubiquitousHere } : {}),
      ...(reducedEdges.size > 0 ? { reduced: [...reducedEdges].sort() } : {}),
    };
    views.push({
      id: makeEntityId("view", "workspace", workspace.name),
      title: workspace.name,
      description: `Modules of ${workspace.name} and the workspaces they import.`,
      nodes: [...viewNodes].sort(),
      edges: viewEdges.sort(),
      ...(Object.keys(hidden).length > 0 ? { hidden } : {}),
    });
  }

  for (const view of views) if (view.hidden?.ubiquitous?.length === 0) delete view.hidden.ubiquitous;

  return {
    get nodes() {
      return [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    edges: [...edges.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    views,
    moduleNodeOf: (path) => moduleOfFile.get(path),
    hostNodesOf,
    externalNode,
    workspaceOfNode: (id) => nodes.get(id)?.workspace,
    nodes_: nodes,
  };
}

/** Nodes imported by more than 60% of the nodes that import anything. */
function findUbiquitous(edges: readonly GraphEdge[], nodeCount: number): Set<Id> {
  const sources = new Set(edges.map((edge) => edge.from));
  const inDegree = new Map<Id, Set<Id>>();
  for (const edge of edges) {
    let set = inDegree.get(edge.to);
    if (!set) inDegree.set(edge.to, (set = new Set()));
    set.add(edge.from);
  }
  const out = new Set<Id>();
  if (nodeCount < 5) return out;
  for (const [node, from] of inDegree) if (from.size >= 3 && from.size / Math.max(1, sources.size) > UBIQUITOUS_RATIO) out.add(node);
  return out;
}

/** Edges implied by a longer path (computed on the acyclic part of the graph). */
export function transitiveReduction(edges: readonly GraphEdge[]): Set<Id> {
  const adjacency = new Map<Id, Set<Id>>();
  for (const edge of edges) {
    let set = adjacency.get(edge.from);
    if (!set) adjacency.set(edge.from, (set = new Set()));
    set.add(edge.to);
  }
  const reachableWithoutDirect = (from: Id, to: Id): boolean => {
    const seen = new Set<Id>([from]);
    const stack = [...(adjacency.get(from) ?? [])].filter((next) => next !== to);
    while (stack.length > 0) {
      const current = stack.pop() as Id;
      if (current === to) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of adjacency.get(current) ?? []) if (!seen.has(next)) stack.push(next);
    }
    return false;
  };
  const removed = new Set<Id>();
  for (const edge of [...edges].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    // Skip edges on cycles: reduction is only well-defined on DAGs.
    if (reachableWithoutDirect(edge.to, edge.from)) continue;
    if (reachableWithoutDirect(edge.from, edge.to)) removed.add(edge.id);
  }
  return removed;
}
