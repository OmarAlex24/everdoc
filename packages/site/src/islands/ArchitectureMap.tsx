import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useInternalNode,
  useReactFlow,
  useViewport,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DIFF_GLYPHS, KIND_BADGES, PROTOCOL_LABELS, PROTOCOLS, entityProtocol, type Protocol } from "../lib/protocol.js";
import type { MapEdge, MapNode, MapView } from "../lib/types.js";
import { CloseIcon, ExternalIcon } from "./icons.js";

export interface ArchitectureMapProps {
  views: MapView[];
  height?: number;
  /** Hero mode: no minimap, quieter chrome. */
  compact?: boolean;
  /** e.g. `stable` — what the nightly delta is measured against. */
  deltaBase?: string;
  /** Link shown in compact mode to the full explorer. */
  exploreHref?: string;
}

type BoxData = MapNode & { state: "normal" | "dim" | "active"; showDelta: boolean } & Record<string, unknown>;
type BoxNode = Node<BoxData, "box">;
type ProtoData = MapEdge & { state: "normal" | "dim" | "active"; offset: number; showDelta: boolean; hovered: boolean } & Record<string, unknown>;
type ProtoEdge = Edge<ProtoData, "proto">;

const color = (protocol: Protocol) => `var(--p-${protocol})`;

/**
 * Removes empty bands left in the precomputed layout once filtered nodes are folded: every gap
 * between occupied x (or y) intervals wider than `maxGap` shrinks to `maxGap`. Order, alignment,
 * and nesting are preserved (a monotonic shift per interval), so it is not a re-layout.
 */
function compressAxis(intervals: Array<[number, number]>, maxGap: number): (value: number) => number {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number, number]> = [];
  let shift = 0;
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
      continue;
    }
    if (last && start - last[1] > maxGap) shift += start - last[1] - maxGap;
    merged.push([start, end, shift]);
  }
  return (value) => {
    let applied = 0;
    for (const [start, , offset] of merged) {
      if (value >= start) applied = offset;
      else break;
    }
    return value - applied;
  };
}

function strokeWidth(weight: number): number {
  return Math.min(3.2, 1.1 + Math.log10(Math.max(1, weight)) * 0.9);
}

function BoxNodeView({ data }: NodeProps<BoxNode>) {
  const meta = data.kind === "external" ? "process" : data.kind === "family" ? `${data.members?.length ?? 0} packages` : [data.role, data.runtime].filter(Boolean).join(" · ");
  const delta = data.showDelta && data.delta ? data.delta : undefined;
  const classes = ["gt-node", `gt-node-${data.kind}`, data.container ? "gt-node-container" : "", data.href || data.members ? "is-link" : "", `is-${data.state}`, data.showDelta && data.diff ? `is-${data.diff}` : ""].filter(Boolean).join(" ");
  return (
    <div className={classes} title={data.label}>
      <Handle type="target" position={Position.Left} isConnectable={false} className="gt-handle" />
      <div className="gt-node-label">{data.label}</div>
      {!data.container && meta ? <div className="gt-node-meta">{meta}</div> : null}
      {data.container && meta ? <div className="gt-node-meta gt-node-meta-inline">{meta}</div> : null}
      {data.showDelta && data.diff ? <span className={`gt-node-flag dmark dmark-${data.diff}`}>{DIFF_GLYPHS[data.diff]}</span> : null}
      {delta ? (
        <span className="gt-node-delta" title={`${delta.added} added · ${delta.modified} changed · ${delta.removed} removed${delta.breaking ? ` · ${delta.breaking} breaking` : ""}`}>
          {delta.breaking ? <b className="is-breaking">!{delta.breaking}</b> : null}
          {delta.added ? <b className="is-added">+{delta.added}</b> : null}
          {delta.modified ? <b className="is-changed">~{delta.modified}</b> : null}
          {delta.removed ? <b className="is-removed">−{delta.removed}</b> : null}
        </span>
      ) : null}
      <Handle type="source" position={Position.Right} isConnectable={false} className="gt-handle" />
    </div>
  );
}

/** Point where the segment from the box center towards (tx, ty) leaves the box. */
function borderPoint(cx: number, cy: number, w: number, h: number, tx: number, ty: number): [number, number] {
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const sx = dx === 0 ? Infinity : w / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : h / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return [cx + dx * s, cy + dy * s];
}

function ProtoEdgeView({ id, source, target, data, markerEnd }: EdgeProps<ProtoEdge>) {
  const from = useInternalNode(source);
  const to = useInternalNode(target);
  if (!from || !to || !data) return null;
  const fw = from.measured.width ?? from.width ?? 100;
  const fh = from.measured.height ?? from.height ?? 40;
  const tw = to.measured.width ?? to.width ?? 100;
  const th = to.measured.height ?? to.height ?? 40;
  const fcx = from.internals.positionAbsolute.x + fw / 2;
  const fcy = from.internals.positionAbsolute.y + fh / 2;
  const tcx = to.internals.positionAbsolute.x + tw / 2;
  const tcy = to.internals.positionAbsolute.y + th / 2;
  const [sx, sy] = borderPoint(fcx, fcy, fw, fh, tcx, tcy);
  const [ex, ey] = borderPoint(tcx, tcy, tw, th, fcx, fcy);
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const len = Math.hypot(ex - sx, ey - sy) || 1;
  const bend = data.offset + Math.min(28, len * 0.08);
  const cx = mx + (-(ey - sy) / len) * bend;
  const cy = my + ((ex - sx) / len) * bend;
  const path = `M ${sx},${sy} Q ${cx},${cy} ${ex},${ey}`;
  const lx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
  const ly = 0.25 * sy + 0.5 * cy + 0.25 * ey;
  const removed = data.showDelta && data.diff === "removed";
  const added = data.showDelta && data.diff === "added";
  const stroke = removed ? "var(--d-removed)" : color(data.protocol);
  const width = strokeWidth(data.weight) + (data.state === "active" ? 1.2 : 0);
  const opacity = data.state === "dim" ? 0.12 : data.protocol === "import" && data.state === "normal" ? 0.55 : 0.9;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        {...(markerEnd ? { markerEnd } : {})}
        interactionWidth={14}
        style={{ stroke, strokeWidth: width, opacity, strokeDasharray: removed ? "5 4" : added ? undefined : data.kind === "spawns" ? "1 0" : undefined, filter: added ? "drop-shadow(0 0 0.5px var(--d-added))" : undefined }}
      />
      {(data.hovered || data.state === "active" || (added && data.showDelta)) && data.state !== "dim" ? (
        <EdgeLabelRenderer>
          <div className="gt-edge-label nodrag nopan" style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`, borderColor: stroke }}>
            {added ? <span className="dmark dmark-added">+</span> : removed ? <span className="dmark dmark-removed">−</span> : null}
            <span style={{ color: stroke }}>{PROTOCOL_LABELS[data.protocol]}</span>
            {data.label ? <span>{data.label}</span> : null}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

const nodeTypes = { box: BoxNodeView };
const edgeTypes = { proto: ProtoEdgeView };

function Readout({ nodes, edges }: { nodes: number; edges: number }) {
  const { zoom } = useViewport();
  return (
    <div className="readout gt-map-readout">
      {nodes} nodes · {edges} edges · {zoom.toFixed(2)}×
    </div>
  );
}

type Selection = { type: "edge" | "node"; id: string } | null;

function MapCanvas({ view, height, compact, deltaBase, exploreHref, tabs }: { view: MapView; height: number; compact: boolean; deltaBase?: string; exploreHref?: string; tabs: React.ReactNode }) {
  const present = useMemo(() => PROTOCOLS.filter((protocol) => view.edges.some((edge) => edge.protocol === protocol && edge.diff !== "removed")), [view]);
  // Process spawns usually outnumber every other edge; start with them folded when the view has protocol edges of other kinds.
  const [hidden, setHidden] = useState<Set<Protocol>>(() => new Set(present.includes("spawn") && present.some((protocol) => protocol !== "spawn" && protocol !== "import") ? (["spawn"] as Protocol[]) : []));
  const [selection, setSelection] = useState<Selection>(null);
  const [hoverNode, setHoverNode] = useState<string | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const hasDelta = view.nodes.some((node) => node.diff || node.delta) || view.edges.some((edge) => edge.diff);
  const [showDelta, setShowDelta] = useState(false);

  const visibleEdges = useMemo(() => view.edges.filter((edge) => !hidden.has(edge.protocol) && (showDelta || edge.diff !== "removed")), [view, hidden, showDelta]);
  // Nodes whose every edge is filtered out are folded too (nodes without edges always stay).
  const visibleNodes = useMemo(() => {
    const linked = new Set<string>();
    for (const edge of view.edges) linked.add(edge.from).add(edge.to);
    const shown = new Set<string>();
    for (const edge of visibleEdges) shown.add(edge.from).add(edge.to);
    const leaves = view.nodes.filter((node) => !node.container && (showDelta || node.diff !== "removed") && (shown.has(node.id) || !linked.has(node.id)));
    const parents = new Set(leaves.map((node) => node.parent).filter((id): id is string => !!id));
    return view.nodes.filter((node) => (node.container ? parents.has(node.id) || shown.has(node.id) : leaves.includes(node)));
  }, [view, visibleEdges, showDelta]);
  const { fitView } = useReactFlow();
  const visibleKey = visibleNodes.map((node) => node.id).join("|");
  const firstFit = useRef(true);
  useEffect(() => {
    if (firstFit.current) {
      firstFit.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => void fitView({ padding: 0.08, duration: 250 }));
    return () => cancelAnimationFrame(frame);
  }, [visibleKey, fitView]);
  const focus = selection?.type === "node" ? selection.id : hoverNode;
  const focusEdge = selection?.type === "edge" ? selection.id : null;
  const connected = useMemo(() => {
    if (!focus) return null;
    const ids = new Set<string>([focus]);
    for (const edge of visibleEdges) if (edge.from === focus || edge.to === focus) ids.add(edge.from).add(edge.to);
    return ids;
  }, [focus, visibleEdges]);

  const nodes: BoxNode[] = useMemo(() => {
    const containers = visibleNodes.filter((node) => node.container).map((node) => node.id);
    const mapX = compressAxis(visibleNodes.map((node) => [node.x, node.x + node.w]), 72);
    const mapY = compressAxis(visibleNodes.map((node) => [node.y, node.y + node.h]), 56);
    return visibleNodes.map((node) => {
        const state: BoxData["state"] = connected ? (connected.has(node.id) ? "active" : "dim") : focusEdge ? (visibleEdges.some((edge) => edge.id === focusEdge && (edge.from === node.id || edge.to === node.id)) ? "active" : "dim") : "normal";
        return {
          id: node.id,
          type: "box" as const,
          position: { x: mapX(node.x), y: mapY(node.y) },
          width: node.w,
          height: node.h,
          data: { ...node, state, showDelta },
          draggable: false,
          connectable: false,
          selectable: false,
          zIndex: node.container ? 0 : containers.length > 0 ? 2 : 1,
          style: { width: node.w, height: node.h },
        };
      });
  }, [visibleNodes, connected, focusEdge, visibleEdges, showDelta]);

  const edges: ProtoEdge[] = useMemo(() => {
    const pairs = new Map<string, string[]>();
    for (const edge of visibleEdges) {
      const key = [edge.from, edge.to].sort().join("\u0000");
      const list = pairs.get(key) ?? [];
      list.push(edge.id);
      pairs.set(key, list);
    }
    return visibleEdges.map((edge) => {
      const list = pairs.get([edge.from, edge.to].sort().join("\u0000")) ?? [edge.id];
      const index = list.indexOf(edge.id);
      const offset = (index - (list.length - 1) / 2) * 16 * (edge.from < edge.to ? 1 : -1);
      const state: ProtoData["state"] = focusEdge ? (focusEdge === edge.id ? "active" : "dim") : connected ? (edge.from === focus || edge.to === focus ? "active" : "dim") : "normal";
      const stroke = showDelta && edge.diff === "removed" ? "var(--d-removed)" : color(edge.protocol);
      return {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        type: "proto" as const,
        data: { ...edge, state, offset, showDelta, hovered: hoverEdge === edge.id },
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 14, height: 14 },
        zIndex: state === "active" ? 3 : 1,
        selectable: false,
        focusable: true,
      };
    });
  }, [visibleEdges, focusEdge, connected, focus, hoverEdge, showDelta]);

  const selectedEdge = selection?.type === "edge" ? view.edges.find((edge) => edge.id === selection.id) : undefined;
  const selectedNode = selection?.type === "node" ? view.nodes.find((node) => node.id === selection.id) : undefined;
  const labelOf = useCallback((id: string) => view.nodes.find((node) => node.id === id)?.label ?? id, [view]);

  const toggle = (protocol: Protocol) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(protocol)) next.delete(protocol);
      else next.add(protocol);
      return next;
    });

  return (
    <div className="gt-map">
      <div className="gt-map-toolbar">
        {tabs}
        <div className="gt-map-filters" role="group" aria-label="Protocol filters">
          {present.map((protocol) => (
            <button key={protocol} type="button" className="chip" aria-pressed={!hidden.has(protocol)} onClick={() => toggle(protocol)} style={{ ["--c" as string]: color(protocol) }}>
              <span className="swatch" />
              {PROTOCOL_LABELS[protocol]}
            </button>
          ))}
        </div>
        {hasDelta ? (
          <button type="button" className="chip gt-delta-toggle" aria-pressed={showDelta} onClick={() => setShowDelta((value) => !value)} title={deltaBase ? `Highlight what changed since ${deltaBase}` : "Highlight changes"}>
            <span className="dmark dmark-added" aria-hidden="true">+</span>
            {deltaBase ? `Delta vs ${deltaBase}` : "Show delta"}
          </button>
        ) : null}
        {compact && exploreHref ? (
          <a className="btn gt-map-explore" href={exploreHref}>
            Open explorer
          </a>
        ) : null}
      </div>
      <div className="instrument" style={{ height }}>
        <ReactFlow<BoxNode, ProtoEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.08 }}
          minZoom={0.15}
          maxZoom={2.5}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          zoomOnScroll={!compact}
          preventScrolling={!compact}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => {
            if (node.data.members) setSelection({ type: "node", id: node.id });
            else if (node.data.href) window.location.assign(node.data.href);
          }}
          onNodeMouseEnter={(_, node) => setHoverNode(node.id)}
          onNodeMouseLeave={() => setHoverNode(null)}
          onEdgeClick={(_, edge) => setSelection({ type: "edge", id: edge.id })}
          onEdgeMouseEnter={(_, edge) => setHoverEdge(edge.id)}
          onEdgeMouseLeave={() => setHoverEdge(null)}
          onPaneClick={() => setSelection(null)}
        >
          <Background id="minor" variant={BackgroundVariant.Lines} gap={20} lineWidth={1} color="var(--grid-minor)" />
          <Background id="major" variant={BackgroundVariant.Lines} gap={100} lineWidth={1} color="var(--grid-major)" />
          <Controls showInteractive={false} position="bottom-right" />
          {!compact ? <MiniMap position="top-right" pannable zoomable nodeStrokeWidth={2} nodeColor={(node) => (node.data.container ? "transparent" : "var(--line-strong)")} nodeStrokeColor="var(--line-strong)" style={{ width: 168, height: 110 }} /> : null}
          <Readout nodes={nodes.length} edges={edges.length} />
        </ReactFlow>
        {selectedEdge ? (
          <aside className="gt-inspector" aria-label="Edge details">
            <header>
              <span className="badge" style={{ ["--c" as string]: color(selectedEdge.protocol) }}>
                {PROTOCOL_LABELS[selectedEdge.protocol]}
              </span>
              {selectedEdge.diff && showDelta ? <span className={`dmark dmark-${selectedEdge.diff}`}>{DIFF_GLYPHS[selectedEdge.diff]}</span> : null}
              <button type="button" className="btn btn-icon" aria-label="Close" onClick={() => setSelection(null)}>
                <CloseIcon />
              </button>
            </header>
            <div className="gt-inspector-route">
              <span>{labelOf(selectedEdge.from)}</span>
              <span className="faint">→</span>
              <span>{labelOf(selectedEdge.to)}</span>
            </div>
            <p className="faint gt-inspector-sub">
              {selectedEdge.kind}
              {selectedEdge.label ? ` · ${selectedEdge.label}` : selectedEdge.weight > 1 ? ` · ${selectedEdge.weight} imports` : ""}
            </p>
            {selectedEdge.entities.length > 0 ? (
              <>
                <h4>Carried across this edge</h4>
                <ul className="gt-inspector-list">
                  {selectedEdge.entities.map((entity) => {
                    const protocol = entityProtocol(entity.kind);
                    return (
                      <li key={entity.id}>
                        <span className="badge" style={protocol ? { ["--c" as string]: color(protocol) } : undefined}>
                          {KIND_BADGES[entity.kind as keyof typeof KIND_BADGES] ?? entity.kind}
                        </span>
                        {entity.href ? (
                          <a className="mono link" href={entity.href}>
                            {entity.name}
                          </a>
                        ) : (
                          <span className="mono">{entity.name}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {selectedEdge.entityTotal > selectedEdge.entities.length ? <p className="faint gt-inspector-sub">+{selectedEdge.entityTotal - selectedEdge.entities.length} more</p> : null}
              </>
            ) : null}
            {selectedEdge.sources.length > 0 ? (
              <>
                <h4>Evidence</h4>
                <ul className="gt-inspector-list">
                  {selectedEdge.sources.map((source, index) => (
                    <li key={`${source.label}-${index}`}>
                      {source.href ? (
                        <a className="src" href={source.href} target="_blank" rel="noopener">
                          {source.label}
                          <ExternalIcon />
                        </a>
                      ) : (
                        <span className="src">{source.label}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </aside>
        ) : selectedNode ? (
          <aside className="gt-inspector" aria-label="Package family">
            <header>
              <span className="badge badge-neutral">{selectedNode.kind}</span>
              <button type="button" className="btn btn-icon" aria-label="Close" onClick={() => setSelection(null)}>
                <CloseIcon />
              </button>
            </header>
            <div className="gt-inspector-route">
              <span className="mono">{selectedNode.label}</span>
            </div>
            <p className="faint gt-inspector-sub">{[selectedNode.role, selectedNode.group].filter(Boolean).join(" · ")}</p>
            <h4>{selectedNode.members?.length ?? 0} member packages</h4>
            <ul className="gt-inspector-list">
              {(selectedNode.members ?? []).map((member) => (
                <li key={member.label}>
                  {member.href ? (
                    <a className="mono link" href={member.href}>
                      {member.label}
                    </a>
                  ) : (
                    <span className="mono">{member.label}</span>
                  )}
                </li>
              ))}
            </ul>
          </aside>
        ) : null}
      </div>
      {view.ubiquitous.length > 0 || view.reduced > 0 ? (
        <div className="gt-map-foot">
          {view.ubiquitous.length > 0 ? (
            <>
              <span className="faint">Used everywhere (edges hidden):</span>
              {view.ubiquitous.map((item) =>
                item.href ? (
                  <a key={item.label} className="chip" href={item.href}>
                    {item.label}
                  </a>
                ) : (
                  <span key={item.label} className="chip">
                    {item.label}
                  </span>
                ),
              )}
            </>
          ) : null}
          {view.reduced > 0 ? <span className="faint">{view.reduced} transitive edges folded</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Interactive architecture map over precomputed ELK coordinates (no runtime layout). */
export default function ArchitectureMap({ views, height = 560, compact = false, deltaBase, exploreHref }: ArchitectureMapProps) {
  const [active, setActive] = useState(views[0]?.id ?? "");
  const view = views.find((candidate) => candidate.id === active) ?? views[0];
  if (!view) return <div className="panel panel-body muted">No graph view in this snapshot.</div>;
  const tabs =
    views.length > 1 ? (
      <div className="segmented" role="tablist" aria-label="Graph view">
        {views.map((candidate) => (
          <button key={candidate.id} type="button" role="tab" aria-pressed={candidate.id === view.id} aria-selected={candidate.id === view.id} onClick={() => setActive(candidate.id)}>
            {candidate.title}
          </button>
        ))}
      </div>
    ) : null;
  return (
    <ReactFlowProvider key={view.id}>
      <MapCanvas view={view} height={height} compact={compact} {...(deltaBase ? { deltaBase } : {})} {...(exploreHref ? { exploreHref } : {})} tabs={tabs} />
    </ReactFlowProvider>
  );
}
