import { remoteWebUrl, type Diagnostic, type Hash, type SchemaVersion } from "./core.js";
import type { DocPage } from "./docs.js";
import type { RefEntity } from "./entities.js";
import type { ArchGraph, Flow, Workspace } from "./graph.js";
import type { History } from "./history.js";
import type { Insights } from "./insights.js";
import type { EngineeringRule } from "./rules.js";
import type { Finding } from "./findings.js";
import type { Feature, FeatureFlag, StateMachine } from "./features.js";
import type { VisualFlow } from "./visual.js";

/**
 * Provenance of a snapshot. Everything here is excluded from
 * `contentHash`, so two commits with identical structure hash identically.
 */
export interface SnapshotMeta {
  repo: {
    /**
     * Browsable HTTPS URL, e.g. `https://github.com/acme/app`, or a bare name when the
     * repository has no browsable remote (renderers then emit no repository links).
     */
    url: string;
    name: string;
  };
  /** Publication settings from the config's `privacy` block (absent when every setting is off). */
  privacy?: SnapshotPrivacy;
  /** Full commit SHA the snapshot was built from. */
  commit: string;
  /** Tag or branch that resolved to `commit`. */
  ref?: string;
  /** Channel name from the config, e.g. `stable`. */
  channel?: string;
  /** ISO-8601 commit date. */
  committedAt?: string;
  /** ISO-8601 generation time. */
  generatedAt: string;
  generator: {
    name: string;
    version: string;
  };
  durationMs?: number;
}

/** Publication settings recorded with a snapshot, so every renderer applies them the same way. */
export interface SnapshotPrivacy {
  /** Renderers (site, llms.txt, MCP) emit no links to the repository host. */
  stripSourceLinks?: boolean;
  /** The site asks search engines not to index it (`<meta name="robots">`, `robots.txt`). */
  noindex?: boolean;
  /** Number of env var defaults replaced with `[redacted]` at extraction. */
  redactedEnvDefaults?: number;
}

/**
 * Browsable HTTPS base of the snapshot's repository for links (permalinks, commits, PRs), or
 * `undefined` when links are stripped by `privacy.stripSourceLinks` or no browsable URL is known.
 */
export function repoWebUrl(meta: Pick<SnapshotMeta, "repo" | "privacy">): string | undefined {
  return meta.privacy?.stripSourceLinks ? undefined : remoteWebUrl(meta.repo.url);
}

/** The complete, canonical description of a repository at one commit. */
export interface Snapshot {
  schemaVersion: SchemaVersion;
  /** `computeSnapshotContentHash(snapshot)`: hash of everything except `meta`. */
  contentHash: Hash;
  meta: SnapshotMeta;
  workspaces: Workspace[];
  graph: ArchGraph;
  flows: Flow[];
  entities: RefEntity[];
  /** State machines evidenced in source (absent in snapshots built by older versions). */
  stateMachines?: StateMachine[];
  /** Graph-grounded vertical feature clusters (absent in snapshots built by older versions). */
  features?: Feature[];
  /** Statically evidenced feature flags and settings toggles (absent in snapshots built by older versions). */
  featureFlags?: FeatureFlag[];
  docs: DocPage[];
  history?: History;
  /** Hotspots, co-change pairs, orphan contracts, layer violations, and the reading order. */
  insights?: Insights;
  /** Engineering rules synthesized from the structure, insights, and docs. */
  rules?: EngineeringRule[];
  /** Deterministic, evidence-backed findings (absent in snapshots built by older versions). */
  findings?: Finding[];
  /** Screenshot walkthroughs configured in `visualFlows`. */
  visualFlows?: VisualFlow[];
  diagnostics: Diagnostic[];
}
