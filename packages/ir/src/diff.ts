import type { Hash, Id, SchemaVersion } from "./core.js";
import type { DocDrift } from "./docs.js";
import type { RefEntityKind } from "./entities.js";

export const CHANGE_KINDS = ["added", "removed", "modified"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** A change to a single property of an entity, addressed by a JSON-pointer-like path. */
export interface FieldChange {
  /** e.g. `input.fields.workspaceId.type`, `flags.port`. */
  path: string;
  change: ChangeKind;
  before?: unknown;
  after?: unknown;
  breaking?: boolean;
}

export interface EntityChange {
  id: Id;
  kind: RefEntityKind;
  name: string;
  change: ChangeKind;
  /** Empty for `added`/`removed`. */
  fields: FieldChange[];
  breaking: boolean;
  /** Subsystem the entity belongs to (commit scope or workspace). */
  subsystem?: string;
}

export interface IdSetDiff {
  added: Id[];
  removed: Id[];
  modified: Id[];
}

export interface GraphDiff {
  nodes: IdSetDiff;
  edges: IdSetDiff;
}

export interface DocsDiff {
  pages: IdSetDiff;
  driftIntroduced: DocDrift[];
  driftResolved: DocDrift[];
}

export const NOTE_ITEM_KINDS = [
  "breaking",
  "feature",
  "fix",
  "change",
  "deprecation",
  "removal",
  "internal",
] as const;
export type NoteItemKind = (typeof NOTE_ITEM_KINDS)[number];

export interface NoteItem {
  kind: NoteItemKind;
  text: string;
  entities: Id[];
  /** Commit SHAs backing this item. */
  commits: string[];
}

/** Structural release notes grouped by subsystem. */
export interface SubsystemReleaseNotes {
  subsystem: string;
  title: string;
  items: NoteItem[];
}

/** Identifies one side of a {@link SnapshotDiff}. */
export interface DiffSide {
  commit: string;
  ref?: string;
  channel?: string;
  contentHash: Hash;
}

/** The structural difference between two snapshots (e.g. `stable` → `nightly`). */
export interface SnapshotDiff {
  schemaVersion: SchemaVersion;
  base: DiffSide;
  head: DiffSide;
  /** True when both content hashes are equal. */
  identical: boolean;
  entities: EntityChange[];
  graph: GraphDiff;
  flows: IdSetDiff;
  docs: DocsDiff;
  notes: SubsystemReleaseNotes[];
  summary: {
    added: number;
    removed: number;
    modified: number;
    breaking: number;
  };
}
