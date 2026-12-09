import { REF_ENTITY_KINDS, type RefEntityKind } from "@everdoc/ir";
import { channelDataFiles, channelDataPath } from "./channel-data.js";
import { channelContext, comparePair, type ChannelContext } from "./context.js";
import type { SiteData } from "./data.js";
import { hasFeatures, rankFeatures } from "./features.js";

export type RouteKind =
  | "root"
  | "home"
  | "architecture"
  | "workspace"
  | "flows"
  | "flow"
  | "features"
  | "feature"
  | "reference"
  | "cli"
  | "env"
  | "rpc"
  | "rpc-namespace"
  | "http"
  | "http-group"
  | "ipc"
  | "mcp"
  | "routes"
  | "events"
  | "processes"
  | "config"
  | "schemas"
  | "schema-group"
  | "guides"
  | "guide"
  | "changes"
  | "coverage"
  | "findings"
  | "insights"
  | "rules"
  | "walkthroughs"
  | "walkthrough"
  | "compare";

/** One generated HTML page. Paths have no leading slash and no extension (`stable/architecture`). */
export interface SiteRoute {
  path: string;
  kind: RouteKind;
  channel?: string;
  /** Route parameter: workspace/flow/namespace/group/doc slug, or compare pair. */
  param?: string;
  /** Sibling Markdown file (site-relative), when one is generated. */
  md?: string;
}

/** Single-page references, in sidebar order: route kind, sub-path, label, entity kinds. */
export const REFERENCE_SECTIONS: ReadonlyArray<{ kind: RouteKind; sub: string; label: string; kinds: RefEntityKind[]; optional?: boolean }> = [
  { kind: "cli", sub: "reference/cli", label: "CLI", kinds: ["cli-command"] },
  { kind: "env", sub: "reference/env", label: "Environment", kinds: ["env-var"] },
  { kind: "rpc", sub: "reference/rpc", label: "RPC", kinds: ["rpc"] },
  { kind: "http", sub: "reference/http", label: "HTTP", kinds: ["http-route"] },
  { kind: "ipc", sub: "reference/ipc", label: "IPC", kinds: ["ipc-channel"] },
  { kind: "mcp", sub: "reference/mcp", label: "MCP", kinds: ["mcp-tool", "mcp-resource", "mcp-prompt"] },
  { kind: "routes", sub: "reference/routes", label: "UI routes", kinds: ["route"] },
  { kind: "events", sub: "reference/events", label: "Events", kinds: ["event"], optional: true },
  { kind: "processes", sub: "reference/processes", label: "Processes", kinds: ["external-process"], optional: true },
  { kind: "config", sub: "reference/config", label: "Config files", kinds: ["config-file"], optional: true },
  { kind: "schemas", sub: "reference/schemas", label: "Schemas", kinds: ["schema"] },
];

/** Every HTML route of one channel, with `.md` siblings where the Markdown mirror has the page. */
export function channelRoutes(ctx: ChannelContext): SiteRoute[] {
  const { channel, plan, snapshot } = ctx;
  const markdown = ctx.markdown();
  const routes: SiteRoute[] = [];
  const add = (sub: string, kind: RouteKind, param?: string, md?: string) => {
    const path = sub ? `${channel}/${sub}` : channel;
    const mdKey = md ?? (sub ? `${sub}.md` : "index.md");
    routes.push({ path, kind, channel, ...(param !== undefined ? { param } : {}), ...(markdown[mdKey] !== undefined || md ? { md: `${channel}/${mdKey}` } : {}) });
  };
  const counts = new Map<RefEntityKind, number>();
  for (const entity of snapshot.entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);

  add("", "home");
  add("architecture", "architecture");
  for (const name of [...plan.workspaces.values()].sort()) add(`architecture/${name}`, "workspace", name);
  add("flows", "flows");
  for (const flow of snapshot.flows) if (plan.flowPages.has(flow.id)) add(`flows/${plan.flows.get(flow.id)}`, "flow", plan.flows.get(flow.id));
  // Vertical features only exist on snapshots that have them: zero-feature repositories get no index and no sidebar entry.
  if (hasFeatures(snapshot)) {
    add("features", "features");
    for (const feature of rankFeatures(snapshot.features)) {
      const name = plan.features.get(feature.id);
      if (name) add(`features/${name}`, "feature", name);
    }
  }
  add("findings", "findings", undefined, "findings.md");
  add("insights", "insights");
  add("rules", "rules");
  // The index always exists (an empty state explains how to add walkthroughs); the sidebar lists it only when there are some.
  add("walkthroughs", "walkthroughs");
  for (const flow of snapshot.visualFlows ?? []) add(`walkthroughs/${flow.id}`, "walkthrough", flow.id);
  add("reference", "reference");
  for (const section of REFERENCE_SECTIONS) {
    const total = section.kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0);
    if (section.optional && total === 0) continue;
    add(section.sub, section.kind);
  }
  for (const key of plan.rpcNamespaces.keys()) add(`reference/rpc/${key}`, "rpc-namespace", key);
  for (const key of plan.httpGroups.keys()) add(`reference/http/${key}`, "http-group", key);
  for (const key of plan.schemaModules.keys()) add(`reference/schemas/${key}`, "schema-group", key);
  // The guides index Markdown lists the channel's docs (rendered by the site, which owns the doc slugs).
  add("guides", "guides", undefined, "guides.md");
  for (const name of [...ctx.docSlugs.values()].sort()) add(`guides/${name}`, "guide", name, `guides/${name}.md`);
  add("changes", "changes");
  add("about/coverage", "coverage");
  return routes;
}

export interface SitePlan {
  routes: SiteRoute[];
  /** Static data files copied next to the pages (snapshots, diffs, llms.txt, ...). */
  dataFiles: string[];
  /** JSON generated per channel/compare pair for islands (search index, `<channel>/data/*.json`, changes). */
  jsonFiles: string[];
  /** Screenshot assets of visual walkthroughs (`assets/visuals/<channel>/<flow>/<file>`), copied from the visuals directory. */
  assetFiles: string[];
}

const plans = new WeakMap<SiteData, Map<string, SitePlan>>();

/** The complete list of generated pages and data files: the single source for routes and the file budget. */
export function planSite(data: SiteData, base = "/"): SitePlan {
  let byBase = plans.get(data);
  if (!byBase) plans.set(data, (byBase = new Map()));
  const hit = byBase.get(base);
  if (hit) return hit;
  const plan = computePlan(data, base);
  byBase.set(base, plan);
  return plan;
}

function computePlan(data: SiteData, base: string): SitePlan {
  const routes: SiteRoute[] = [];
  const dataFiles = ["everdoc.json", "llms.txt"];
  const jsonFiles: string[] = [];
  const assetFiles: string[] = [];
  const first = data.channels[0];
  if (first) routes.push({ path: "", kind: "root", channel: first.name });
  for (const { name } of data.channels) {
    routes.push(...channelRoutes(channelContext(data, name, base)));
    dataFiles.push(`${name}/snapshot.json`, `${name}/llms-full.txt`);
    const snapshot = data.channels.find((channel) => channel.name === name)?.snapshot;
    jsonFiles.push(`${name}/search-index.json`, ...(snapshot ? channelDataFiles(snapshot).map((file) => channelDataPath(name, file)) : []));
    for (const flow of snapshot?.visualFlows ?? []) for (const step of flow.steps) for (const image of Object.values(step.images)) if (image) assetFiles.push(visualAssetPath(name, image.path));
  }
  for (const diff of data.diffs) {
    const pair = comparePair(diff);
    routes.push({ path: `compare/${pair}`, kind: "compare", param: pair, md: `compare/${pair}.md` });
    dataFiles.push(`compare/${pair}/diff.json`);
    jsonFiles.push(`compare/${pair}/changes.json`);
  }
  if (data.summaries) dataFiles.push("summaries.json");
  return { routes, dataFiles, jsonFiles, assetFiles: [...new Set(assetFiles)].sort() };
}

/** Site path of a visual walkthrough image: `assets/visuals/<channel>/<path>`. */
export function visualAssetPath(channel: string, path: string): string {
  return `assets/visuals/${channel}/${path}`;
}

export interface FileBudget {
  html: number;
  markdown: number;
  json: number;
  data: number;
  /** Walkthrough screenshots. */
  assets: number;
  /** Pages, Markdown, JSON, data files, and screenshots (bundled JS/CSS/fonts come on top, a few dozen files). */
  total: number;
}

export function fileBudget(plan: SitePlan): FileBudget {
  const html = plan.routes.length;
  const markdown = plan.routes.filter((route) => route.md).length + plan.routes.filter((route) => route.kind === "rules").length;
  const json = plan.jsonFiles.length;
  const data = plan.dataFiles.length;
  const assets = plan.assetFiles.length;
  return { html, markdown, json, data, assets, total: html + markdown + json + data + assets };
}

/** Routes of one kind for `getStaticPaths`. */
export function routesOf(data: SiteData, kind: RouteKind, base = "/"): SiteRoute[] {
  return planSite(data, base).routes.filter((route) => route.kind === kind);
}

/** Entity counts per reference section (for navigation). */
export function sectionCounts(ctx: ChannelContext): Map<RouteKind, number> {
  const counts = new Map<RefEntityKind, number>();
  for (const entity of ctx.snapshot.entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
  return new Map(REFERENCE_SECTIONS.map((section) => [section.kind, section.kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0)]));
}

export { REF_ENTITY_KINDS };
