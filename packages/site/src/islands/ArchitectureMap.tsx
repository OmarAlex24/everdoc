import {
  Background,
  BackgroundVariant,
  BaseEdge,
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
import { ArrowUpRightIcon, BoxesIcon, MaximizeIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DiffBadge, KindBadge, ProtocolDot, SourceLink, protocolColor } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button, buttonVariants } from "../components/ui/button.js";
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from "../components/ui/frame.js";
import { ScrollArea } from "../components/ui/scroll-area.js";
import { Switch } from "../components/ui/switch.js";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../components/ui/tooltip.js";
import { PROTOCOL_LABELS, PROTOCOLS, type Protocol } from "../lib/protocol.js";
import type { MapEdge, MapNode, MapView } from "../lib/types.js";
import { cn } from "../lib/utils.js";

export interface ArchitectureMapProps {
  views: MapView[];
  height?: number;
  /** Overview mode: no minimap, page scroll is not captured. */
  compact?: boolean;
  /** e.g. `stable`: what the delta is measured against. */
  deltaBase?: string;
  /** Link to the full explorer (overview mode). */
  exploreHref?: string;
  title?: string;
  description?: string;
}

type BoxData = MapNode & { state: "normal" | "dim" | "active"; showDelta: boolean } & Record<string, unknown>;
type BoxNode = Node<BoxData, "box">;
type ProtoData = MapEdge & { state: "normal" | "dim" | "active"; offset: number; showDelta: boolean; hovered: boolean } & Record<string, unknown>;
type ProtoEdge = Edge<ProtoData, "proto">;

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
  return Math.min(2.6, 1 + Math.log10(Math.max(1, weight)) * 0.7);
}

function BoxNodeView({ data }: NodeProps<BoxNode>) {
  const meta = data.kind === "external" ? "external process" : data.kind === "family" ? `${data.members?.length ?? 0} packages` : [data.role, data.runtime].filter(Boolean).join(" · ");
  const delta = data.showDelta && data.delta ? data.delta : undefined;
  const link = !!(data.href || data.members);
  const flag = data.showDelta && data.diff ? data.diff : undefined;
  if (data.container) {
    return (
      <div
        title={data.label}
        className={cn(
          "relative size-full rounded-2xl border border-dashed border-foreground/12 bg-muted/48 transition-opacity duration-150",
          data.state === "dim" && "opacity-40",
          data.state === "active" && "border-ring/64 bg-muted/72",
          link && "cursor-pointer",
          flag === "added" && "border-success/48",
          flag === "removed" && "border-muted-foreground/40 opacity-60",
        )}
      >
        <Handle type="target" position={Position.Left} isConnectable={false} />
        <div className="absolute top-2 left-3 flex max-w-[calc(100%-1.5rem)] items-center gap-1.5">
          <span className="truncate font-medium text-[11px] text-muted-foreground uppercase tracking-wider">{data.label}</span>
          {meta ? <span className="truncate text-[11px] text-muted-foreground/64">{meta}</span> : null}
        </div>
        <Handle type="source" position={Position.Right} isConnectable={false} />
      </div>
    );
  }
  return (
    <div
      title={data.label}
      className={cn(
        "relative flex size-full flex-col justify-center gap-0.5 rounded-xl border bg-card px-3 text-card-foreground shadow-xs/5 transition-[opacity,box-shadow,border-color] duration-150",
        data.kind === "external" && "border-dashed bg-background",
        data.kind === "family" && "shadow-[0_3px_0_-1px_var(--card),0_3px_0_0_var(--border),0_6px_0_-2px_var(--card),0_6px_0_-1px_var(--border)]",
        link && "cursor-pointer hover:border-ring/64 hover:shadow-sm/5",
        data.state === "dim" && "opacity-30",
        data.state === "active" && "border-ring ring-2 ring-ring/24",
        flag === "added" && "border-success/64 ring-2 ring-success/16",
        flag === "removed" && "border-dashed opacity-60",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="truncate font-medium text-[13px] leading-tight">{data.label}</div>
      {meta ? <div className="truncate text-[11px] text-muted-foreground leading-tight">{meta}</div> : null}
      {flag ? <DiffBadge mark={flag} className="absolute -top-2 -left-2" /> : null}
      {delta ? (
        <span className="absolute -top-2.5 right-2 flex gap-0.5" title={`${delta.added} added · ${delta.modified} changed · ${delta.removed} removed${delta.breaking ? ` · ${delta.breaking} breaking` : ""}`}>
          {delta.breaking ? <Badge variant="error" size="sm" className="bg-card">!{delta.breaking}</Badge> : null}
          {delta.added ? <Badge variant="success" size="sm" className="bg-card">+{delta.added}</Badge> : null}
          {delta.modified ? <Badge variant="warning" size="sm" className="bg-card">~{delta.modified}</Badge> : null}
          {delta.removed ? <Badge variant="secondary" size="sm" className="bg-card">−{delta.removed}</Badge> : null}
        </span>
      ) : null}
      <Handle type="source" position={Position.Right} isConnectable={false} />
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
  const [sx, sy] = borderPoint(fcx, fcy, fw + 6, fh + 6, tcx, tcy);
  const [ex, ey] = borderPoint(tcx, tcy, tw + 8, th + 8, fcx, fcy);
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const len = Math.hypot(ex - sx, ey - sy) || 1;
  const bend = data.offset + Math.min(24, len * 0.07);
  const cx = mx + (-(ey - sy) / len) * bend;
  const cy = my + ((ex - sx) / len) * bend;
  const path = `M ${sx},${sy} Q ${cx},${cy} ${ex},${ey}`;
  const lx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
  const ly = 0.25 * sy + 0.5 * cy + 0.25 * ey;
  const removed = data.showDelta && data.diff === "removed";
  const added = data.showDelta && data.diff === "added";
  const stroke = removed ? "var(--d-removed)" : protocolColor(data.protocol);
  const width = strokeWidth(data.weight) + (data.state === "active" ? 0.9 : 0);
  const opacity = data.state === "dim" ? 0.08 : data.state === "active" ? 1 : data.protocol === "import" ? 0.4 : 0.62;
  return (
    <>
      <BaseEdge id={id} path={path} {...(markerEnd ? { markerEnd } : {})} interactionWidth={16} style={{ stroke, strokeWidth: width, opacity, strokeDasharray: removed ? "5 4" : data.kind === "spawns" ? "2 3" : undefined }} />
      {(data.hovered || data.state === "active" || added) && data.state !== "dim" ? (
        <EdgeLabelRenderer>
          <div className="nodrag nopan pointer-events-none absolute flex items-center gap-1.5 whitespace-nowrap rounded-md border bg-popover px-1.5 py-0.5 font-medium text-[11px] text-popover-foreground shadow-xs/5" style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}>
            {added ? <DiffBadge mark="added" /> : removed ? <DiffBadge mark="removed" /> : null}
            <ProtocolDot protocol={data.protocol} />
            <span>{PROTOCOL_LABELS[data.protocol]}</span>
            {data.label ? <span className="text-muted-foreground">{data.label}</span> : null}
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
    <Badge variant="outline" className="pointer-events-none absolute bottom-3 left-3 z-10 bg-background font-mono text-muted-foreground tabular-nums">
      {nodes} nodes · {edges} edges · {zoom.toFixed(2)}×
    </Badge>
  );
}

function ZoomControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const controls = [
    { label: "Zoom out", icon: <MinusIcon />, run: () => void zoomOut({ duration: 200 }) },
    { label: "Zoom in", icon: <PlusIcon />, run: () => void zoomIn({ duration: 200 }) },
    { label: "Fit to view", icon: <MaximizeIcon />, run: () => void fitView({ padding: 0.1, duration: 250 }) },
  ];
  return (
    <TooltipProvider delay={300}>
      <div className="flex items-center gap-0.5">
        {controls.map((control) => (
          <Tooltip key={control.label}>
            <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={control.label} onClick={control.run} />}>{control.icon}</TooltipTrigger>
            <TooltipPopup>{control.label}</TooltipPopup>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  );
}

type Selection = { type: "edge" | "node"; id: string } | null;

function Inspector({ view, selection, showDelta, onClose }: { view: MapView; selection: Selection; showDelta: boolean; onClose: () => void }) {
  // Keep the last content while the panel slides out.
  const [shown, setShown] = useState<Selection>(selection);
  useEffect(() => {
    if (selection) setShown(selection);
  }, [selection]);
  const open = selection !== null;
  const labelOf = (id: string) => view.nodes.find((node) => node.id === id)?.label ?? id;
  const edge = shown?.type === "edge" ? view.edges.find((candidate) => candidate.id === shown.id) : undefined;
  const node = shown?.type === "node" ? view.nodes.find((candidate) => candidate.id === shown.id) : undefined;
  return (
    <aside
      data-open={open}
      aria-hidden={!open}
      aria-label={edge ? "Edge details" : "Package family"}
      className="absolute inset-y-2 right-2 z-20 flex w-[min(22rem,calc(100%-1rem))] flex-col rounded-xl border bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-lg/5 transition-[translate,opacity] duration-200 ease-out data-[open=false]:pointer-events-none data-[open=false]:translate-x-6 data-[open=false]:opacity-0 max-sm:inset-x-2 max-sm:top-auto max-sm:h-[65%] max-sm:w-auto"
    >
      {edge ? (
        <>
          <header className="flex items-start gap-3 border-b px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <KindBadge protocol={edge.protocol} label={PROTOCOL_LABELS[edge.protocol]} />
                {edge.diff && showDelta ? <DiffBadge mark={edge.diff} label /> : null}
                <span className="text-muted-foreground text-xs">
                  {edge.kind}
                  {edge.label ? ` · ${edge.label}` : edge.weight > 1 ? ` · ${edge.weight} imports` : ""}
                </span>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 font-medium text-sm">
                <span className="truncate">{labelOf(edge.from)}</span>
                <span className="text-muted-foreground">→</span>
                <span className="truncate">{labelOf(edge.to)}</span>
              </div>
            </div>
            <Button variant="ghost" size="icon-sm" className="-me-1.5 -mt-0.5" aria-label="Close" onClick={onClose} tabIndex={open ? 0 : -1}>
              <XIcon />
            </Button>
          </header>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-5 px-4 py-3.5">
              {edge.entities.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <h4 className="font-medium text-muted-foreground text-xs">Carried across this edge · {edge.entityTotal}</h4>
                  <ul className="flex flex-col gap-1.5">
                    {edge.entities.map((entity) => (
                      <li key={entity.id} className="flex min-w-0 items-center gap-2">
                        <KindBadge kind={entity.kind} />
                        {entity.href ? (
                          <a className="min-w-0 truncate font-mono text-[0.8125rem] hover:underline hover:underline-offset-4" href={entity.href} tabIndex={open ? 0 : -1}>
                            {entity.name}
                          </a>
                        ) : (
                          <span className="min-w-0 truncate font-mono text-[0.8125rem]">{entity.name}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {edge.entityTotal > edge.entities.length ? <p className="text-muted-foreground text-xs">+{edge.entityTotal - edge.entities.length} more</p> : null}
                </section>
              ) : null}
              {edge.sources.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <h4 className="font-medium text-muted-foreground text-xs">Evidence</h4>
                  <ul className="flex flex-col gap-1.5">
                    {edge.sources.map((source, index) => (
                      <li key={`${source.label}-${index}`} className="min-w-0">
                        <SourceLink link={source} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {edge.entities.length === 0 && edge.sources.length === 0 ? <p className="text-muted-foreground text-sm">No entities or source locations were recorded for this edge.</p> : null}
            </div>
          </ScrollArea>
        </>
      ) : node ? (
        <>
          <header className="flex items-start gap-3 border-b px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Badge variant="outline" className="w-fit gap-1.5">
                <BoxesIcon />
                {node.kind}
              </Badge>
              <span className="truncate font-medium font-mono text-sm">{node.label}</span>
              <span className="text-muted-foreground text-xs">{[node.role, node.group].filter(Boolean).join(" · ")}</span>
            </div>
            <Button variant="ghost" size="icon-sm" className="-me-1.5 -mt-0.5" aria-label="Close" onClick={onClose} tabIndex={open ? 0 : -1}>
              <XIcon />
            </Button>
          </header>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-2 px-4 py-3.5">
              <h4 className="font-medium text-muted-foreground text-xs">{node.members?.length ?? 0} member packages</h4>
              <ul className="flex flex-col gap-1">
                {(node.members ?? []).map((member) => (
                  <li key={member.label} className="min-w-0">
                    {member.href ? (
                      <a className="block truncate rounded-md px-1.5 py-1 font-mono text-[0.8125rem] transition-colors hover:bg-accent" href={member.href} tabIndex={open ? 0 : -1}>
                        {member.label}
                      </a>
                    ) : (
                      <span className="block truncate px-1.5 py-1 font-mono text-[0.8125rem]">{member.label}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </ScrollArea>
        </>
      ) : null}
    </aside>
  );
}

function MapCanvas({ view, views, onView, height, compact, deltaBase, exploreHref, title, description }: { view: MapView; views: MapView[]; onView: (id: string) => void; height: number; compact: boolean; deltaBase?: string; exploreHref?: string; title?: string; description?: string }) {
  const present = useMemo(() => PROTOCOLS.filter((protocol) => view.edges.some((edge) => edge.protocol === protocol && edge.diff !== "removed")), [view]);
  // Process spawns usually outnumber every other edge; start with them folded when the view has protocol edges of other kinds.
  const [shownProtocols, setShownProtocols] = useState<Protocol[]>(() => present.filter((protocol) => !(protocol === "spawn" && present.some((other) => other !== "spawn" && other !== "import"))));
  const hidden = useMemo(() => new Set(present.filter((protocol) => !shownProtocols.includes(protocol))), [present, shownProtocols]);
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
    const frame = requestAnimationFrame(() => void fitView({ padding: 0.1, duration: 250 }));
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
    // Containers keep the precomputed size of every member; shrink them to the members still
    // shown (innermost first) so folded nodes leave no empty boxes behind.
    const rects = new Map(visibleNodes.map((node) => [node.id, { x: node.x, y: node.y, w: node.w, h: node.h }]));
    for (const container of visibleNodes.filter((node) => node.container).sort((a, b) => a.w * a.h - b.w * b.h)) {
      const members = visibleNodes.filter((node) => node.parent === container.id).map((node) => rects.get(node.id)).filter((rect) => !!rect);
      if (members.length === 0) continue;
      const left = Math.min(...members.map((rect) => rect.x)) - 16;
      const top = Math.min(...members.map((rect) => rect.y)) - 34;
      const right = Math.max(...members.map((rect) => rect.x + rect.w)) + 16;
      const bottom = Math.max(...members.map((rect) => rect.y + rect.h)) + 16;
      rects.set(container.id, { x: left, y: top, w: Math.max(right - left, 160), h: bottom - top });
    }
    const rectOf = (node: MapNode) => rects.get(node.id) ?? { x: node.x, y: node.y, w: node.w, h: node.h };
    const mapX = compressAxis(visibleNodes.map((node) => [rectOf(node).x, rectOf(node).x + rectOf(node).w]), 64);
    const mapY = compressAxis(visibleNodes.map((node) => [rectOf(node).y, rectOf(node).y + rectOf(node).h]), 48);
    return visibleNodes.map((node) => {
      const rect = rectOf(node);
      const state: BoxData["state"] = connected ? (connected.has(node.id) ? "active" : "dim") : focusEdge ? (visibleEdges.some((edge) => edge.id === focusEdge && (edge.from === node.id || edge.to === node.id)) ? "active" : "dim") : "normal";
      return {
        id: node.id,
        type: "box" as const,
        position: { x: mapX(rect.x), y: mapY(rect.y) },
        width: rect.w,
        height: rect.h,
        data: { ...node, state, showDelta },
        draggable: false,
        connectable: false,
        selectable: false,
        zIndex: node.container ? 0 : containers.length > 0 ? 2 : 1,
        style: { width: rect.w, height: rect.h },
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
      const stroke = showDelta && edge.diff === "removed" ? "var(--d-removed)" : protocolColor(edge.protocol);
      return {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        type: "proto" as const,
        data: { ...edge, state, offset, showDelta, hovered: hoverEdge === edge.id },
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 12, height: 12 },
        zIndex: state === "active" ? 3 : 1,
        selectable: false,
        focusable: true,
      };
    });
  }, [visibleEdges, focusEdge, connected, focus, hoverEdge, showDelta]);

  const close = useCallback(() => setSelection(null), []);

  return (
    <Frame>
      {title ? (
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <FrameTitle>{title}</FrameTitle>
            {description ? <FrameDescription className="line-clamp-1">{description}</FrameDescription> : null}
          </div>
          {exploreHref ? (
            <a className={buttonVariants({ variant: "outline", size: "sm" })} href={exploreHref}>
              Open explorer
              <ArrowUpRightIcon />
            </a>
          ) : null}
        </FrameHeader>
      ) : null}
      <div className={cn("flex flex-wrap items-center gap-2 px-2 py-2", !title && "pt-1")}>
        {views.length > 1 ? (
          <Tabs value={view.id} onValueChange={(value) => onView(String(value))}>
            <TabsList size="sm" className="bg-background shadow-xs/5 dark:bg-input/32">
              {views.map((candidate) => (
                <TabsTab key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </TabsTab>
              ))}
            </TabsList>
          </Tabs>
        ) : null}
        {present.length > 0 ? (
          <ToggleGroup multiple size="sm" variant="outline" value={shownProtocols} onValueChange={(value) => setShownProtocols(value as Protocol[])} aria-label="Protocol filters" className="max-w-full overflow-x-auto [scrollbar-width:none]">
            {present.map((protocol) => (
              <ToggleGroupItem key={protocol} value={protocol} aria-label={`${PROTOCOL_LABELS[protocol]} edges`} className="gap-1.5 px-2 text-xs data-pressed:text-foreground not-data-pressed:text-muted-foreground/72">
                <ProtocolDot protocol={protocol} className={cn("transition-opacity", !shownProtocols.includes(protocol) && "opacity-32")} />
                {PROTOCOL_LABELS[protocol]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : null}
        {hasDelta ? (
          <label className="flex cursor-pointer select-none items-center gap-2 rounded-lg px-1.5 text-muted-foreground text-xs">
            <Switch checked={showDelta} onCheckedChange={setShowDelta} />
            <span className={showDelta ? "text-foreground" : undefined}>{deltaBase ? `Delta vs ${deltaBase}` : "Show delta"}</span>
          </label>
        ) : null}
        <div className="ms-auto">
          <ZoomControls />
        </div>
      </div>
      <FramePanel className="relative overflow-hidden p-0" style={{ height }}>
        <ReactFlow<BoxNode, ProtoEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.1 }}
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
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.1} color="var(--grid-dot)" />
          {!compact ? <MiniMap position="bottom-right" pannable zoomable nodeBorderRadius={6} nodeStrokeWidth={1} nodeColor={(node) => (node.data.container ? "transparent" : "var(--muted-foreground)")} nodeStrokeColor="var(--border)" maskColor="transparent" style={{ width: 160, height: 104 }} /> : null}
          <Readout nodes={nodes.filter((node) => !node.data.container).length} edges={edges.length} />
        </ReactFlow>
        <Inspector view={view} selection={selection} showDelta={showDelta} onClose={close} />
      </FramePanel>
      {view.ubiquitous.length > 0 || view.reduced > 0 ? (
        <FrameFooter className="flex flex-wrap items-center gap-2 py-2.5 text-muted-foreground text-xs">
          {view.ubiquitous.length > 0 ? (
            <>
              <span>Used everywhere (edges hidden):</span>
              {view.ubiquitous.map((item) =>
                item.href ? (
                  <a key={item.label} className={cn(buttonVariants({ variant: "outline", size: "xs" }), "font-mono font-normal")} href={item.href}>
                    {item.label}
                  </a>
                ) : (
                  <Badge key={item.label} variant="outline" className="font-mono">
                    {item.label}
                  </Badge>
                ),
              )}
            </>
          ) : null}
          {view.reduced > 0 ? <span className="ms-auto">{view.reduced} transitive edges folded</span> : null}
        </FrameFooter>
      ) : null}
    </Frame>
  );
}

/** Interactive architecture map over precomputed ELK coordinates (no runtime layout). */
export default function ArchitectureMap({ views, height = 560, compact = false, deltaBase, exploreHref, title, description }: ArchitectureMapProps) {
  const [active, setActive] = useState(views[0]?.id ?? "");
  const view = views.find((candidate) => candidate.id === active) ?? views[0];
  if (!view) return <p className="rounded-xl border p-6 text-muted-foreground text-sm">No graph view in this snapshot.</p>;
  return (
    <ReactFlowProvider key={view.id}>
      <MapCanvas view={view} views={views} onView={setActive} height={height} compact={compact} {...(deltaBase ? { deltaBase } : {})} {...(exploreHref ? { exploreHref } : {})} {...(title ? { title } : {})} {...(description ? { description } : {})} />
    </ReactFlowProvider>
  );
}
