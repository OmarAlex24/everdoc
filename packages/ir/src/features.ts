import type { Id, SourceRef } from "./core.js";
import type { CommitInfo } from "./history.js";

/** How a statically extracted activation switch is backed. */
export type FeatureFlagKind = "setting" | "env" | "sdk" | "capability";

/** Maturity literally declared in source (never inferred by Everdoc). */
export type FeatureFlagMaturity = "alpha" | "beta" | "experimental";

/** A statically evidenced feature flag or settings toggle. */
export interface FeatureFlag {
  id: Id;
  /** Literal key read or declared in source. */
  key: string;
  /** Literal user-facing label extracted from annotations or a toggle control. */
  label?: string;
  /** Literal description extracted from source annotations, JSDoc, or a toggle control. */
  description?: string;
  /** Literal default declared in source. */
  defaultValue?: string | boolean | number;
  maturity?: FeatureFlagMaturity;
  kind: FeatureFlagKind;
  source: SourceRef;
  workspace?: Id;
  /** Conditional or reactive read sites evidenced in non-test source. */
  gates?: SourceRef[];
}

/** A statically evidenced transition of an implicit or explicit state machine. */
export interface StateMachineTransition {
  from: string;
  to: string;
  event?: string;
  source: SourceRef;
}

/** A deterministic state-machine view extracted from source. */
export interface StateMachine {
  id: Id;
  name: string;
  source: SourceRef;
  workspace?: Id;
  states: string[];
  initialStates: string[];
  transitions: StateMachineTransition[];
  unreachableStates?: string[];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compare);
}

function mermaidEscape(text: string): string {
  return text.replace(/"/g, "#quot;").replace(/\r?\n/g, " ");
}

function mermaidEvent(text: string): string {
  return mermaidEscape(text).replace(/:/g, "#58;").replace(/;/g, "#59;");
}

function mermaidIds(states: readonly string[]): { aliases: Map<string, string>; declarations: string[] } {
  const aliases = new Map<string, string>();
  const used = new Set<string>();
  const declarations: string[] = [];
  let synthetic = 0;
  for (const state of states) {
    let alias: string;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(state) && !used.has(state)) {
      alias = state;
    } else {
      alias = `sm${synthetic++}`;
      while (used.has(alias) || states.includes(alias)) alias = `sm${synthetic++}`;
      declarations.push(`    state "${mermaidEscape(state)}" as ${alias}`);
    }
    aliases.set(state, alias);
    used.add(alias);
  }
  return { aliases, declarations };
}

function sortTransitions(transitions: Iterable<StateMachineTransition>): StateMachineTransition[] {
  const dedup = new Map<string, StateMachineTransition>();
  for (const transition of transitions) {
    const key = [transition.from, transition.to, transition.event ?? "", transition.source.path, transition.source.line ?? 0, transition.source.column ?? 0].join("\0");
    if (!dedup.has(key)) dedup.set(key, transition);
  }
  return [...dedup.values()].sort(
    (a, b) =>
      compare(a.from, b.from) ||
      compare(a.to, b.to) ||
      compare(a.event ?? "", b.event ?? "") ||
      compare(a.source.path, b.source.path) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      (a.source.column ?? 0) - (b.source.column ?? 0),
  );
}

/** Renders a deterministic Mermaid `stateDiagram-v2`; final states are never guessed. */
export function renderStateMachineDiagram(machine: StateMachine): string {
  const endpointNames = uniqueSorted([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])]);
  const { aliases, declarations } = mermaidIds(endpointNames);
  const lines = ["stateDiagram-v2", ...declarations];
  for (const state of uniqueSorted(machine.initialStates).filter((state) => aliases.has(state))) {
    lines.push(`    [*] --> ${aliases.get(state)}`);
  }
  const edges = new Map<string, string>();
  for (const transition of sortTransitions(machine.transitions)) {
    const from = aliases.get(transition.from);
    const to = aliases.get(transition.to);
    if (!from || !to) continue;
    const key = `${transition.from}\0${transition.to}\0${transition.event ?? ""}`;
    if (!edges.has(key)) edges.set(key, `    ${from} --> ${to}${transition.event ? ` : ${mermaidEvent(transition.event)}` : ""}`);
  }
  lines.push(...[...edges.entries()].sort((a, b) => compare(a[0], b[0])).map(([, line]) => line));
  return `${lines.join("\n")}\n`;
}

/** Features by score (highest first), ties broken by slug in code-point order: the one ranking every surface shows. */
export function rankFeatures(features: readonly Feature[] | undefined): Feature[] {
  return [...(features ?? [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || compare(a.slug, b.slug));
}

/**
 * Splits features into product and internal tiers while preserving the canonical
 * {@link rankFeatures} order inside each tier. Features without a tier (snapshots written by
 * older versions) count as product features for backwards compatibility.
 */
export function splitFeaturesByTier(features: readonly Feature[] | undefined): { product: Feature[]; internal: Feature[] } {
  const ranked = rankFeatures(features);
  return {
    product: ranked.filter((feature) => (feature.tier ?? "product") === "product"),
    internal: ranked.filter((feature) => feature.tier === "internal"),
  };
}

/** Shared product-before-internal ordering; missing tiers are product for schemaVersion 1 compatibility. */
export function compareFeatureTiers(a: FeatureTier | undefined, b: FeatureTier | undefined): number {
  const rank = (tier: FeatureTier | undefined) => ((tier ?? "product") === "product" ? 0 : 1);
  return rank(a) - rank(b);
}


/** Resolves a feature's flag IDs against a snapshot, sorted deterministically by key and ID. */
export function resolveFeatureFlags(snapshot: { featureFlags?: readonly FeatureFlag[] }, feature: Feature): FeatureFlag[] {
  if (!feature.flags?.length) return [];
  const byId = new Map((snapshot.featureFlags ?? []).map((flag) => [flag.id, flag]));
  return [...new Set(feature.flags)]
    .map((id) => byId.get(id))
    .filter((flag): flag is FeatureFlag => flag !== undefined)
    .sort((a, b) => compare(a.key, b.key) || compare(a.id, b.id));
}

/** A flag default exactly as written in source: strings quoted, booleans and numbers bare. */
export function formatFlagDefault(value: string | boolean | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** High-signal evidence used to seed a vertical feature cluster. */
export type FeatureSeedKind = "rpc-namespace" | "http-prefix" | "ipc-prefix" | "mcp-prefix" | "route-prefix" | "directory" | "db-prefix" | "feature-flag" | "config";

/** Whether a feature is user-facing product surface or internal implementation structure. */
export const FEATURE_TIERS = ["product", "internal"] as const;
export type FeatureTier = (typeof FEATURE_TIERS)[number];

/** A visual walkthrough step statically matched to a feature. */
export interface FeatureVisualRef {
  flowId: Id;
  stepId: string;
  title: string;
  description?: string;
  route?: string;
}

export interface FeatureSeed {
  kind: FeatureSeedKind;
  value: string;
  source?: SourceRef;
}

/** A deterministic, graph-grounded vertical slice of product functionality. */
export interface Feature {
  id: Id;
  slug: string;
  title: string;
  /** Concise factual summary derived only from extracted structure. */
  summary?: string;
  seeds: FeatureSeed[];
  workspaces: Id[];
  modules: Id[];
  entities: Id[];
  flows: Id[];
  /** Feature flags whose gates or declaration paths are concentrated in this feature. */
  flags?: Id[];
  /** User-facing product surface or internal implementation structure (absent in older snapshots). */
  tier?: FeatureTier;
  /** Visual walkthrough steps statically matched to this feature (at most a small deterministic set). */
  visuals?: FeatureVisualRef[];
  /** Database-table schema entities attached to the feature. */
  tables?: Id[];
  stateMachines?: Id[];
  docs?: Id[];
  /** Newest commits attributed to this feature. */
  recentCommits?: CommitInfo[];
  lastChangedAt?: string;
  score?: number;
}

export type ChangelogBucketKind = "release" | "window";

/** One commit in a feature-grouped changelog. */
export interface ChangelogItem {
  sha: string;
  subject: string;
  date: string;
  pr?: number;
  type?: string;
  breaking?: boolean;
  entities?: Id[];
}

/** Commits of one vertical feature inside a changelog bucket. */
export interface ChangelogFeatureGroup {
  featureId?: Id;
  slug: string;
  title: string;
  summary?: string;
  /** Tier of the backing feature when the snapshot records one. */
  tier?: FeatureTier;
  breaking: ChangelogItem[];
  features: ChangelogItem[];
  fixes: ChangelogItem[];
  other: ChangelogItem[];
}

/** A release or rolling time window grouped by vertical feature. */
export interface ChangelogBucket {
  id: string;
  kind: ChangelogBucketKind;
  label: string;
  date: string;
  from?: string;
  to?: string;
  tag?: string;
  previousTag?: string;
  url?: string;
  groups: ChangelogFeatureGroup[];
  /** High-entropy cross-cutting commits that do not belong to one feature. */
  platform?: ChangelogItem[];
  counts: { commits: number; breaking: number; features: number; fixes: number };
}
