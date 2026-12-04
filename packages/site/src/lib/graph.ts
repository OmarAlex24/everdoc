import { makeEntityId, type GraphEdge, type GraphNode, type GraphView, type Id, type Snapshot, type SourceRef } from "@groundtruth/ir";
import type { ChannelContext } from "./context.js";
import { edgeProtocol } from "./protocol.js";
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
 * The serializable model of a graph view for the `ArchitectureMap` island: nodes at their
 * precomputed ELK coordinates, protocol-classified edges with the entities they carry, and,
 * when the channel is the head of a diff, removed nodes/edges from the base view as ghosts.
 */
export function buildMapView(ctx: ChannelContext, viewId: string): MapView | undefined {
  const view = findView(ctx.snapshot, viewId);
  if (!view) return undefined;
  const layout = new Map((view.layout ?? []).map((box) => [box.node, box]));
  const containers = new Set((view.layout ?? []).map((box) => box.parent).filter((id): id is string => !!id));
  const diff = ctx.headDiff;
  const nodesAdded = new Set(diff?.graph.nodesAdded ?? []);
  const edgesAdded = new Set(diff?.graph.edgesAdded ?? []);
  const deltas = workspaceDeltas(ctx);
  const entityCounts = new Map<Id, number>();
  for (const entity of ctx.snapshot.entities) if (entity.workspace) entityCounts.set(entity.workspace, (entityCounts.get(entity.workspace) ?? 0) + 1);

  const nodes: MapNode[] = [];
  for (const id of view.nodes) {
    const node = ctx.nodes.get(id);
    const box = layout.get(id);
    if (!node || !box) continue;
    nodes.push(mapNode(ctx, node, box, containers.has(id), {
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

  // Ghosts: what the base channel had in the same view and this channel lost.
  const base = ctx.headDiffBase;
  const baseView = base ? findView(base, viewId) : undefined;
  if (diff && base && baseView) {
    const baseNodes = new Map(base.graph.nodes.map((node) => [node.id, node]));
    const baseEdges = new Map(base.graph.edges.map((edge) => [edge.id, edge]));
    const baseLayout = new Map((baseView.layout ?? []).map((box) => [box.node, box]));
    const removedNodes = new Set(diff.graph.nodesRemoved);
    for (const id of baseView.nodes) {
      const node = baseNodes.get(id);
      const box = baseLayout.get(id);
      if (!node || !box || !removedNodes.has(id) || present.has(id)) continue;
      nodes.push({ ...mapNode(ctx, node, box, false, {}), diff: "removed" });
      present.add(id);
    }
    const removedEdges = new Set(diff.graph.edgesRemoved);
    for (const id of baseView.edges) {
      const edge = baseEdges.get(id);
      if (!edge || !removedEdges.has(id) || !present.has(edge.from) || !present.has(edge.to)) continue;
      edges.push(mapEdge(ctx, edge, "removed"));
    }
  }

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

function mapNode(ctx: ChannelContext, node: GraphNode, box: { x: number; y: number; width: number; height: number; parent?: string }, container: boolean, extra: Partial<MapNode>): MapNode {
  const out: MapNode = { id: node.id, label: node.label, kind: node.kind, x: box.x, y: box.y, w: box.width, h: box.height, container };
  if (box.parent) out.parent = box.parent;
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
