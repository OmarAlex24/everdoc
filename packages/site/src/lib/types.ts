/**
 * Serializable view models passed from Astro pages to React islands. Everything here is
 * plain JSON: islands never see the raw snapshot.
 */
import type { FeatureFlagMaturity, FeatureTier, TypeShape } from "@everdoc/ir";
import type { DiffMark, Protocol } from "./protocol.js";

export interface LinkRef {
  label: string;
  href?: string;
}

export interface EntityRef {
  id: string;
  name: string;
  kind: string;
  href?: string;
}

export interface NodeDelta {
  added: number;
  removed: number;
  modified: number;
  breaking: number;
}

export interface MapNode {
  id: string;
  label: string;
  kind: string;
  role?: string;
  runtime?: string;
  group?: string;
  /** True when other nodes of the view are drawn inside this one. */
  container: boolean;
  /** Containing node in this view (e.g. the family a package was collapsed into). */
  parent?: string;
  /** Distinct entities this node handles over its busiest inbound protocol, e.g. 282 RPCs. */
  serves?: { protocol: Protocol; count: number };
  href?: string;
  /** Members of a collapsed package family. */
  members?: LinkRef[];
  entityCount?: number;
  diff?: "added" | "removed";
  delta?: NodeDelta;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  protocol: Protocol;
  label?: string;
  weight: number;
  /** Entities carried across the edge (capped; see `entityTotal`). */
  entities: EntityRef[];
  entityTotal: number;
  sources: LinkRef[];
  diff?: "added" | "removed";
}

/** An edge as shipped in a view's data file: the entity and source lists load separately ({@link EdgeDetails}). */
export type MapEdgeData = Omit<MapEdge, "entities" | "sources">;

/** What an edge carries, from `/<channel>/data/edge-entities.json`. */
export interface EdgeDetails {
  entities: EntityRef[];
  sources: LinkRef[];
}

/** `/<channel>/data/graph-<view>.json`. */
export type MapViewData = Omit<MapView, "edges"> & { edges: MapEdgeData[] };

/** Where an architecture map island loads a view from, with counts for its placeholder. */
export interface MapSource {
  id: string;
  title: string;
  /** Data file of the view (unused when `data` is inline). */
  url: string;
  nodes: number;
  edges: number;
  description?: string;
  /** The view itself, edge entities included, for small per-page views (a workspace's modules). */
  data?: MapView;
}

export interface MapView {
  id: string;
  title: string;
  description?: string;
  nodes: MapNode[];
  edges: MapEdge[];
  ubiquitous: LinkRef[];
  /** Number of edges hidden by transitive reduction. */
  reduced: number;
}

export type StepKind = "call" | "request" | "stream" | "emit" | "spawn" | "unresolved";

export interface SequenceLifeline {
  id: string;
  label: string;
  sub?: string;
  href?: string;
}

export interface SequenceStep {
  id: string;
  from: number;
  to: number;
  title: string;
  kind: StepKind;
  protocol: Protocol;
  via?: string;
  async: boolean;
  unresolved: boolean;
  description?: string;
  source?: { label: string; path: string; range?: string; href?: string };
  entity?: EntityRef & { signature?: string };
  payload?: string;
  hops: LinkRef[];
}

export interface SequenceModel {
  id: string;
  slug: string;
  title: string;
  summary?: string;
  trigger: { kind: string; label: string; href?: string };
  completeness?: string;
  key: boolean;
  score?: number;
  commit?: string;
  lifelines: SequenceLifeline[];
  steps: SequenceStep[];
}

export interface FlowListItem {
  id: string;
  slug: string;
  title: string;
  triggerKind: string;
  triggerLabel: string;
  steps: number;
  completeness?: string;
  score?: number;
  key: boolean;
  /** Standalone page; flows without one open in the explorer. */
  href?: string;
  protocol: Protocol;
  diff?: DiffMark;
}

export interface CompactFieldChange {
  path: string;
  op: string;
  severity: string;
  reason?: string;
  before?: string;
  after?: string;
}

export interface CompactChange {
  id: string;
  kind: string;
  name: string;
  op: string;
  severity: string;
  mark: DiffMark;
  reasons: string[];
  fields: CompactFieldChange[];
  subsystem?: string;
  href?: string;
  source?: LinkRef;
  evidence: Array<{ sha: string; subject: string; pr?: number; href?: string }>;
}

export interface ShapeBlock {
  label: string;
  shape: TypeShape;
}

export interface SearchItem {
  /** Result type: `ft` vertical feature, `e` entity, `w` workspace, `f` flow, `d` doc, `p` page. */
  t: "ft" | "e" | "w" | "f" | "d" | "p";
  /** Entity kind, workspace role, flow trigger kind, page section, or `feature`. */
  k: string;
  n: string;
  h: string;
  /** Secondary text: workspace, method, path, or summary. */
  d?: string;
  /** Features: product feature or internal subsystem (absent means product, as in older snapshots). */
  r?: FeatureTier;
  /** Features: the least mature maturity its flags declare in source. */
  m?: FeatureFlagMaturity;
}

export interface SearchIndex {
  v: 1;
  channel: string;
  /** Prefix of every item `h` (e.g. `/stable/`); items store channel-relative links. */
  base: string;
  items: SearchItem[];
}

/**
 * `/<channel>/search-index.json` on the wire: the same items, with repeated strings (type and kind,
 * page paths, details) in a shared table and anchors that follow the default `<kind>-<name>` slug left out.
 * A feature's tier and maturity ride on its type and kind string (`ft:feature;internal;beta`).
 * Each row is `[type+kind, name, page path, anchor, detail]`: indexes into `s`; the anchor is `0` for the
 * default slug, a string otherwise, `null` (or absent) when the link has no anchor.
 */
export interface PackedSearchIndex {
  v: 2;
  channel: string;
  base: string;
  s: string[];
  i: Array<[number, string, number, (0 | string | null)?, number?]>;
}
