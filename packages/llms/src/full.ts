import { formatTypeShape, REF_ENTITY_KINDS, type GraphEdge, type RefEntity, type RefEntityKind, type Snapshot, type SnapshotDiff, type TypeShape } from "@everdoc/ir";
import { capitalize, cmp, code, kindCounts, kindTitle, oneLine, planPages, shortName, shortSha, sourceLabel } from "./plan.js";

const SIG = { maxDepth: 1, maxItems: 6, maxLength: 140 } as const;
const MAX_SCHEMAS = 60;
const MAX_FLOWS = 15;
const MAX_NOTABLE = 60;

/**
 * `/{channel}/llms-full.txt`: one dense, deterministic Markdown dump of a snapshot for
 * LLM context windows. Every public surface is listed; bulk kinds (schemas) are
 * summarized by module and usage so the file stays a few hundred KB even for large repos.
 */
export function renderLlmsFullTxt(snapshot: Snapshot, diff?: SnapshotDiff): string {
  const { meta } = snapshot;
  const plan = planPages(snapshot);
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const edges = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const label = (id: string) => nodes.get(id)?.label ?? id;
  const names = new Map(snapshot.entities.map((entity) => [entity.id, entity.name]));
  const entityName = (id: string) => names.get(id) ?? id;
  const ws = (entity: RefEntity) => (entity.workspace ? shortName(workspaces.get(entity.workspace)?.name ?? entity.workspace) : "");
  const counts = kindCounts(snapshot);
  const of = <K extends RefEntityKind>(kind: K) => snapshot.entities.filter((entity): entity is Extract<RefEntity, { kind: K }> => entity.kind === kind).sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id));
  const sig = (shape: TypeShape | undefined) => (shape ? formatTypeShape(shape, SIG) : "");
  const desc = (entity: RefEntity) => (entity.description ? ` — ${oneLine(entity.description, 140)}` : "");
  const out: string[] = [];

  out.push(`# ${meta.repo.name} (${meta.channel ?? "snapshot"}: ${meta.ref ?? shortSha(meta.commit)})`, "");
  out.push(`> Everdoc snapshot of ${meta.repo.url} at commit ${meta.commit}${meta.committedAt ? ` (${meta.committedAt})` : ""}. Compiled from source by static analysis; no LLM. Content hash ${snapshot.contentHash}.`, "");
  out.push(`Counts: ${snapshot.workspaces.length} workspaces, ${snapshot.flows.length} flows, ${snapshot.docs.length} docs, ${REF_ENTITY_KINDS.filter((kind) => counts.get(kind)).map((kind) => `${counts.get(kind)} ${kindTitle(kind, counts.get(kind))}`).join(", ")}.`, "");
  out.push("Conventions: `name*` = required; `name?` = optional; `=value` = default; locations are `path:line` relative to the repository root.", "");

  const system = snapshot.graph.views.find((view) => view.id === "view:system");
  if (system) {
    out.push("## Topology", "");
    for (const id of system.edges) {
      const edge = edges.get(id) as GraphEdge | undefined;
      if (!edge) continue;
      out.push(`- ${label(edge.from)} -[${edge.kind}${edge.label ? ` ${edge.label}` : ""}]-> ${label(edge.to)}${edge.via ? ` (e.g. ${entityName(edge.via)})` : ""}`);
    }
    out.push("");
  }

  out.push(`## Workspaces (${snapshot.workspaces.length})`, "");
  const defined = new Map<string, Map<RefEntityKind, number>>();
  for (const entity of snapshot.entities) {
    if (!entity.workspace) continue;
    const map = defined.get(entity.workspace) ?? new Map<RefEntityKind, number>();
    map.set(entity.kind, (map.get(entity.kind) ?? 0) + 1);
    defined.set(entity.workspace, map);
  }
  for (const workspace of [...snapshot.workspaces].sort((a, b) => cmp(a.name, b.name))) {
    const deps = workspace.dependencies.map((dep) => shortName(workspaces.get(dep)?.name ?? dep));
    const kinds = [...(defined.get(workspace.id) ?? new Map<RefEntityKind, number>())].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).map(([kind, count]) => `${count} ${kindTitle(kind, count)}`);
    out.push(`- ${workspace.name} (${workspace.path}) ${workspace.role}${workspace.runtimes.length ? ` [${workspace.runtimes.join(", ")}]` : ""}${deps.length ? ` → ${deps.join(", ")}` : ""}${kinds.length ? `; defines ${kinds.join(", ")}` : ""}${workspace.description ? ` — ${oneLine(workspace.description, 120)}` : ""}`);
  }
  out.push("");

  if ((snapshot.features ?? []).length > 0) {
    out.push(`## Features (${(snapshot.features ?? []).length})`, "");
    for (const feature of [...(snapshot.features ?? [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || cmp(a.slug, b.slug))) {
      out.push(`### ${feature.title}`, "");
      out.push(`${feature.summary ?? ""}`.trim(), "");
      out.push(`Slug: \`${feature.slug}\`; workspaces ${feature.workspaces.length}; entities ${feature.entities.length}; tables ${feature.tables?.length ?? 0}; state machines ${feature.stateMachines?.length ?? 0}; flows ${feature.flows.length}.`, "");
    }
  }

  const cli = of("cli-command");
  if (cli.length > 0) {
    out.push(`## CLI commands (${cli.length})`, "");
    for (const command of cli) {
      const args = command.args.map((arg) => `<${arg.name}${arg.optional ? "?" : ""}>`).join(" ");
      const flags = command.flags.map((flag) => `--${flag.name}${flag.required ? "*" : ""}${flag.default !== undefined ? `=${flag.default}` : ""}`).join(" ");
      out.push(`- \`${command.name}${args ? ` ${args}` : ""}\`${flags ? ` ${flags}` : ""}${desc(command)}`);
    }
    out.push("");
  }

  const env = of("env-var");
  if (env.length > 0) {
    const testOnly = env.filter((entity) => /(^|\/)(test|tests|__tests__|fixtures|__fixtures__|e2e|testing)(\/|$)/.test(entity.source.path));
    out.push(`## Environment variables (${env.length})`, "");
    for (const entity of env.filter((item) => !testOnly.includes(item))) out.push(`- ${entity.name}${entity.required ? "*" : ""}${entity.default !== undefined ? `=${entity.default}` : ""}${entity.secret ? " (secret)" : ""} [${ws(entity)}]${desc(entity)}`);
    if (testOnly.length > 0) out.push(`- Test-only (${testOnly.length}): ${testOnly.map((entity) => entity.name).join(", ")}`);
    out.push("");
  }

  if (plan.rpcNamespaces.size > 0) {
    out.push(`## RPC methods (${counts.get("rpc") ?? 0})`, "");
    for (const [, list] of plan.rpcNamespaces) {
      const first = list[0] as Extract<RefEntity, { kind: "rpc" }>;
      out.push(`### ${first.namespace ?? "default"} (${list.length})`, "");
      for (const entity of list as Array<Extract<RefEntity, { kind: "rpc" }>>) {
        out.push(`- \`${entity.method}\`${entity.stream ? " (stream)" : ""}(${sig(entity.input)}) → ${sig(entity.output) || "void"}${entity.error ? ` ! ${sig(entity.error)}` : ""}${desc(entity)}`);
      }
      out.push("");
    }
  }

  const http = of("http-route");
  if (http.length > 0) {
    out.push(`## HTTP routes (${http.length})`, "");
    for (const route of http.sort((a, b) => cmp(a.path, b.path) || cmp(a.method, b.method))) {
      out.push(`- \`${route.method} ${route.path}\`${route.body ? ` body ${sig(route.body)}` : ""}${route.response ? ` → ${sig(route.response)}` : ""} [${ws(route)}]${desc(route)}`);
    }
    out.push("");
  }

  const ipc = of("ipc-channel");
  if (ipc.length > 0) {
    out.push(`## IPC channels (${ipc.length})`, "");
    for (const channel of ipc) out.push(`- \`${channel.channel}\` ${channel.direction}${channel.payload ? ` (${sig(channel.payload)})` : ""}${channel.response ? ` → ${sig(channel.response)}` : ""}${desc(channel)}`);
    out.push("");
  }

  const tools = of("mcp-tool");
  const resources = of("mcp-resource");
  const prompts = of("mcp-prompt");
  if (tools.length + resources.length + prompts.length > 0) {
    out.push(`## MCP (${tools.length} tools, ${resources.length} resources, ${prompts.length} prompts)`, "");
    for (const tool of tools) out.push(`- tool \`${tool.name}\`(${sig(tool.input)})${tool.output ? ` → ${sig(tool.output)}` : ""} [${ws(tool)}]${desc(tool)}`);
    for (const resource of resources) out.push(`- resource \`${resource.uri}\`${resource.mimeType ? ` (${resource.mimeType})` : ""}${desc(resource)}`);
    for (const prompt of prompts) out.push(`- prompt \`${prompt.name}\`(${prompt.args.map((arg) => arg.name).join(", ")})${desc(prompt)}`);
    out.push("");
  }

  const routes = of("route");
  if (routes.length > 0) {
    out.push(`## UI routes (${routes.length})`, "");
    for (const route of routes.sort((a, b) => cmp(a.path, b.path) || cmp(a.id, b.id))) out.push(`- \`${route.path}\`${route.layout ? " (layout)" : ""} [${ws(route)}] ${sourceLabel(route.source)}`);
    out.push("");
  }

  const events = of("event");
  const processes = of("external-process");
  if (events.length + processes.length > 0) {
    out.push("## Events and processes", "");
    if (events.length > 0) out.push(`- Events (${events.length}): ${events.map((event) => `\`${event.name}\``).join(", ")}`);
    if (processes.length > 0) out.push(`- Spawned processes (${processes.length}): ${processes.map((process) => `\`${process.command}\``).join(", ")}`);
    out.push("");
  }

  const schemas = of("schema");
  if (schemas.length > 0) {
    out.push(`## Schemas (${schemas.length})`, "");
    const modules = [...plan.schemaModules].sort((a, b) => b[1].length - a[1].length || cmp(a[0], b[0]));
    out.push(`By group: ${modules.slice(0, 40).map(([key, list]) => `${plan.schemaLabels.get(key) ?? key} ${list.length}`).join(", ")}${modules.length > 40 ? `, … +${modules.length - 40} groups` : ""}.`, "");
    const references = new Map<string, number>();
    const visit = (shape: TypeShape | undefined): void => {
      if (!shape) return;
      switch (shape.kind) {
        case "ref":
          if (shape.target) references.set(shape.target, (references.get(shape.target) ?? 0) + 1);
          return;
        case "array":
          return visit(shape.element);
        case "tuple":
          return shape.elements.forEach(visit);
        case "record":
          visit(shape.key);
          return visit(shape.value);
        case "object":
          shape.fields.forEach((field) => visit(field.type));
          return visit(shape.additional);
        case "union":
        case "intersection":
          return shape.members.forEach(visit);
        default:
          return;
      }
    };
    for (const entity of snapshot.entities) {
      if (entity.kind === "schema") visit(entity.shape);
      else if (entity.kind === "rpc" || entity.kind === "mcp-tool") {
        visit(entity.input);
        visit(entity.output);
      } else if (entity.kind === "http-route") {
        visit(entity.body);
        visit(entity.response);
      } else if (entity.kind === "ipc-channel") visit(entity.payload);
    }
    const top = schemas.filter((schema) => references.has(schema.id)).sort((a, b) => (references.get(b.id) ?? 0) - (references.get(a.id) ?? 0) || cmp(a.name, b.name)).slice(0, MAX_SCHEMAS);
    out.push(`Most referenced (${top.length} of ${schemas.length}):`, "");
    for (const schema of top) out.push(`- ${schema.name} (${references.get(schema.id)} refs, ${ws(schema)}) = ${formatTypeShape(schema.shape, { maxDepth: 1, maxItems: 8, maxLength: 200 })}`);
    out.push("");
  }

  const key = snapshot.flows.filter((flow) => flow.pinned || flow.tags?.includes("key")).slice(0, MAX_FLOWS);
  if (key.length > 0) {
    out.push(`## Key flows (${key.length} of ${snapshot.flows.length})`, "");
    for (const flow of key) {
      const hops = flow.steps.map((step) => `${step.via ? `-[${step.via}${step.entity ? ` ${entityName(step.entity)}` : ""}]-> ` : "→ "}${label(step.to)}`);
      out.push(`- **${flow.title}** (${flow.trigger.kind}, ${flow.completeness ?? "unknown"}): ${label(flow.steps[0]?.from ?? "")} ${hops.join(" ")}`);
    }
    out.push("");
  }

  const drifting = snapshot.docs.filter((page) => page.status && page.status !== "fresh");
  if (snapshot.docs.length > 0) {
    out.push(`## Docs (${snapshot.docs.length} indexed, ${drifting.length} drifting)`, "");
    for (const page of drifting) out.push(`- ${page.path} [${page.status}]: ${oneLine(page.drift[0]?.message, 160)}${page.drift.length > 1 ? ` (+${page.drift.length - 1} more)` : ""}`);
    out.push("");
  }

  if (diff) {
    out.push(`## Changes ${diff.base.channel ?? shortSha(diff.base.commit)} → ${diff.head.channel ?? shortSha(diff.head.commit)}`, "", `${diff.headline}`, "");
    for (const change of diff.entities.filter((item) => item.severity === "breaking")) out.push(`- BREAKING ${change.kind} ${code(change.name)} ${change.op}: ${change.reasons.slice(0, 3).join("; ")}`);
    for (const change of diff.entities.filter((item) => item.severity === "notable").slice(0, MAX_NOTABLE)) out.push(`- ${change.kind} ${code(change.name)} ${change.op}: ${change.reasons.slice(0, 2).join("; ")}`);
    const notable = diff.entities.filter((item) => item.severity === "notable").length;
    if (notable > MAX_NOTABLE) out.push(`- … ${notable - MAX_NOTABLE} more notable changes`);
    out.push("");
  }
  return out.join("\n");
}
