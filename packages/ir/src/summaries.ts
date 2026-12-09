import type { Hash, Id } from "./core.js";

/** File name of the optional summaries overlay, next to `<channel>/snapshot.json`. */
export const SUMMARIES_FILE = "summaries.json";

/** One model-written summary and the content hash of the IR slice it was written from. */
export interface SummaryText {
  text: string;
  /** Cache key: hash of the normalized slice, prompt version, provider, and model. */
  hash: Hash;
}

/** Summaries of one channel, valid only for the snapshot whose `contentHash` they record. */
export interface ChannelSummaries {
  contentHash: Hash;
  /** What the repository is and how its pieces fit together. */
  overview?: SummaryText;
  /** Per workspace and collapsed package family (graph node ID). */
  workspaces: Record<Id, SummaryText>;
  /** Per key flow. */
  flows: Record<Id, SummaryText>;
  /** Per ranked vertical feature (absent in overlays written by older versions). */
  features?: Record<Id, SummaryText>;
}

/** TL;DR of a channel diff, valid only for the two content hashes it records. */
export interface CompareSummary extends SummaryText {
  baseHash: Hash;
  headHash: Hash;
}

/**
 * `summaries.json`: optional prose layered over snapshots and diffs by `@everdoc/summarize`.
 * Snapshots never contain model output; renderers drop entries whose hashes no longer match.
 */
export interface SummariesOverlay {
  version: 1;
  provider: string;
  model: string;
  promptVersion: number;
  channels: Record<string, ChannelSummaries>;
  /** Keyed by `<base>...<head>` channel pair. */
  compare: Record<string, CompareSummary>;
}
