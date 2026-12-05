import {
  Background,
  BackgroundVariant,
  EdgeLabelRenderer,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import {
  AppWindowIcon,
  ArrowLeftRightIcon,
  ArrowUpRightIcon,
  BinaryIcon,
  BookOpenIcon,
  BoxesIcon,
  CloudIcon,
  CpuIcon,
  FileCode2Icon,
  FileJson2Icon,
  FlaskConicalIcon,
  FolderIcon,
  GlobeIcon,
  MaximizeIcon,
  MinusIcon,
  MonitorIcon,
  PackageIcon,
  PlugIcon,
  PlusIcon,
  ServerIcon,
  SmartphoneIcon,
  SquareTerminalIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { DiffBadge, KindBadge, ProtocolDot, SourceLink, protocolColor } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button, buttonVariants } from "../components/ui/button.js";
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from "../components/ui/frame.js";
import { ScrollArea } from "../components/ui/scroll-area.js";
import { Switch } from "../components/ui/switch.js";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../components/ui/tooltip.js";
import { layoutDiagram, visibleSelection, type Band, type DiagramBox, type DiagramBundle, type DiagramLane, type DiagramLayout } from "../lib/diagram.js";
import { PROTOCOL_LABELS, PROTOCOLS, type Protocol } from "../lib/protocol.js";
import type { EdgeDetails, MapEdgeData, MapNode, MapSource, MapViewData } from "../lib/types.js";
import { cn } from "../lib/utils.js";

export interface ArchitectureMapProps {
  /** Views to offer (tabs), each loaded from its `graph-<view>.json` when first shown. */
  sources: MapSource[];
  /** `edge-entities.json`: what each edge carries, loaded the first time an edge is opened (not needed for inline views). */
  edgesUrl?: string;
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

type State = "normal" | "dim" | "active";
type CardData = { box: DiagramBox; node: MapNode; state: State; showDelta: boolean } & Record<string, unknown>;
type LaneData = { lane: DiagramLane } & Record<string, unknown>;
type DiagramNode = Node<CardData, "card"> | Node<CardData, "container"> | Node<LaneData, "lane"> | Node<Record<string, never>, "bounds">;
type BundleData = { bundle: DiagramBundle; state: State; showDelta: boolean; markers: string; onSelect: (id: string) => void; onHover: (id: string | null) => void } & Record<string, unknown>;
type BundleEdge = Edge<BundleData, "bundle">;

const FIT = { padding: 0.06, maxZoom: 1 } as const;

/** One request per data file per page, shared by every map island on it. */
const requests = new Map<string, Promise<unknown>>();
function loadJson<T>(url: string): Promise<T> {
  let request = requests.get(url);
  if (!request) {
    request = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return response.json();
    });
    request.catch(() => requests.delete(url));
    requests.set(url, request);
  }
  return request as Promise<T>;
}

/** Semantic icon from kind, role, runtime, and band (never from names). */
function nodeIcon(node: MapNode, band: Band | undefined): ReactNode {
  if (node.kind === "external") return band === "entry" ? <GlobeIcon /> : <SquareTerminalIcon />;
  if (node.kind === "family") return <BoxesIcon />;
  if (node.kind === "module") return node.role ? <FileCode2Icon /> : <FolderIcon />;
  const runtime = node.runtime ?? "";
  if (runtime === "react-native" || runtime === "ios" || node.role === "mobile") return <SmartphoneIcon />;
  if (runtime === "wasm") return <BinaryIcon />;
  if (runtime === "native") return <CpuIcon />;
  if (runtime.startsWith("electron") || node.role === "desktop") return <MonitorIcon />;
  if (runtime === "edge" || runtime === "worker") return <CloudIcon />;
  if (band === "core" || node.role === "server") return <ServerIcon />;
  if (runtime === "browser" || node.role === "web" || node.role === "client") return <AppWindowIcon />;
  if (node.role === "cli" || node.role === "tooling") return node.role === "cli" ? <SquareTerminalIcon /> : <WrenchIcon />;
  if (node.role === "contracts") return <FileJson2Icon />;
  if (node.role === "adapter") return <PlugIcon />;
  if (node.role === "docs") return <BookOpenIcon />;
  if (node.role === "test") return <FlaskConicalIcon />;
  return <PackageIcon />;
}

function DeltaBadges({ node }: { node: MapNode }) {
  const delta = node.delta;
  if (!delta) return null;
  return (
    <span className="absolute -top-2.5 right-2 flex gap-0.5" title={`${delta.added} added · ${delta.modified} changed · ${delta.removed} removed${delta.breaking ? ` · ${delta.breaking} breaking` : ""}`}>
      {delta.breaking ? <Badge variant="error" size="sm" className="bg-card">!{delta.breaking}</Badge> : null}
      {delta.added ? <Badge variant="success" size="sm" className="bg-card">+{delta.added}</Badge> : null}
      {delta.modified ? <Badge variant="warning" size="sm" className="bg-card">~{delta.modified}</Badge> : null}
      {delta.removed ? <Badge variant="secondary" size="sm" className="bg-card">−{delta.removed}</Badge> : null}
    </span>
  );
}

function CardView({ data }: NodeProps<Node<CardData, "card">>) {
  const { box, node, state, showDelta } = data;
  const flag = showDelta ? node.diff : undefined;
  const changed = showDelta && !!node.delta;
  const link = !!(node.href || node.members);
  const child = !!box.parent;
  return (
    <div
      title={node.label}
      className={cn(
        "relative flex size-full items-center gap-2.5 rounded-xl border bg-card text-card-foreground shadow-xs/5 transition-[opacity,box-shadow,border-color] duration-150 not-dark:bg-clip-padding",
        child ? "gap-2 px-2.5" : "px-3",
        node.kind === "external" && "border-dashed bg-background shadow-none",
        link && "cursor-pointer hover:border-ring/56 hover:shadow-sm/5",
        state === "dim" && "opacity-[0.18]",
        state === "active" && "border-ring/72 shadow-md/5 ring-2 ring-ring/16",
        changed && "ring-2 ring-warning/32",
        flag === "added" && "border-success/64 ring-2 ring-success/24",
        flag === "removed" && "border-dashed opacity-56",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className={cn("flex shrink-0 items-center justify-center rounded-lg border bg-muted/72 text-muted-foreground dark:bg-muted/48", child ? "size-6 [&_svg]:size-3.5" : "size-8 [&_svg]:size-4")}>{nodeIcon(node, box.band)}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("truncate font-semibold leading-tight", child ? "text-xs" : "text-[13px]")}>{box.label}</span>
        {box.meta ? <span className="truncate text-[11px] text-muted-foreground leading-tight">{box.meta}</span> : null}
      </span>
      {flag ? <DiffBadge mark={flag} className="absolute -top-2 -left-2" /> : null}
      {showDelta ? <DeltaBadges node={node} /> : null}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function ContainerView({ data }: NodeProps<Node<CardData, "container">>) {
  const { box, node, state, showDelta } = data;
  const flag = showDelta ? node.diff : undefined;
  const link = !!(node.href || node.members);
  return (
    <div
      title={node.label}
      className={cn(
        "relative flex size-full flex-col rounded-2xl border bg-muted/56 shadow-xs/5 transition-[opacity,border-color] duration-150 dark:bg-muted/32",
        node.kind === "family" && "border-dashed",
        link && "cursor-pointer hover:border-ring/48",
        state === "dim" && "opacity-[0.18]",
        state === "active" && "border-ring/56",
        showDelta && node.delta && "ring-2 ring-warning/24",
        flag === "added" && "border-success/56",
        flag === "removed" && "opacity-56",
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="flex h-9 shrink-0 items-center gap-2 rounded-t-2xl border-b bg-card/72 px-3 dark:bg-card/48">
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5">{nodeIcon(node, box.band)}</span>
        <span className="truncate font-semibold text-xs">{box.label}</span>
        {box.meta ? <span className="ms-auto shrink-0 truncate text-[11px] text-muted-foreground">{box.meta}</span> : null}
      </div>
      {showDelta ? <DeltaBadges node={node} /> : null}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function LaneView({ data }: NodeProps<Node<LaneData, "lane">>) {
  return (
    <div className="pointer-events-none size-full rounded-2xl bg-muted/40 dark:bg-muted/20">
      <div className="px-4 pt-3.5 font-medium text-muted-foreground text-xs">{data.lane.label}</div>
    </div>
  );
}

function strokeWidth(total: number): number {
  return Math.min(3, 1.2 + Math.log10(Math.max(1, total)) * 0.6);
}

function BundleView({ id, data }: EdgeProps<BundleEdge>) {
  if (!data) return null;
  const { bundle, state, showDelta, markers } = data;
  const removed = showDelta && bundle.diff === "removed";
  const added = showDelta && bundle.diff === "added";
  const stroke = removed ? "var(--d-removed)" : protocolColor(bundle.protocol);
  const marker = `url(#${markers}-${removed ? "removed" : bundle.protocol})`;
  const opacity = state === "dim" ? 0.12 : state === "active" ? 1 : bundle.protocol === "import" ? 0.5 : 0.78;
  const showPill = bundle.protocol !== "import" || state === "active" || added;
  return (
    <>
      <g style={{ opacity }} className="transition-opacity duration-150">
        <path
          id={id}
          d={bundle.path}
          fill="none"
          style={{ stroke, strokeWidth: strokeWidth(bundle.total) + (state === "active" ? 0.6 : 0), strokeDasharray: removed ? "5 4" : bundle.kinds.every((kind) => kind === "spawns") ? "3 3" : undefined, strokeLinecap: "round" }}
          {...(bundle.forward > 0 ? { markerEnd: marker } : {})}
          {...(bundle.backward > 0 ? { markerStart: marker } : {})}
        />
      </g>
      <path d={bundle.path} fill="none" stroke="transparent" strokeWidth={16} className="react-flow__edge-interaction" />
      {showPill ? (
        <EdgeLabelRenderer>
          <button
            type="button"
            className={cn(
              "nodrag nopan pointer-events-auto absolute flex h-5 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-full border bg-popover px-2 font-medium text-[11px] text-popover-foreground tabular-nums shadow-xs/5 transition-[opacity,border-color] duration-150 hover:border-ring/56",
              state === "dim" && "opacity-[0.18]",
              state === "active" && "border-ring/56",
              removed && "border-dashed text-muted-foreground",
            )}
            style={{ width: bundle.pill.w, transform: `translate(-50%, -50%) translate(${bundle.pill.x}px, ${bundle.pill.y}px)` }}
            aria-label={`${PROTOCOL_LABELS[bundle.protocol]} edge, ${bundle.total} ${bundle.bidirectional ? "both ways" : ""}`}
            onClick={() => data.onSelect(bundle.id)}
            onMouseEnter={() => data.onHover(bundle.id)}
            onMouseLeave={() => data.onHover(null)}
          >
            {added ? <span className="font-mono text-success">+</span> : null}
            <ProtocolDot protocol={bundle.protocol} />
            <span>{bundle.pill.text}</span>
            {bundle.bidirectional ? <ArrowLeftRightIcon className="size-3 text-muted-foreground" aria-label="both directions" /> : null}
          </button>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

/** Invisible box over the whole drawing, so fitting the view includes arcs and pills. */
function BoundsView() {
  return null;
}

const nodeTypes = { card: CardView, container: ContainerView, lane: LaneView, bounds: BoundsView };
const edgeTypes = { bundle: BundleView };

/** Arrowheads per protocol; `auto-start-reverse` lets one marker serve both ends. */
function Markers({ prefix }: { prefix: string }) {
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute size-0">
      <defs>
        {[...PROTOCOLS, "removed" as const].map((key) => (
          <marker key={key} id={`${prefix}-${key}`} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
            <path d="M 0 0.5 L 9.5 5 L 0 9.5 z" style={{ fill: key === "removed" ? "var(--d-removed)" : protocolColor(key) }} />
          </marker>
        ))}
      </defs>
    </svg>
  );
}

function Readout({ nodes, edges, scope }: { nodes: number; edges: number; scope?: string }) {
  const { zoom } = useViewport();
  return (
    <Badge variant="outline" className="pointer-events-none absolute bottom-3 left-3 z-10 bg-background font-normal text-muted-foreground tabular-nums">
      {nodes} nodes · {edges} edges · {zoom.toFixed(2)}×{scope ? ` · ${scope}/ omitted` : ""}
    </Badge>
  );
}

function ZoomControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const controls = [
    { label: "Zoom out", icon: <MinusIcon />, run: () => void zoomOut({ duration: 200 }) },
    { label: "Zoom in", icon: <PlusIcon />, run: () => void zoomIn({ duration: 200 }) },
    { label: "Fit to view", icon: <MaximizeIcon />, run: () => void fitView({ ...FIT, duration: 250 }) },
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

type Selection = { type: "bundle" | "node"; id: string } | null;

function EdgeEntities({ edge, details, labelOf, open }: { edge: MapEdgeData; details: EdgeDetails; labelOf: (id: string) => string; open: boolean }) {
  const { entities, sources } = details;
  return (
    <section className="flex flex-col gap-2">
      <h4 className="flex min-w-0 flex-wrap items-center gap-x-1.5 font-medium text-xs">
        <span className="truncate">{labelOf(edge.from)}</span>
        <span className="text-muted-foreground">→</span>
        <span className="truncate">{labelOf(edge.to)}</span>
        <span className="text-muted-foreground">· {edge.label ?? (edge.weight > 1 ? `${edge.weight} imports` : edge.kind)}</span>
      </h4>
      {entities.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
          {entities.map((entity) => (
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
      ) : null}
      {edge.entityTotal > entities.length && entities.length > 0 ? <p className="text-muted-foreground text-xs">+{edge.entityTotal - entities.length} more</p> : null}
      {sources.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {sources.slice(0, entities.length > 0 ? 3 : 8).map((source, index) => (
            <li key={`${source.label}-${index}`} className="min-w-0">
              <SourceLink link={source} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const NO_DETAILS: EdgeDetails = { entities: [], sources: [] };

function Inspector({ view, layout, selection, showDelta, details, onClose }: { view: MapViewData; layout: DiagramLayout; selection: Selection; showDelta: boolean; details: Record<string, EdgeDetails> | "loading" | "error"; onClose: () => void }) {
  // Keep the last content while the panel slides out.
  const [shown, setShown] = useState<Selection>(selection);
  useEffect(() => {
    if (selection) setShown(selection);
  }, [selection]);
  const open = selection !== null;
  const labelOf = (id: string) => view.nodes.find((node) => node.id === id)?.label ?? id;
  const bundle = shown?.type === "bundle" ? layout.bundles.find((candidate) => candidate.id === shown.id) : undefined;
  const edges = bundle ? bundle.edges.map((id) => view.edges.find((edge) => edge.id === id)).filter((edge): edge is MapEdgeData => !!edge) : [];
  const detailsOf = (id: string) => (typeof details === "object" ? (details[id] ?? NO_DETAILS) : NO_DETAILS);
  const node = shown?.type === "node" ? view.nodes.find((candidate) => candidate.id === shown.id) : undefined;
  const close = (
    <Button variant="ghost" size="icon-sm" className="-me-1.5 -mt-0.5" aria-label="Close" onClick={onClose} tabIndex={open ? 0 : -1}>
      <XIcon />
    </Button>
  );
  return (
    <aside
      data-open={open}
      aria-hidden={!open}
      aria-label={bundle ? "Edge details" : "Package family"}
      className="absolute inset-y-2 right-2 z-20 flex w-[min(24rem,calc(100%-1rem))] flex-col rounded-xl border bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-lg/5 transition-[translate,opacity] duration-200 ease-out data-[open=false]:pointer-events-none data-[open=false]:translate-x-6 data-[open=false]:opacity-0 max-sm:inset-x-2 max-sm:top-auto max-sm:h-[65%] max-sm:w-auto"
    >
      {bundle ? (
        <>
          <header className="flex items-start gap-3 border-b px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <KindBadge protocol={bundle.protocol} label={PROTOCOL_LABELS[bundle.protocol]} />
                {bundle.bidirectional ? (
                  <Badge variant="outline" className="gap-1">
                    <ArrowLeftRightIcon />
                    both ways
                  </Badge>
                ) : null}
                {bundle.diff && showDelta ? <DiffBadge mark={bundle.diff} label /> : null}
                <span className="text-muted-foreground text-xs tabular-nums">
                  {bundle.total.toLocaleString("en-US")} {bundle.protocol === "import" ? "imports" : "carried"}
                  {edges.length > 1 ? ` · ${edges.length} edges` : ""}
                </span>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 font-medium text-sm">
                <span className="truncate">{labelOf(bundle.from)}</span>
                <span className="text-muted-foreground">{bundle.bidirectional ? "⇄" : bundle.forward > 0 ? "→" : "←"}</span>
                <span className="truncate">{labelOf(bundle.to)}</span>
              </div>
            </div>
            {close}
          </header>
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-5 px-4 py-3.5">
              {details === "loading" ? <p className="text-muted-foreground text-sm">Loading what this edge carries…</p> : null}
              {details === "error" ? <p className="text-muted-foreground text-sm">Could not load the edge details.</p> : null}
              {typeof details === "object"
                ? edges.map((edge) => <EdgeEntities key={edge.id} edge={edge} details={detailsOf(edge.id)} labelOf={labelOf} open={open} />)
                : null}
              {typeof details === "object" && edges.every((edge) => detailsOf(edge.id).entities.length === 0 && detailsOf(edge.id).sources.length === 0) ? <p className="text-muted-foreground text-sm">No entities or source locations were recorded for this edge.</p> : null}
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
            {close}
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

/** Nodes and bundles to keep lit around a focused node or bundle; `null` when nothing is focused. */
function spotlight(layout: DiagramLayout, focusNode: string | null, focusBundle: string | null): { nodes: Set<string>; bundles: Set<string> } | null {
  const boxes = new Map(layout.boxes.map((box) => [box.id, box]));
  const nodes = new Set<string>();
  const bundles = new Set<string>();
  const lightBundle = (bundle: DiagramBundle) => {
    bundles.add(bundle.id);
    for (const id of [bundle.from, bundle.to, ...bundle.members]) nodes.add(id);
  };
  if (focusBundle) {
    const bundle = layout.bundles.find((candidate) => candidate.id === focusBundle);
    if (bundle) lightBundle(bundle);
  } else if (focusNode && boxes.has(focusNode)) {
    const box = boxes.get(focusNode) as DiagramBox;
    nodes.add(focusNode);
    for (const bundle of layout.bundles) {
      const touches = bundle.members.includes(focusNode) || (box.container && (bundle.from === focusNode || bundle.to === focusNode));
      if (touches) lightBundle(bundle);
    }
    if (box.container) for (const child of layout.boxes) if (child.parent === focusNode) nodes.add(child.id);
  } else {
    return null;
  }
  // Parents of lit children stay lit (their frame), and lit containers light their own frame only.
  for (const id of [...nodes]) {
    const parent = boxes.get(id)?.parent;
    if (parent) nodes.add(parent);
  }
  return { nodes, bundles };
}

function MapCanvas({ view, views, edgesUrl, onView, height, compact, deltaBase, exploreHref, title, description }: { view: MapViewData; views: MapSource[]; edgesUrl: string | undefined; onView: (id: string) => void; height: number; compact: boolean; deltaBase?: string; exploreHref?: string; title?: string; description?: string }) {
  const present = useMemo(() => PROTOCOLS.filter((protocol) => view.edges.some((edge) => edge.protocol === protocol && edge.diff !== "removed")), [view]);
  // Process spawns usually outnumber every other edge; start with them folded when the view has protocol edges of other kinds.
  const [shownProtocols, setShownProtocols] = useState<Protocol[]>(() => present.filter((protocol) => !(protocol === "spawn" && present.some((other) => other !== "spawn" && other !== "import"))));
  const [selection, setSelection] = useState<Selection>(null);
  const [hoverNode, setHoverNode] = useState<string | null>(null);
  const [hoverBundle, setHoverBundle] = useState<string | null>(null);
  const hasDelta = view.nodes.some((node) => node.diff || node.delta) || view.edges.some((edge) => edge.diff);
  const [showDelta, setShowDelta] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [aspect, setAspect] = useState(2.2);
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    const update = () => {
      const next = Math.round((element.clientWidth / Math.max(1, element.clientHeight)) * 10) / 10;
      if (Number.isFinite(next) && next > 0) setAspect(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => {
    const hidden = new Set(present.filter((protocol) => !shownProtocols.includes(protocol)));
    return layoutDiagram(view, { ...visibleSelection(view, hidden, showDelta), aspect });
  }, [view, present, shownProtocols, showDelta, aspect]);

  const { fitView } = useReactFlow();
  const layoutKey = `${layout.width}x${layout.height}:${layout.boxes.length}`;
  const firstFit = useRef(true);
  useEffect(() => {
    if (firstFit.current) {
      firstFit.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => void fitView({ ...FIT, duration: 250 }));
    return () => cancelAnimationFrame(frame);
  }, [layoutKey, fitView]);

  const focusNode = selection?.type === "node" ? selection.id : hoverNode;
  const focusBundle = selection?.type === "bundle" ? selection.id : hoverBundle;
  const lit = useMemo(() => spotlight(layout, focusNode, focusBundle), [layout, focusNode, focusBundle]);
  const markers = `everdoc-arrow-${useId().replace(/:/g, "")}`;
  const select = useCallback((id: string) => setSelection({ type: "bundle", id }), []);

  const nodes: DiagramNode[] = useMemo(() => {
    const byId = new Map(view.nodes.map((node) => [node.id, node]));
    const out: DiagramNode[] = [
      { id: "diagram:bounds", type: "bounds" as const, position: { x: 0, y: 0 }, width: layout.width, height: layout.height, data: {}, draggable: false, connectable: false, selectable: false, focusable: false, zIndex: 0, style: { width: layout.width, height: layout.height, pointerEvents: "none" as const } },
    ];
    out.push(...layout.lanes.map((lane) => ({
      id: `lane:${lane.band}`,
      type: "lane" as const,
      position: { x: lane.x, y: lane.y },
      width: lane.w,
      height: lane.h,
      data: { lane },
      draggable: false,
      connectable: false,
      selectable: false,
      focusable: false,
      zIndex: 0,
      style: { width: lane.w, height: lane.h, pointerEvents: "none" as const },
    })));
    for (const box of layout.boxes) {
      const node = byId.get(box.id);
      if (!node) continue;
      const state: State = lit ? (lit.nodes.has(box.id) ? "active" : "dim") : "normal";
      out.push({
        id: box.id,
        type: box.container ? ("container" as const) : ("card" as const),
        position: { x: box.x, y: box.y },
        width: box.w,
        height: box.h,
        data: { box, node, state: box.container && state === "active" && focusNode !== box.id ? "normal" : state, showDelta },
        draggable: false,
        connectable: false,
        selectable: false,
        zIndex: box.container ? 1 : 4,
        style: { width: box.w, height: box.h },
      });
    }
    return out;
  }, [view, layout, lit, showDelta, focusNode]);

  const edges: BundleEdge[] = useMemo(
    () =>
      layout.bundles.map((bundle) => ({
        id: bundle.id,
        source: bundle.from,
        target: bundle.to,
        type: "bundle" as const,
        data: { bundle, state: lit ? (lit.bundles.has(bundle.id) ? "active" : "dim") : "normal", showDelta, markers, onSelect: select, onHover: setHoverBundle },
        zIndex: 2,
        selectable: false,
        focusable: true,
      })),
    [layout, lit, showDelta, markers, select],
  );

  const close = useCallback(() => setSelection(null), []);
  const cards = layout.boxes.filter((box) => !box.container).length;
  // What edges carry is fetched the first time one is opened, never with the map.
  // An inline view (a workspace's modules) carries its edge entities itself.
  const inline = useMemo(() => {
    const edges = view.edges as Array<MapEdgeData & Partial<EdgeDetails>>;
    return edges.some((edge) => edge.entities) ? Object.fromEntries(edges.map((edge) => [edge.id, { entities: edge.entities ?? [], sources: edge.sources ?? [] }])) : undefined;
  }, [view]);
  const [fetched, setDetails] = useState<Record<string, EdgeDetails> | "loading" | "error">(edgesUrl ? "loading" : "error");
  const details = inline ?? fetched;
  const wantDetails = selection?.type === "bundle";
  useEffect(() => {
    if (!wantDetails || inline || !edgesUrl || fetched !== "loading") return;
    let live = true;
    loadJson<Record<string, EdgeDetails>>(edgesUrl).then(
      (data) => live && setDetails(data),
      () => live && setDetails("error"),
    );
    return () => {
      live = false;
    };
  }, [wantDetails, inline, fetched, edgesUrl]);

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
      <FramePanel ref={panel} className="everdoc-diagram relative overflow-hidden p-0" style={{ height }}>
        <Markers prefix={markers} />
        <ReactFlow<DiagramNode, BundleEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={FIT}
          minZoom={0.15}
          maxZoom={2.5}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          zoomOnScroll={!compact}
          preventScrolling={!compact}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => {
            if (node.type === "lane" || node.type === "bounds") return;
            const data = node.data as CardData;
            if (data.node.members) setSelection({ type: "node", id: node.id });
            else if (data.node.href) window.location.assign(data.node.href);
          }}
          onNodeMouseEnter={(_, node) => node.type !== "lane" && node.type !== "bounds" && setHoverNode(node.id)}
          onNodeMouseLeave={() => setHoverNode(null)}
          onEdgeClick={(_, edge) => setSelection({ type: "bundle", id: edge.id })}
          onEdgeMouseEnter={(_, edge) => setHoverBundle(edge.id)}
          onEdgeMouseLeave={() => setHoverBundle(null)}
          onPaneClick={() => setSelection(null)}
        >
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.1} color="var(--grid-dot)" />
          {!compact ? (
            <MiniMap
              position="bottom-right"
              pannable
              zoomable
              nodeBorderRadius={6}
              nodeStrokeWidth={1}
              nodeColor={(node) => (node.type === "lane" || node.type === "bounds" ? "transparent" : node.type === "container" ? "var(--muted)" : "var(--muted-foreground)")}
              nodeStrokeColor={(node) => (node.type === "lane" || node.type === "bounds" ? "transparent" : "var(--border)")}
              maskColor="transparent"
              style={{ width: 160, height: 104 }}
            />
          ) : null}
          <Readout nodes={cards} edges={layout.bundles.length} {...(layout.scope ? { scope: layout.scope } : {})} />
        </ReactFlow>
        <Inspector view={view} layout={layout} selection={selection} showDelta={showDelta} details={details} onClose={close} />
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

/** Placeholder with the map frame's footprint while a view's data loads. */
function MapPlaceholder({ height, label }: { height: number; label: string }) {
  return (
    <div className="relative flex flex-col rounded-2xl bg-muted/72 p-1" aria-busy="true">
      <div className="h-[3.25rem]" />
      <div className="flex items-center justify-center rounded-xl border bg-background bg-clip-padding text-muted-foreground text-sm shadow-xs/5" style={{ height }}>
        <span className="animate-pulse">{label}</span>
      </div>
    </div>
  );
}

/**
 * Interactive architecture diagram laid out by the semantic diagram engine (`lib/diagram.ts`). The
 * page ships only where each view lives: a view's nodes and edges load when it is first shown, and
 * the entities an edge carries load when an edge is first opened.
 */
export default function ArchitectureMap({ sources, edgesUrl, height = 560, compact = false, deltaBase, exploreHref, title, description }: ArchitectureMapProps) {
  const [active, setActive] = useState(sources[0]?.id ?? "");
  const source = sources.find((candidate) => candidate.id === active) ?? sources[0];
  const [views, setViews] = useState<Record<string, MapViewData>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!source || source.data || views[source.id]) return;
    let live = true;
    setError(null);
    loadJson<MapViewData>(source.url).then(
      (view) => live && setViews((current) => ({ ...current, [source.id]: view })),
      (cause: Error) => live && setError(`Could not load the map (${cause.message}).`),
    );
    return () => {
      live = false;
    };
  }, [source, views]);
  if (!source) return <p className="rounded-xl border p-6 text-muted-foreground text-sm">No graph view in this snapshot.</p>;
  const view = views[source.id] ?? source.data;
  if (!view) return <MapPlaceholder height={height} label={error ?? `Loading ${title ? title.toLowerCase() : "map"} · ${source.nodes} nodes · ${source.edges} edges`} />;
  return (
    <ReactFlowProvider key={view.id}>
      <MapCanvas view={view} views={sources} edgesUrl={edgesUrl} onView={setActive} height={height} compact={compact} {...(deltaBase ? { deltaBase } : {})} {...(exploreHref ? { exploreHref } : {})} {...(title ? { title } : {})} {...(description ? { description } : {})} />
    </ReactFlowProvider>
  );
}
