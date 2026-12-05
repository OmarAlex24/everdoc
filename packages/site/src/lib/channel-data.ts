/**
 * Static JSON the interactive islands fetch instead of receiving it inline (`/<channel>/data/<name>.json`):
 * pages ship a small server-rendered outline, and the full datasets load on demand. Every file is
 * derived from the channel's snapshot; nothing here is specific to one repository.
 */
import type { EnvVarEntity, Snapshot } from "@everdoc/ir";
import type { ChannelContext } from "./context.js";
import { changeMark } from "./diff.js";
import { packEnvRows, type EnvData, type EnvRow } from "./env-data.js";
import { buildSequence, flowList } from "./flows.js";
import { buildMapView, sourceLink } from "./graph.js";
import type { EdgeDetails, MapSource, MapView, MapViewData } from "./types.js";

/** Architecture views with a data file: file name → graph view ID. */
export const GRAPH_VIEWS = { system: "view:system", workspaces: "view:workspaces", packages: "view:packages" } as const;
export type GraphViewName = keyof typeof GRAPH_VIEWS;

/** Flows rendered in the flows page's HTML; the full list loads when the reader searches, filters, or asks for all. */
export const FLOWS_IN_HTML = 40;

/** Data files of a channel, in a stable order (graph files only for the views the snapshot has). */
export function channelDataFiles(snapshot: Pick<Snapshot, "graph">): string[] {
  const views = new Set(snapshot.graph.views.map((view) => view.id));
  return ["env", "flows", "sequences", "edge-entities", ...Object.entries(GRAPH_VIEWS).filter(([, id]) => views.has(id)).map(([name]) => `graph-${name}`)];
}

/** Site-relative path of a channel data file (`stable/data/env.json`). */
export function channelDataPath(channel: string, name: string): string {
  return `${channel}/data/${name}.json`;
}

/** The JSON of one data file. */
export function channelData(ctx: ChannelContext, name: string): unknown {
  if (name === "env") return envData(ctx);
  if (name === "flows") return flowList(ctx);
  if (name === "sequences") return ctx.snapshot.flows.filter((flow) => !ctx.plan.flowPages.has(flow.id)).map((flow) => buildSequence(ctx, flow));
  if (name === "edge-entities") return edgeDetails(ctx);
  const view = /^graph-(\w+)$/.exec(name)?.[1] as GraphViewName | undefined;
  if (view && view in GRAPH_VIEWS) {
    const data = buildMapView(ctx, GRAPH_VIEWS[view]);
    if (data) return mapViewData(data);
  }
  throw new Error(`Unknown data file ${name} for channel ${ctx.channel}`);
}

const BUILD_SOURCES = new Set(["import.meta.env", "define"]);

/** Rows of the environment reference, sorted by name. */
export function envRows(ctx: ChannelContext): EnvRow[] {
  const vars = ctx.snapshot.entities.filter((entity): entity is EnvVarEntity => entity.kind === "env-var").sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return vars.map((entity) => {
    const via = String(entity.attributes?.["via"] ?? "");
    const sources = via.split(",").map((item) => item.trim()).filter(Boolean);
    const build = sources.some((item) => BUILD_SOURCES.has(item));
    const runtime = sources.some((item) => !BUILD_SOURCES.has(item) && item !== ".env.example") || sources.length === 0;
    const readers = [entity.source, ...(entity.usages ?? [])];
    const change = ctx.changes.get(entity.id);
    const href = ctx.workspaceHref(entity.workspace);
    const short = ctx.shortName(entity.workspace);
    const parent = entity.workspace ? ctx.nodes.get(ctx.nodes.get(entity.workspace)?.parent ?? "") : undefined;
    const owner = parent?.kind === "family" ? parent.label : short;
    return {
      name: entity.name,
      anchor: ctx.plan.entities.get(entity.id)?.anchor ?? entity.id,
      phase: build && runtime ? "both" : build ? "build" : "runtime",
      via: via || "unknown",
      required: !!entity.required,
      ...(entity.default !== undefined ? { default: entity.default } : {}),
      secret: !!entity.secret,
      ...(short ? { workspace: short } : {}),
      ...(owner ? { owner } : {}),
      ...(href ? { workspaceHref: href } : {}),
      ...(entity.description ? { description: entity.description } : {}),
      readers: readers.slice(0, 3).map((ref) => sourceLink(ctx, ref)),
      readerTotal: readers.length,
      ...(change ? { mark: changeMark(change) } : {}),
    };
  });
}

export function envData(ctx: ChannelContext): EnvData {
  return packEnvRows(envRows(ctx));
}

/** A map view without the per-edge entity and source lists (those load when an edge is inspected). */
export function mapViewData(view: MapView): MapViewData {
  return { ...view, edges: view.edges.map(({ entities: _entities, sources: _sources, ...edge }) => edge) };
}

/** Entities and source locations of every edge in the architecture views, by edge ID. */
export function edgeDetails(ctx: ChannelContext): Record<string, EdgeDetails> {
  const out: Record<string, EdgeDetails> = {};
  for (const id of Object.values(GRAPH_VIEWS)) {
    for (const edge of buildMapView(ctx, id)?.edges ?? []) {
      if (out[edge.id] || (edge.entities.length === 0 && edge.sources.length === 0)) continue;
      out[edge.id] = { entities: edge.entities, sources: edge.sources };
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Island props for an architecture map: where each view's data lives, with counts for the placeholder. */
export function mapSources(ctx: ChannelContext, names: readonly GraphViewName[]): MapSource[] {
  return names.flatMap((name) => {
    const view = ctx.snapshot.graph.views.find((candidate) => candidate.id === GRAPH_VIEWS[name]);
    return view ? [{ id: view.id, title: view.title, url: ctx.siteUrl(channelDataPath(ctx.channel, `graph-${name}`)), nodes: view.nodes.length, edges: view.edges.length, ...(view.description ? { description: view.description } : {}) }] : [];
  });
}
