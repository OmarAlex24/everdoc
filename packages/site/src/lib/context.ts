import { repoWebUrl, type ChannelSummaries, type DocPage, type EntityChange, type GraphEdge, type GraphNode, type Id, type RefEntity, type Snapshot, type SnapshotDiff, type SourceRef, type Workspace } from "@everdoc/ir";
import { comparePagePath, permalink, planPages, renderMarkdownPages, slug, type PagePlan } from "@everdoc/llms";
import type { SiteData } from "./data.js";

/** Normalizes a base path to `/` or `/prefix/`. */
export function normalizeBase(base: string | undefined): string {
  const trimmed = (base ?? "/").trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "/" : `/${trimmed}/`;
}

/** URL slug of a hand-written doc: its path without the extension, each segment slugged. */
export function docSlug(path: string): string {
  const out = path
    .replace(/\.(md|mdx|markdown)$/i, "")
    .split("/")
    .map((segment) => slug(segment))
    .join("/");
  // `docs/agents/index.mdx` is served as `guides/docs/agents` (a route ending in `/index` is the directory route).
  return out.endsWith("/index") ? out.slice(0, -"/index".length) : out;
}

/** `<base>...<head>` path segment of a diff. */
export function comparePair(diff: SnapshotDiff): string {
  return comparePagePath(diff).replace(/^compare\//, "").replace(/\.md$/, "");
}

/** Per-channel lookups and URL builders shared by every page of that channel. */
export interface ChannelContext {
  data: SiteData;
  channel: string;
  label: string;
  base: string;
  snapshot: Snapshot;
  plan: PagePlan;
  nodes: Map<Id, GraphNode>;
  edges: Map<Id, GraphEdge>;
  workspaces: Map<Id, Workspace>;
  entities: Map<Id, RefEntity>;
  docs: Map<Id, DocPage>;
  docSlugs: Map<Id, string>;
  /** Diff whose head is this channel (e.g. `stable...nightly` for `nightly`). */
  headDiff?: SnapshotDiff;
  /** Base snapshot of {@link headDiff}. */
  headDiffBase?: Snapshot;
  /** Diff whose base is this channel (e.g. `stable...nightly` for `stable`). */
  baseDiff?: SnapshotDiff;
  /** Entity changes of {@link headDiff}, by head-side ID. */
  changes: Map<Id, EntityChange>;
  /** AI summaries of this channel (overview, workspaces and families, key flows, features), when present and fresh. */
  summaries?: ChannelSummaries;
  /** Model that wrote {@link summaries}, e.g. `anthropic claude-haiku-5-5`. */
  summaryModel?: string;
  /** `<base><channel>[/<sub>]`. */
  url(sub?: string): string;
  /** Site-level URL (`<base><path>`). */
  siteUrl(path?: string): string;
  entityHref(id: Id | undefined): string | undefined;
  workspaceHref(id: Id | undefined): string | undefined;
  flowHref(id: Id): string;
  /** `<channel>/features/<slug>` of a vertical feature, by feature ID or slug; undefined when the channel has no such feature. */
  featureHref(idOrSlug: Id | string | undefined): string | undefined;
  docHref(id: Id): string | undefined;
  permalink(source: SourceRef | undefined): string | undefined;
  /** Browsable repository URL for commit/PR/tree links; undefined when links are stripped or unknown. */
  repoUrl?: string;
  /** `<repo>/tree/<commit>` of this channel, when {@link repoUrl} is known. */
  treeUrl?: string;
  shortName(workspaceId: Id | undefined): string | undefined;
  /** The Markdown mirror of this channel (channel-relative `.md` path → content), rendered once. */
  markdown(): Record<string, string>;
}

const contexts = new WeakMap<SiteData, Map<string, ChannelContext>>();

export function channelContext(data: SiteData, channel: string, base = "/"): ChannelContext {
  const root = normalizeBase(base);
  let byChannel = contexts.get(data);
  if (!byChannel) contexts.set(data, (byChannel = new Map()));
  const key = `${channel}\0${root}`;
  const hit = byChannel.get(key);
  if (hit) return hit;
  const entry = data.channels.find((candidate) => candidate.name === channel);
  if (!entry) throw new Error(`Unknown channel "${channel}"`);
  const { snapshot } = entry;
  const plan = planPages(snapshot);
  const docSlugs = new Map<Id, string>();
  const used = new Set<string>();
  for (const page of [...snapshot.docs].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    let candidate = docSlug(page.path);
    for (let n = 2; used.has(candidate); n++) candidate = `${docSlug(page.path)}-${n}`;
    used.add(candidate);
    docSlugs.set(page.id, candidate);
  }
  const headDiff = data.diffs.find((diff) => diff.head.channel === channel);
  const baseDiff = data.diffs.find((diff) => diff.base.channel === channel);
  const headDiffBase = headDiff ? data.channels.find((candidate) => candidate.name === headDiff.base.channel)?.snapshot : undefined;
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const url = (sub = "") => `${root}${channel}${sub ? `/${sub.replace(/^\/+/, "")}` : ""}`;
  const pageHref = (mdPath: string, anchor?: string) => `${url(mdPath.replace(/\.md$/, ""))}${anchor ? `#${anchor}` : ""}`;
  let markdown: Record<string, string> | undefined;
  let featureBySlug: Map<string, Id> | undefined;
  const ctx: ChannelContext = {
    data,
    channel,
    label: entry.label,
    base: root,
    snapshot,
    plan,
    nodes: new Map(snapshot.graph.nodes.map((node) => [node.id, node])),
    edges: new Map(snapshot.graph.edges.map((edge) => [edge.id, edge])),
    workspaces,
    entities,
    docs: new Map(snapshot.docs.map((page) => [page.id, page])),
    docSlugs,
    ...(headDiff ? { headDiff } : {}),
    ...(headDiffBase ? { headDiffBase } : {}),
    ...(baseDiff ? { baseDiff } : {}),
    changes: new Map((headDiff?.entities ?? []).filter((change) => change.op !== "removed").map((change) => [change.id, change])),
    ...(data.summaries?.channels[channel] ? { summaries: data.summaries.channels[channel], summaryModel: `${data.summaries.provider} ${data.summaries.model}` } : {}),
    url,
    siteUrl: (path = "") => `${root}${path.replace(/^\/+/, "")}`,
    entityHref: (id) => {
      const page = id ? plan.entities.get(id) : undefined;
      return page ? pageHref(page.path, page.anchor) : undefined;
    },
    workspaceHref: (id) => {
      const name = id ? plan.workspaces.get(id) : undefined;
      return name ? url(`architecture/${name}`) : undefined;
    },
    flowHref: (id) => {
      const name = plan.flows.get(id) ?? slug(id);
      return plan.flowPages.has(id) ? url(`flows/${name}`) : `${url("flows")}#${name}`;
    },
    featureHref: (idOrSlug) => {
      if (!idOrSlug) return undefined;
      featureBySlug ??= new Map((snapshot.features ?? []).map((feature) => [feature.slug, feature.id]));
      const name = plan.features.get(idOrSlug) ?? plan.features.get(featureBySlug.get(idOrSlug) ?? "");
      return name ? url(`features/${name}`) : undefined;
    },
    docHref: (id) => {
      const name = docSlugs.get(id);
      return name ? url(`guides/${name}`) : undefined;
    },
    permalink: (source) => permalink(snapshot, source),
    ...(repoWebUrl(snapshot.meta) ? { repoUrl: repoWebUrl(snapshot.meta) as string, treeUrl: `${repoWebUrl(snapshot.meta)}/tree/${snapshot.meta.commit}` } : {}),
    shortName: (id) => {
      const workspace = id ? workspaces.get(id) : undefined;
      return workspace ? workspace.name.replace(/^@[^/]+\//, "") : undefined;
    },
    markdown: () => {
      if (!markdown) {
        const involved = data.diffs.filter((diff) => diff.base.channel === channel || diff.head.channel === channel);
        markdown = Object.fromEntries(Object.entries(renderMarkdownPages(snapshot, involved, data.manifest.siteUrl ? { siteUrl: data.manifest.siteUrl } : {})).filter(([path]) => !path.startsWith("compare/")));
      }
      return markdown;
    },
  };
  byChannel.set(key, ctx);
  return ctx;
}
