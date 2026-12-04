import type { GraphEdge, Id, RefEntity } from "@groundtruth/ir";
import type { ChannelContext } from "./context.js";
import { nodeLink, sourceLink } from "./graph.js";
import type { LinkRef } from "./types.js";

export interface Wiring {
  defined: LinkRef;
  definedIn?: LinkRef;
  /** Hosts that serve the entity (targets of protocol edges carrying it). */
  handledBy: LinkRef[];
  /** Hosts that call it (sources of protocol edges carrying it). */
  calledBy: LinkRef[];
  handlers?: number;
  callers?: number;
  usages: LinkRef[];
  usageTotal: number;
  flows: LinkRef[];
}

const edgeIndexes = new WeakMap<ChannelContext, Map<Id, GraphEdge[]>>();

function edgesByEntity(ctx: ChannelContext): Map<Id, GraphEdge[]> {
  let index = edgeIndexes.get(ctx);
  if (index) return index;
  index = new Map();
  for (const edge of ctx.snapshot.graph.edges) {
    for (const id of edge.entities ?? (edge.via ? [edge.via] : [])) {
      const list = index.get(id) ?? [];
      list.push(edge);
      index.set(id, list);
    }
  }
  edgeIndexes.set(ctx, index);
  return index;
}

const flowIndexes = new WeakMap<ChannelContext, Map<Id, Array<{ id: Id; title: string }>>>();

function flowsByEntity(ctx: ChannelContext): Map<Id, Array<{ id: Id; title: string }>> {
  let index = flowIndexes.get(ctx);
  if (index) return index;
  index = new Map();
  for (const flow of ctx.snapshot.flows) {
    const ids = new Set([flow.trigger.entity, ...flow.steps.map((step) => step.entity)].filter((id): id is string => !!id));
    for (const id of ids) {
      const list = index.get(id) ?? [];
      list.push({ id: flow.id, title: flow.title });
      index.set(id, list);
    }
  }
  flowIndexes.set(ctx, index);
  return index;
}

function unique(links: LinkRef[]): LinkRef[] {
  const seen = new Set<string>();
  return links.filter((link) => (seen.has(link.label) ? false : (seen.add(link.label), true)));
}

/** Defined → handled → called-by wiring of an entity, from its protocol edges, attributes, and usages. */
export function entityWiring(ctx: ChannelContext, entity: RefEntity, maxUsages = 6): Wiring {
  const edges = edgesByEntity(ctx).get(entity.id) ?? [];
  const attributes = entity.attributes ?? {};
  const workspace = entity.workspace ? ctx.workspaces.get(entity.workspace) : undefined;
  const definedIn = workspace ? { label: workspace.name, ...(ctx.workspaceHref(workspace.id) ? { href: ctx.workspaceHref(workspace.id) as string } : {}) } : undefined;
  const flows = (flowsByEntity(ctx).get(entity.id) ?? []).slice(0, 8).map((flow) => ({ label: flow.title, href: ctx.flowHref(flow.id) }));
  return {
    defined: sourceLink(ctx, entity.source),
    ...(definedIn ? { definedIn } : {}),
    handledBy: unique(edges.map((edge) => nodeLink(ctx, edge.to))),
    calledBy: unique(edges.filter((edge) => !ctx.nodes.get(edge.from)?.id.startsWith("external:")).map((edge) => nodeLink(ctx, edge.from))),
    ...(typeof attributes["handlers"] === "number" ? { handlers: attributes["handlers"] } : {}),
    ...(typeof attributes["callers"] === "number" ? { callers: attributes["callers"] } : {}),
    usages: (entity.usages ?? []).slice(0, maxUsages).map((usage) => sourceLink(ctx, usage)),
    usageTotal: entity.usages?.length ?? 0,
    flows,
  };
}
