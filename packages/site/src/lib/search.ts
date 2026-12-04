import { rankFlows } from "@groundtruth/llms";
import type { ChannelContext } from "./context.js";
import { REFERENCE_SECTIONS } from "./routes.js";
import type { SearchIndex, SearchItem } from "./types.js";

export { parseQuery, searchItems, SEARCH_PREFIXES } from "./search-query.js";

/** Compact search index of a channel: entities, workspaces, flows, docs, and section pages. */
export function buildSearchIndex(ctx: ChannelContext): SearchIndex {
  const items: SearchItem[] = [];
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
