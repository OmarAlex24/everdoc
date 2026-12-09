import { rankFlows } from "@everdoc/llms";
import type { ChannelContext } from "./context.js";
import { featureDetail, featureFacts, featureFlags, flagsMaturity, splitFeaturesByTier } from "./features.js";
import { REFERENCE_SECTIONS } from "./routes.js";
import { defaultSearchAnchor } from "./search-query.js";
import type { PackedSearchIndex, SearchIndex, SearchItem } from "./types.js";

export { parseQuery, searchItems, unpackSearchIndex, defaultSearchAnchor, SEARCH_PREFIXES } from "./search-query.js";

/** The wire format of a search index (lossless; {@link unpackSearchIndex} restores the items). */
export function packSearchIndex(index: SearchIndex): PackedSearchIndex {
  const strings: string[] = [];
  const ids = new Map<string, number>();
  const ref = (value: string) => {
    let id = ids.get(value);
    if (id === undefined) {
      id = strings.length;
      ids.set(value, id);
      strings.push(value);
    }
    return id;
  };
  const rows = index.items.map((item): PackedSearchIndex["i"][number] => {
    const at = item.h.indexOf("#");
    const path = at < 0 ? item.h : item.h.slice(0, at);
    const anchor = at < 0 ? null : item.h.slice(at + 1) === defaultSearchAnchor(item.k, item.n) ? 0 : item.h.slice(at + 1);
    const row: PackedSearchIndex["i"][number] = [ref(`${item.t}:${item.k}${item.r ? `;${item.r}` : ""}${item.m ? `;${item.m}` : ""}`), item.n, ref(path)];
    if (item.d !== undefined) row.push(anchor, ref(item.d));
    else if (anchor !== null) row.push(anchor);
    return row;
  });
  return { v: 2, channel: index.channel, base: index.base, s: strings, i: rows };
}

/** Compact search index of a channel: vertical features, entities, workspaces, flows, docs, and section pages. */
export function buildSearchIndex(ctx: ChannelContext): SearchIndex {
  const items: SearchItem[] = [];
  // Product features first (the palette lists the first few before anything is typed), then internal subsystems.
  const { product, internal } = splitFeaturesByTier(ctx.snapshot.features);
  const features = [...product, ...internal];
  if (features.length > 0) items.push({ t: "p", k: "page", n: "Features", h: ctx.url("features"), d: `${features.length} vertical features` });
  for (const section of REFERENCE_SECTIONS) {
    if (section.kinds.some((kind) => ctx.snapshot.entities.some((entity) => entity.kind === kind))) items.push({ t: "p", k: "reference", n: section.label, h: ctx.url(section.sub), d: "Reference" });
  }
  items.push(
    { t: "p", k: "page", n: "Architecture", h: ctx.url("architecture"), d: "System and workspace maps" },
    { t: "p", k: "page", n: "Flows", h: ctx.url("flows"), d: `${ctx.snapshot.flows.length} execution flows` },
    { t: "p", k: "page", n: "Guides", h: ctx.url("guides"), d: `${ctx.snapshot.docs.length} documents` },
    { t: "p", k: "page", n: "Changes", h: ctx.url("changes"), d: "Releases and commits" },
    { t: "p", k: "page", n: "Coverage", h: ctx.url("about/coverage"), d: "Extraction coverage and diagnostics" },
  );
  for (const feature of features) {
    const href = ctx.featureHref(feature.id);
    const maturity = flagsMaturity(featureFlags(feature, ctx.snapshot));
    if (href) items.push({ t: "ft", k: "feature", n: feature.title, h: href, d: featureDetail(featureFacts(feature, ctx.entities, ctx.snapshot)), ...(feature.tier ? { r: feature.tier } : {}), ...(maturity ? { m: maturity } : {}) });
  }
  for (const workspace of [...ctx.snapshot.workspaces].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const href = ctx.workspaceHref(workspace.id);
    if (href) items.push({ t: "w", k: workspace.role, n: workspace.name, h: href, d: workspace.path });
  }
  for (const flow of rankFlows(ctx.snapshot.flows)) items.push({ t: "f", k: flow.trigger.kind, n: flow.title, h: ctx.flowHref(flow.id), d: `${flow.steps.length} steps · ${flow.completeness ?? "unknown"}` });
  for (const page of ctx.snapshot.docs) {
    const href = ctx.docHref(page.id);
    if (href) items.push({ t: "d", k: page.status ?? "fresh", n: page.title, h: href, d: page.path });
  }
  const entities = [...ctx.snapshot.entities].sort((a, b) => (a.kind === "schema" ? 1 : 0) - (b.kind === "schema" ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entity of entities) {
    const href = ctx.entityHref(entity.id);
    if (!href) continue;
    const detail =
      entity.kind === "rpc"
        ? entity.method !== entity.name
          ? entity.method
          : ctx.shortName(entity.workspace)
        : entity.kind === "route"
          ? `${entity.path}${entity.workspace ? ` · ${ctx.shortName(entity.workspace)}` : ""}`
          : entity.kind === "ipc-channel"
            ? entity.direction
            : ctx.shortName(entity.workspace);
    items.push({ t: "e", k: entity.kind, n: entity.name, h: href, ...(detail ? { d: detail } : {}) });
  }
  const prefix = `${ctx.url()}/`;
  for (const item of items) if (item.h.startsWith(prefix)) item.h = item.h.slice(prefix.length);
  return { v: 1, channel: ctx.channel, base: prefix, items };
}
