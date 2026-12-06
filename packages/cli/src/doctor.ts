import { readFileSync } from "node:fs";
import { validateSnapshot, type RefEntity, type Snapshot } from "@everdoc/ir";

export interface DoctorReport {
  ok: boolean;
  text: string;
  validationErrors: number;
}

function pct(part: number, total: number): string {
  return total === 0 ? "n/a" : `${((part / total) * 100).toFixed(1)}%`;
}

function attr(entity: RefEntity, key: string): number {
  const value = entity.attributes?.[key];
  return typeof value === "number" ? value : 0;
}

function pad(label: string, width = 28): string {
  return label.padEnd(width, " ");
}

/** Validates a snapshot and renders a coverage report. */
export function doctor(snapshot: unknown): DoctorReport {
  const lines: string[] = [];
  const validation = validateSnapshot(snapshot);
  if (!validation.ok) {
    lines.push(`✗ validateSnapshot: ${validation.errors.length} error(s)`);
    for (const error of validation.errors.slice(0, 20)) lines.push(`    ${error.path}: ${error.message} [${error.code}]`);
    return { ok: false, text: lines.join("\n"), validationErrors: validation.errors.length };
  }
  const s = snapshot as Snapshot;
  lines.push(`✓ validateSnapshot: 0 errors (schemaVersion ${s.schemaVersion}, contentHash ${s.contentHash})`);
  lines.push(`  repo ${s.meta.repo.name} @ ${s.meta.ref ?? "?"} (${s.meta.commit.slice(0, 12)}), channel ${s.meta.channel ?? "-"}, committed ${s.meta.committedAt ?? "?"}`);
  lines.push("");

  // Workspaces.
  const roles = new Map<string, number>();
  const runtimes = new Map<string, number>();
  for (const workspace of s.workspaces) {
    roles.set(workspace.role, (roles.get(workspace.role) ?? 0) + 1);
    for (const runtime of workspace.runtimes) runtimes.set(runtime, (runtimes.get(runtime) ?? 0) + 1);
  }
  const fmt = (map: Map<string, number>) => [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([key, value]) => `${key} ${value}`).join(", ");
  lines.push("Workspaces");
  lines.push(`  ${pad("workspaces")}${s.workspaces.length}`);
  lines.push(`  ${pad("roles")}${fmt(roles)}`);
  lines.push(`  ${pad("runtimes")}${fmt(runtimes)}`);
  const families = s.graph.nodes.filter((node) => node.kind === "family");
  lines.push(`  ${pad("families")}${families.length}${families.length ? ` (${families.map((family) => `${family.label} ×${s.graph.nodes.filter((node) => node.parent === family.id).length}`).join(", ")})` : ""}`);
  lines.push("");

  // Graph.
  const edgeKinds = new Map<string, number>();
  for (const edge of s.graph.edges) edgeKinds.set(edge.kind, (edgeKinds.get(edge.kind) ?? 0) + 1);
  lines.push("Graph");
  lines.push(`  ${pad("nodes / edges")}${s.graph.nodes.length} / ${s.graph.edges.length} (${fmt(edgeKinds)})`);
  lines.push(`  ${pad("views")}${s.graph.views.length}`);
  for (const view of s.graph.views.slice(0, 3)) {
    const hidden = [view.hidden?.ubiquitous?.length ? `${view.hidden.ubiquitous.length} ubiquitous hidden` : "", view.hidden?.reduced?.length ? `${view.hidden.reduced.length} edges reduced` : ""].filter(Boolean).join(", ");
    lines.push(`    ${pad(view.title, 26)}${view.nodes.length} nodes, ${view.edges.length} edges${hidden ? `, ${hidden}` : ""}`);
  }
  const system = s.graph.views.find((view) => view.id === "view:system");
  if (system) {
    const protocol = system.edges.map((id) => s.graph.edges.find((edge) => edge.id === id)).filter((edge) => edge && edge.kind !== "imports");
    for (const edge of protocol.slice(0, 14)) {
      if (!edge) continue;
      const from = s.graph.nodes.find((node) => node.id === edge.from)?.label ?? edge.from;
      const to = s.graph.nodes.find((node) => node.id === edge.to)?.label ?? edge.to;
      lines.push(`      ${from} -${edge.kind}-> ${to} (${edge.label ?? edge.weight ?? ""}${edge.via ? `, via ${edge.via}` : ""})`);
    }
    if (protocol.length > 14) lines.push(`      … ${protocol.length - 14} more protocol edges`);
  }
  lines.push("");

  // Entities.
  const byKind = new Map<string, RefEntity[]>();
  for (const entity of s.entities) {
    let list = byKind.get(entity.kind);
    if (!list) byKind.set(entity.kind, (list = []));
    list.push(entity);
  }
  lines.push("Entities");
  lines.push(`  ${pad("total")}${s.entities.length}`);
  for (const [kind, list] of [...byKind.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) {
    lines.push(`  ${pad(kind)}${list.length}`);
  }
  lines.push("");

  // Pairing.
  lines.push("Pairing (contract ↔ handler ↔ caller)");
  const rpcs = byKind.get("rpc") ?? [];
  const rpcHandled = rpcs.filter((entity) => attr(entity, "handlers") > 0).length;
  const rpcCalled = rpcs.filter((entity) => attr(entity, "callers") > 0).length;
  const rpcBoth = rpcs.filter((entity) => attr(entity, "handlers") > 0 && attr(entity, "callers") > 0).length;
  lines.push(`  ${pad("rpc with handler")}${rpcHandled}/${rpcs.length} (${pct(rpcHandled, rpcs.length)})`);
  lines.push(`  ${pad("rpc with caller")}${rpcCalled}/${rpcs.length} (${pct(rpcCalled, rpcs.length)})`);
  lines.push(`  ${pad("rpc fully paired")}${rpcBoth}/${rpcs.length} (${pct(rpcBoth, rpcs.length)})`);
  const ipcs = byKind.get("ipc-channel") ?? [];
  const ipcHandled = ipcs.filter((entity) => attr(entity, "handlers") > 0).length;
  const ipcPaired = ipcs.filter((entity) => attr(entity, "handlers") > 0 && attr(entity, "callers") > 0).length;
  const ipcPushPaired = ipcs.filter((entity) => entity.kind === "ipc-channel" && entity.direction !== "renderer-to-main").length;
  lines.push(`  ${pad("ipc with main handler")}${ipcHandled}/${ipcs.length} (${pct(ipcHandled, ipcs.length)})`);
  lines.push(`  ${pad("ipc handler+renderer call")}${ipcPaired}/${ipcs.length} (${pct(ipcPaired, ipcs.length)}); ${ipcPushPaired} main→renderer channels`);
  const routes = byKind.get("http-route") ?? [];
  const routesHandled = routes.filter((entity) => attr(entity, "handlers") > 0).length;
  const routesCalled = routes.filter((entity) => attr(entity, "callers") > 0).length;
  lines.push(`  ${pad("http with handler")}${routesHandled}/${routes.length} (${pct(routesHandled, routes.length)}); ${routesCalled} with client calls`);
  const tools = byKind.get("mcp-tool") ?? [];
  const toolsHandled = tools.filter((entity) => attr(entity, "handlers") > 0).length;
  if (tools.length > 0) lines.push(`  ${pad("mcp tools with handler")}${toolsHandled}/${tools.length} (${pct(toolsHandled, tools.length)})`);
  const commands = byKind.get("cli-command") ?? [];
  const commandsHandled = commands.filter((entity) => attr(entity, "handlers") > 0).length;
  if (commands.length > 0) lines.push(`  ${pad("cli with handler")}${commandsHandled}/${commands.length} (${pct(commandsHandled, commands.length)})`);
  lines.push("");

  // Flows.
  const partial = s.flows.filter((flow) => flow.completeness === "partial").length;
  const key = s.flows.filter((flow) => flow.tags?.includes("key"));
  lines.push("Flows");
  lines.push(`  ${pad("flows")}${s.flows.length} (${s.flows.length - partial} complete, ${partial} partial)`);
  lines.push(`  ${pad("key flows")}${key.length}`);
  for (const flow of key.slice(0, 12)) {
    lines.push(`    ${pad(`${flow.trigger.kind} ${flow.title}`, 52)}${flow.steps.length} steps, score ${flow.score ?? 0}, ${flow.completeness ?? "?"}`);
  }
  lines.push("");

  // Docs.
  const status = new Map<string, number>();
  let broken = 0;
  let stale = 0;
  let mentions = 0;
  for (const page of s.docs) {
    status.set(page.status ?? "unknown", (status.get(page.status ?? "unknown") ?? 0) + 1);
    broken += page.drift.filter((drift) => drift.kind === "broken-link").length;
    stale += page.drift.filter((drift) => drift.kind === "stale-mention").length;
    mentions += page.mentions.length;
  }
  lines.push("Docs drift");
  lines.push(`  ${pad("pages")}${s.docs.length} (${fmt(status)})`);
  lines.push(`  ${pad("entity mentions")}${mentions}`);
  lines.push(`  ${pad("broken links")}${broken}`);
  lines.push(`  ${pad("stale mentions")}${stale}`);
  for (const page of s.docs.filter((doc) => doc.status === "broken").slice(0, 5)) {
    const first = page.drift.find((drift) => drift.kind === "broken-link");
    lines.push(`    ${page.path}:${first?.line ?? "?"} ${first?.message ?? ""}`);
  }
  lines.push("");

  // History.
  if (s.history) {
    const types = new Map<string, number>();
    for (const commit of s.history.commits) types.set(commit.type ?? "other", (types.get(commit.type ?? "other") ?? 0) + 1);
    lines.push("History");
    lines.push(`  ${pad("releases")}${s.history.releases.length}${s.history.releases[0] ? ` (latest ${s.history.releases[0].tag})` : ""}`);
    lines.push(`  ${pad("commits since previous")}${s.history.commits.length}${types.size ? ` (${fmt(types)})` : ""}`);
    lines.push(`  ${pad("breaking")}${s.history.commits.filter((commit) => commit.breaking).length}`);
    lines.push("");
  }

  // Insights and rules.
  if (s.insights) {
    const { window, hotspots, coChanges, orphans, layerViolations, readingOrder } = s.insights;
    lines.push("Insights");
    lines.push(`  ${pad("history window")}${window.commits} commits (${window.fixes} fixes, ${window.reverts} reverts)`);
    const top = (list: readonly { id: string; fixCount: number; totalCommits: number }[]) => list.slice(0, 3).map((spot) => `${spot.id.replace(/^workspace:/, "")} (${spot.fixCount}/${spot.totalCommits} fixes)`).join(", ");
    lines.push(`  ${pad("hotspots")}${hotspots.files.length} files, ${hotspots.workspaces.length} workspaces, ${hotspots.entities.length} entities`);
    if (hotspots.workspaces.length > 0) lines.push(`    ${pad("top workspaces", 26)}${top(hotspots.workspaces)}`);
    if (hotspots.files.length > 0) lines.push(`    ${pad("top files", 26)}${top(hotspots.files)}`);
    lines.push(`  ${pad("co-change pairs")}${coChanges.length} (${coChanges.filter((pair) => pair.hiddenCoupling).length} hidden coupling)`);
    lines.push(`  ${pad("orphan contracts")}${orphans.length}`);
    lines.push(`  ${pad("layer violations")}${layerViolations.length}`);
    lines.push(`  ${pad("reading order")}${readingOrder.map((step) => step.title).join(" → ") || "—"}`);
    lines.push("");
  }
  if (s.rules) {
    const categories = new Map<string, number>();
    for (const rule of s.rules) categories.set(rule.category, (categories.get(rule.category) ?? 0) + 1);
    lines.push("Rules");
    lines.push(`  ${pad("suggested rules")}${s.rules.length}${categories.size ? ` (${fmt(categories)})` : ""}`);
    for (const rule of s.rules.slice(0, 5)) lines.push(`    ${rule.statement.length > 110 ? `${rule.statement.slice(0, 107)}...` : rule.statement}`);
    lines.push("");
  }

  // Findings.
  const findings = s.findings ?? [];
  const tiers = new Map<string, number>();
  const checks = new Map<string, number>();
  for (const finding of findings) {
    tiers.set(finding.tier, (tiers.get(finding.tier) ?? 0) + 1);
    checks.set(finding.check, (checks.get(finding.check) ?? 0) + 1);
  }
  lines.push("Findings");
  lines.push(`  ${pad("total")}${findings.length}${tiers.size ? ` (${fmt(tiers)})` : ""}`);
  for (const [check, count] of [...checks.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8)) lines.push(`    ${pad(check, 40)}${count}`);
  lines.push("");

  // Diagnostics.
  const severities = new Map<string, number>();
  const codes = new Map<string, number>();
  for (const diagnostic of s.diagnostics) {
    severities.set(diagnostic.severity, (severities.get(diagnostic.severity) ?? 0) + 1);
    codes.set(diagnostic.code, (codes.get(diagnostic.code) ?? 0) + 1);
  }
  lines.push("Diagnostics");
  lines.push(`  ${pad("total")}${s.diagnostics.length}${severities.size ? ` (${fmt(severities)})` : ""}`);
  for (const [code, count] of [...codes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) lines.push(`    ${pad(code, 26)}${count}`);
  const errors = s.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  for (const error of errors.slice(0, 5)) lines.push(`    ERROR ${error.code}: ${error.message.split("\n")[0]}`);

  return { ok: errors.length === 0, text: lines.join("\n"), validationErrors: 0 };
}

export function doctorFile(path: string): DoctorReport {
  return doctor(JSON.parse(readFileSync(path, "utf8")) as unknown);
}
