/**
 * View model of vertical features: ranking, the structural facts of one feature (API surface by
 * protocol, tables, state machines, flows), its diff status against the base channel, and the
 * compact factual descriptions shared by cards, search, and the changelog. Pure functions of the
 * snapshot and diff: nothing here guesses beyond what the extractors recorded.
 */
import { rankFeatures, type Feature, type FeatureDiff, type FeatureDiffStatus, type FeatureFlag, type FeatureFlagMaturity, type FeatureSeed, type Id, type RefEntity, type RefEntityKind, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import type { Protocol } from "./protocol.js";
import { byString as cmp, plural } from "./utils.js";

export { rankFeatures };

/** True when the snapshot has at least one vertical feature (older and zero-feature snapshots have none). */
export function hasFeatures(snapshot: Snapshot): boolean {
  return (snapshot.features?.length ?? 0) > 0;
}

/** API surface buckets in the order a request travels: the UI, then each protocol. */
export const FEATURE_SURFACES: ReadonlyArray<{ key: string; one: string; many: string; kinds: readonly RefEntityKind[]; protocol: Protocol }> = [
  { key: "route", one: "UI route", many: "UI routes", kinds: ["route"], protocol: "route" },
  { key: "rpc", one: "RPC", many: "RPCs", kinds: ["rpc"], protocol: "rpc" },
  { key: "http", one: "HTTP route", many: "HTTP routes", kinds: ["http-route"], protocol: "http" },
  { key: "ipc", one: "IPC channel", many: "IPC channels", kinds: ["ipc-channel"], protocol: "ipc" },
  { key: "mcp", one: "MCP entry", many: "MCP entries", kinds: ["mcp-tool", "mcp-resource", "mcp-prompt"], protocol: "mcp" },
  { key: "cli", one: "CLI command", many: "CLI commands", kinds: ["cli-command"], protocol: "cli" },
  { key: "event", one: "event", many: "events", kinds: ["event"], protocol: "event" },
];
const SURFACE_OF = new Map(FEATURE_SURFACES.flatMap((surface) => surface.kinds.map((kind) => [kind, surface] as const)));

export interface FeatureSurfaceCount {
  key: string;
  label: string;
  count: number;
  protocol: Protocol;
}

/** Counts and entity lists of one feature, resolved against the snapshot (unknown IDs are dropped, never invented). */
export interface FeatureFacts {
  feature: Feature;
  workspaces: number;
  modules: number;
  /** Non-empty API surface buckets, in {@link FEATURE_SURFACES} order. */
  surface: FeatureSurfaceCount[];
  /** UI routes plus protocol entries. */
  apis: number;
  /** Protocol entries without UI routes (RPC, HTTP, IPC, MCP, CLI, events). */
  protocols: number;
  tables: number;
  machines: number;
  flows: number;
  /** Feature entities present in the snapshot, by kind bucket. */
  routes: RefEntity[];
  endpoints: RefEntity[];
  tableEntities: RefEntity[];
  config: RefEntity[];
  /** Schemas that are not database tables. */
  schemas: RefEntity[];
  /** Spawned processes and anything else outside the buckets above. */
  other: RefEntity[];
}

const byKindThenName = (a: RefEntity, b: RefEntity) => {
  const surfaceA = FEATURE_SURFACES.findIndex((surface) => surface.kinds.includes(a.kind));
  const surfaceB = FEATURE_SURFACES.findIndex((surface) => surface.kinds.includes(b.kind));
  return surfaceA - surfaceB || cmp(a.kind, b.kind) || cmp(a.name, b.name) || cmp(a.id, b.id);
};

export function featureFacts(feature: Feature, entities: ReadonlyMap<Id, RefEntity>, snapshot?: Pick<Snapshot, "flows" | "stateMachines">): FeatureFacts {
  const tableIds = new Set(feature.tables ?? []);
  const routes: RefEntity[] = [];
  const endpoints: RefEntity[] = [];
  const tableEntities: RefEntity[] = [];
  const config: RefEntity[] = [];
  const schemas: RefEntity[] = [];
  const other: RefEntity[] = [];
  const counts = new Map<string, number>();
  for (const id of new Set([...feature.entities, ...tableIds])) {
    const entity = entities.get(id);
    if (!entity) continue;
    const surface = SURFACE_OF.get(entity.kind);
    if (surface) counts.set(surface.key, (counts.get(surface.key) ?? 0) + 1);
    if (entity.kind === "route") routes.push(entity);
    else if (surface) endpoints.push(entity);
    else if (tableIds.has(entity.id)) tableEntities.push(entity);
    else if (entity.kind === "env-var" || entity.kind === "config-file") config.push(entity);
    else if (entity.kind === "schema") schemas.push(entity);
    else other.push(entity);
  }
  for (const list of [routes, endpoints, tableEntities, config, schemas, other]) list.sort(byKindThenName);
  const surface = FEATURE_SURFACES.filter((item) => (counts.get(item.key) ?? 0) > 0).map((item) => {
    const count = counts.get(item.key) ?? 0;
    return { key: item.key, label: count === 1 ? item.one : item.many, count, protocol: item.protocol };
  });
  const flowIds = snapshot ? new Set(snapshot.flows.map((flow) => flow.id)) : undefined;
  const machineIds = snapshot ? new Set((snapshot.stateMachines ?? []).map((machine) => machine.id)) : undefined;
  return {
    feature,
    workspaces: feature.workspaces.length,
    modules: feature.modules.length,
    surface,
    apis: routes.length + endpoints.length,
    protocols: endpoints.length,
    tables: tableEntities.length,
    machines: (feature.stateMachines ?? []).filter((id) => !machineIds || machineIds.has(id)).length,
    flows: feature.flows.filter((id) => !flowIds || flowIds.has(id)).length,
    routes,
    endpoints,
    tableEntities,
    config,
    schemas,
    other,
  };
}

/** One non-zero count of a feature: an API surface bucket (with its protocol), tables, state machines, or flows. */
export interface FeatureMetric {
  key: string;
  count: number;
  /** Noun for `count` (`RPC` or `RPCs`). */
  label: string;
  protocol?: Protocol;
}

/** `10 RPCs`, `1 table`. */
export const metricText = (metric: Pick<FeatureMetric, "count" | "label">): string => `${metric.count.toLocaleString("en-US")} ${metric.label}`;

/** The non-zero counts of a feature in display order: API surface by protocol, then tables, state machines, flows. */
export function featureMetrics(facts: FeatureFacts): FeatureMetric[] {
  const counts: Array<[string, number, string, string]> = [
    ["tables", facts.tables, "table", "tables"],
    ["machines", facts.machines, "state machine", "state machines"],
    ["flows", facts.flows, "flow", "flows"],
  ];
  return [
    ...facts.surface.map((item) => ({ key: item.key, count: item.count, label: item.label, protocol: item.protocol })),
    ...counts.filter(([, count]) => count > 0).map(([key, count, one, many]) => ({ key, count, label: count === 1 ? one : many })),
  ];
}

/**
 * Compact factual detail of a feature, e.g. `3 workspaces · 10 RPCs · 13 tables · 1 state machine`
 * (search results). Only non-zero counts appear, workspaces always.
 */
export function featureDetail(facts: FeatureFacts): string {
  return [plural(facts.workspaces, "workspace", "workspaces"), ...featureMetrics(facts).map(metricText)].join(" · ");
}

/** A feature's flags resolved against the snapshot, by key (unknown IDs are dropped, never invented). */
export function featureFlags(feature: Feature, snapshot: Pick<Snapshot, "featureFlags">): FeatureFlag[] {
  if (!feature.flags?.length) return [];
  const byId = new Map((snapshot.featureFlags ?? []).map((flag) => [flag.id, flag]));
  return [...new Set(feature.flags)]
    .map((id) => byId.get(id))
    .filter((flag): flag is FeatureFlag => flag !== undefined)
    .sort((a, b) => cmp(a.key, b.key) || cmp(a.id, b.id));
}

export const FLAG_MATURITY_LABEL: Record<FeatureFlagMaturity, string> = { experimental: "Experimental", alpha: "Alpha", beta: "Beta" };
const MATURITY_ORDER: readonly FeatureFlagMaturity[] = ["experimental", "alpha", "beta"];

/** The least mature maturity declared by any of the flags (experimental, then alpha, then beta), if any declares one. */
export function flagsMaturity(flags: readonly FeatureFlag[]): FeatureFlagMaturity | undefined {
  return MATURITY_ORDER.find((maturity) => flags.some((flag) => flag.maturity === maturity));
}

/** A flag default as written in source: strings quoted, booleans and numbers bare. */
export const flagDefaultText = (value: string | boolean | number): string => (typeof value === "string" ? JSON.stringify(value) : String(value));

const SEED_PRIORITY: Record<FeatureSeed["kind"], number> = { "rpc-namespace": 0, "http-prefix": 1, "ipc-prefix": 2, "mcp-prefix": 3, "route-prefix": 4, "db-prefix": 5, directory: 6, config: 7 };
const SEED_NOUN: Record<FeatureSeed["kind"], string> = { "rpc-namespace": "RPCs", "http-prefix": "HTTP routes", "ipc-prefix": "IPC channels", "mcp-prefix": "MCP tools", "route-prefix": "UI routes", "db-prefix": "tables", directory: "directory", config: "configuration" };

/** What a feature was clustered from, strongest evidence first: `` `workflows` RPCs``, `` `/api/workflows` HTTP routes``. At most `max`, one per seed kind. */
export function featureAnchors(feature: Feature, max = 2): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const seed of [...feature.seeds].sort((a, b) => SEED_PRIORITY[a.kind] - SEED_PRIORITY[b.kind] || cmp(a.value, b.value))) {
    if (seen.has(seed.kind)) continue;
    seen.add(seed.kind);
    out.push(`\`${seed.value}\` ${SEED_NOUN[seed.kind]}`);
    if (out.length >= max) break;
  }
  return out;
}

export const FEATURE_STATUS_LABEL: Record<FeatureDiffStatus, string> = { added: "New", expanded: "Expanded", modified: "Modified", removed: "Removed" };
export const FEATURE_STATUS_GLYPH: Record<FeatureDiffStatus, string> = { added: "+", expanded: "↑", modified: "~", removed: "−" };

/** Badge text of a feature change relative to the base channel, e.g. `New since stable`. */
export function featureStatusText(status: FeatureDiffStatus, baseLabel: string): string {
  return status === "added" ? `New since ${baseLabel}` : status === "removed" ? `Removed since ${baseLabel}` : `${FEATURE_STATUS_LABEL[status]} since ${baseLabel}`;
}

/** Head-side feature changes of a diff by feature ID (removed features excluded: they have no head page). */
export function featureChanges(diff: SnapshotDiff | undefined): Map<Id, FeatureDiff> {
  return new Map((diff?.features ?? []).filter((change) => change.status !== "removed").map((change) => [change.id, change]));
}

/** Added and expanded features first (the user-visible growth), then modified, then removed. */
export function splitFeatureDiffs(diff: SnapshotDiff | undefined): { updated: FeatureDiff[]; removed: FeatureDiff[]; highlights: FeatureDiff[] } {
  const all = diff?.features ?? [];
  const rank: Record<FeatureDiffStatus, number> = { added: 0, expanded: 1, modified: 2, removed: 3 };
  const updated = all.filter((change) => change.status !== "removed").sort((a, b) => rank[a.status] - rank[b.status] || cmp(a.slug, b.slug));
  return { updated, removed: all.filter((change) => change.status === "removed").sort((a, b) => cmp(a.slug, b.slug)), highlights: updated.filter((change) => change.status === "added" || change.status === "expanded") };
}
