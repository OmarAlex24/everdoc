import type { Hash, Id, Severity } from "./core.js";

export interface DocHeading {
  depth: number;
  text: string;
  slug: string;
}

/** A link found in a documentation page. */
export interface DocLink {
  /** Raw link target as written. */
  target: string;
  text?: string;
  line?: number;
  /** Entity or page ID the target resolved to. */
  resolved?: Id;
  broken?: boolean;
}

/** A reference to a known entity found in prose or code spans. */
export interface DocMention {
  entity: Id;
  text: string;
  line: number;
}

export const DOC_DRIFT_KINDS = [
  "broken-link",
  "unknown-entity",
  "removed-entity",
  "stale-signature",
  "stale-mention",
  "undocumented-entity",
] as const;
export type DocDriftKind = (typeof DOC_DRIFT_KINDS)[number];

/** A mismatch between what the docs claim and what the code says. */
export interface DocDrift {
  kind: DocDriftKind;
  severity: Severity;
  message: string;
  entity?: Id;
  line?: number;
}

export const DOC_STATUSES = ["fresh", "stale", "broken"] as const;
/**
 * Overall health of a page: `broken` when it has broken links, `stale` when code it
 * mentions changed after the page was last edited, `fresh` otherwise.
 */
export type DocStatus = (typeof DOC_STATUSES)[number];

/** A hand-written documentation page in the analyzed repository. */
export interface DocPage {
  id: Id;
  /** Path relative to the repository root. */
  path: string;
  title: string;
  headings: DocHeading[];
  links: DocLink[];
  mentions: DocMention[];
  drift: DocDrift[];
  /** Hash of the page's raw content. */
  hash: Hash;
  status?: DocStatus;
  /** ISO-8601 date of the last commit that touched the page. */
  updatedAt?: string;
}
