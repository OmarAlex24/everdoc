import { computeBlastRadius, entityShapes, FEATURE_TIERS, formatTypeShape, makeEntityId, rankFeatures, shapeReferences, refEntityKindLabel, resolveFeatureFlags, FINDING_TIERS, type FindingTier, type Hotspot, type RuleCategory, type Flow, type GraphEdge, type GraphNode, type RefEntity, type Snapshot, type SourceRef, type TypeShape, type Workspace } from "@everdoc/ir";
import { flowDocPath, permalink, planPages } from "@everdoc/llms";

export const SEARCH_TYPES = ["entity", "workspace", "flow", "doc"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export interface SearchResult {
  type: SearchType;
  id: string;
  kind: string;
  name: string;
  score: number;
  workspace?: string;
  summary?: string;
  /** `docs://{channel}/{path}#{anchor}` resource for the rendered page. */
  docs?: string;
  permalink?: string;
}

interface Doc {
  type: SearchType;
  id: string;
  kind: string;
  name: string;
  lower: string;
  tokens: string[];
  extra: string;
  workspace?: string;
  summary?: string;
  docsPath?: string;
  source?: SourceRef;
}

const indexes = new WeakMap<Snapshot, Doc[]>();

/** Splits identifiers and paths into lowercase words (`getThreadById` → get, thread, by, id). */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function searchIndex(snapshot: Snapshot): Doc[] {
  const cached = indexes.get(snapshot);
  if (cached) return cached;
  const plan = planPages(snapshot);
  const workspaceNames = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace.name]));
  const docs: Doc[] = [];
  const add = (doc: Omit<Doc, "lower" | "tokens">, aliases: string[] = []) => docs.push({ ...doc, lower: doc.name.toLowerCase(), tokens: [...new Set([doc.name, ...aliases].flatMap(tokenize))] });
  for (const entity of snapshot.entities) {
    const page = plan.entities.get(entity.id);
    const aliases = [entity.id];
    if (entity.kind === "rpc") aliases.push(entity.method, entity.namespace ?? "");
    if (entity.kind === "http-route" || entity.kind === "route") aliases.push(entity.path);
    if (entity.kind === "ipc-channel") aliases.push(entity.channel);
    if (entity.source.symbol) aliases.push(entity.source.symbol);
    add(
      {
        type: "entity",
        id: entity.id,
        kind: entity.kind,
        name: entity.name,
        extra: `${entity.description ?? ""} ${entity.source.path}`.toLowerCase(),
        ...(entity.workspace ? { workspace: workspaceNames.get(entity.workspace) ?? entity.workspace } : {}),
        ...(entity.description ? { summary: oneLine(entity.description) } : {}),
        ...(page ? { docsPath: `${page.path}#${page.anchor}` } : {}),
        source: entity.source,
      },
      aliases,
    );
  }
  for (const workspace of snapshot.workspaces) {
    add({ type: "workspace", id: workspace.id, kind: workspace.role, name: workspace.name, extra: `${workspace.path} ${workspace.description ?? ""} ${workspace.runtimes.join(" ")}`.toLowerCase(), summary: `${workspace.role} at ${workspace.path}`, docsPath: `architecture/${plan.workspaces.get(workspace.id)}.md`, source: workspace.manifest }, [workspace.path]);
  }
  for (const flow of snapshot.flows) {
    add({ type: "flow", id: flow.id, kind: flow.trigger.kind, name: flow.title, extra: `${flow.summary ?? ""} ${flow.trigger.label} ${flow.steps.map((step) => step.title).join(" ")}`.toLowerCase(), summary: `${flow.steps.length} steps, ${flow.completeness ?? "unknown"}`, docsPath: flowDocPath(plan, flow.id) }, [flow.trigger.label]);
  }
  for (const page of snapshot.docs) {
    add({ type: "doc", id: page.id, kind: page.status ?? "fresh", name: page.title, extra: `${page.path} ${page.headings.map((heading) => heading.text).join(" ")}`.toLowerCase(), summary: page.path, source: { path: page.path } }, [page.path]);
  }
  indexes.set(snapshot, docs);
  return docs;
}

/**
 * Scored, deterministic search over entities, workspaces, flows, and docs: exact name
 * (100) > name prefix (60) > name substring (40) > every query word in the name tokens
 * (30), plus 10 per matching name word and 3 per other description/path word; non-schema
 * entities get +5 and schemas -2.
 */
export function search(snapshot: Snapshot, channel: string, query: string, options: { kind?: string; limit?: number } = {}): { total: number; results: SearchResult[] } {
  const q = query.trim().toLowerCase();
  const words = tokenize(query);
  if (q === "") return { total: 0, results: [] };
  const kind = options.kind;
  const scored: Array<{ doc: Doc; score: number }> = [];
  for (const doc of searchIndex(snapshot)) {
    if (kind && doc.kind !== kind && doc.type !== kind) continue;
    let score = 0;
    if (doc.lower === q || doc.id.toLowerCase() === q) score = 100;
    else if (doc.lower.startsWith(q)) score = 60;
    else if (doc.lower.includes(q)) score = 40;
    const hits = words.filter((word) => doc.tokens.includes(word));
    if (words.length > 0 && hits.length === words.length && score < 30) score = 30;
    score += hits.length * 10;
    // Description/path matches only count for words the name did not already match.
    score += words.filter((word) => !hits.includes(word) && doc.extra.includes(word)).length * 3;
    if (score === 0) continue;
    // Prefer reference entities over flows/docs named after them; schemas are the bulk kind.
    if (doc.type === "entity") score += doc.kind === "schema" ? -2 : 5;
    scored.push({ doc, score });
  }
  scored.sort((a, b) => b.score - a.score || a.doc.name.length - b.doc.name.length || cmp(a.doc.id, b.doc.id));
  const limit = Math.max(1, Math.min(options.limit ?? 10, 100));
  return {
    total: scored.length,
    results: scored.slice(0, limit).map(({ doc, score }) => {
      const result: SearchResult = { type: doc.type, id: doc.id, kind: doc.kind, name: doc.name, score };
      if (doc.workspace) result.workspace = doc.workspace;
      if (doc.summary) result.summary = doc.summary;
      if (doc.docsPath) result.docs = `docs://${channel}/${doc.docsPath}`;
      const url = permalink(snapshot, doc.source);
      if (url) result.permalink = url;
      return result;
    }),
  };
}

/** Finds an entity by exact ID, then exact name (public kinds first), then case-insensitive name. */
export function findEntity(snapshot: Snapshot, idOrName: string): RefEntity | undefined {
  const byId = snapshot.entities.find((entity) => entity.id === idOrName);
  if (byId) return byId;
  const exact = snapshot.entities.filter((entity) => entity.name === idOrName);
  if (exact.length > 0) return exact.sort((a, b) => Number(a.kind === "schema") - Number(b.kind === "schema") || cmp(a.id, b.id))[0];
  const lower = idOrName.toLowerCase();
  return snapshot.entities.find((entity) => entity.name.toLowerCase() === lower);
}

function located(snapshot: Snapshot, ref: SourceRef): { path: string; line?: number; permalink?: string } {
  const out: { path: string; line?: number; permalink?: string } = { path: ref.path };
  if (ref.line !== undefined) out.line = ref.line;
  const url = permalink(snapshot, ref);
  if (url) out.permalink = url;
  return out;
}

function edgeView(nodes: Map<string, GraphNode>, edge: GraphEdge) {
  return { id: edge.id, from: nodes.get(edge.from)?.label ?? edge.from, to: nodes.get(edge.to)?.label ?? edge.to, kind: edge.kind, ...(edge.label ? { label: edge.label } : {}), ...(edge.weight !== undefined ? { weight: edge.weight } : {}) };
}

/** Full entity with permalink, docs page, handler/caller wiring, and flows it appears in. */
export function entityDetails(snapshot: Snapshot, channel: string, entity: RefEntity) {
  const plan = planPages(snapshot);
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const page = plan.entities.get(entity.id);
  const workspace = snapshot.workspaces.find((candidate) => candidate.id === entity.workspace);
  const flows = snapshot.flows.filter((flow) => flow.trigger.entity === entity.id || flow.steps.some((step) => step.entity === entity.id));
  const attributes = entity.attributes ?? {};
  return {
    channel,
    commit: snapshot.meta.commit,
    kind: refEntityKindLabel(entity.kind),
    entity,
    permalink: permalink(snapshot, entity.source),
    docs: page ? `docs://${channel}/${page.path}#${page.anchor}` : undefined,
    workspace: workspace ? { id: workspace.id, name: workspace.name, role: workspace.role, path: workspace.path } : undefined,
    signature: signature(snapshot, entity),
    wiring: {
      handlers: typeof attributes["handlers"] === "number" ? attributes["handlers"] : undefined,
      callers: typeof attributes["callers"] === "number" ? attributes["callers"] : undefined,
      edges: snapshot.graph.edges.filter((edge) => edge.via === entity.id).map((edge) => edgeView(nodes, edge)),
    },
    usages: (entity.usages ?? []).slice(0, 25).map((ref) => located(snapshot, ref)),
    usageCount: entity.usages?.length ?? 0,
    flows: flows.slice(0, 20).map((flow) => ({ id: flow.id, title: flow.title, completeness: flow.completeness })),
  };
}

/** Compact, human-readable signatures of an entity's shapes; top-level refs are resolved one level. */
function signature(snapshot: Snapshot, entity: RefEntity): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const options = { maxDepth: 3, maxItems: 16, maxLength: 800 };
  const put = (key: string, shape: TypeShape | undefined) => {
    if (!shape) return;
    const target = shape.kind === "ref" ? shape.target : undefined;
    const schema = target ? snapshot.entities.find((candidate) => candidate.id === target && candidate.kind === "schema") : undefined;
    out[key] = schema?.kind === "schema" && schema.id !== entity.id ? `${formatTypeShape(shape)} = ${formatTypeShape(schema.shape, options)}` : formatTypeShape(shape, options);
  };
  switch (entity.kind) {
    case "rpc":
    case "mcp-tool":
      put("input", entity.input);
      put("output", entity.output);
      if (entity.kind === "rpc") put("error", entity.error);
      break;
    case "http-route":
      put("query", entity.query);
      put("body", entity.body);
      put("response", entity.response);
      break;
    case "ipc-channel":
      put("payload", entity.payload);
      put("response", entity.response);
      break;
    case "schema":
      put("shape", entity.shape);
      break;
    case "event":
      put("payload", entity.payload);
      break;
    case "env-var":
      put("type", entity.type);
      break;
    case "config-file":
      put("shape", entity.shape);
      break;
    default:
      break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Callers, references, and doc mentions of an entity. */
export function usagesOf(snapshot: Snapshot, channel: string, entity: RefEntity) {
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const steps = snapshot.flows.flatMap((flow) => flow.steps.map((step, index) => ({ flow, step, index }))).filter(({ step }) => step.entity === entity.id);
  const referencedBy = snapshot.entities.filter((other) => other.id !== entity.id && entityShapes(other).some((shape) => shapeReferences(shape, entity.id)));
  const mentions = snapshot.docs.flatMap((page) => page.mentions.filter((mention) => mention.entity === entity.id).map((mention) => ({ doc: page.path, line: mention.line, text: mention.text, status: page.status ?? "fresh" })));
  const links = snapshot.docs.flatMap((page) => page.links.filter((link) => link.resolved === entity.id).map((link) => ({ doc: page.path, line: link.line, target: link.target })));
  return {
    channel,
    id: entity.id,
    name: entity.name,
    definedAt: located(snapshot, entity.source),
    usages: (entity.usages ?? []).slice(0, 50).map((ref) => located(snapshot, ref)),
    usageCount: entity.usages?.length ?? 0,
    edges: snapshot.graph.edges.filter((edge) => edge.via === entity.id).map((edge) => ({ ...edgeView(nodes, edge), sources: (edge.sources ?? []).slice(0, 5).map((ref) => located(snapshot, ref)) })),
    flowSteps: steps.slice(0, 30).map(({ flow, step, index }) => ({ flow: flow.id, flowTitle: flow.title, step: index + 1, title: step.title, ...(step.source ? { source: located(snapshot, step.source) } : {}) })),
    referencedBy: referencedBy.slice(0, 50).map((other) => ({ id: other.id, kind: other.kind, name: other.name })),
    referencedByCount: referencedBy.length,
    docMentions: [...mentions, ...links].slice(0, 50),
  };
}

/** Finds a flow by ID, exact title, page slug, or title substring. */
export function findFlow(snapshot: Snapshot, query: string): Flow | undefined {
  const plan = planPages(snapshot);
  const lower = query.toLowerCase();
  return (
    snapshot.flows.find((flow) => flow.id === query) ??
    snapshot.flows.find((flow) => flow.title === query) ??
    snapshot.flows.find((flow) => plan.flows.get(flow.id) === query.replace(/^flows\//, "").replace(/\.md$/, "")) ??
    snapshot.flows.find((flow) => flow.title.toLowerCase() === lower) ??
    snapshot.flows.find((flow) => flow.title.toLowerCase().includes(lower))
  );
}

export function flowDetails(snapshot: Snapshot, channel: string, flow: Flow) {
  const plan = planPages(snapshot);
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const names = new Map(snapshot.entities.map((entity) => [entity.id, entity.name]));
  const label = (id: string) => nodes.get(id)?.label ?? id;
  return {
    channel,
    id: flow.id,
    title: flow.title,
    summary: flow.summary,
    trigger: flow.trigger,
    completeness: flow.completeness ?? "unknown",
    pinned: flow.pinned,
    score: flow.score,
    docs: `docs://${channel}/${flowDocPath(plan, flow.id)}`,
    steps: flow.steps.map((step, index) => ({
      step: index + 1,
      title: step.title,
      from: label(step.from),
      to: label(step.to),
      ...(step.via ? { via: step.via } : {}),
      ...(step.entity ? { entity: { id: step.entity, name: names.get(step.entity) ?? step.entity } } : {}),
      ...(step.async ? { async: true } : {}),
      ...(step.unresolved ? { unresolved: true } : {}),
      ...(step.source ? { source: located(snapshot, step.source) } : {}),
      ...(step.collapsed?.length ? { folded: step.collapsed.length } : {}),
    })),
  };
}

const VIEW_ALIASES: Record<string, string> = { system: "view:system", workspaces: "view:workspaces", packages: "view:packages" };

/** Nodes, protocol edges, and families of a graph view (or of one workspace). */
export function architecture(snapshot: Snapshot, channel: string, options: { view?: string; workspace?: string }) {
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const edges = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  let workspace: Workspace | undefined;
  let viewId = options.view ? (VIEW_ALIASES[options.view] ?? options.view) : "view:system";
  if (options.workspace) {
    const wanted = options.workspace;
    workspace = snapshot.workspaces.find((candidate) => candidate.id === wanted || candidate.name === wanted || candidate.path === wanted || candidate.name.replace(/^@[^/]+\//, "") === wanted);
    if (!workspace) throw new Error(`Unknown workspace "${wanted}". Known: ${snapshot.workspaces.map((candidate) => candidate.name).join(", ")}`);
    viewId = makeEntityId("view", "workspace", workspace.name);
  }
  const view = snapshot.graph.views.find((candidate) => candidate.id === viewId);
  if (!view && !workspace) throw new Error(`Unknown view "${options.view}". Known: ${snapshot.graph.views.filter((candidate) => !candidate.id.startsWith("view:workspace:")).map((candidate) => candidate.id.replace(/^view:/, "")).join(", ")}, or pass \`workspace\``);
  const nodeView = (id: string) => {
    const node = nodes.get(id);
    return node ? { id, label: node.label, kind: node.kind, ...(node.role ? { role: node.role } : {}), ...(node.runtime ? { runtime: node.runtime } : {}), ...(node.group ? { group: node.group } : {}), ...(node.parent ? { parent: node.parent } : {}), ...(node.weight !== undefined ? { weight: node.weight } : {}) } : { id, label: id, kind: "unknown" };
  };
  const families = snapshot.graph.nodes
    .filter((node) => node.kind === "family" && (!view || view.nodes.includes(node.id)))
    .map((node) => ({ id: node.id, label: node.label, members: snapshot.graph.nodes.filter((member) => member.parent === node.id && member.kind === "workspace").map((member) => member.label).sort() }));
  const result: Record<string, unknown> = {
    channel,
    view: view ? { id: view.id, title: view.title, description: view.description } : undefined,
    nodes: (view?.nodes ?? []).map(nodeView),
    edges: (view?.edges ?? []).map((id) => edges.get(id)).filter((edge): edge is GraphEdge => !!edge).map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, ...(edge.label ? { label: edge.label } : {}), ...(edge.via ? { via: edge.via } : {}), ...(edge.weight !== undefined ? { weight: edge.weight } : {}) })),
    families,
    hidden: view?.hidden,
    views: snapshot.graph.views.filter((candidate) => !candidate.id.startsWith("view:workspace:")).map((candidate) => candidate.id),
  };
  if (workspace) {
    const counts: Record<string, number> = {};
    for (const entity of snapshot.entities) if (entity.workspace === workspace.id) counts[entity.kind] = (counts[entity.kind] ?? 0) + 1;
    const protocol = snapshot.graph.edges.filter((edge) => edge.kind !== "imports" && (edge.from === workspace.id || edge.to === workspace.id || nodes.get(edge.from)?.workspace === workspace.id || nodes.get(edge.to)?.workspace === workspace.id));
    result["workspace"] = {
      id: workspace.id,
      name: workspace.name,
      path: workspace.path,
      role: workspace.role,
      runtimes: workspace.runtimes,
      dependencies: workspace.dependencies,
      dependents: snapshot.workspaces.filter((other) => other.dependencies.includes(workspace.id)).map((other) => other.id),
      externalDependencies: workspace.externalDependencies?.length ?? 0,
      entities: counts,
      protocolEdges: protocol.map((edge) => edgeView(nodes, edge)),
      docs: `docs://${channel}/architecture/${planPages(snapshot).workspaces.get(workspace.id)}.md`,
    };
  }
  return result;
}

/** An ingested documentation page by repository path, page ID, or path suffix. */
export function docDetails(snapshot: Snapshot, channel: string, path: string) {
  const clean = path.replace(/^\.?\//, "");
  const page = snapshot.docs.find((doc) => doc.path === clean || doc.id === path) ?? snapshot.docs.find((doc) => doc.path.endsWith(`/${clean}`));
  if (!page) throw new Error(`No ingested doc "${path}". Known: ${snapshot.docs.slice(0, 40).map((doc) => doc.path).join(", ")}${snapshot.docs.length > 40 ? ", …" : ""}`);
  const names = new Map(snapshot.entities.map((entity) => [entity.id, entity.name]));
  return {
    channel,
    id: page.id,
    path: page.path,
    title: page.title,
    status: page.status ?? "fresh",
    updatedAt: page.updatedAt,
    permalink: permalink(snapshot, { path: page.path }),
    headings: page.headings,
    links: page.links,
    mentions: page.mentions.map((mention) => ({ ...mention, name: names.get(mention.entity) ?? mention.entity })),
    drift: page.drift,
  };
}

function oneLine(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const HOTSPOT_QUERY_SCOPES = ["files", "workspaces", "entities", "co-changes", "orphans"] as const;
export type HotspotQueryScope = (typeof HOTSPOT_QUERY_SCOPES)[number];

const NO_INSIGHTS = "This snapshot has no insights; re-extract it with the current Everdoc.";

/** Bug hotspots, co-change pairs, and orphan contracts of a snapshot (all scopes, or one). */
export function hotspotsOf(snapshot: Snapshot, channel: string, options: { scope?: HotspotQueryScope; limit?: number } = {}) {
  const insights = snapshot.insights;
  if (!insights) throw new Error(NO_INSIGHTS);
  const limit = options.limit ?? 10;
  const names = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace.name]));
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const spot = (item: Hotspot) => ({
    id: item.id,
    ...(names.has(item.id) ? { name: names.get(item.id) } : entities.has(item.id) ? { name: entities.get(item.id)?.name, kind: entities.get(item.id)?.kind } : {}),
    ...(item.workspace ? { workspace: names.get(item.workspace) ?? item.workspace } : {}),
    fixCount: item.fixCount,
    revertCount: item.revertCount,
    followUpFixes: item.followUpFixes,
    totalCommits: item.totalCommits,
    fixDensity: item.fixDensity,
    samples: item.samples.slice(0, 3),
  });
  const sections = {
    files: () => insights.hotspots.files.slice(0, limit).map(spot),
    workspaces: () => insights.hotspots.workspaces.slice(0, limit).map(spot),
    entities: () => insights.hotspots.entities.slice(0, limit).map(spot),
    "co-changes": () => insights.coChanges.slice(0, limit).map((pair) => ({ ...pair, ...(pair.scope === "workspace" ? { a: names.get(pair.a) ?? pair.a, b: names.get(pair.b) ?? pair.b } : {}), samples: pair.samples.slice(0, 3) })),
    orphans: () =>
      insights.orphans.slice(0, limit).map((orphan) => {
        const entity = entities.get(orphan.entity);
        return { ...orphan, name: entity?.name ?? orphan.entity, ...(orphan.workspace ? { workspace: names.get(orphan.workspace) ?? orphan.workspace } : {}), ...(entity ? { source: located(snapshot, entity.source) } : {}) };
      }),
  } as const;
  const scopes = options.scope ? [options.scope] : HOTSPOT_QUERY_SCOPES;
  return {
    channel,
    window: insights.window,
    totals: { files: insights.hotspots.files.length, workspaces: insights.hotspots.workspaces.length, entities: insights.hotspots.entities.length, "co-changes": insights.coChanges.length, orphans: insights.orphans.length },
    ...Object.fromEntries(scopes.map((scope) => [scope, sections[scope]()])),
  };
}

export const FINDING_QUERY_TIERS = FINDING_TIERS;

/** Deterministic findings, optionally filtered by tier, check, entity, or repository path. */
export function findingsOf(snapshot: Snapshot, channel: string, options: { tier?: FindingTier; check?: string; entity?: string; path?: string; limit?: number } = {}) {
  const limit = options.limit ?? 50;
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace.name]));
  const all = (snapshot.findings ?? []).filter(
    (finding) =>
      (!options.tier || finding.tier === options.tier) &&
      (!options.check || finding.check === options.check) &&
      (!options.entity || finding.entity === options.entity) &&
      (!options.path || finding.location.path === options.path || finding.location.path.endsWith(`/${options.path}`)),
  );
  return {
    channel,
    total: all.length,
    counts: {
      defects: all.filter((finding) => finding.tier === "defect").length,
      risks: all.filter((finding) => finding.tier === "risk").length,
      hygiene: all.filter((finding) => finding.tier === "hygiene").length,
    },
    findings: all.slice(0, limit).map((finding) => ({
      ...finding,
      ...(finding.workspace ? { workspaceName: workspaces.get(finding.workspace) ?? finding.workspace } : {}),
      permalink: permalink(snapshot, finding.location),
    })),
    ...(all.length > limit ? { truncated: all.length - limit } : {}),
  };
}

/** Engineering rules, optionally restricted to one category. */
export function rulesOf(snapshot: Snapshot, category?: RuleCategory) {
  if (!snapshot.rules) throw new Error(NO_INSIGHTS);
  return snapshot.rules.filter((rule) => !category || rule.category === category);
}

/** Feature index ranked by structural score, with counts and docs links. */
export function featuresOf(snapshot: Snapshot, channel: string, options: { limit?: number; offset?: number; tier?: (typeof FEATURE_TIERS)[number] } = {}) {
  const plan = planPages(snapshot);
  const all = rankFeatures(snapshot.features).filter((feature) => !options.tier || (feature.tier ?? "product") === options.tier);
  const start = options.offset ?? 0;
  const limit = options.limit ?? 50;
  return {
    channel,
    total: all.length,
    offset: start,
    limit,
    features: all.slice(start, start + limit).map((feature) => ({
      id: feature.id,
      slug: feature.slug,
      title: feature.title,
      summary: feature.summary,
      tier: feature.tier ?? "product",
      visuals: feature.visuals ?? [],
      score: feature.score,
      workspaces: feature.workspaces.length,
      entities: feature.entities.length,
      tables: feature.tables?.length ?? 0,
      stateMachines: feature.stateMachines?.length ?? 0,
      flows: feature.flows.length,
      lastChangedAt: feature.lastChangedAt,
      docs: `docs://${channel}/features/${plan.features.get(feature.id) ?? feature.slug}.md`,
    })),
  };
}

/** Finds a feature by exact id/slug/title, or by a unique partial match; ambiguous queries throw with candidates. */
export function findFeature(snapshot: Snapshot, query: string) {
  const q = query.toLowerCase();
  const exact = (snapshot.features ?? []).find((feature) => feature.id === query || feature.slug === query || feature.title.toLowerCase() === q);
  if (exact) return exact;
  const partial = (snapshot.features ?? []).filter((feature) => feature.slug.includes(q) || feature.title.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new Error(`Ambiguous feature "${query}": ${partial.slice(0, 10).map((feature) => feature.slug).join(", ")}${partial.length > 10 ? ", …" : ""}. Use an exact slug.`);
  return undefined;
}

/** Vertical detail of one feature: workspaces, entities, flows, tables, and state machines. */
export function featureDetails(snapshot: Snapshot, channel: string, query: string) {
  const feature = findFeature(snapshot, query);
  if (!feature) throw new Error(`No feature "${query}". Use \`list_features\` to inspect available features.`);
  const plan = planPages(snapshot);
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const machines = new Map((snapshot.stateMachines ?? []).map((machine) => [machine.id, machine]));
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const { flags: flagIds, ...featureWithoutFlagIds } = feature;
  return {
    channel,
    ...featureWithoutFlagIds,
    tier: feature.tier ?? "product",
    visuals: (feature.visuals ?? []).map((visual) => ({ ...visual, docs: `docs://${channel}/walkthroughs/${visual.flowId}.md#${visual.stepId}` })),
    ...(flagIds?.length ? { flags: resolveFeatureFlags(snapshot, feature) } : {}),
    workspaces: feature.workspaces.map((id) => ({ id, name: workspaces.get(id)?.name ?? id, path: workspaces.get(id)?.path ?? "" })),
    entities: feature.entities.map((id) => {
      const entity = entities.get(id);
      return { id, ...(entity ? { kind: entity.kind, name: entity.name, source: entity.source } : {}) };
    }),
    flows: feature.flows.map((id) => {
      const flow = snapshot.flows.find((candidate) => candidate.id === id);
      return { id, title: flow?.title ?? id, completeness: flow?.completeness, docs: `docs://${channel}/${flowDocPath(plan, id)}` };
    }),
    stateMachines: (feature.stateMachines ?? []).map((id) => machines.get(id) ?? { id }),
    docsPage: `docs://${channel}/features/${plan.features.get(feature.id) ?? feature.slug}.md`,
  };
}

/** Feature-grouped changelog buckets, optionally filtered to one bucket or one feature. */
export function changelogOf(snapshot: Snapshot, channel: string, options: { bucket?: string; feature?: string; limit?: number } = {}) {
  const buckets = snapshot.history?.changelog ?? [];
  const feature = options.feature ? findFeature(snapshot, options.feature) : undefined;
  if (options.feature && !feature) throw new Error(`No feature "${options.feature}".`);
  const filtered = buckets.filter((bucket) => !options.bucket || bucket.id === options.bucket || bucket.label === options.bucket || bucket.tag === options.bucket);
  const limit = options.limit ?? 10;
  const shaped = filtered.map((bucket) => {
    if (!feature) {
      return { ...bucket, groups: bucket.groups.map((group) => ({ ...group, docs: group.featureId ? `docs://${channel}/features/${planPages(snapshot).features.get(group.featureId) ?? group.slug}.md` : undefined })) };
    }
    // Feature-filtered output excludes unrelated platform commits, drops empty buckets, and
    // recomputes counts strictly over the matched feature group(s).
    const groups = bucket.groups.filter((group) => group.featureId === feature.id).map((group) => ({ ...group, docs: group.featureId ? `docs://${channel}/features/${planPages(snapshot).features.get(group.featureId) ?? group.slug}.md` : undefined }));
    if (groups.length === 0) return undefined;
    const items = groups.flatMap((group) => [...group.breaking, ...group.features, ...group.fixes, ...group.other]);
    const seen = new Set<string>();
    const unique = items.filter((entry) => !seen.has(entry.sha) && (seen.add(entry.sha), true));
    const { platform: _platform, ...rest } = bucket;
    return { ...rest, groups, counts: { commits: unique.length, breaking: unique.filter((entry) => entry.breaking).length, features: unique.filter((entry) => entry.type === "feat").length, fixes: unique.filter((entry) => entry.type === "fix").length } };
  });
  const present = shaped.filter((bucket): bucket is NonNullable<typeof bucket> => bucket !== undefined);
  return {
    channel,
    total: present.length,
    buckets: present.slice(0, limit),
  };
}

/** Resolves a workspace (ID, package name, short name, or path) or an entity (ID or exact name). */
export function findImpactTarget(snapshot: Snapshot, query: string): { id: string; kind: "workspace" | "entity"; name: string } | undefined {
  const workspace = snapshot.workspaces.find((item) => item.id === query || item.name === query || item.path === query || item.name.replace(/^@[^/]+\//, "") === query);
  if (workspace) return { id: workspace.id, kind: "workspace", name: workspace.name };
  const entity = findEntity(snapshot, query);
  return entity ? { id: entity.id, kind: "entity", name: entity.name } : undefined;
}

/** Blast radius of a workspace or entity, with names and a one-line summary. */
export function impactOf(snapshot: Snapshot, channel: string, query: string) {
  const target = findImpactTarget(snapshot, query);
  if (!target) throw new Error(`No workspace or entity "${query}" in channel ${channel}. Use \`search\` to find IDs.`);
  const radius = computeBlastRadius(snapshot, target.id);
  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const describe = (id: string) => ({ id, name: byId.get(id)?.name ?? id, role: byId.get(id)?.role ?? "unknown" });
  const total = radius.direct.length + radius.transitive.length;
  return {
    channel,
    target,
    summary: `Blast radius: ${radius.direct.length} direct · ${radius.transitive.length} transitive workspace${total === 1 ? "" : "s"} · ${radius.apps.length} app${radius.apps.length === 1 ? "" : "s"} affected`,
    owners: radius.owners.map(describe),
    direct: radius.direct.map(describe),
    transitive: radius.transitive.map(describe),
    apps: radius.apps.map(describe),
    runtimes: radius.runtimes,
    contracts: radius.contracts,
  };
}
