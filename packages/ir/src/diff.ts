import type { Hash, Id, Role, SchemaVersion, SourceRef } from "./core.js";
import type { DocDrift, DocStatus } from "./docs.js";
import type { RefEntityKind } from "./entities.js";
import type { FeatureTier } from "./features.js";
import type { Finding } from "./findings.js";

export const DIFF_SEVERITIES = ["breaking", "notable", "patch"] as const;
/**
 * Impact of a change on consumers:
 * - `breaking`: existing callers, scripts, or deployments can stop working;
 * - `notable`: new or changed surface worth announcing, backwards compatible;
 * - `patch`: internal or documentation-only.
 */
export type DiffSeverity = (typeof DIFF_SEVERITIES)[number];

export const ENTITY_CHANGE_OPS = ["added", "removed", "modified", "renamed", "moved"] as const;
export type EntityChangeOp = (typeof ENTITY_CHANGE_OPS)[number];

export const FIELD_CHANGE_OPS = ["added", "removed", "changed"] as const;
export type FieldChangeOp = (typeof FIELD_CHANGE_OPS)[number];

/** A change to one property of an entity, e.g. `input.projectId` or `flags.port.default`. */
export interface FieldChange {
  path: string;
  op: FieldChangeOp;
  before?: unknown;
  after?: unknown;
  breaking: boolean;
  severity: DiffSeverity;
  /** Short deterministic explanation, e.g. `input gained required field`. */
  reason?: string;
}

export const EVIDENCE_MATCHES = ["symbol", "file", "history"] as const;
/**
 * How a commit was linked to an entity: its patch mentions the entity (`symbol`),
 * it touched the entity's file (`file`), or snapshot history recorded it (`history`).
 */
export type EvidenceMatch = (typeof EVIDENCE_MATCHES)[number];

/** A commit backing an entity change. */
export interface CommitEvidence {
  sha: string;
  subject: string;
  pr?: number;
  match: EvidenceMatch;
}

export interface EntityChange {
  /** Head-side ID (base-side ID for `removed`). */
  id: Id;
  kind: RefEntityKind;
  name: string;
  op: EntityChangeOp;
  /** Base-side ID of a `renamed` entity. */
  renamedFrom?: Id;
  /** Base-side owning workspace of a `moved` entity. */
  movedFrom?: Id;
  /** Base-side ID when it differs from `id` (renames and moves across workspaces). */
  previousId?: Id;
  /** Owning workspace (head side, base side for `removed`). */
  owner?: Id;
  severity: DiffSeverity;
  breaking: boolean;
  /** Deterministic one-line reasons for `severity`, most severe first. */
  reasons: string[];
  /** Empty for `added`/`removed`. */
  fieldChanges: FieldChange[];
  /** Subsystem (workspace short name or configured alias). */
  subsystem?: string;
  source?: SourceRef;
  /** Commits that introduced the change, newest first. */
  evidence: CommitEvidence[];
}

export interface IdSetDiff {
  added: Id[];
  removed: Id[];
  modified: Id[];
}

export const LAYER_VIOLATION_STATUSES = ["introduced", "persisting", "resolved"] as const;
export type LayerViolationStatus = (typeof LAYER_VIOLATION_STATUSES)[number];

/**
 * A workspaces-view edge pointing up the layer stack (e.g. a `library` importing
 * an `app`). Layers are derived from roles: apps/CLIs → adapters → libraries → contracts.
 */
export interface LayerViolation {
  edge: Id;
  from: Id;
  to: Id;
  fromRole: Role;
  toRole: Role;
  status: LayerViolationStatus;
}

export interface GraphDiff {
  nodesAdded: Id[];
  nodesRemoved: Id[];
  edgesAdded: Id[];
  edgesRemoved: Id[];
  layerViolations: LayerViolation[];
}

/** A documentation page whose drift status changed. */
export interface DocStatusChange {
  id: Id;
  path: string;
  title: string;
  before?: DocStatus;
  after?: DocStatus;
  /** Head-side drift (for `becameStale`), capped. */
  drift?: DocDrift[];
}

export interface DocsDiff {
  added: Id[];
  removed: Id[];
  /** `fresh` → `stale`/`broken`. */
  becameStale: DocStatusChange[];
  /** `stale`/`broken` → `fresh`. */
  fixed: DocStatusChange[];
}

export const NOTE_SECTION_KINDS = ["breaking", "api", "features", "fixes", "performance"] as const;
export type NoteSectionKind = (typeof NOTE_SECTION_KINDS)[number];

export const NOTE_SECTION_TITLES: Record<NoteSectionKind, string> = {
  breaking: "Breaking Changes",
  api: "API & Surface Changes",
  features: "Features",
  fixes: "Fixes",
  performance: "Performance",
};

export interface NoteItem {
  text: string;
  entities: Id[];
  /** Commit SHAs backing this item. */
  commits: string[];
  prs: number[];
  severity?: DiffSeverity;
}

export interface NoteSection {
  kind: NoteSectionKind;
  title: string;
  items: NoteItem[];
}

export interface NoteCounts {
  breaking: number;
  notable: number;
  patch: number;
  features: number;
  fixes: number;
  performance: number;
  /** Entities added/removed per kind. */
  added: Partial<Record<RefEntityKind, number>>;
  removed: Partial<Record<RefEntityKind, number>>;
}

/** Structural release notes for one subsystem. */
export interface SubsystemReleaseNotes {
  subsystem: string;
  title: string;
  /** e.g. `+7 RPCs · +4 MCP tools · 1 breaking · 24 fixes`. */
  headline: string;
  counts: NoteCounts;
  /** Only non-empty sections, in {@link NOTE_SECTION_KINDS} order. */
  sections: NoteSection[];
}

/** Identifies one side of a {@link SnapshotDiff}. */
export interface DiffSide {
  commit: string;
  ref?: string;
  channel?: string;
  committedAt?: string;
  contentHash: Hash;
}

export type EntityOpCounts = Record<EntityChangeOp, number>;


export const FEATURE_DIFF_STATUSES = ["added", "expanded", "modified", "removed"] as const;
export type FeatureDiffStatus = (typeof FEATURE_DIFF_STATUSES)[number];

/** Structural change of one vertical feature between two snapshots. */
export interface FeatureDiff {
  /** Head-side feature ID (base-side for `removed`). */
  id: Id;
  slug: string;
  title: string;
  /** Tier of the backing feature when either snapshot records one. */
  tier?: FeatureTier;
  status: FeatureDiffStatus;
  addedEntities: Id[];
  removedEntities: Id[];
  addedFlows: Id[];
  addedTables: Id[];
  addedStateMachines: Id[];
  /** Human-readable structural summary, e.g. `+2 RPCs · +1 table · 1 new flow`. */
  headline: string;
  /** Commits/PRs backing the feature change, newest first. */
  evidence: CommitEvidence[];
}

export interface FindingsDiff {
  introduced: Finding[];
  resolved: Finding[];
  persisting: Finding[];
}

export interface DiffSummary {
  entities: EntityOpCounts;
  severity: Record<DiffSeverity, number>;
  byKind: Partial<Record<RefEntityKind, EntityOpCounts>>;
  graph: { nodesAdded: number; nodesRemoved: number; edgesAdded: number; edgesRemoved: number; layerViolationsIntroduced: number };
  flows: { added: number; removed: number; modified: number };
  docs: { becameStale: number; fixed: number };
  findingsIntroduced?: number;
}

/** Where commit evidence came from. */
export interface DiffCommitRange {
  /** `git` when commits were read for `base..head`, `history` when only `head.history` was available. */
  source: "git" | "history" | "none";
  base: string;
  head: string;
  total: number;
  /** Commits linked to at least one entity change. */
  cited: number;
}

/** The structural difference between two snapshots (e.g. `stable` → `nightly`). */
export interface SnapshotDiff {
  schemaVersion: SchemaVersion;
  base: DiffSide;
  head: DiffSide;
  /** True when both content hashes are equal. */
  identical: boolean;
  /** e.g. `+7 RPCs · +4 MCP tools · 1 breaking · 24 fixes`. */
  headline: string;
  summary: DiffSummary;
  /** Sorted by severity, kind, then id. */
  entities: EntityChange[];
  graph: GraphDiff;
  flows: IdSetDiff;
  docs: DocsDiff;
  findings?: FindingsDiff;
  /** Vertical features added, expanded, modified, or removed (absent in diffs of older snapshots). */
  features?: FeatureDiff[];
  commits: DiffCommitRange;
  /** Sorted by impact (breaking, then item count), then subsystem name. */
  notes: SubsystemReleaseNotes[];
}
