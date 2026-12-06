import type { EdgeKind, Id, Role, Runtime, SourceRef } from "./core.js";
import type { TypeShape } from "./shape.js";

/** A package/app in the analyzed monorepo (or the single root package). */
export interface Workspace {
  id: Id;
  /** Package name, e.g. `@acme/web`. */
  name: string;
  /** Directory relative to the repository root (`.` for the root package). */
  path: string;
  version?: string;
  private?: boolean;
  role: Role;
  runtimes: Runtime[];
  description?: string;
  /** IDs of other workspaces this one depends on. */
  dependencies: Id[];
  /** Names of external (non-workspace) dependencies. */
  externalDependencies?: string[];
  entrypoints: SourceRef[];
  libraryEntrypoint?: SourceRef;
  /** Location of the manifest (`package.json`, `Cargo.toml`, ...). */
  manifest: SourceRef;
}

export const GRAPH_NODE_KINDS = ["workspace", "module", "subsystem", "family", "entity", "external"] as const;
export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

export interface GraphNode {
  id: Id;
  kind: GraphNodeKind;
  label: string;
  workspace?: Id;
  /** Configured group (see `groups` in the Everdoc config). */
  group?: string;
  runtime?: Runtime;
  role?: Role;
  /** Linked reference entity, for `entity` nodes. */
  entity?: Id;
  source?: SourceRef;
  /** Relative importance used for layout and key-flow ranking. */
  weight?: number;
  /** Containing node, e.g. the `family` node a workspace was collapsed into. */
  parent?: Id;
}

export interface GraphEdge {
  id: Id;
  from: Id;
  to: Id;
  kind: EdgeKind;
  label?: string;
  /** Reference entity this edge travels through (e.g. an RPC method); the most used one when several do. */
  via?: Id;
  /** Every reference entity carried by this edge, sorted by ID (`via` is one of them). */
  entities?: Id[];
  /** Number of underlying occurrences merged into this edge. */
  weight?: number;
  sources?: SourceRef[];
}

/**
 * Layout rectangle for a node in a {@link GraphView}.
 * @deprecated No longer written by the engine (renderers lay views out themselves, e.g. the site's
 * diagram engine); kept so snapshots from earlier versions stay valid under `schemaVersion: 1`.
 */
export interface LayoutBox {
  node: Id;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Containing box, for nested (compound) layouts. */
  parent?: Id;
}

/** Nodes and edges deliberately left out of a {@link GraphView} to keep it readable. */
export interface GraphViewHidden {
  /** Nodes depended on by most of the view (e.g. shared contracts), drawn as badges instead of edges. */
  ubiquitous?: Id[];
  /** Edges removed by transitive reduction (implied by a longer path). */
  reduced?: Id[];
}

/** A named, curated projection of the graph (e.g. "Runtime overview"). */
export interface GraphView {
  id: Id;
  title: string;
  description?: string;
  nodes: Id[];
  edges: Id[];
  /** @deprecated See {@link LayoutBox}. */
  layout?: LayoutBox[];
  hidden?: GraphViewHidden;
}

export interface ArchGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  views: GraphView[];
}

export interface FlowTrigger {
  /** What starts the flow, e.g. `cli-command`, `route`, `ipc-channel`, `user-action`. */
  kind: string;
  label: string;
  entity?: Id;
}

/** One hop of a {@link Flow}: data or control moving from one node to another. */
export interface FlowStep {
  id: Id;
  title: string;
  description?: string;
  from: Id;
  to: Id;
  via?: EdgeKind;
  /** Reference entity involved in this hop. */
  entity?: Id;
  payload?: TypeShape;
  async?: boolean;
  source?: SourceRef;
  /** Intra-module hops folded into this step (e.g. local helper calls). */
  collapsed?: SourceRef[];
  /** True when the next hop could not be resolved statically (dynamic dispatch). */
  unresolved?: boolean;
}

export const FLOW_COMPLETENESS = ["complete", "partial"] as const;
/** `partial` when at least one hop of the flow is dynamic and could not be resolved. */
export type FlowCompleteness = (typeof FLOW_COMPLETENESS)[number];

/** A step-through, end-to-end path through the architecture. */
export interface Flow {
  id: Id;
  title: string;
  summary?: string;
  trigger: FlowTrigger;
  /** Ordered steps; order is meaningful and preserved. */
  steps: FlowStep[];
  /** True when pinned via config rather than discovered by ranking. */
  pinned: boolean;
  /** Ranking score used to select key flows. */
  score?: number;
  tags?: string[];
  completeness?: FlowCompleteness;
}

/** True for flows pinned in the config or tagged `key` by the engine. */
export function isKeyFlow(flow: Flow): boolean {
  return flow.pinned || (flow.tags?.includes("key") ?? false);
}

/** Flows in display order: pinned flows, then key flows, then by score, step count, and ID. */
export function rankFlows(flows: readonly Flow[]): Flow[] {
  return [...flows].sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(isKeyFlow(b)) - Number(isKeyFlow(a)) || (b.score ?? 0) - (a.score ?? 0) || b.steps.length - a.steps.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
