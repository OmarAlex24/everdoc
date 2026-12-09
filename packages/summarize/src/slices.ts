/**
 * The four summary slots and the compact, normalized IR slice each one is written from. Slices
 * hold only names, roles, counts, and relationships (never source code), so prompts stay small
 * and a slice's hash changes only when what it describes changes.
 */
import { rankFeatures, splitFeaturesByTier, refEntityKindLabel, resolveFeatureFlags, type Flow, type GraphNode, type Id, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { isKeyFlow, rankFlows } from "@everdoc/llms";

export type SummarySlot = "overview" | "workspace" | "family" | "flow" | "feature" | "compare";

export interface SummaryJob {
  slot: SummarySlot;
  /** Channel for overview/workspace/family/flow; `<base>...<head>` for compare. */
  scope: string;
  /** Workspace, family, or flow ID (empty for overview and compare). */
  id: Id | "";
  /** The normalized slice, serialized into the prompt. */
  slice: unknown;
  maxOutputTokens: number;
}

/** Bumped whenever prompts or slices change shape, so every cached summary is rewritten once. */
export const PROMPT_VERSION = 3;

/** Key flows summarized per channel. */
export const MAX_FLOW_SUMMARIES = 12;

/** Top-ranked vertical features summarized per channel. */
export const MAX_FEATURE_SUMMARIES = 24;

export const SYSTEM_PROMPT = [
  "You summarize software architecture for a documentation site.",
  "Use only the facts in the JSON you are given; never invent components, behavior, or numbers.",
  "Write plain English for an engineer new to the codebase: no markdown, headings, lists, code fences, or preamble.",
  "Refer to packages, apps, and entities by the names given.",
].join(" ");

export const INSTRUCTIONS: Record<SummarySlot, string> = {
  overview: "In 2-3 sentences, say what this repository is and how its main pieces fit together: which apps call which runtimes, over which protocols, and what the shared packages provide.",
  workspace: "In 1-2 sentences, explain what this workspace does and how it fits into the system: who uses it, and what it depends on or serves.",
  family: "In 1-2 sentences, explain what this family of packages has in common and how it fits into the system.",
  flow: "In 1-2 sentences, narrate what this flow does end to end, from its trigger to where it ends. If it is partial, say where static tracing stops.",
  feature: "In 2-3 clear sentences for a human reader, explain what this feature lets users do, how they enable or interact with it, and how it works behind the scenes.",
  compare: "In 2-4 sentences, give an executive TL;DR of what changed from base to head: lead with product feature additions, expansions, and removals, then breaking changes, notable additions, and the overall scale of the change.",
};

const MAX_OUTPUT: Record<SummarySlot, number> = { overview: 220, workspace: 140, family: 140, flow: 160, feature: 170, compare: 320 };

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function kindCounts(snapshot: Snapshot, workspace?: Id): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entity of snapshot.entities) {
    if (workspace && entity.workspace !== workspace) continue;
    const label = refEntityKindLabel(entity.kind);
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => byName(a, b)));
}

/** Protocol edges (not imports) as `from → to: label`, heaviest first. */
function protocolEdges(snapshot: Snapshot, nodes: ReadonlyMap<Id, GraphNode>, filter: (from: Id, to: Id) => boolean, limit: number): string[] {
  return snapshot.graph.edges
    .filter((edge) => edge.kind !== "imports" && edge.kind !== "depends-on" && filter(edge.from, edge.to))
    .sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1) || byName(a.id, b.id))
    .slice(0, limit)
    .map((edge) => `${nodes.get(edge.from)?.label ?? edge.from} → ${nodes.get(edge.to)?.label ?? edge.to}: ${edge.kind}${edge.label ? ` (${edge.label})` : ""}`);
}

export function keyFlows(snapshot: Snapshot): Flow[] {
  return rankFlows(snapshot.flows).filter(isKeyFlow).slice(0, MAX_FLOW_SUMMARIES);
}

/** Every summary job for a channel snapshot: overview, each workspace and family, the key flows. */
export function channelJobs(channel: string, snapshot: Snapshot): SummaryJob[] {
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const workspaces = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  const name = (id: Id) => workspaces.get(id)?.name ?? nodes.get(id)?.label ?? id;
  const families = snapshot.graph.nodes.filter((node) => node.kind === "family").sort((a, b) => byName(a.id, b.id));
  const familyOf = new Map<Id, GraphNode>();
  for (const node of snapshot.graph.nodes) {
    const parent = node.parent ? nodes.get(node.parent) : undefined;
    if (parent?.kind === "family") familyOf.set(node.id, parent);
  }
  const usedBy = new Map<Id, string[]>();
  for (const workspace of snapshot.workspaces) for (const dep of workspace.dependencies) usedBy.set(dep, [...(usedBy.get(dep) ?? []), workspace.name]);
  const repo = { name: snapshot.meta.repo.name ?? snapshot.meta.repo.url, url: snapshot.meta.repo.url };
  const jobs: SummaryJob[] = [];

  jobs.push({
    slot: "overview",
    scope: channel,
    id: "",
    maxOutputTokens: MAX_OUTPUT.overview,
    slice: {
      repository: repo,
      workspaces: [...snapshot.workspaces]
        .sort((a, b) => byName(a.name, b.name))
        .slice(0, 60)
        .map((workspace) => ({ name: workspace.name, role: workspace.role, runtimes: workspace.runtimes, ...(workspace.description ? { description: workspace.description } : {}), ...(familyOf.has(workspace.id) ? { family: familyOf.get(workspace.id)?.label } : {}) })),
      families: families.map((family) => ({ name: family.label, members: snapshot.graph.nodes.filter((node) => node.parent === family.id).length })),
      protocolEdges: protocolEdges(snapshot, nodes, (from, to) => nodes.get(from)?.kind !== "external" || nodes.get(to)?.kind !== "external", 30),
      entities: kindCounts(snapshot),
      keyFlows: keyFlows(snapshot).slice(0, 8).map((flow) => flow.title),
    },
  });

  for (const workspace of [...snapshot.workspaces].sort((a, b) => byName(a.id, b.id))) {
    const owned = snapshot.entities.filter((entity) => entity.workspace === workspace.id);
    const examples: Record<string, string[]> = {};
    for (const entity of [...owned].sort((a, b) => byName(a.name, b.name))) {
      const label = refEntityKindLabel(entity.kind);
      if ((examples[label]?.length ?? 0) < 8) examples[label] = [...(examples[label] ?? []), entity.name];
    }
    const hosts = new Set(snapshot.graph.nodes.filter((node) => node.id === workspace.id || node.workspace === workspace.id).map((node) => node.id));
    jobs.push({
      slot: "workspace",
      scope: channel,
      id: workspace.id,
      maxOutputTokens: MAX_OUTPUT.workspace,
      slice: {
        repository: repo.name,
        workspace: { name: workspace.name, path: workspace.path, role: workspace.role, runtimes: workspace.runtimes, ...(workspace.description ? { description: workspace.description } : {}) },
        ...(familyOf.has(workspace.id) ? { family: familyOf.get(workspace.id)?.label } : {}),
        dependsOn: workspace.dependencies.map(name).sort(byName),
        usedBy: [...(usedBy.get(workspace.id) ?? [])].sort(byName),
        owns: kindCounts(snapshot, workspace.id),
        examples: Object.fromEntries(Object.entries(examples).sort(([a], [b]) => byName(a, b))),
        serves: protocolEdges(snapshot, nodes, (from, to) => hosts.has(to) && !hosts.has(from), 8),
        calls: protocolEdges(snapshot, nodes, (from, to) => hosts.has(from) && !hosts.has(to), 8),
      },
    });
  }

  for (const family of families) {
    const members = snapshot.workspaces.filter((workspace) => familyOf.get(workspace.id)?.id === family.id).sort((a, b) => byName(a.name, b.name));
    const memberIds = new Set(members.map((member) => member.id));
    const memberNames = new Set(members.map((member) => member.name));
    const owns: Record<string, number> = {};
    for (const member of members) for (const [kind, count] of Object.entries(kindCounts(snapshot, member.id))) owns[kind] = (owns[kind] ?? 0) + count;
    jobs.push({
      slot: "family",
      scope: channel,
      id: family.id,
      maxOutputTokens: MAX_OUTPUT.family,
      slice: {
        repository: repo.name,
        family: family.label,
        members: members.map((member) => ({ name: member.name, role: member.role, ...(member.description ? { description: member.description } : {}) })),
        dependsOn: [...new Set(members.flatMap((member) => member.dependencies).filter((id) => !memberIds.has(id)).map(name))].sort(byName),
        usedBy: [...new Set(members.flatMap((member) => usedBy.get(member.id) ?? []).filter((user) => !memberNames.has(user)))].sort(byName),
        owns: Object.fromEntries(Object.entries(owns).sort(([a], [b]) => byName(a, b))),
      },
    });
  }

  for (const flow of keyFlows(snapshot)) {
    jobs.push({
      slot: "flow",
      scope: channel,
      id: flow.id,
      maxOutputTokens: MAX_OUTPUT.flow,
      slice: {
        repository: repo.name,
        flow: flow.title,
        trigger: { kind: flow.trigger.kind, label: flow.trigger.label },
        completeness: flow.completeness ?? "unknown",
        steps: flow.steps.slice(0, 24).map((step) => {
          const entity = step.entity ? entities.get(step.entity)?.name : undefined;
          return {
            from: nodes.get(step.from)?.label ?? step.from,
            to: nodes.get(step.to)?.label ?? step.to,
            title: step.title,
            ...(step.via ? { via: step.via } : {}),
            ...(entity ? { entity } : {}),
            ...(step.async ? { async: true } : {}),
            ...(step.unresolved ? { unresolved: true } : {}),
          };
        }),
        ...(flow.steps.length > 24 ? { moreSteps: flow.steps.length - 24 } : {}),
      },
    });
  }

  const machinesById = new Map((snapshot.stateMachines ?? []).map((machine) => [machine.id, machine]));
  const apiKinds = new Set(["rpc", "http-route", "ipc-channel", "mcp-tool", "mcp-resource", "mcp-prompt", "route"]);
  const featureRanking = splitFeaturesByTier(snapshot.features);
  for (const feature of [...featureRanking.product, ...featureRanking.internal].slice(0, MAX_FEATURE_SUMMARIES)) {
    const apiSurface = feature.entities
      .map((id) => entities.get(id))
      .filter((entity): entity is NonNullable<typeof entity> => entity !== undefined && apiKinds.has(entity.kind))
      .sort((a, b) => byName(a.kind, b.kind) || byName(a.name, b.name))
      .slice(0, 12)
      .map((entity) => ({ kind: entity.kind, name: entity.name }));
    const tables = (feature.tables ?? [])
      .map((id) => entities.get(id)?.name)
      .filter((tableName): tableName is string => tableName !== undefined)
      .sort(byName)
      .slice(0, 12);
    const stateMachines = (feature.stateMachines ?? [])
      .map((id) => machinesById.get(id))
      .filter((machine): machine is NonNullable<typeof machine> => machine !== undefined)
      .sort((a, b) => byName(a.name, b.name) || byName(a.id, b.id))
      .slice(0, 8)
      .map((machine) => ({ name: machine.name, states: machine.states, transitionCount: machine.transitions.length }));
    const flags = resolveFeatureFlags(snapshot, feature)
      .slice(0, 12)
      .map((flag) => ({
        key: flag.key,
        kind: flag.kind,
        ...(flag.maturity ? { maturity: flag.maturity } : {}),
        ...(flag.label ? { label: flag.label } : {}),
        ...(flag.description ? { description: flag.description } : {}),
        ...(flag.defaultValue !== undefined ? { defaultValue: flag.defaultValue } : {}),
      }));
    jobs.push({
      slot: "feature",
      scope: channel,
      id: feature.id,
      maxOutputTokens: MAX_OUTPUT.feature,
      slice: {
        repository: repo.name,
        title: feature.title,
        tier: feature.tier ?? "product",
        workspaces: feature.workspaces.map(name).sort(byName),
        flags,
        visuals: (feature.visuals ?? []).slice(0, 4).map((visual) => ({ title: visual.title, ...(visual.route ? { route: visual.route } : {}) })),
        apiSurface,
        tables,
        stateMachines,
        flows: feature.flows.map((id) => snapshot.flows.find((flow) => flow.id === id)?.title ?? id).slice(0, 8),
      },
    });
  }
  return jobs;
}

/** `<base>...<head>`, the key of a diff in the overlay and in site URLs. */
export function comparePairKey(diff: SnapshotDiff): string {
  return `${diff.base.channel ?? diff.base.commit.slice(0, 12)}...${diff.head.channel ?? diff.head.commit.slice(0, 12)}`;
}

/** The compare TL;DR job of a diff: headline, counts, and the most severe changes. */
export function compareJob(diff: SnapshotDiff): SummaryJob {
  const rank: Record<string, number> = { breaking: 0, notable: 1, patch: 2 };
  const changes = [...diff.entities].sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || byName(a.id, b.id)).slice(0, 40);
  return {
    slot: "compare",
    scope: comparePairKey(diff),
    id: "",
    maxOutputTokens: MAX_OUTPUT.compare,
    slice: {
      base: { channel: diff.base.channel ?? null, ref: diff.base.ref ?? null },
      head: { channel: diff.head.channel ?? null, ref: diff.head.ref ?? null },
      headline: diff.headline,
      severity: diff.summary.severity,
      entities: diff.summary.entities,
      graph: diff.summary.graph,
      flows: diff.summary.flows,
      commits: diff.commits.total,
      changes: changes.map((change) => ({ kind: refEntityKindLabel(change.kind), name: change.name, op: change.op, severity: change.severity, ...(change.subsystem ? { subsystem: change.subsystem } : {}), reasons: change.reasons.slice(0, 2) })),
      features: (diff.features ?? []).filter((feature) => feature.status === "added" || feature.status === "expanded" || feature.status === "removed").slice(0, 12).map((feature) => ({ status: feature.status, title: feature.title, tier: feature.tier ?? "product", headline: feature.headline })),
      subsystems: diff.notes.slice(0, 12).map((note) => `${note.title}: ${note.headline}`),
    },
  };
}
