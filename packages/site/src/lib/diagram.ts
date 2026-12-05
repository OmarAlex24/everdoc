/**
 * Semantic architecture diagram engine: a deterministic, dependency-free layout for map views.
 *
 * - Protocol views (any non-import edge) are drawn as left-to-right swimlanes: entrypoints,
 *   clients and apps, core runtimes (hubs), and shared code and external services. Bands come
 *   from each node's kind, role, and how many distinct nodes call it, never from names.
 * - Dependency views (imports only) use longest-path layers, left to right.
 * - Columns are ordered by barycenter sweeps (fewest crossings wins), centered, and spread to
 *   the canvas aspect ratio. Long edges pass through gaps reserved in the columns they cross.
 * - Edges are bundled per node pair and protocol: both directions merge into one
 *   bidirectional edge, and edges into a collapsed container attach to the container. Ports
 *   are spread along each side, ordered by the far end, so bundles leave and enter without
 *   crossing. Protocol pills sit on their own curve, clear of every card and every other pill.
 *
 * Pure function of the view: the same view and options always give the same drawing.
 */
import { PROTOCOL_LABELS, type Protocol } from "./protocol.js";
import type { MapEdgeData as MapEdge, MapNode, MapViewData as MapView } from "./types.js";

export type Band = "entry" | "client" | "core" | "shared";
export const BAND_LABELS: Record<Band, string> = { entry: "Entrypoints", client: "Clients & apps", core: "Core runtimes", shared: "Shared & services" };
const BAND_ORDER: readonly Band[] = ["entry", "client", "core", "shared"];
const SHARED_ROLES = new Set(["library", "contracts", "shared", "adapter"]);
const SERVES_NOUN: Record<Protocol, string> = { rpc: "RPCs", http: "routes", ipc: "IPC channels", mcp: "MCP tools", cli: "commands", event: "events", spawn: "processes", route: "routes", import: "imports" };

/** Geometry in flow coordinates (px at 1× zoom). */
export const GEOMETRY = {
  cardMinW: 184,
  cardMaxW: 264,
  cardH: 56,
  childMinW: 156,
  childMaxW: 240,
  childH: 44,
  header: 36,
  pad: 14,
  childGap: 10,
  internalGap: 44,
  rowGap: 22,
  maxRowGap: 64,
  /** Between columns: room for protocol pills in swimlanes; dependency views hide import pills. */
  colGap: 184,
  layerGap: 116,
  maxColGap: 320,
  /** Between a long edge's reserved gap and its neighbors. */
  dummyGap: 6,
  subColGap: 28,
  portPitch: 12,
  dummyH: 6,
  pillH: 20,
  wrapGap: 40,
  laneHeader: 44,
} as const;

export interface DiagramBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Display label: the view's dominant npm scope and the parent's name are dropped. */
  label: string;
  /** Muted line under the label, e.g. `app · browser`, `node · 282 RPCs`, `10 packages`. */
  meta: string;
  column: number;
  band?: Band;
  container: boolean;
  /** Containing box (children are drawn inside their container). */
  parent?: string;
}

export interface DiagramPill {
  x: number;
  y: number;
  w: number;
  text: string;
}

export interface DiagramBundle {
  id: string;
  /** Path start and end: top-level boxes, or two children of one container (`internal`). */
  from: string;
  to: string;
  protocol: Protocol;
  /** Underlying map edge IDs, both directions. */
  edges: string[];
  /** Totals (entities, or imports) carried towards `to` and towards `from`. */
  forward: number;
  backward: number;
  bidirectional: boolean;
  total: number;
  /** SVG path from `from` to `to`. */
  path: string;
  pill: DiagramPill;
  kinds: string[];
  diff?: "added" | "removed";
  internal: boolean;
  /** Every node the underlying edges touch, children included (for spotlighting). */
  members: string[];
}

export interface DiagramLane {
  band: Band;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DiagramLayout {
  mode: "tiers" | "layers";
  boxes: DiagramBox[];
  bundles: DiagramBundle[];
  lanes: DiagramLane[];
  width: number;
  height: number;
  /** npm scope dropped from labels (e.g. `@acme`), when one dominates the view. */
  scope?: string;
}

export interface DiagramOptions {
  /** Node IDs to draw (default: all). */
  nodes?: ReadonlySet<string>;
  /** Edge IDs to draw (default: all). */
  edges?: ReadonlySet<string>;
  /** Width / height of the canvas the drawing should fill (default 2). */
  aspect?: number;
}

/**
 * Nodes and edges left after protocol filters: edges of hidden protocols are dropped, then nodes
 * whose every edge is hidden (nodes without edges stay), and containers left without members.
 * Removed (ghost) nodes and edges only show with the delta on.
 */
export function visibleSelection(view: MapView, hidden: ReadonlySet<Protocol>, showDelta: boolean): { nodes: Set<string>; edges: Set<string> } {
  const edges = view.edges.filter((edge) => !hidden.has(edge.protocol) && (showDelta || edge.diff !== "removed"));
  const linked = new Set<string>();
  for (const edge of view.edges) linked.add(edge.from).add(edge.to);
  const shown = new Set<string>();
  for (const edge of edges) shown.add(edge.from).add(edge.to);
  const leaves = view.nodes.filter((node) => !node.container && (showDelta || node.diff !== "removed") && (shown.has(node.id) || !linked.has(node.id)));
  const parents = new Set(leaves.map((node) => node.parent).filter((id): id is string => !!id));
  const nodes = new Set(leaves.map((node) => node.id));
  for (const node of view.nodes) if (node.container && (showDelta || node.diff !== "removed") && (parents.has(node.id) || shown.has(node.id))) nodes.add(node.id);
  return { nodes, edges: new Set(edges.map((edge) => edge.id)) };
}

/** npm scope shared by at least a third of the view's labels (at least two). */
export function dominantScope(nodes: readonly Pick<MapNode, "label">[]): string | undefined {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const scope = /^(@[^/\s]+)\//.exec(node.label)?.[1];
    if (scope) counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  return best && best[1] >= Math.max(2, nodes.length / 3) ? best[0] : undefined;
}

export function displayLabel(node: Pick<MapNode, "label">, parent: Pick<MapNode, "label"> | undefined, scope: string | undefined): string {
  if (parent && node.label.startsWith(`${parent.label} (`) && node.label.endsWith(")")) return node.label.slice(parent.label.length + 2, -1);
  if (scope && node.label.startsWith(`${scope}/`)) return node.label.slice(scope.length + 1);
  return node.label;
}

/** Text of an edge bundle's pill, e.g. `RPC · 278`. */
export function pillText(protocol: Protocol, total: number): string {
  return `${PROTOCOL_LABELS[protocol]} · ${total.toLocaleString("en-US")}`;
}

/** Estimated rendered pill width (dot, text, padding, and the ⇄ glyph when bidirectional). */
export function pillWidth(text: string, bidirectional: boolean): number {
  return Math.round(text.length * 6.3 + 30 + (bidirectional ? 14 : 0));
}

const labelWidth = (text: string) => text.length * 7.4;
const metaWidth = (text: string) => text.length * 6.2;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Unit {
  node: MapNode;
  children: MapNode[];
  band?: Band;
  column: number;
  x: number;
  y: number;
  w: number;
  h: number;
  grid?: { cols: number; childW: number; gap: number };
}

interface Slot {
  id: string;
  unit?: Unit;
  column: number;
  h: number;
  y: number;
}

interface Bundle {
  key: string;
  a: string;
  b: string;
  protocol: Protocol;
  edges: MapEdge[];
  internal: boolean;
  removed: boolean;
  total: number;
  /** Lower and higher column ends (external bundles). */
  lo: string;
  hi: string;
  dummies: Slot[];
  arcSide?: "left" | "right";
}

interface Link {
  a: Slot;
  b: Slot;
  w: number;
}

type Point = [number, number];
type Segment = { kind: "curve" | "line"; p0: Point; c1: Point; c2: Point; p3: Point };

/** Computes the diagram for a map view. */
export function layoutDiagram(view: MapView, options: DiagramOptions = {}): DiagramLayout {
  const G = GEOMETRY;
  const aspect = options.aspect && Number.isFinite(options.aspect) ? clamp(options.aspect, 0.6, 4) : 2;
  const byId = new Map(view.nodes.map((node) => [node.id, node]));
  const placedIds = new Set(view.nodes.filter((node) => !options.nodes || options.nodes.has(node.id)).map((node) => node.id));
  const allIds = new Set(view.nodes.map((node) => node.id));
  const resolver = (present: ReadonlySet<string>) => (id: string) => {
    let current = id;
    for (let depth = 0; depth < 8; depth++) {
      const parent = byId.get(current)?.parent;
      if (!parent || !present.has(parent)) return current;
      current = parent;
    }
    return current;
  };
  const unitOf = resolver(placedIds);
  const fullUnitOf = resolver(allIds);

  const units = new Map<string, Unit>();
  for (const node of [...view.nodes].sort((a, b) => byString(a.id, b.id))) {
    if (!placedIds.has(node.id) || unitOf(node.id) !== node.id) continue;
    units.set(node.id, { node, children: [], column: 0, x: 0, y: 0, w: 0, h: 0 });
  }
  for (const node of view.nodes) {
    if (!placedIds.has(node.id)) continue;
    const unit = unitOf(node.id);
    if (unit !== node.id) units.get(unit)?.children.push(node);
  }
  // Children follow their internal flow (sources on top, e.g. preload above main), then name.
  const internalEdges: Array<[string, string]> = view.edges
    .filter((edge) => placedIds.has(edge.from) && placedIds.has(edge.to) && edge.from !== edge.to && unitOf(edge.from) === unitOf(edge.to) && unitOf(edge.from) !== edge.from && unitOf(edge.to) !== edge.to)
    .map((edge) => [edge.from, edge.to]);
  const childLayer = longestPathLayers([...units.values()].flatMap((unit) => unit.children), internalEdges);
  for (const unit of units.values()) unit.children.sort((a, b) => (childLayer.get(a.id) ?? 0) - (childLayer.get(b.id) ?? 0) || byString(a.label, b.label) || byString(a.id, b.id));
  const scope = dominantScope([...placedIds].map((id) => byId.get(id) as MapNode));

  // ---------------------------------------------------------------------------------------
  // Bundles: one per unit pair and protocol (ghost edges separate), both directions merged.
  // ---------------------------------------------------------------------------------------
  const bundles = new Map<string, Bundle>();
  for (const edge of view.edges) {
    if (options.edges && !options.edges.has(edge.id)) continue;
    if (!placedIds.has(edge.from) || !placedIds.has(edge.to) || edge.from === edge.to) continue;
    const ua = unitOf(edge.from);
    const ub = unitOf(edge.to);
    let pair: [string, string];
    let internal = false;
    if (ua === ub) {
      // Nesting already says "contains"; a collapsed family keeps its internal wiring folded.
      if (edge.from === ua || edge.to === ua || units.get(ua)?.node.kind === "family") continue;
      internal = true;
      pair = [edge.from, edge.to].sort(byString) as [string, string];
    } else {
      pair = [ua, ub].sort(byString) as [string, string];
    }
    const removed = edge.diff === "removed";
    const key = `${internal ? "in" : "ex"}|${pair[0]}|${pair[1]}|${edge.protocol}${removed ? "|removed" : ""}`;
    let bundle = bundles.get(key);
    if (!bundle) bundles.set(key, (bundle = { key, a: pair[0], b: pair[1], protocol: edge.protocol, edges: [], internal, removed, total: 0, lo: pair[0], hi: pair[1], dummies: [] }));
    bundle.edges.push(edge);
    bundle.total += edge.weight;
  }
  const external = [...bundles.values()].filter((bundle) => !bundle.internal).sort((a, b) => byString(a.key, b.key));

  // ---------------------------------------------------------------------------------------
  // Columns: semantic bands (protocol views) or longest-path layers (dependency views),
  // classified over the whole view so toggling filters never reshuffles columns.
  // ---------------------------------------------------------------------------------------
  const fullEdges: Array<[string, string, MapEdge]> = [];
  for (const edge of view.edges) {
    if (edge.diff === "removed") continue;
    const a = fullUnitOf(edge.from);
    const b = fullUnitOf(edge.to);
    if (a !== b) fullEdges.push([a, b, edge]);
  }
  const mode: DiagramLayout["mode"] = view.edges.some((edge) => edge.protocol !== "import") ? "tiers" : "layers";
  let columnOf: Map<string, number>;
  let columnBands: Band[] = [];
  if (mode === "tiers") {
    const bands = classifyBands(view.nodes.filter((node) => fullUnitOf(node.id) === node.id), fullEdges);
    for (const [id, unit] of units) unit.band = bands.get(id) ?? "client";
    columnBands = BAND_ORDER.filter((band) => [...units.values()].some((unit) => unit.band === band));
    columnOf = new Map([...units].map(([id, unit]) => [id, columnBands.indexOf(unit.band as Band)]));
  } else {
    const layers = longestPathLayers(
      view.nodes.filter((node) => fullUnitOf(node.id) === node.id),
      fullEdges.map(([a, b]) => [a, b]),
    );
    const used = [...new Set([...units.keys()].map((id) => layers.get(id) ?? 0))].sort((a, b) => a - b);
    columnOf = new Map([...units.keys()].map((id) => [id, used.indexOf(layers.get(id) ?? 0)]));
  }
  for (const [id, unit] of units) unit.column = columnOf.get(id) ?? 0;
  const columnCount = Math.max(1, ...[...units.values()].map((unit) => unit.column + 1));
  const unitAt = (id: string) => units.get(id) as Unit;

  // Orientation and long-edge dummies.
  for (const bundle of external) {
    const ca = unitAt(bundle.a).column;
    const cb = unitAt(bundle.b).column;
    if (cb < ca) [bundle.lo, bundle.hi] = [bundle.b, bundle.a];
  }
  const span = (bundle: Bundle) => unitAt(bundle.hi).column - unitAt(bundle.lo).column;
  const dummyTotal = external.reduce((sum, bundle) => sum + Math.max(0, span(bundle) - 1), 0);
  const useDummies = dummyTotal <= Math.max(48, units.size * 3);
  const columns: Slot[][] = Array.from({ length: columnCount }, () => []);
  const slotOf = new Map<string, Slot>();
  const degree = new Map<string, number>();
  for (const bundle of external) for (const id of [bundle.a, bundle.b]) degree.set(id, (degree.get(id) ?? 0) + Math.log10(1 + bundle.total) + 1);
  for (const unit of [...units.values()].sort((a, b) => (degree.get(b.node.id) ?? 0) - (degree.get(a.node.id) ?? 0) || byString(a.node.label, b.node.label))) {
    const slot: Slot = { id: unit.node.id, unit, column: unit.column, h: 0, y: 0 };
    columns[unit.column]?.push(slot);
    slotOf.set(unit.node.id, slot);
  }
  const links: Link[] = [];
  for (const bundle of external) {
    const weight = 1 + Math.log10(1 + bundle.total);
    const lo = slotOf.get(bundle.lo) as Slot;
    const hi = slotOf.get(bundle.hi) as Slot;
    if (lo.column === hi.column) continue;
    let previous = lo;
    if (useDummies) {
      for (let column = lo.column + 1; column < hi.column; column++) {
        const dummy: Slot = { id: `${bundle.key}#${column}`, column, h: G.dummyH, y: 0 };
        columns[column]?.push(dummy);
        bundle.dummies.push(dummy);
        links.push({ a: previous, b: dummy, w: weight });
        previous = dummy;
      }
    }
    links.push({ a: previous, b: hi, w: weight });
  }
  orderColumns(columns, links);

  // ---------------------------------------------------------------------------------------
  // Sizes: same-column arcs pick the quieter side; cards grow with their port count.
  // ---------------------------------------------------------------------------------------
  const gapLoad = Array.from({ length: Math.max(0, columnCount - 1) }, () => 0);
  for (const bundle of external) for (let gap = unitAt(bundle.lo).column; gap < unitAt(bundle.hi).column; gap++) gapLoad[gap] = (gapLoad[gap] ?? 0) + 1;
  const sideCount = new Map<string, { left: number; right: number }>();
  const bump = (id: string, side: "left" | "right") => {
    const entry = sideCount.get(id) ?? { left: 0, right: 0 };
    entry[side]++;
    sideCount.set(id, entry);
  };
  for (const bundle of external) {
    if (span(bundle) === 0) {
      const column = unitAt(bundle.lo).column;
      bundle.arcSide = column === 0 && columnCount > 1 ? "left" : column === columnCount - 1 ? "right" : (gapLoad[column - 1] ?? 0) <= (gapLoad[column] ?? 0) ? "left" : "right";
      bump(bundle.a, bundle.arcSide);
      bump(bundle.b, bundle.arcSide);
    } else {
      bump(bundle.lo, "right");
      bump(bundle.hi, "left");
    }
  }
  const internalPairs = new Set([...bundles.values()].filter((bundle) => bundle.internal).flatMap((bundle) => [bundle.a, bundle.b]));
  const columnCardW: number[] = Array.from({ length: columnCount }, () => G.cardMinW);
  const metaOf = new Map<string, string>();
  const spawnOnly = new Map<string, boolean>();
  for (const [, b, edge] of fullEdges) spawnOnly.set(b, (spawnOnly.get(b) ?? true) && edge.protocol === "spawn");
  for (const unit of units.values()) {
    const meta = nodeMeta(unit.node, unit.band, spawnOnly.get(unit.node.id) ?? false);
    metaOf.set(unit.node.id, meta);
    if (unit.children.length > 0) continue;
    const label = displayLabel(unit.node, undefined, scope);
    const width = clamp(Math.max(labelWidth(label), metaWidth(meta)) + 64, G.cardMinW, G.cardMaxW);
    columnCardW[unit.column] = Math.max(columnCardW[unit.column] ?? 0, width);
  }
  for (const unit of units.values()) {
    const ports = sideCount.get(unit.node.id) ?? { left: 0, right: 0 };
    const portSpan = Math.max(ports.left, ports.right) * G.portPitch + 20;
    if (unit.children.length === 0) {
      unit.w = columnCardW[unit.column] ?? G.cardMinW;
      unit.h = clamp(portSpan, G.cardH, 200);
      continue;
    }
    const family = unit.node.kind === "family";
    const cols = family && unit.children.length > 6 ? 2 : 1;
    const rows = Math.ceil(unit.children.length / cols);
    const childW = clamp(Math.max(...unit.children.map((child) => Math.max(labelWidth(displayLabel(child, unit.node, scope)), metaWidth(nodeMeta(child, undefined, false, displayLabel(child, unit.node, scope)))) + 56)), G.childMinW, G.childMaxW);
    const gap = unit.children.some((child) => internalPairs.has(child.id)) ? G.internalGap : G.childGap;
    const header = Math.max(labelWidth(displayLabel(unit.node, undefined, scope)) * 0.9 + metaWidth(metaOf.get(unit.node.id) ?? "") + 64, 0);
    unit.grid = { cols, childW, gap };
    unit.w = Math.max(cols * childW + (cols - 1) * G.childGap + G.pad * 2, Math.min(header, G.cardMaxW + 80));
    unit.h = Math.max(G.header + rows * G.childH + (rows - 1) * gap + G.pad, portSpan + G.header);
  }
  for (const column of columns) for (const slot of column) if (slot.unit) slot.h = slot.unit.h;

  // ---------------------------------------------------------------------------------------
  // Placement: wrap disproportionately tall columns into staggered sub-columns, spread to
  // the canvas aspect, then center columns and pull each slot towards its neighbors.
  // ---------------------------------------------------------------------------------------
  const wraps = columns.map(() => 1);
  const columnWidth = (index: number) => {
    const slots = columns[index] ?? [];
    const width = Math.max(G.cardMinW, ...slots.map((slot) => slot.unit?.w ?? 0));
    const k = wraps[index] ?? 1;
    return k * width + (k - 1) * G.subColGap;
  };
  const columnHeight = (index: number, rowGap: number) => {
    const slots = columns[index] ?? [];
    if (slots.length === 0) return 0;
    const k = wraps[index] ?? 1;
    if (k > 1) {
      const tallest = Math.max(...slots.map((slot) => slot.h));
      return (slots.length - 1) * ((tallest + G.wrapGap) / k) + tallest;
    }
    return slots.reduce((sum, slot) => sum + slot.h, 0) + gapsOf(slots, rowGap).reduce((sum, gap) => sum + gap, 0);
  };
  let rowGap: number = G.rowGap;
  const baseGap = mode === "tiers" ? G.colGap : G.layerGap;
  for (let round = 0; round < 8; round++) {
    const heights = columns.map((_, index) => columnHeight(index, rowGap));
    const order = heights.map((height, index) => [height, index] as const).sort((a, b) => b[0] - a[0]);
    const [tallestHeight, tallest] = order[0] ?? [0, 0];
    const next = order[1]?.[0] ?? 0;
    const width = columns.reduce((sum, _, index) => sum + columnWidth(index), 0) + (columnCount - 1) * baseGap;
    const slots = columns[tallest] ?? [];
    const wrappable = slots.length >= 8 && slots.every((slot) => slot.unit) && (wraps[tallest] ?? 1) < 4;
    if (wrappable && (tallestHeight > 1.6 * Math.max(next, 360) || width / tallestHeight < aspect / 2.2)) wraps[tallest] = (wraps[tallest] ?? 1) + 1;
    else break;
  }
  let width0 = columns.reduce((sum, _, index) => sum + columnWidth(index), 0) + (columnCount - 1) * baseGap;
  let height = Math.max(1, ...columns.map((_, index) => columnHeight(index, rowGap)));
  if (width0 / height > aspect * 1.15) {
    // Too wide for the canvas: breathe vertically (bounded) before anything else.
    const tallest = columns.reduce((best, column, index) => (columnHeight(index, rowGap) >= columnHeight(best, rowGap) ? index : best), 0);
    const gaps = Math.max(1, (columns[tallest]?.length ?? 1) - 1);
    rowGap = clamp(rowGap + (width0 / aspect - height) / gaps, G.rowGap, G.maxRowGap);
    height = Math.max(1, ...columns.map((_, index) => columnHeight(index, rowGap)));
  }
  let colGap: number = baseGap;
  if (columnCount > 1 && width0 / height < aspect) colGap = clamp(baseGap + (aspect * height - width0) / (columnCount - 1), baseGap, G.maxColGap);
  width0 = columns.reduce((sum, _, index) => sum + columnWidth(index), 0) + (columnCount - 1) * colGap;

  const columnX: number[] = [];
  let cursor = 0;
  for (let index = 0; index < columnCount; index++) {
    columnX.push(cursor);
    cursor += columnWidth(index) + colGap;
  }
  const columnRight = (index: number) => (columnX[index] ?? 0) + columnWidth(index);

  // Initial centered stacking.
  for (let index = 0; index < columnCount; index++) {
    const slots = columns[index] ?? [];
    const k = wraps[index] ?? 1;
    const total = columnHeight(index, rowGap);
    let y = (height - total) / 2;
    const cellW = (columnWidth(index) - (k - 1) * G.subColGap) / k;
    if (k > 1) {
      const tallest = Math.max(...slots.map((slot) => slot.h));
      const step = (tallest + G.wrapGap) / k;
      slots.forEach((slot, i) => {
        slot.y = y + i * step + (tallest - slot.h) / 2;
        const unit = slot.unit as Unit;
        unit.x = (columnX[index] ?? 0) + (i % k) * (cellW + G.subColGap) + (cellW - unit.w) / 2;
      });
      continue;
    }
    const gaps = gapsOf(slots, rowGap);
    for (const [i, slot] of slots.entries()) {
      slot.y = y;
      y += slot.h + (gaps[i] ?? 0);
      if (slot.unit) slot.unit.x = (columnX[index] ?? 0) + (columnWidth(index) - slot.unit.w) / 2;
    }
  }
  // Neighbor pull for columns with slack (order-preserving, never past the drawing's bounds).
  const neighbors = new Map<Slot, Array<{ slot: Slot; w: number }>>();
  for (const link of links) {
    neighbors.set(link.a, [...(neighbors.get(link.a) ?? []), { slot: link.b, w: link.w }]);
    neighbors.set(link.b, [...(neighbors.get(link.b) ?? []), { slot: link.a, w: link.w }]);
  }
  for (let round = 0; round < 4; round++) {
    for (let index = 0; index < columnCount; index++) {
      const slots = columns[index] ?? [];
      if ((wraps[index] ?? 1) > 1 || slots.length === 0) continue;
      const desired = slots.map((slot) => {
        const list = neighbors.get(slot) ?? [];
        if (list.length === 0) return slot.y;
        const sum = list.reduce((acc, item) => acc + item.w, 0);
        return list.reduce((acc, item) => acc + (item.slot.y + item.slot.h / 2) * item.w, 0) / sum - slot.h / 2;
      });
      const tops = placeInOrder(slots.map((slot) => slot.h), desired, gapsOf(slots, rowGap), height);
      slots.forEach((slot, i) => (slot.y = tops[i] ?? slot.y));
    }
  }
  for (const column of columns) for (const slot of column) if (slot.unit) slot.unit.y = slot.y;

  // ---------------------------------------------------------------------------------------
  // Children and boxes.
  // ---------------------------------------------------------------------------------------
  const boxes: DiagramBox[] = [];
  const boxById = new Map<string, DiagramBox>();
  const addBox = (box: DiagramBox) => {
    boxes.push(box);
    boxById.set(box.id, box);
  };
  for (const column of columns) {
    for (const slot of column) {
      const unit = slot.unit;
      if (!unit) continue;
      const container = unit.children.length > 0;
      addBox({
        id: unit.node.id,
        x: unit.x,
        y: unit.y,
        w: unit.w,
        h: unit.h,
        label: displayLabel(unit.node, undefined, scope),
        meta: metaOf.get(unit.node.id) ?? "",
        column: unit.column,
        ...(unit.band ? { band: unit.band } : {}),
        container,
      });
      if (!container || !unit.grid) continue;
      const { cols, childW, gap } = unit.grid;
      const rows = Math.ceil(unit.children.length / cols);
      const innerH = rows * G.childH + (rows - 1) * gap;
      const top = unit.y + G.header + (unit.h - G.header - G.pad - innerH) / 2;
      const left = unit.x + (unit.w - (cols * childW + (cols - 1) * G.childGap)) / 2;
      unit.children.forEach((child, i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        addBox({
          id: child.id,
          x: left + col * (childW + G.childGap),
          y: top + row * (G.childH + gap),
          w: childW,
          h: G.childH,
          label: displayLabel(child, unit.node, scope),
          meta: nodeMeta(child, undefined, false, displayLabel(child, unit.node, scope)),
          column: unit.column,
          container: false,
          parent: unit.node.id,
        });
      });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Ports, arcs, and paths.
  // ---------------------------------------------------------------------------------------
  const center = (id: string) => {
    const box = boxById.get(id) as DiagramBox;
    return box.y + box.h / 2;
  };
  const dummyY = (slot: Slot) => slot.y + slot.h / 2;
  type Attachment = { bundle: Bundle; other: number };
  const attachments = new Map<string, Attachment[]>();
  const attach = (id: string, side: "left" | "right", bundle: Bundle, other: number) => {
    const key = `${id}|${side}`;
    attachments.set(key, [...(attachments.get(key) ?? []), { bundle, other }]);
  };
  for (const bundle of external) {
    if (bundle.arcSide) {
      attach(bundle.a, bundle.arcSide, bundle, center(bundle.b));
      attach(bundle.b, bundle.arcSide, bundle, center(bundle.a));
      continue;
    }
    const first = bundle.dummies[0];
    const last = bundle.dummies[bundle.dummies.length - 1];
    attach(bundle.lo, "right", bundle, first ? dummyY(first) : center(bundle.hi));
    attach(bundle.hi, "left", bundle, last ? dummyY(last) : center(bundle.lo));
  }
  const ports = new Map<string, number>();
  for (const [key, list] of attachments) {
    const [id, side] = key.split("|") as [string, "left" | "right"];
    const box = boxById.get(id) as DiagramBox;
    const top = box.container ? box.y + G.header : box.y;
    const bottom = box.y + box.h;
    const pad = Math.min(14, (bottom - top) / 4);
    const sorted = [...list].sort((a, b) => a.other - b.other || byString(a.bundle.key, b.bundle.key));
    sorted.forEach((item, index) => ports.set(`${item.bundle.key}|${id}|${side}`, top + pad + ((bottom - top - 2 * pad) * (index + 0.5)) / sorted.length));
  }
  const port = (bundle: Bundle, id: string, side: "left" | "right") => ports.get(`${bundle.key}|${id}|${side}`) ?? center(id);

  // Nested arcs per column side: shorter spans inside.
  const arcBulge = new Map<string, number>();
  const arcGroups = new Map<string, Bundle[]>();
  for (const bundle of external) {
    if (!bundle.arcSide) continue;
    const key = `${unitAt(bundle.a).column}|${bundle.arcSide}`;
    arcGroups.set(key, [...(arcGroups.get(key) ?? []), bundle]);
  }
  for (const list of arcGroups.values()) {
    // Each apex clears its own pill (so the pill sits on the arc, outside the column) and the
    // arc nested inside it.
    let apex = 0;
    list
      .sort((x, y) => Math.abs(center(x.a) - center(x.b)) - Math.abs(center(y.a) - center(y.b)) || byString(x.key, y.key))
      .forEach((bundle) => {
        const half = pillWidth(pillText(bundle.protocol, bundle.total), true) / 2;
        apex = Math.max(apex === 0 ? 30 : apex + 18, half + 12);
        arcBulge.set(bundle.key, apex);
      });
  }

  const geometry = new Map<string, { segments: Segment[]; start: string; end: string; candidates: Point[] }>();
  const curve = (p0: Point, p3: Point): Segment => {
    const k = Math.max(24, (p3[0] - p0[0]) * 0.5);
    return { kind: "curve", p0, c1: [p0[0] + k, p0[1]], c2: [p3[0] - k, p3[1]], p3 };
  };
  const line = (p0: Point, p3: Point): Segment => ({ kind: "line", p0, c1: p0, c2: p3, p3 });
  for (const bundle of external) {
    if (bundle.arcSide) {
      const [upper, lower] = center(bundle.a) <= center(bundle.b) ? [bundle.a, bundle.b] : [bundle.b, bundle.a];
      const column = unitAt(upper).column;
      const sign = bundle.arcSide === "right" ? 1 : -1;
      const edgeX = bundle.arcSide === "right" ? columnRight(column) : (columnX[column] ?? 0);
      const bulge = (arcBulge.get(bundle.key) ?? 30) / 0.75;
      const ya = port(bundle, upper, bundle.arcSide);
      const yb = port(bundle, lower, bundle.arcSide);
      const boxA = boxById.get(upper) as DiagramBox;
      const boxB = boxById.get(lower) as DiagramBox;
      const xa = bundle.arcSide === "right" ? boxA.x + boxA.w : boxA.x;
      const xb = bundle.arcSide === "right" ? boxB.x + boxB.w : boxB.x;
      const arc: Segment = { kind: "curve", p0: [edgeX, ya], c1: [edgeX + sign * bulge, ya], c2: [edgeX + sign * bulge, yb], p3: [edgeX, yb] };
      const segments = [...(Math.abs(xa - edgeX) > 0.5 ? [line([xa, ya], [edgeX, ya])] : []), arc, ...(Math.abs(xb - edgeX) > 0.5 ? [line([edgeX, yb], [xb, yb])] : [])];
      bundle.lo = upper;
      bundle.hi = lower;
      geometry.set(bundle.key, { segments, start: upper, end: lower, candidates: [0.5, 0.36, 0.64, 0.24, 0.76].map((t) => cubicAt(arc, t)) });
      continue;
    }
    const lo = boxById.get(bundle.lo) as DiagramBox;
    const hi = boxById.get(bundle.hi) as DiagramBox;
    const points: Point[] = [[lo.x + lo.w, port(bundle, bundle.lo, "right")]];
    for (const dummy of bundle.dummies) {
      points.push([columnX[dummy.column] ?? 0, dummyY(dummy)]);
      points.push([columnRight(dummy.column), dummyY(dummy)]);
    }
    points.push([hi.x - 2, port(bundle, bundle.hi, "left")]);
    const segments: Segment[] = [];
    for (let i = 0; i + 1 < points.length; i++) segments.push(i % 2 === 0 ? curve(points[i] as Point, points[i + 1] as Point) : line(points[i] as Point, points[i + 1] as Point));
    // Pills sit near the end where ports are sparser: curves converging on a hub are bunched
    // there, but still spread like their cards at the other end.
    const loDensity = attachments.get(`${bundle.lo}|right`)?.length ?? 1;
    const hiDensity = attachments.get(`${bundle.hi}|left`)?.length ?? 1;
    const curves = segments.filter((segment) => segment.kind === "curve");
    const near = [0.3, 0.22, 0.38, 0.16, 0.46, 0.54];
    const far = near.map((t) => 1 - t);
    const first = curves[0] as Segment;
    const last = curves[curves.length - 1] as Segment;
    const ends: Array<[Segment, number[]]> = loDensity <= hiDensity ? [[first, near], [last, far]] : [[last, far], [first, near]];
    const middle = curves.slice(1, -1).map((segment): [Segment, number[]] => [segment, [0.5, 0.35, 0.65]]);
    const candidates = [...ends, ...middle].flatMap(([segment, ts]) => ts.map((t) => cubicAt(segment, t)));
    geometry.set(bundle.key, { segments, start: bundle.lo, end: bundle.hi, candidates });
  }
  for (const bundle of bundles.values()) {
    if (!bundle.internal) continue;
    const boxA = boxById.get(bundle.a) as DiagramBox;
    const boxB = boxById.get(bundle.b) as DiagramBox;
    const [upper, lower] = boxA.y < boxB.y || (boxA.y === boxB.y && boxA.x <= boxB.x) ? [boxA, boxB] : [boxB, boxA];
    bundle.lo = upper.id;
    bundle.hi = lower.id;
    let segments: Segment[];
    if (Math.abs(upper.x - lower.x) < 1 && lower.y > upper.y) {
      const x = upper.x + upper.w / 2;
      segments = [line([x, upper.y + upper.h], [x, lower.y - 2])];
    } else if (upper.y === lower.y) {
      segments = [line([upper.x + upper.w, upper.y + upper.h / 2], [lower.x - 2, lower.y + lower.h / 2])];
    } else {
      const x = Math.max(upper.x + upper.w, lower.x + lower.w);
      segments = [{ kind: "curve", p0: [upper.x + upper.w, upper.y + upper.h / 2], c1: [x + 24, upper.y + upper.h / 2], c2: [x + 24, lower.y + lower.h / 2], p3: [lower.x + lower.w, lower.y + lower.h / 2] }];
    }
    const only = segments[0] as Segment;
    geometry.set(bundle.key, { segments, start: upper.id, end: lower.id, candidates: [cubicAt(only, 0.5)] });
  }

  // ---------------------------------------------------------------------------------------
  // Pills: visible protocols first, heaviest first; first candidate clear of cards and pills.
  // ---------------------------------------------------------------------------------------
  type Rect = { x: number; y: number; w: number; h: number };
  const obstacles: Rect[] = boxes.filter((box) => !box.container).map((box) => ({ x: box.x - 6, y: box.y - 6, w: box.w + 12, h: box.h + 12 }));
  for (const box of boxes) if (box.container) obstacles.push({ x: box.x - 6, y: box.y - 6, w: box.w + 12, h: G.header + 6 });
  const containerRects = boxes.filter((box) => box.container).map((box) => ({ x: box.x, y: box.y, w: box.w, h: box.h, id: box.id }));
  const placedPills: Rect[] = [];
  const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const pills = new Map<string, DiagramPill>();
  const priority = [...bundles.values()].sort((a, b) => Number(a.protocol === "import") - Number(b.protocol === "import") || Number(b.internal) - Number(a.internal) || b.total - a.total || byString(a.key, b.key));
  for (const bundle of priority) {
    const shape = geometry.get(bundle.key);
    if (!shape) continue;
    const directions = directionTotals(bundle, unitOf);
    const text = pillText(bundle.protocol, bundle.total);
    const w = pillWidth(text, directions.forward > 0 && directions.backward > 0);
    let best: { rect: Rect; score: number } | undefined;
    for (const [x, y] of shape.candidates) {
      const rect = { x: x - w / 2, y: y - G.pillH / 2, w, h: G.pillH };
      const padded = { x: rect.x - 3, y: rect.y - 3, w: rect.w + 6, h: rect.h + 6 };
      let score = 0;
      for (const obstacle of obstacles) score += overlap(padded, obstacle) * 4;
      for (const pill of placedPills) score += overlap(padded, pill) * 3;
      // External pills stay out of containers they do not belong to.
      if (!bundle.internal) for (const box of containerRects) score += overlap(padded, box);
      if (!best || score < best.score) best = { rect, score };
      if (score === 0) break;
    }
    if (!best) continue;
    placedPills.push(best.rect);
    pills.set(bundle.key, { x: best.rect.x + w / 2, y: best.rect.y + G.pillH / 2, w, text });
  }

  // ---------------------------------------------------------------------------------------
  // Normalize to the origin (lane headers included) and serialize.
  // ---------------------------------------------------------------------------------------
  const laneTop = mode === "tiers" ? -G.laneHeader : 0;
  let minX = Math.min(0, ...boxes.map((box) => box.x));
  let maxX = Math.max(width0, ...boxes.map((box) => box.x + box.w));
  let minY = Math.min(laneTop, ...boxes.map((box) => box.y));
  let maxY = Math.max(height, ...boxes.map((box) => box.y + box.h));
  for (const shape of geometry.values()) {
    for (const segment of shape.segments) {
      for (const [x, y] of [segment.p0, cubicAt(segment, 0.5), segment.p3]) {
        minX = Math.min(minX, x - 4);
        maxX = Math.max(maxX, x + 4);
        minY = Math.min(minY, y - 4);
        maxY = Math.max(maxY, y + 4);
      }
    }
  }
  for (const pill of pills.values()) {
    minX = Math.min(minX, pill.x - pill.w / 2);
    maxX = Math.max(maxX, pill.x + pill.w / 2);
    minY = Math.min(minY, pill.y - G.pillH / 2);
    maxY = Math.max(maxY, pill.y + G.pillH / 2);
  }
  const dx = -minX;
  const dy = -minY;
  const r = (value: number) => Math.round(value * 10) / 10;
  const fmt = ([x, y]: Point) => `${r(x + dx)},${r(y + dy)}`;
  const toPath = (segments: Segment[]) =>
    segments
      .map((segment, index) => `${index === 0 ? `M ${fmt(segment.p0)} ` : ""}${segment.kind === "line" ? `L ${fmt(segment.p3)}` : `C ${fmt(segment.c1)} ${fmt(segment.c2)} ${fmt(segment.p3)}`}`)
      .join(" ");

  const outBoxes = boxes.map((box) => ({ ...box, x: r(box.x + dx), y: r(box.y + dy), w: r(box.w), h: r(box.h) }));
  const outBundles: DiagramBundle[] = [];
  for (const bundle of [...bundles.values()].sort((a, b) => byString(a.key, b.key))) {
    const shape = geometry.get(bundle.key);
    const pill = pills.get(bundle.key);
    if (!shape || !pill) continue;
    const { forward, backward } = directionTotals(bundle, unitOf);
    const added = bundle.edges.some((edge) => edge.diff === "added");
    const members = [...new Set(bundle.edges.flatMap((edge) => [edge.from, edge.to]))].sort(byString);
    outBundles.push({
      id: bundle.key,
      from: shape.start,
      to: shape.end,
      protocol: bundle.protocol,
      edges: bundle.edges.map((edge) => edge.id),
      forward,
      backward,
      bidirectional: forward > 0 && backward > 0,
      total: bundle.total,
      path: toPath(shape.segments),
      pill: { ...pill, x: r(pill.x + dx), y: r(pill.y + dy) },
      kinds: [...new Set(bundle.edges.map((edge) => edge.kind))].sort(byString),
      ...(bundle.removed ? { diff: "removed" as const } : added ? { diff: "added" as const } : {}),
      internal: bundle.internal,
      members,
    });
  }
  const lanes: DiagramLane[] =
    mode === "tiers"
      ? columnBands.map((band, index) => ({ band, label: BAND_LABELS[band], x: r((columnX[index] ?? 0) + dx - 16), y: r(laneTop + dy), w: r(columnWidth(index) + 32), h: r(maxY - laneTop + 16) }))
      : [];
  return { mode, boxes: outBoxes, bundles: outBundles, lanes, width: r(maxX - minX), height: r(maxY - minY + (mode === "tiers" ? 16 : 0)), ...(scope ? { scope } : {}) };

  /** Totals carried towards the bundle's path end (`forward`) and start (`backward`). */
  function directionTotals(bundle: Bundle, unit: (id: string) => string): { forward: number; backward: number } {
    let forward = 0;
    let backward = 0;
    for (const edge of bundle.edges) {
      const target = bundle.internal ? edge.to : unit(edge.to);
      if (target === bundle.hi) forward += edge.weight;
      else backward += edge.weight;
    }
    return { forward, backward };
  }
}

/** Muted metadata line of a node. */
export function nodeMeta(node: MapNode, band: Band | undefined, spawnTarget: boolean, label?: string): string {
  if (node.kind === "external") return band === "entry" ? "external client" : spawnTarget ? "external process" : "external service";
  if (node.kind === "family") return `${node.members?.length ?? 0} packages`;
  if (band === "core" && node.serves) return [node.runtime ?? node.role, `${node.serves.count.toLocaleString("en-US")} ${SERVES_NOUN[node.serves.protocol]}`].filter(Boolean).join(" · ");
  // A part the label already says (a runtime child named after its runtime) is dropped.
  const parts = [node.role, node.runtime].filter((part): part is string => !!part && part !== "unknown" && part !== label);
  return parts.length > 0 ? [...new Set(parts)].join(" · ") : node.kind;
}

/**
 * Semantic band of every top-level node, from kind, role, and distinct callers:
 * external callers are entrypoints; libraries, contracts, families, and called externals are
 * shared; servers and nodes most of the system calls into (hubs) are core; the rest are clients.
 */
export function classifyBands(nodes: readonly MapNode[], edges: ReadonlyArray<readonly [string, string, MapEdge]>): Map<string, Band> {
  const callers = new Map<string, Set<string>>();
  const inWeight = new Map<string, number>();
  const outWeight = new Map<string, number>();
  for (const [a, b, edge] of edges) {
    if (!callers.has(b)) callers.set(b, new Set());
    callers.get(b)?.add(a);
    inWeight.set(b, (inWeight.get(b) ?? 0) + edge.weight);
    outWeight.set(a, (outWeight.get(a) ?? 0) + edge.weight);
  }
  const busiest = Math.max(0, ...nodes.filter((node) => node.kind !== "external").map((node) => callers.get(node.id)?.size ?? 0));
  const out = new Map<string, Band>();
  for (const node of nodes) {
    const inbound = callers.get(node.id)?.size ?? 0;
    let band: Band;
    if (node.kind === "external") band = inbound === 0 ? "entry" : "shared";
    else if (node.kind === "family" || SHARED_ROLES.has(node.role ?? "")) band = "shared";
    else if (node.role === "server") band = "core";
    else if (inbound >= 3 && inbound >= busiest * 0.75) band = "core";
    else if (inbound >= 2 && (inWeight.get(node.id) ?? 0) > (outWeight.get(node.id) ?? 0)) band = "core";
    else band = "client";
    out.set(node.id, band);
  }
  return out;
}

/**
 * Longest-path layers (sources at 0) over the acyclic part of the graph (DFS back edges are
 * ignored). Nodes without edges go to the last layer when they are shared code, else to 0.
 */
export function longestPathLayers(nodes: readonly MapNode[], edges: ReadonlyArray<readonly [string, string]>): Map<string, number> {
  const ids = nodes.map((node) => node.id).sort(byString);
  const known = new Set(ids);
  const adjacency = new Map<string, string[]>(ids.map((id) => [id, []]));
  const seen = new Set<string>();
  for (const [a, b] of edges) {
    const key = `${a}\0${b}`;
    if (a === b || !known.has(a) || !known.has(b) || seen.has(key)) continue;
    seen.add(key);
    adjacency.get(a)?.push(b);
  }
  for (const list of adjacency.values()) list.sort(byString);
  const state = new Map<string, 1 | 2>();
  const kept: Array<[string, string]> = [];
  for (const root of ids) {
    if (state.has(root)) continue;
    // Iterative DFS: each frame is a node and the index of its next child.
    const stack: Array<[string, number]> = [[root, 0]];
    state.set(root, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as [string, number];
      const children = adjacency.get(frame[0]) ?? [];
      if (frame[1] >= children.length) {
        state.set(frame[0], 2);
        stack.pop();
        continue;
      }
      const child = children[frame[1]++] as string;
      if (state.get(child) === 1) continue;
      kept.push([frame[0], child]);
      if (!state.has(child)) {
        state.set(child, 1);
        stack.push([child, 0]);
      }
    }
  }
  const indegree = new Map<string, number>(ids.map((id) => [id, 0]));
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  const touched = new Set<string>();
  for (const [a, b] of kept) {
    next.get(a)?.push(b);
    indegree.set(b, (indegree.get(b) ?? 0) + 1);
    touched.add(a).add(b);
  }
  const layer = new Map<string, number>(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    for (const child of next.get(id) ?? []) {
      layer.set(child, Math.max(layer.get(child) ?? 0, (layer.get(id) ?? 0) + 1));
      indegree.set(child, (indegree.get(child) ?? 0) - 1);
      if (indegree.get(child) === 0) queue.push(child);
    }
  }
  const deepest = Math.max(0, ...[...touched].map((id) => layer.get(id) ?? 0));
  for (const node of nodes) {
    if (touched.has(node.id)) continue;
    layer.set(node.id, node.kind === "family" || SHARED_ROLES.has(node.role ?? "") ? deepest : 0);
  }
  return layer;
}

/** Barycenter sweeps over the columns; keeps the ordering with the fewest crossings. */
function orderColumns(columns: Slot[][], links: readonly Link[]): void {
  const index = new Map<Slot, number>();
  const refresh = () => columns.forEach((column) => column.forEach((slot, i) => index.set(slot, i)));
  const position = (slot: Slot) => ((index.get(slot) ?? 0) + 0.5) / Math.max(1, columns[slot.column]?.length ?? 1);
  const left = new Map<Slot, Link[]>();
  const right = new Map<Slot, Link[]>();
  for (const link of links) {
    left.set(link.b, [...(left.get(link.b) ?? []), link]);
    right.set(link.a, [...(right.get(link.a) ?? []), link]);
  }
  const crossings = () => {
    let count = 0;
    const adjacent = links.filter((link) => link.b.column === link.a.column + 1);
    for (let i = 0; i < adjacent.length; i++) {
      const x = adjacent[i] as Link;
      for (let j = i + 1; j < adjacent.length; j++) {
        const y = adjacent[j] as Link;
        if (x.a.column !== y.a.column) continue;
        const da = (index.get(x.a) ?? 0) - (index.get(y.a) ?? 0);
        const db = (index.get(x.b) ?? 0) - (index.get(y.b) ?? 0);
        if (da * db < 0) count += x.w * y.w;
      }
    }
    return count;
  };
  refresh();
  let best = columns.map((column) => [...column]);
  let bestScore = crossings();
  for (let iteration = 0; iteration < 12 && bestScore > 0; iteration++) {
    const down = iteration % 2 === 0;
    const order = columns.map((_, i) => i);
    if (!down) order.reverse();
    for (const c of order) {
      const column = columns[c] as Slot[];
      const bary = new Map<Slot, number>();
      for (const slot of column) {
        const list = (down ? left.get(slot) : right.get(slot)) ?? [];
        if (list.length === 0) {
          bary.set(slot, position(slot));
          continue;
        }
        const sum = list.reduce((acc, link) => acc + link.w, 0);
        bary.set(slot, list.reduce((acc, link) => acc + position(down ? link.a : link.b) * link.w, 0) / sum);
      }
      const current = new Map(column.map((slot, i) => [slot, i]));
      column.sort((a, b) => (bary.get(a) ?? 0) - (bary.get(b) ?? 0) || (current.get(a) ?? 0) - (current.get(b) ?? 0));
      column.forEach((slot, i) => index.set(slot, i));
    }
    const score = crossings();
    if (score < bestScore) {
      bestScore = score;
      best = columns.map((column) => [...column]);
    }
  }
  best.forEach((column, i) => (columns[i] = column));
  refresh();
}

/**
 * Order-preserving placement: tops as close as possible to `desired` (least squares) with
 * `gap` between consecutive slots, inside [0, height]. Isotonic regression (pool adjacent
 * violators) on the desired tops minus each slot's minimum offset.
 */
export function placeInOrder(heights: readonly number[], desired: readonly number[], gaps: number | readonly number[], height: number): number[] {
  const offsets: number[] = [];
  let acc = 0;
  heights.forEach((h, i) => {
    offsets.push(acc);
    acc += h + (i < heights.length - 1 ? (typeof gaps === "number" ? gaps : (gaps[i] ?? 0)) : 0);
  });
  const total = acc;
  const target = desired.map((value, i) => value - (offsets[i] ?? 0));
  const blocks: Array<{ sum: number; count: number }> = [];
  for (const value of target) {
    blocks.push({ sum: value, count: 1 });
    while (blocks.length > 1) {
      const last = blocks[blocks.length - 1] as { sum: number; count: number };
      const prev = blocks[blocks.length - 2] as { sum: number; count: number };
      if (prev.sum / prev.count <= last.sum / last.count) break;
      blocks.pop();
      prev.sum += last.sum;
      prev.count += last.count;
    }
  }
  const max = Math.max(0, height - total);
  const out: number[] = [];
  for (const block of blocks) for (let i = 0; i < block.count; i++) out.push(clamp(block.sum / block.count, 0, max) + (offsets[out.length] ?? 0));
  return out;
}

/** Gap after each slot but the last: long-edge reservations pack tightly, cards breathe. */
function gapsOf(slots: readonly Slot[], rowGap: number): number[] {
  return slots.slice(0, -1).map((slot, i) => {
    const next = slots[i + 1] as Slot;
    return slot.unit && next.unit ? rowGap : slot.unit || next.unit ? Math.max(GEOMETRY.dummyGap * 2, rowGap / 2) : GEOMETRY.dummyGap;
  });
}

function cubicAt(segment: Segment, t: number): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [a * segment.p0[0] + b * segment.c1[0] + c * segment.c2[0] + d * segment.p3[0], a * segment.p0[1] + b * segment.c1[1] + c * segment.c2[1] + d * segment.p3[1]];
}
