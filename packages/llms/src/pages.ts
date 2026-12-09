import { formatFlagDefault, formatTypeShape, makeEntityId, rankFeatures, renderStateMachineDiagram, splitFeaturesByTier, REF_ENTITY_KINDS, repoWebUrl, resolveFeatureFlags, type Feature, type Flow, type GraphEdge, type GraphView, type RefEntity, type RefEntityKind, type Snapshot, type SnapshotDiff, type TypeShape, type VisualFlow, type Workspace } from "@everdoc/ir";
import { comparePagePath } from "./diff-md.js";
import { canonicalUrl, renderComparePage, withFrontmatter, type MarkdownPageOptions } from "./frontmatter.js";
import { renderFindingsPage, renderInsightsPage, renderRulesPage, renderSkillMarkdown } from "./guardrails.js";
import { attr, capitalize, cmp, code, flowDocPath, isKeyFlow, kindCounts, kindTitle, oneLine, planPages, rankFlows, relLink, rpcNamespace, shortName, shortSha, sourceLink, table, type PagePlan } from "./plan.js";

const SHAPE = { maxDepth: 3, maxItems: 24, maxLength: 1200 } as const;
const MAX_USAGES = 5;


/**
 * The Markdown mirror of the site for one snapshot: relative `.md` path → content, with
 * keys in sorted order. Includes `compare/<a>...<b>.md` for every diff passed in (those
 * paths are site-level; the rest are relative to the channel root). Every page but `skill.md`
 * (an Agent Skill with its own frontmatter) starts with YAML frontmatter: `title`, `description`,
 * `channel`, and with `options.siteUrl` the `canonical` URL of its HTML page.
 */
export function renderMarkdownPages(snapshot: Snapshot, diffs: readonly SnapshotDiff[] = [], options: MarkdownPageOptions = {}): Record<string, string> {
  const plan = planPages(snapshot);
  const pages = new Map<string, string>();
  const ctx: Ctx = { snapshot, plan, workspaces: new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace])), diffs };
  pages.set("index.md", indexPage(ctx));
  pages.set("architecture.md", architecturePage(ctx));
  for (const workspace of snapshot.workspaces) pages.set(`architecture/${plan.workspaces.get(workspace.id)}.md`, workspacePage(ctx, workspace));
  pages.set("flows.md", flowsPage(ctx));
  for (const flow of snapshot.flows) if (plan.flowPages.has(flow.id)) pages.set(`flows/${plan.flows.get(flow.id)}.md`, flowPage(ctx, flow));
  if ((snapshot.features ?? []).length > 0) {
    pages.set("features.md", featuresIndexPage(ctx));
    for (const feature of snapshot.features ?? []) pages.set(`features/${plan.features.get(feature.id) ?? feature.slug}.md`, featurePage(ctx, feature));
  }
  pages.set("reference/cli.md", entityListPage(ctx, "reference/cli.md", "CLI commands", ["cli-command"]));
  pages.set("reference/env.md", envPage(ctx));
  for (const [key, list] of plan.rpcNamespaces) pages.set(`reference/rpc/${key}.md`, groupPage(ctx, `reference/rpc/${key}.md`, `RPC: ${groupLabel(list)}`, list));
  for (const [key, list] of plan.httpGroups) pages.set(`reference/http/${key}.md`, groupPage(ctx, `reference/http/${key}.md`, `HTTP: ${key}`, list));
  pages.set("reference/ipc.md", entityListPage(ctx, "reference/ipc.md", "IPC channels", ["ipc-channel"]));
  pages.set("reference/mcp.md", entityListPage(ctx, "reference/mcp.md", "MCP tools, resources, and prompts", ["mcp-tool", "mcp-resource", "mcp-prompt"]));
  pages.set("reference/routes.md", entityListPage(ctx, "reference/routes.md", "UI routes", ["route"]));
  for (const [path, title, kind] of [["reference/events.md", "Events", "event"], ["reference/processes.md", "External processes", "external-process"], ["reference/config.md", "Config files", "config-file"]] as const) {
    if (snapshot.entities.some((entity) => entity.kind === kind)) pages.set(path, entityListPage(ctx, path, title, [kind]));
  }
  for (const [key, list] of plan.schemaModules) pages.set(`reference/schemas/${key}.md`, groupPage(ctx, `reference/schemas/${key}.md`, `Schemas: ${plan.schemaLabels.get(key) ?? key}`, list));
  pages.set("reference.md", referencePage(ctx));
  pages.set("reference/rpc.md", sectionIndexPage(ctx, "RPC", "methods", [...plan.rpcNamespaces].map(([key, list]) => [groupLabel(list), `rpc/${key}.md`, list.length])));
  pages.set("reference/http.md", sectionIndexPage(ctx, "HTTP routes", "routes", [...plan.httpGroups].map(([key, list]) => [key, `http/${key}.md`, list.length])));
  pages.set("reference/schemas.md", sectionIndexPage(ctx, "Schemas", "schemas", [...plan.schemaModules].map(([key, list]) => [plan.schemaLabels.get(key) ?? key, `schemas/${key}.md`, list.length])));
  pages.set("walkthroughs.md", walkthroughsPage(ctx));
  for (const flow of snapshot.visualFlows ?? []) pages.set(`walkthroughs/${flow.id}.md`, walkthroughPage(ctx, flow));
  pages.set("changes.md", changesPage(ctx));
  pages.set("about/coverage.md", coveragePage(ctx));
  pages.set("insights.md", renderInsightsPage(snapshot, header(ctx, "Insights and hotspots"), {
    workspace: (id) => {
      const name = plan.workspaces.get(id);
      const workspace = ctx.workspaces.get(id);
      return name && workspace ? `[${code(workspace.name)}](architecture/${name}.md)` : code(id);
    },
    flow: (id) => {
      const flow = snapshot.flows.find((candidate) => candidate.id === id);
      return flow ? `[${flow.title}](${flowDocPath(plan, id)})` : code(id);
    },
    entity: (id) => entityLink(ctx, "insights.md", id),
  }));
  pages.set("rules.md", renderRulesPage(snapshot, header(ctx, "Suggested engineering rules")));
  pages.set("findings.md", renderFindingsPage(snapshot, header(ctx, "Findings")));
  pages.set("skill.md", renderSkillMarkdown(snapshot));
  const channel = snapshot.meta.channel;
  const repoName = snapshot.meta.repo.name;
  for (const [path, text] of pages) {
    if (path === "skill.md") continue;
    const canonical = channel ? canonicalUrl(options.siteUrl, `${channel}/${path}`) : undefined;
    // The home page describes the whole atlas, like its HTML page's meta description.
    const description = path === "index.md" ? `Architecture, flows, and API reference for ${repoName}, compiled from source by Everdoc.` : undefined;
    pages.set(path, withFrontmatter(text, { repoName, ...(canonical ? { canonical } : {}), ...(channel ? { channel } : {}), ...(description ? { description } : {}) }));
  }
  for (const diff of diffs) pages.set(comparePagePath(diff), renderComparePage(diff, snapshot, options));
  return Object.fromEntries([...pages].sort(([a], [b]) => cmp(a, b)));
}

interface Ctx {
  snapshot: Snapshot;
  plan: PagePlan;
  workspaces: Map<string, Workspace>;
  diffs: readonly SnapshotDiff[];
}

function header(ctx: Ctx, title: string): string[] {
  const { meta } = ctx.snapshot;
  const repo = repoWebUrl(meta);
  const tree = meta.commit && repo ? `${repo}/tree/${meta.commit}` : undefined;
  const at = `${meta.ref ?? meta.channel ?? "snapshot"} @ ${tree ? `[\`${shortSha(meta.commit)}\`](${tree})` : code(shortSha(meta.commit))}`;
  return [`# ${title}`, "", `> ${meta.repo.name} · ${meta.channel ? `channel \`${meta.channel}\` · ` : ""}${at}${meta.committedAt ? ` · ${meta.committedAt.slice(0, 10)}` : ""} · generated by Everdoc from source (no LLM).`, ""];
}

function indexPage(ctx: Ctx): string {
  const { snapshot } = ctx;
  const counts = kindCounts(snapshot);
  const lines = header(ctx, `${snapshot.meta.repo.name} architecture`);
  lines.push("## At a glance", "");
  const rows: unknown[][] = [["Workspaces", snapshot.workspaces.length], ["Flows", snapshot.flows.length], ["Docs indexed", snapshot.docs.length]];
  for (const kind of REF_ENTITY_KINDS) if (counts.get(kind)) rows.push([capitalize(kindTitle(kind)), counts.get(kind)]);
  lines.push(table(["", "Count"], rows));
  lines.push("## Contents", "");
  lines.push("- [Architecture](architecture.md): system view, workspaces, and package families");
  lines.push(`- [Flows](flows.md): ${snapshot.flows.length} step-by-step execution flows`);
  lines.push("- Reference:");
  const refs: Array<[string, string, RefEntityKind[]]> = [
    ["reference/cli.md", "CLI", ["cli-command"]],
    ["reference/env.md", "Environment variables", ["env-var"]],
    ["reference/ipc.md", "IPC", ["ipc-channel"]],
    ["reference/mcp.md", "MCP", ["mcp-tool", "mcp-resource", "mcp-prompt"]],
    ["reference/routes.md", "UI routes", ["route"]],
  ];
  for (const [path, label, kinds] of refs) lines.push(`  - [${label}](${path}) (${kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0)})`);
  if (ctx.plan.rpcNamespaces.size > 0) lines.push(`  - RPC: ${[...ctx.plan.rpcNamespaces].map(([key, list]) => `[${groupLabel(list)}](reference/rpc/${key}.md)`).join(", ")}`);
  if (ctx.plan.httpGroups.size > 0) lines.push(`  - HTTP: ${[...ctx.plan.httpGroups.keys()].map((key) => `[${key}](reference/http/${key}.md)`).join(", ")}`);
  if (ctx.plan.schemaModules.size > 0) lines.push(`  - Schemas (${ctx.plan.schemaModules.size} pages): ${[...ctx.plan.schemaModules].map(([key, list]) => `[${ctx.plan.schemaLabels.get(key) ?? key}](reference/schemas/${key}.md) (${list.length})`).join(", ")}`);
  lines.push("- [Insights](insights.md): bug hotspots, co-change pairs, orphan contracts, layer violations, and a suggested reading order");
  lines.push(`- [Suggested rules](rules.md): ${snapshot.rules?.length ?? 0} evidence-backed engineering rules; [SKILL.md](skill.md) for agents`);
  lines.push("- [Changes](changes.md): releases and recent commits");
  for (const diff of ctx.diffs) lines.push(`- [Compare ${diff.base.channel} → ${diff.head.channel}](${relLink("index.md", `../${comparePagePath(diff)}`)}): ${diff.headline}`);
  lines.push("- [Coverage](about/coverage.md): what the extractors found and how complete it is", "");
  return lines.join("\n");
}

/** Reference sections with entries, in sidebar order (the site's reference index). */
function referencePage(ctx: Ctx): string {
  const counts = kindCounts(ctx.snapshot);
  const total = (kinds: readonly RefEntityKind[]) => kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0);
  const lines = header(ctx, "Reference");
  const rows: unknown[][] = [];
  const single: Array<[string, string, RefEntityKind[]]> = [
    ["reference/cli.md", "CLI commands", ["cli-command"]],
    ["reference/env.md", "Environment variables", ["env-var"]],
    ["reference/ipc.md", "IPC channels", ["ipc-channel"]],
    ["reference/mcp.md", "MCP tools, resources, and prompts", ["mcp-tool", "mcp-resource", "mcp-prompt"]],
    ["reference/routes.md", "UI routes", ["route"]],
    ["reference/events.md", "Events", ["event"]],
    ["reference/processes.md", "External processes", ["external-process"]],
    ["reference/config.md", "Config files", ["config-file"]],
  ];
  for (const [path, label, kinds] of single) if (total(kinds) > 0) rows.push([`[${label}](${path})`, total(kinds)]);
  for (const [key, list] of ctx.plan.rpcNamespaces) rows.push([`[RPC: ${groupLabel(list)}](reference/rpc/${key}.md)`, list.length]);
  for (const [key, list] of ctx.plan.httpGroups) rows.push([`[HTTP: ${key}](reference/http/${key}.md)`, list.length]);
  for (const [key, list] of ctx.plan.schemaModules) rows.push([`[Schemas: ${ctx.plan.schemaLabels.get(key) ?? key}](reference/schemas/${key}.md)`, list.length]);
  lines.push(rows.length > 0 ? table(["Section", "Entries"], rows) : "No reference entities were extracted.\n");
  return lines.join("\n");
}

/** Index of a grouped reference section (`reference/rpc.md`): one row per group page. */
function sectionIndexPage(ctx: Ctx, title: string, noun: string, groups: Array<[string, string, number]>): string {
  const lines = header(ctx, title);
  const total = groups.reduce((sum, [, , count]) => sum + count, 0);
  lines.push(`${total} ${noun} in ${groups.length} group${groups.length === 1 ? "" : "s"}.`, "");
  if (groups.length > 0) lines.push(table(["Group", "Entries"], groups.map(([label, path, count]) => [`[${label}](${path})`, count])));
  return lines.join("\n");
}

function walkthroughsPage(ctx: Ctx): string {
  const flows = ctx.snapshot.visualFlows ?? [];
  const lines = header(ctx, "Walkthroughs");
  lines.push(flows.length > 0 ? `${flows.length} screenshot walkthrough${flows.length === 1 ? "" : "s"} of user-facing flows.` : "No screenshot walkthroughs yet. Add `visualFlows` to the Everdoc config to record them.", "");
  for (const flow of flows) lines.push(`- [${flow.title}](walkthroughs/${flow.id}.md): ${flow.steps.length} step${flow.steps.length === 1 ? "" : "s"}${flow.description ? `. ${oneLine(flow.description)}` : ""}`);
  lines.push("");
  return lines.join("\n");
}

function walkthroughPage(ctx: Ctx, flow: VisualFlow): string {
  const path = `walkthroughs/${flow.id}.md`;
  const channel = ctx.snapshot.meta.channel;
  const lines = header(ctx, flow.title);
  if (flow.description) lines.push(flow.description.trim(), "");
  flow.steps.forEach((step, index) => {
    lines.push(`<a id="${step.id}"></a>`, "", `## ${index + 1}. ${step.title}`, "");
    if (step.caption) lines.push(step.caption.trim(), "");
    if (step.route) lines.push(`- Route: ${code(step.route)}`);
    if (step.linkedEntity) lines.push(`- Exercises: ${entityLink(ctx, path, step.linkedEntity)}`);
    // Screenshots live next to the site pages (`assets/visuals/<channel>/...`), two levels above this page.
    if (channel) for (const [theme, image] of Object.entries(step.images)) if (image) lines.push(`- Screenshot (${theme}): [${image.path.split("/").pop()}](../../assets/visuals/${channel}/${image.path})`);
    lines.push("");
  });
  return lines.join("\n");
}

function view(ctx: Ctx, id: string): GraphView | undefined {
  return ctx.snapshot.graph.views.find((candidate) => candidate.id === id);
}

function architecturePage(ctx: Ctx): string {
  const { snapshot, plan } = ctx;
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const edges = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  const label = (id: string) => nodes.get(id)?.label ?? id;
  const lines = header(ctx, "Architecture");
  const system = view(ctx, "view:system");
  if (system) {
    lines.push("## System", "", system.description ?? "", "");
    const ids = new Map(system.nodes.map((id, index) => [id, `n${index}`]));
    lines.push("```mermaid", "flowchart LR");
    for (const id of system.nodes) lines.push(`  ${ids.get(id)}["${label(id).replace(/"/g, "'")}"]`);
    for (const edgeId of system.edges) {
      const edge = edges.get(edgeId);
      if (!edge || !ids.has(edge.from) || !ids.has(edge.to)) continue;
      lines.push(`  ${ids.get(edge.from)} -- "${edge.kind}${edge.label ? `: ${edge.label}` : ""}" --> ${ids.get(edge.to)}`);
    }
    lines.push("```", "");
    lines.push(table(["From", "Kind", "To", "Weight", "Example"], system.edges.map((id) => edges.get(id)).filter((edge): edge is GraphEdge => !!edge).map((edge) => [label(edge.from), edge.kind, label(edge.to), edge.label ?? edge.weight ?? "", edge.via ? entityLink(ctx, "architecture.md", edge.via) : ""])));
  }
  lines.push("## Workspaces", "");
  const entityCount = new Map<string, number>();
  for (const entity of snapshot.entities) if (entity.workspace) entityCount.set(entity.workspace, (entityCount.get(entity.workspace) ?? 0) + 1);
  lines.push(
    table(
      ["Workspace", "Path", "Role", "Runtimes", "Group", "Entities", "Depends on"],
      [...snapshot.workspaces].sort((a, b) => cmp(a.name, b.name)).map((workspace) => [
        `[${workspace.name}](architecture/${plan.workspaces.get(workspace.id)}.md)`,
        code(workspace.path),
        workspace.role,
        workspace.runtimes.join(", "),
        nodes.get(workspace.id)?.group ?? "",
        entityCount.get(workspace.id) ?? 0,
        workspace.dependencies.map((dep) => shortName(ctx.workspaces.get(dep)?.name ?? dep)).join(", "),
      ]),
    ),
  );
  const families = snapshot.graph.nodes.filter((node) => node.kind === "family");
  if (families.length > 0) {
    lines.push("## Package families", "");
    for (const family of families) lines.push(`- **${family.label}**: ${snapshot.graph.nodes.filter((node) => node.parent === family.id && node.kind === "workspace").map((node) => node.label).sort().join(", ")}`);
    lines.push("");
  }
  const workspacesView = view(ctx, "view:workspaces");
  if (workspacesView) {
    lines.push("## Workspace dependencies", "", workspacesView.description ?? "", "");
    lines.push(table(["From", "To", "Imports"], workspacesView.edges.map((id) => edges.get(id)).filter((edge): edge is GraphEdge => !!edge).map((edge) => [label(edge.from), label(edge.to), edge.weight ?? ""])));
    if (workspacesView.hidden?.ubiquitous?.length) lines.push(`Used by nearly every workspace (edges hidden): ${workspacesView.hidden.ubiquitous.map(label).join(", ")}.`, "");
  }
  return lines.join("\n");
}

function workspacePage(ctx: Ctx, workspace: Workspace): string {
  const { snapshot, plan } = ctx;
  const path = `architecture/${plan.workspaces.get(workspace.id)}.md`;
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const edges = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  const lines = header(ctx, workspace.name);
  if (workspace.description) lines.push(workspace.description, "");
  lines.push(
    table(
      ["Property", "Value"],
      [
        ["Path", code(workspace.path)],
        ["Role", workspace.role],
        ["Runtimes", workspace.runtimes.join(", ") || "unknown"],
        ["Version", workspace.version ?? ""],
        ["Manifest", sourceLink(snapshot, workspace.manifest)],
        ["Entrypoints", workspace.entrypoints.map((entry) => sourceLink(snapshot, entry)).join(", ")],
      ],
    ),
  );
  const dependents = snapshot.workspaces.filter((other) => other.dependencies.includes(workspace.id)).map((other) => other.name).sort();
  lines.push("## Dependencies", "");
  lines.push(`- Workspaces: ${workspace.dependencies.map((dep) => `[${ctx.workspaces.get(dep)?.name ?? dep}](${relLink(path, `architecture/${plan.workspaces.get(dep)}.md`)})`).join(", ") || "none"}`);
  lines.push(`- Used by: ${dependents.join(", ") || "none"}`);
  if (workspace.externalDependencies?.length) lines.push(`- External (${workspace.externalDependencies.length}): ${workspace.externalDependencies.slice(0, 40).map(code).join(", ")}${workspace.externalDependencies.length > 40 ? ", …" : ""}`);
  lines.push("");
  const own = view(ctx, makeEntityId("view", "workspace", workspace.name));
  if (own) {
    lines.push("## Modules", "");
    const modules = own.nodes.map((id) => nodes.get(id)).filter((node) => node?.kind === "module" && node.workspace === workspace.id);
    lines.push(table(["Module", "Files"], modules.map((node) => [code(node?.label ?? ""), node?.weight ?? ""])));
    const moduleEdges = own.edges.map((id) => edges.get(id)).filter((edge): edge is GraphEdge => !!edge);
    if (moduleEdges.length > 0) lines.push("### Module imports", "", table(["From", "To", "Imports"], moduleEdges.map((edge) => [nodes.get(edge.from)?.label ?? edge.from, nodes.get(edge.to)?.label ?? edge.to, edge.weight ?? ""])));
  }
  const entities = snapshot.entities.filter((entity) => entity.workspace === workspace.id);
  if (entities.length > 0) {
    lines.push("## Defined here", "");
    for (const kind of REF_ENTITY_KINDS) {
      const list = entities.filter((entity) => entity.kind === kind);
      if (list.length === 0) continue;
      const shown = list.slice(0, 60).map((entity) => entityLink(ctx, path, entity.id));
      lines.push(`- **${capitalize(kindTitle(kind, list.length))}** (${list.length}): ${shown.join(", ")}${list.length > 60 ? `, … +${list.length - 60}` : ""}`);
    }
    lines.push("");
  }
  const protocol = snapshot.graph.edges.filter((edge) => edge.kind !== "imports" && (edge.from === workspace.id || edge.to === workspace.id || nodes.get(edge.from)?.workspace === workspace.id || nodes.get(edge.to)?.workspace === workspace.id));
  if (protocol.length > 0) {
    lines.push("## Protocol edges", "", table(["From", "Kind", "To", "Weight"], protocol.map((edge) => [nodes.get(edge.from)?.label ?? edge.from, edge.kind, nodes.get(edge.to)?.label ?? edge.to, edge.label ?? edge.weight ?? ""])));
  }
  return lines.join("\n");
}

function flowsPage(ctx: Ctx): string {
  const { snapshot, plan } = ctx;
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const label = (id: string) => nodes.get(id)?.label ?? id;
  const lines = header(ctx, "Flows");
  const ranked = rankFlows(snapshot.flows);
  const link = (flow: Flow) => {
    const path = flowDocPath(plan, flow.id);
    return `[${flow.title}](${path.startsWith("flows.md#") ? path.slice("flows.md".length) : path})`;
  };
  const row = (flow: Flow) => [link(flow), `${flow.trigger.kind}: ${flow.trigger.label}`, flow.steps.length, flow.completeness ?? "", flow.pinned ? "pinned" : (flow.score ?? "")];
  lines.push("## Key flows", "", table(["Flow", "Trigger", "Steps", "Completeness", "Score"], ranked.filter(isKeyFlow).map(row)));
  lines.push(`## All flows (${snapshot.flows.length})`, "", `Ranked by score. The top ${plan.flowPages.size} have their own page; the rest are summarized below.`, "", table(["Flow", "Trigger", "Steps", "Completeness", "Score"], ranked.map(row)));
  const rest = ranked.filter((flow) => !plan.flowPages.has(flow.id));
  if (rest.length > 0) {
    lines.push(`## Other flows (${rest.length})`, "");
    for (const flow of rest) {
      lines.push(`<a id="${plan.flows.get(flow.id)}"></a>`, "", `### ${flow.title}`, "");
      lines.push(`- Trigger: ${flow.trigger.kind} ${code(flow.trigger.label)}${flow.trigger.entity ? ` (${entityLink(ctx, "flows.md", flow.trigger.entity)})` : ""} · ${flow.completeness ?? "unknown"}`);
      flow.steps.forEach((step, index) => lines.push(`${index + 1}. ${step.title}: ${label(step.from)} → ${label(step.to)}${step.via ? ` via ${step.via}` : ""}${step.unresolved ? " · unresolved" : ""}${step.source ? ` (${sourceLink(snapshot, step.source)})` : ""}`));
      lines.push("");
    }
  }
  return lines.join("\n");
}

function flowPage(ctx: Ctx, flow: Flow): string {
  const { snapshot } = ctx;
  const path = `flows/${ctx.plan.flows.get(flow.id)}.md`;
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const label = (id: string) => nodes.get(id)?.label ?? id;
  const lines = header(ctx, flow.title);
  if (flow.summary) lines.push(flow.summary, "");
  lines.push(`- Trigger: ${flow.trigger.kind} ${code(flow.trigger.label)}${flow.trigger.entity ? ` (${entityLink(ctx, path, flow.trigger.entity)})` : ""}`);
  lines.push(`- Completeness: ${flow.completeness ?? "unknown"}${flow.completeness === "partial" ? " (at least one hop is dynamic and could not be resolved statically)" : ""}`);
  if (flow.tags?.length) lines.push(`- Tags: ${flow.tags.join(", ")}`);
  lines.push("", "## Steps", "");
  flow.steps.forEach((step, index) => {
    const via = step.via ? ` via ${step.via}` : "";
    const entity = step.entity ? ` (${entityLink(ctx, path, step.entity)})` : "";
    lines.push(`${index + 1}. **${step.title}**: ${label(step.from)} → ${label(step.to)}${via}${entity}${step.async ? " · async" : ""}${step.unresolved ? " · unresolved" : ""}`);
    if (step.description) lines.push(`   ${oneLine(step.description, 300)}`);
    if (step.source) lines.push(`   Source: ${sourceLink(snapshot, step.source)}`);
    if (step.payload) lines.push(`   Payload: ${code(formatTypeShape(step.payload, { maxLength: 200 }))}`);
    if (step.collapsed?.length) lines.push(`   Folded: ${step.collapsed.map((ref) => sourceLink(snapshot, ref)).join(", ")}`);
  });
  lines.push("");
  return lines.join("\n");
}

function envPage(ctx: Ctx): string {
  const list = ctx.snapshot.entities.filter((entity): entity is Extract<RefEntity, { kind: "env-var" }> => entity.kind === "env-var").sort((a, b) => cmp(a.name, b.name));
  const lines = header(ctx, "Environment variables");
  lines.push(`${list.length} variables. Required variables must be set; defaults are shown as written in source.`, "");
  lines.push(table(["Variable", "Required", "Default", "Workspace", "Description", "Source"], list.map((entity) => [`<a id="${anchorOf(ctx, entity)}"></a>${code(entity.name)}`, entity.required ? "yes" : "", entity.default !== undefined ? code(entity.default) : "", shortName(ctx.workspaces.get(entity.workspace ?? "")?.name ?? ""), oneLine(entity.description), sourceLink(ctx.snapshot, entity.source)])));
  return lines.join("\n");
}

function entityListPage(ctx: Ctx, path: string, title: string, kinds: RefEntityKind[]): string {
  const list = ctx.snapshot.entities.filter((entity) => kinds.includes(entity.kind)).sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || cmp(a.name, b.name) || cmp(a.id, b.id));
  return groupPage(ctx, path, title, list);
}

function groupPage(ctx: Ctx, path: string, title: string, list: readonly RefEntity[]): string {
  const lines = header(ctx, title);
  lines.push(`${list.length} ${list.length === 1 ? "entry" : "entries"}.`, "");
  for (const entity of list) lines.push(...entitySection(ctx, path, entity));
  return lines.join("\n");
}

function entitySection(ctx: Ctx, path: string, entity: RefEntity): string[] {
  const { snapshot } = ctx;
  const lines = [`<a id="${anchorOf(ctx, entity)}"></a>`, "", `## ${code(entity.name)}`, ""];
  if (entity.deprecated) lines.push("> **Deprecated.**", "");
  if (entity.description) lines.push(entity.description.trim(), "");
  const facts: string[] = [`Kind: ${entity.kind}`];
  if (entity.workspace) facts.push(`Workspace: [${ctx.workspaces.get(entity.workspace)?.name ?? entity.workspace}](${relLink(path, `architecture/${ctx.plan.workspaces.get(entity.workspace)}.md`)})`);
  facts.push(`Source: ${sourceLink(snapshot, entity.source)}`);
  const handlers = attr(entity, "handlers");
  const callers = attr(entity, "callers");
  if (entity.attributes && ("handlers" in entity.attributes || "callers" in entity.attributes)) facts.push(`Handlers: ${handlers} · Callers: ${callers}`);
  lines.push(...facts.map((fact) => `- ${fact}`));
  const shape = (label: string, value: TypeShape | undefined) => {
    if (value) lines.push(`- ${label}: ${code(formatTypeShape(value, SHAPE))}`);
  };
  switch (entity.kind) {
    case "cli-command":
      if (entity.args.length > 0) lines.push(`- Arguments: ${entity.args.map((arg) => code(`<${arg.name}${arg.optional ? "?" : ""}>`)).join(" ")}`);
      if (entity.flags.length > 0) {
        lines.push("", table(["Flag", "Type", "Required", "Default", "Description"], entity.flags.map((flag) => [code(`--${flag.name}${flag.short ? `, -${flag.short}` : ""}`), code(formatTypeShape(flag.type)), flag.required ? "yes" : "", flag.default !== undefined ? code(flag.default) : "", oneLine(flag.description)])).trimEnd(), "");
      }
      break;
    case "rpc":
      lines.push(`- Method: ${code(entity.method)}${entity.transport ? ` · transport ${entity.transport}` : ""}${entity.stream ? " · streaming" : ""}`);
      shape("Input", entity.input);
      shape("Output", entity.output);
      shape("Error", entity.error);
      break;
    case "http-route":
      if (entity.params?.length) lines.push(`- Params: ${entity.params.map((param) => code(param.name)).join(", ")}`);
      shape("Query", entity.query);
      shape("Body", entity.body);
      shape("Response", entity.response);
      break;
    case "ipc-channel":
      lines.push(`- Channel: ${code(entity.channel)} · ${entity.direction}`);
      shape("Payload", entity.payload);
      shape("Response", entity.response);
      break;
    case "mcp-tool":
      shape("Input", entity.input);
      shape("Output", entity.output);
      break;
    case "mcp-resource":
      lines.push(`- URI: ${code(entity.uri)}${entity.mimeType ? ` · ${entity.mimeType}` : ""}`);
      break;
    case "mcp-prompt":
      if (entity.args.length > 0) lines.push(`- Arguments: ${entity.args.map((arg) => code(arg.name)).join(", ")}`);
      break;
    case "event":
      if (entity.channel) lines.push(`- Channel: ${code(entity.channel)}`);
      shape("Payload", entity.payload);
      break;
    case "schema":
      shape("Shape", entity.shape);
      break;
    case "config-file":
      lines.push(`- File: ${code(entity.path)} (${entity.format})`);
      shape("Shape", entity.shape);
      break;
    case "route":
      lines.push(`- Path: ${code(entity.path)}${entity.framework ? ` · ${entity.framework}` : ""}${entity.layout ? " · layout" : ""}`);
      break;
    case "external-process":
      lines.push(`- Command: ${code([entity.command, ...(entity.args ?? [])].join(" "))}${entity.via ? ` · ${entity.via}` : ""}`);
      break;
    case "env-var":
      break;
  }
  if (entity.usages?.length) {
    lines.push(`- Used at: ${entity.usages.slice(0, MAX_USAGES).map((usage) => sourceLink(snapshot, usage)).join(", ")}${entity.usages.length > MAX_USAGES ? `, … +${entity.usages.length - MAX_USAGES}` : ""}`);
  }
  lines.push("");
  return lines;
}

function changesPage(ctx: Ctx): string {
  const { snapshot } = ctx;
  const lines = header(ctx, "Changes");
  for (const diff of ctx.diffs) lines.push(`- [${diff.base.channel} → ${diff.head.channel}](${relLink("changes.md", `../${comparePagePath(diff)}`)}): ${diff.headline}`);
  if (ctx.diffs.length > 0) lines.push("");
  const history = snapshot.history;
  if (!history) {
    lines.push("_No git history was collected for this snapshot._", "");
    return lines.join("\n");
  }
  const repo = repoWebUrl(snapshot.meta);
  const commitLink = (sha: string) => (repo ? `[\`${sha.slice(0, 7)}\`](${repo}/commit/${sha})` : code(sha.slice(0, 7)));
  if (history.releases.length > 0) lines.push("## Releases", "", table(["Tag", "Channel", "Date", "Commit"], history.releases.map((release) => [release.url ? `[${release.tag}](${release.url})` : release.tag, release.channel, release.date.slice(0, 10), code(shortSha(release.commit))])));
  const changelog = history.changelog ?? [];
  // Zero-feature repositories (or windows where nothing attributed) must not regress to a
  // platform-only truncated list: they keep the full commits-by-type view below instead.
  const hasFeatureGroups = changelog.some((bucket) => bucket.groups.length > 0);
  if (changelog.length > 0 && hasFeatureGroups) {
    lines.push("## Feature changelog", "");
    const itemLines = (items: readonly import("@everdoc/ir").ChangelogItem[]) => {
      const rendered = items.slice(0, 20).map((commit) => `- ${commit.subject}${commit.breaking ? " **(breaking)**" : ""} (${commitLink(commit.sha)})`);
      if (items.length > 20) rendered.push(`- … and ${items.length - 20} more`);
      return rendered;
    };
    for (const bucket of changelog) {
      lines.push(`### ${bucket.label} (${bucket.counts.commits} commit${bucket.counts.commits === 1 ? "" : "s"})`, "");
      lines.push(`${bucket.kind === "release" ? "Release" : "Window"} · ${bucket.date.slice(0, 10)} · ${bucket.counts.breaking} breaking, ${bucket.counts.features} feature${bucket.counts.features === 1 ? "" : "s"}, ${bucket.counts.fixes} fix${bucket.counts.fixes === 1 ? "" : "es"}.`, "");
      const orderedGroups = [...bucket.groups].sort((a, b) => (((a.tier ?? "product") === "product" ? 0 : 1) - ((b.tier ?? "product") === "product" ? 0 : 1)));
      for (const group of orderedGroups) {
        const featureSlug = group.featureId ? ctx.plan.features.get(group.featureId) : undefined;
        const title = featureSlug ? `[${group.title}](features/${featureSlug}.md)` : group.title;
        lines.push(`#### ${title}`, "");
        const sections: Array<[string, readonly import("@everdoc/ir").ChangelogItem[]]> = [["Breaking", group.breaking], ["Features", group.features], ["Fixes", group.fixes], ["Other", group.other]];
        for (const [label, items] of sections) if (items.length > 0) lines.push(`**${label}**`, "", ...itemLines(items), "");
      }
      if (bucket.platform?.length) lines.push("#### Platform / cross-cutting", "", ...itemLines(bucket.platform), "");
    }
  } else {
    lines.push(`## Commits since the previous release (${history.commits.length})`, "");
    const groups: Array<[string, (type: string | undefined) => boolean]> = [
      ["Features", (type) => type === "feat"],
      ["Fixes", (type) => type === "fix"],
      ["Performance", (type) => type === "perf"],
      ["Other", (type) => type !== "feat" && type !== "fix" && type !== "perf"],
    ];
    for (const [title, match] of groups) {
      const list = history.commits.filter((commit) => match(commit.type));
      if (list.length === 0) continue;
      lines.push(`### ${title} (${list.length})`, "");
      for (const commit of list) lines.push(`- ${commit.subject}${commit.breaking ? " **(breaking)**" : ""} (${commitLink(commit.sha)})`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

function featuresIndexPage(ctx: Ctx): string {
  const { product, internal } = splitFeaturesByTier(ctx.snapshot.features);
  const lines = header(ctx, "Features");
  lines.push(`${product.length + internal.length} deterministic vertical feature clusters, ranked by structural evidence.`, "");
  const row = (feature: Feature) => [`[${feature.title}](features/${ctx.plan.features.get(feature.id) ?? feature.slug}.md)`, feature.workspaces.length, feature.entities.length, feature.tables?.length ?? 0, feature.stateMachines?.length ?? 0, feature.flows.length, feature.score ?? ""];
  if (product.length > 0) {
    lines.push("## Product features", "");
    lines.push(table(["Feature", "Workspaces", "Entities", "Tables", "State machines", "Flows", "Score"], product.map(row)));
  }
  if (internal.length > 0) {
    lines.push("## Internal subsystems", "");
    lines.push(table(["Feature", "Workspaces", "Entities", "Tables", "State machines", "Flows", "Score"], internal.map(row)));
  }
  return lines.join("\n");
}

function featurePage(ctx: Ctx, feature: Feature): string {
  const path = `features/${ctx.plan.features.get(feature.id) ?? feature.slug}.md`;
  const lines = header(ctx, feature.title);
  if (feature.summary) lines.push(feature.summary, "");
  const entities = new Map(ctx.snapshot.entities.map((entity) => [entity.id, entity]));
  const machineById = new Map((ctx.snapshot.stateMachines ?? []).map((machine) => [machine.id, machine]));
  lines.push("## Structure", "");
  lines.push(table(["Dimension", "Count"], [["Workspaces", feature.workspaces.length], ["Modules", feature.modules.length], ["Entities", feature.entities.length], ["Flows", feature.flows.length], ["Database tables", feature.tables?.length ?? 0], ["State machines", feature.stateMachines?.length ?? 0], ["Docs", feature.docs?.length ?? 0]]));
  lines.push("## Seeds", "", table(["Kind", "Value"], feature.seeds.map((seed) => [seed.kind, code(seed.value)])));
  const featureEntities = feature.entities.map((id) => entities.get(id)).filter((entity): entity is NonNullable<typeof entity> => entity !== undefined);
  const protocols = featureEntities.filter((entity) => entity.kind !== "schema" && entity.kind !== "env-var" && entity.kind !== "config-file");
  if (protocols.length > 0) {
    lines.push("## API surface", "");
    for (const entity of protocols.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.name, b.name))) lines.push(`- ${capitalize(kindTitle(entity.kind))}: ${entityLink(ctx, path, entity.id)}`);
    lines.push("");
  }
  const configuration = featureEntities.filter((entity) => entity.kind === "env-var" || entity.kind === "config-file");
  if (configuration.length > 0) {
    lines.push("## Configuration", "");
    for (const entity of configuration.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.name, b.name))) lines.push(`- ${capitalize(kindTitle(entity.kind))}: ${entityLink(ctx, path, entity.id)}`);
    lines.push("");
  }
  const flags = resolveFeatureFlags(ctx.snapshot, feature);
  if (flags.length > 0) {
    const gateLinks = (flag: (typeof flags)[number]) => (flag.gates ?? []).map((gate) => sourceLink(ctx.snapshot, gate)).join(", ");
    const formatDefault = (value: string | boolean | number | undefined) => value === undefined ? "" : code(formatFlagDefault(value));
    lines.push("## Activation & feature flags", "", table(
      ["Key", "Label", "Maturity", "Default", "Description", "Gates"],
      flags.map((flag) => [code(flag.key), flag.label ?? "", flag.maturity ?? "", formatDefault(flag.defaultValue), oneLine(flag.description), gateLinks(flag)]),
    ));
  }
  if (feature.visuals?.length) {
    lines.push("## Walkthrough screens", "");
    for (const visual of feature.visuals) {
      const suffix = visual.route ? ` · ${code(visual.route)}` : "";
      lines.push(`- [${visual.title}](${relLink(path, `walkthroughs/${visual.flowId}.md`)}#${visual.stepId})${suffix}`);
    }
    lines.push("");
  }
  if (feature.tables?.length) lines.push("## Database tables", "", ...feature.tables.map((id) => `- ${entityLink(ctx, path, id)}`), "");
  if (feature.flows.length > 0) lines.push("## Flows", "", ...feature.flows.map((id) => `- [${ctx.snapshot.flows.find((flow) => flow.id === id)?.title ?? id}](${relLink(path, flowDocPath(ctx.plan, id))})`), "");
  if (feature.stateMachines?.length) {
    lines.push("## State machines", "");
    for (const id of feature.stateMachines) {
      const machine = machineById.get(id);
      if (!machine) continue;
      lines.push(`### ${machine.name}`, "", "```mermaid", renderStateMachineDiagram(machine).trimEnd(), "```", "");
    }
  }
  if (feature.docs?.length) lines.push("## Docs", "", ...feature.docs.map((id) => `- ${code(ctx.snapshot.docs.find((doc) => doc.id === id)?.path ?? id)}`), "");
  if (feature.recentCommits?.length) {
    lines.push("## Recent changes", "");
    for (const commit of feature.recentCommits) lines.push(`- ${commit.subject} (${code(commit.sha.slice(0, 7))}, ${commit.date.slice(0, 10)})`);
    lines.push("");
  }
  return lines.join("\n");
}

function coveragePage(ctx: Ctx): string {
  const { snapshot } = ctx;
  const lines = header(ctx, "Coverage");
  lines.push("What the extractors found, and how much of it is wired end to end.", "", "## Entities", "");
  const rows: unknown[][] = [];
  for (const kind of REF_ENTITY_KINDS) {
    const list = snapshot.entities.filter((entity) => entity.kind === kind);
    if (list.length === 0) continue;
    const paired = list.filter((entity) => entity.attributes && "handlers" in entity.attributes);
    rows.push([capitalize(kindTitle(kind)), list.length, paired.length ? `${paired.filter((entity) => attr(entity, "handlers") > 0).length}/${paired.length}` : "", paired.length ? `${paired.filter((entity) => attr(entity, "callers") > 0).length}/${paired.length}` : "", list.filter((entity) => entity.description).length]);
  }
  lines.push(table(["Kind", "Count", "With handler", "With caller", "Documented"], rows));
  const complete = snapshot.flows.filter((flow) => flow.completeness === "complete").length;
  lines.push("## Flows", "", `${snapshot.flows.length} flows: ${complete} complete, ${snapshot.flows.length - complete} partial (a hop could not be resolved statically).`, "");
  const status = new Map<string, number>();
  for (const page of snapshot.docs) status.set(page.status ?? "fresh", (status.get(page.status ?? "fresh") ?? 0) + 1);
  lines.push("## Documentation drift", "", `${snapshot.docs.length} pages indexed: ${[...status].sort(([a], [b]) => cmp(a, b)).map(([key, value]) => `${value} ${key}`).join(", ") || "none"}.`, "");
  const drifting = snapshot.docs.filter((page) => page.status && page.status !== "fresh");
  if (drifting.length > 0) lines.push(table(["Page", "Status", "Issues", "First issue"], drifting.map((page) => [code(page.path), page.status, page.drift.length, oneLine(page.drift[0]?.message, 140)])));
  const diagnostics = new Map<string, { count: number; severity: string }>();
  for (const diagnostic of snapshot.diagnostics) {
    const entry = diagnostics.get(diagnostic.code) ?? { count: 0, severity: diagnostic.severity };
    entry.count++;
    diagnostics.set(diagnostic.code, entry);
  }
  lines.push("## Diagnostics", "", table(["Code", "Severity", "Count"], [...diagnostics].sort((a, b) => b[1].count - a[1].count || cmp(a[0], b[0])).slice(0, 30).map(([key, entry]) => [code(key), entry.severity, entry.count])));
  return lines.join("\n");
}

function anchorOf(ctx: Ctx, entity: RefEntity): string {
  return ctx.plan.entities.get(entity.id)?.anchor ?? entity.id;
}

function entityLink(ctx: Ctx, fromPath: string, id: string): string {
  const page = ctx.plan.entities.get(id);
  const entity = page ? entityIndex(ctx.snapshot).get(id) : undefined;
  if (!entity || !page) return code(id);
  return `[${code(entity.name)}](${relLink(fromPath, page.path)}#${page.anchor})`;
}

const indexes = new WeakMap<Snapshot, Map<string, RefEntity>>();
function entityIndex(snapshot: Snapshot): Map<string, RefEntity> {
  let index = indexes.get(snapshot);
  if (!index) indexes.set(snapshot, (index = new Map(snapshot.entities.map((entity) => [entity.id, entity]))));
  return index;
}

function groupLabel(list: readonly RefEntity[]): string {
  const first = list[0];
  return first?.kind === "rpc" ? rpcNamespace(first) : "";
}
