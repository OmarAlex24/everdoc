import type { Diagnostic, Hash, SchemaVersion } from "./core.js";
import type { DocPage } from "./docs.js";
import type { RefEntity } from "./entities.js";
import type { ArchGraph, Flow, Workspace } from "./graph.js";
import type { History } from "./history.js";

/**
 * Provenance of a snapshot. Everything here is excluded from
 * `contentHash`, so two commits with identical structure hash identically.
 */
export interface SnapshotMeta {
  repo: {
    /** Browsable HTTPS URL, e.g. `https://github.com/pingdotgg/t3code`. */
    url: string;
    name: string;
  };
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
  docs: DocPage[];
  history?: History;
  diagnostics: Diagnostic[];
}
