import { makeEntityId, type GraphEdge, type GraphNode, type GraphView, type Id, type Snapshot, type SourceRef } from "@groundtruth/ir";
import type { ChannelContext } from "./context.js";
import { edgeProtocol, type Protocol } from "./protocol.js";
import type { EntityRef, LinkRef, MapEdge, MapNode, MapView, NodeDelta } from "./types.js";

/** Entities listed per edge in the map inspector (the total is always shown). */
export const MAX_EDGE_ENTITIES = 40;

export function findView(snapshot: Snapshot, id: string): GraphView | undefined {
  return snapshot.graph.views.find((view) => view.id === id);
}

/** ID of a workspace's own module view. */
export function workspaceViewId(workspaceName: string): string {
  return makeEntityId("view", "workspace", workspaceName);
}

/** Entity-change counters per workspace from the channel's head diff. */
export function workspaceDeltas(ctx: ChannelContext): Map<Id, NodeDelta> {
  const out = new Map<Id, NodeDelta>();
  for (const change of ctx.headDiff?.entities ?? []) {
    if (!change.owner) continue;
    const delta = out.get(change.owner) ?? { added: 0, removed: 0, modified: 0, breaking: 0 };
    if (change.op === "added") delta.added++;
    else if (change.op === "removed") delta.removed++;
    else delta.modified++;
    if (change.breaking) delta.breaking++;
    out.set(change.owner, delta);
  }
  return out;
}

/**
 * The serializable model of a graph view for the `ArchitectureMap` island: nodes with their
 * nesting, protocol-classified edges with the entities they carry, and, when the channel is the
 * head of a diff, removed nodes/edges from the base view as ghosts. Geometry is computed in the
 * island by the diagram engine (`lib/diagram.ts`), not read from the snapshot.
 */
export function buildMapView(ctx: ChannelContext, viewId: string): MapView | undefined {
  const view = findView(ctx.snapshot, viewId);
  if (!view) return undefined;
  const diff = ctx.headDiff;
  const nodesAdded = new Set(diff?.graph.nodesAdded ?? []);
  const edgesAdded = new Set(diff?.graph.edgesAdded ?? []);
  const deltas = workspaceDeltas(ctx);
  const entityCounts = new Map<Id, number>();
  for (const entity of ctx.snapshot.entities) if (entity.workspace) entityCounts.set(entity.workspace, (entityCounts.get(entity.workspace) ?? 0) + 1);

  const inView = new Set(view.nodes);
  const nodes: MapNode[] = [];
  for (const id of view.nodes) {
    const node = ctx.nodes.get(id);
    if (!node) continue;
    nodes.push(mapNode(ctx, node, inView, {
      ...(nodesAdded.has(id) ? { diff: "added" as const } : {}),
      delta: deltaOf(ctx, node, deltas),
      entityCount: node.kind === "workspace" ? entityCounts.get(node.id) : undefined,
    }));
  }
  const present = new Set(nodes.map((node) => node.id));
  const edges: MapEdge[] = [];
  for (const id of view.edges) {
    const edge = ctx.edges.get(id);
    if (!edge || !present.has(edge.from) || !present.has(edge.to)) continue;
    edges.push(mapEdge(ctx, edge, edgesAdded.has(id) ? "added" : undefined));
  }
  addServes(ctx, nodes, view.edges);

  // Ghosts: what the base channel had in the same view and this channel lost.
  const base = ctx.headDiffBase;
  const baseView = base ? findView(base, viewId) : undefined;
  if (diff && base && baseView) {
    const baseNodes = new Map(base.graph.nodes.map((node) => [node.id, node]));
    const baseEdges = new Map(base.graph.edges.map((edge) => [edge.id, edge]));
    const removedNodes = new Set(diff.graph.nodesRemoved);
    const baseInView = new Set(baseView.nodes);
    for (const id of baseView.nodes) {
      const node = baseNodes.get(id);
      if (!node || !removedNodes.has(id) || present.has(id)) continue;
      nodes.push({ ...mapNode(ctx, node, baseInView, {}), diff: "removed" });
      present.add(id);
    }
    const removedEdges = new Set(diff.graph.edgesRemoved);
    for (const id of baseView.edges) {
      const edge = baseEdges.get(id);
      if (!edge || !removedEdges.has(id) || !present.has(edge.from) || !present.has(edge.to)) continue;
      edges.push(mapEdge(ctx, edge, "removed"));
    }
  }
  const parents = new Set(nodes.map((node) => node.parent).filter((id): id is string => !!id));
  for (const node of nodes) node.container = parents.has(node.id);

  return {
    id: view.id,
    title: view.title,
    ...(view.description ? { description: view.description } : {}),
    nodes,
    edges,
    ubiquitous: (view.hidden?.ubiquitous ?? []).map((id) => nodeLink(ctx, id)),
    reduced: view.hidden?.reduced?.length ?? 0,
  };
}

/** Per node: distinct entities handled over its busiest inbound protocol (imports excluded). */
function addServes(ctx: ChannelContext, nodes: MapNode[], edgeIds: readonly Id[]): void {
  const handled = new Map<Id, Map<Protocol, Set<Id>>>();
  for (const id of edgeIds) {
    const edge = ctx.edges.get(id);
    const protocol = edgeProtocol(edge?.kind);
    if (!edge || protocol === "import" || protocol === "spawn") continue;
    const byProtocol = handled.get(edge.to) ?? new Map<Protocol, Set<Id>>();
    const set = byProtocol.get(protocol) ?? new Set<Id>();
    for (const entity of edge.entities ?? (edge.via ? [edge.via] : [])) set.add(entity);
    byProtocol.set(protocol, set);
    handled.set(edge.to, byProtocol);
  }
  for (const node of nodes) {
    const busiest = [...(handled.get(node.id) ?? [])].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))[0];
    if (busiest && busiest[1].size > 0) node.serves = { protocol: busiest[0], count: busiest[1].size };
  }
}

/** Workspace deltas; a collapsed family sums its members. */
function deltaOf(ctx: ChannelContext, node: GraphNode, deltas: Map<Id, NodeDelta>): NodeDelta | undefined {
  if (node.kind === "workspace") return deltas.get(node.id);
  if (node.kind !== "family") return undefined;
  const sum: NodeDelta = { added: 0, removed: 0, modified: 0, breaking: 0 };
  for (const member of ctx.snapshot.graph.nodes) {
    const delta = member.parent === node.id ? deltas.get(member.id) : undefined;
    if (!delta) continue;
    sum.added += delta.added;
    sum.removed += delta.removed;
    sum.modified += delta.modified;
    sum.breaking += delta.breaking;
  }
  return sum;
}

function mapNode(ctx: ChannelContext, node: GraphNode, inView: ReadonlySet<Id>, extra: Partial<MapNode>): MapNode {
  const out: MapNode = { id: node.id, label: node.label, kind: node.kind, container: false };
  if (node.parent && inView.has(node.parent)) out.parent = node.parent;
  if (node.role) out.role = node.role;
  if (node.runtime) out.runtime = node.runtime;
  if (node.group) out.group = node.group;
  const href = node.kind === "workspace" ? ctx.workspaceHref(node.id) : node.kind === "module" ? ctx.workspaceHref(node.workspace) : node.entity ? ctx.entityHref(node.entity) : undefined;
  if (href) out.href = href;
  if (node.kind === "family") {
    out.members = ctx.snapshot.graph.nodes
      .filter((member) => member.parent === node.id && member.kind === "workspace")
      .sort((a, b) => (a.label < b.label ? -1 : 1))
      .map((member) => ({ label: member.label, ...(ctx.workspaceHref(member.id) ? { href: ctx.workspaceHref(member.id) as string } : {}) }));
  }
  if (extra.diff) out.diff = extra.diff;
  if (extra.delta && (extra.delta.added || extra.delta.removed || extra.delta.modified)) out.delta = extra.delta;
  if (extra.entityCount) out.entityCount = extra.entityCount;
  return out;
}

function mapEdge(ctx: ChannelContext, edge: GraphEdge, diff: "added" | "removed" | undefined): MapEdge {
  const ids = edge.entities && edge.entities.length > 0 ? edge.entities : edge.via ? [edge.via] : [];
  const ordered = edge.via ? [edge.via, ...ids.filter((id) => id !== edge.via)] : ids;
  const entities: EntityRef[] = [];
  for (const id of ordered.slice(0, MAX_EDGE_ENTITIES)) {
    const entity = ctx.entities.get(id);
    const href = ctx.entityHref(id);
    entities.push({ id, name: entity?.name ?? id, kind: entity?.kind ?? id.split(":")[0] ?? "entity", ...(href ? { href } : {}) });
  }
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    protocol: edgeProtocol(edge.kind),
    ...(edge.label ? { label: edge.label } : {}),
    weight: edge.weight ?? 1,
    entities,
    entityTotal: Math.max(ids.length, edge.kind === "imports" ? 0 : (edge.weight ?? ids.length)),
    sources: (edge.sources ?? []).slice(0, 8).map((source) => sourceLink(ctx, source)),
    ...(diff ? { diff } : {}),
  };
}

export function nodeLink(ctx: ChannelContext, id: Id): LinkRef {
  const node = ctx.nodes.get(id);
  const href = node?.kind === "workspace" ? ctx.workspaceHref(id) : node?.workspace ? ctx.workspaceHref(node.workspace) : undefined;
  return { label: node?.label ?? id, ...(href ? { href } : {}) };
}

export function sourceLink(ctx: ChannelContext, source: SourceRef): LinkRef {
  const href = ctx.permalink(source);
  return { label: `${source.path}${source.line !== undefined ? `:${source.line}` : ""}`, ...(href ? { href } : {}) };
}
