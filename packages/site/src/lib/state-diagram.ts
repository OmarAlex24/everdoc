/**
 * Deterministic, dependency-free layout of a {@link StateMachine} as a top-to-bottom state
 * diagram, drawn as static SVG by the feature view (no client JavaScript).
 *
 * - Rows are breadth-first distances from the initial states (then from states nothing enters),
 *   so every direct forward transition spans exactly one row.
 * - Rows are ordered by barycenter sweeps over those forward transitions, ties by name.
 * - Transitions between adjacent rows (down or back up) are curves through the gap between them,
 *   with ports spread along the top and bottom of each state; transitions inside a row arc over
 *   (rightward) or under (leftward) it; transitions spanning more rows take orthogonal routes
 *   through the gaps and a side lane outside every state they pass; self-transitions loop on the
 *   right. Each label takes the nearest free spot (expanding rings of offsets around its edge's
 *   midpoint) that touches no state, start marker, or earlier label.
 * - Transitions between the same two states merge, with their events as one label.
 *
 * State names and events render in a monospace font, so widths are estimated from character
 * counts and the drawing never needs to measure text. Pure function of the machine.
 */
import type { StateMachine } from "@everdoc/ir";
import { byString } from "./utils.js";

export const STATE_GEOMETRY = {
  nodeH: 34,
  nodeMinW: 76,
  nodeMaxW: 220,
  /** Monospace advance at the state font size (12px) and the event font size (10.5px). */
  stateChar: 7.2,
  eventChar: 6.3,
  nodePad: 28,
  colGap: 52,
  rowGap: 62,
  lane: 18,
  laneStart: 26,
  pad: 14,
  startGap: 30,
  startR: 5,
} as const;

/** Inline diagrams stop here; larger machines keep their Mermaid source and transition table. */
export const MAX_DIAGRAM_STATES = 32;
export const MAX_DIAGRAM_EDGES = 72;
const MAX_EVENT_CHARS = 26;

export interface StateBox {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  row: number;
  initial: boolean;
  unreachable: boolean;
}

export type StateEdgeKind = "forward" | "row" | "lane" | "self";

export interface StateEdge {
  from: string;
  to: string;
  kind: StateEdgeKind;
  /** SVG path data. */
  d: string;
  /** Merged event label, absent for unlabeled transitions. */
  label?: string;
  /** Label anchor point and text anchor. */
  lx: number;
  ly: number;
  anchor: "start" | "middle" | "end";
}

export interface StateStart {
  cx: number;
  cy: number;
  d: string;
}

export interface StateLayout {
  /** viewBox origin and size (the origin may be negative: rows are centered on x = 0). */
  x: number;
  y: number;
  width: number;
  height: number;
  nodes: StateBox[];
  edges: StateEdge[];
  starts: StateStart[];
}

const round = (value: number) => Math.round(value * 10) / 10;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const short = (text: string) => (text.length > MAX_EVENT_CHARS ? `${text.slice(0, MAX_EVENT_CHARS - 1)}…` : text);

/** Axis-aligned box of a drawn label or an obstacle. */
export interface LabelBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** True when two boxes share any area (touching edges do not count). */
export const overlaps = (a: LabelBox, b: LabelBox): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Rendered extent of an edge label (monospace advance, the 10.5px font's ascent and descent, 2px padding). */
export function labelBox(edge: Pick<StateEdge, "label" | "lx" | "ly" | "anchor">): LabelBox {
  const width = (edge.label ?? "").length * STATE_GEOMETRY.eventChar + 4;
  const left = edge.anchor === "start" ? edge.lx - 2 : edge.anchor === "end" ? edge.lx - width + 2 : edge.lx - width / 2;
  return { left, right: left + width, top: edge.ly - 11, bottom: edge.ly + 3 };
}

/** Rings of label offsets searched for a free spot, nearest first; ring `r` is `r` steps away. */
const LABEL_RINGS = 40;
function ringOffsets(ring: number): Array<[number, number]> {
  if (ring === 0) return [[0, 0]];
  const y = ring * 7;
  const x = ring * 10;
  return [[0, -y], [0, y], [-x, 0], [x, 0], [-x, -y], [x, -y], [-x, y], [x, y]];
}

/** One label for several events between the same two states: `start, resume +2`. */
export function mergedEventLabel(events: readonly string[]): string | undefined {
  const unique = [...new Set(events.filter((event) => event !== ""))].sort(byString);
  if (unique.length === 0) return undefined;
  const shown = unique.slice(0, 2).map(short).join(", ");
  return unique.length > 2 ? `${shown} +${unique.length - 2}` : shown;
}

/** True when the machine is small enough to draw inline. */
export function drawableStateMachine(machine: StateMachine): boolean {
  const states = new Set([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])]);
  const edges = new Set(machine.transitions.map((transition) => `${transition.from}\0${transition.to}`));
  return states.size > 0 && states.size <= MAX_DIAGRAM_STATES && edges.size <= MAX_DIAGRAM_EDGES;
}

export function layoutStateMachine(machine: StateMachine): StateLayout {
  const G = STATE_GEOMETRY;
  const names = [...new Set([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])])].sort(byString);
  const initial = new Set(machine.initialStates.filter((state) => names.includes(state)));
  const unreachable = new Set(machine.unreachableStates ?? []);

  // Merge transitions per ordered pair of states.
  const merged = new Map<string, { from: string; to: string; events: string[] }>();
  for (const transition of machine.transitions) {
    const key = `${transition.from}\0${transition.to}`;
    const entry = merged.get(key) ?? { from: transition.from, to: transition.to, events: [] };
    if (transition.event) entry.events.push(transition.event);
    merged.set(key, entry);
  }
  const pairs = [...merged.values()].sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to));
  const out = new Map<string, string[]>(names.map((name) => [name, []]));
  const indegree = new Map<string, number>(names.map((name) => [name, 0]));
  for (const pair of pairs) {
    if (pair.from === pair.to) continue;
    out.get(pair.from)?.push(pair.to);
    indegree.set(pair.to, (indegree.get(pair.to) ?? 0) + 1);
  }

  // Rows: breadth-first from the initial states, then states nothing enters, then whatever is left.
  const row = new Map<string, number>();
  const bfs = (sources: readonly string[], start: number) => {
    const queue = sources.filter((name) => !row.has(name));
    for (const name of queue) row.set(name, start);
    while (queue.length > 0) {
      const name = queue.shift() as string;
      for (const next of out.get(name) ?? []) {
        if (row.has(next)) continue;
        row.set(next, (row.get(name) ?? 0) + 1);
        queue.push(next);
      }
    }
  };
  bfs([...initial].sort(byString), 0);
  bfs(names.filter((name) => (indegree.get(name) ?? 0) === 0), 0);
  for (const name of names) if (!row.has(name)) bfs([name], 0);

  const rows: string[][] = [];
  for (const name of names) (rows[row.get(name) ?? 0] ??= []).push(name);
  for (let index = 0; index < rows.length; index++) rows[index] ??= [];

  // Barycenter sweeps over transitions between adjacent rows, in either direction: `preds` are
  // neighbours in the row above, `succs` in the row below.
  const preds = new Map<string, string[]>(names.map((name) => [name, []]));
  const succs = new Map<string, string[]>(names.map((name) => [name, []]));
  for (const pair of pairs) {
    const delta = (row.get(pair.to) ?? 0) - (row.get(pair.from) ?? 0);
    if (Math.abs(delta) !== 1) continue;
    const [upper, lower] = delta === 1 ? [pair.from, pair.to] : [pair.to, pair.from];
    preds.get(lower)?.push(upper);
    succs.get(upper)?.push(lower);
  }
  const position = new Map<string, number>();
  const refresh = () => rows.forEach((list) => list.forEach((name, index) => position.set(name, (index + 0.5) / list.length)));
  refresh();
  const sweep = (list: string[], neighbors: Map<string, string[]>) => {
    const bary = new Map(list.map((name) => {
      const near = neighbors.get(name) ?? [];
      return [name, near.length ? near.reduce((sum, other) => sum + (position.get(other) ?? 0), 0) / near.length : (position.get(name) ?? 0)] as const;
    }));
    list.sort((a, b) => (bary.get(a) ?? 0) - (bary.get(b) ?? 0) || byString(a, b));
  };
  for (let iteration = 0; iteration < 4; iteration++) {
    if (iteration % 2 === 0) for (let index = 1; index < rows.length; index++) sweep(rows[index] as string[], preds);
    else for (let index = rows.length - 2; index >= 0; index--) sweep(rows[index] as string[], succs);
    refresh();
  }

  // Boxes: each row centered on x = 0; a self-transition widens the gap after its state.
  const selfLabel = new Map<string, string | undefined>();
  for (const pair of pairs) if (pair.from === pair.to) selfLabel.set(pair.from, mergedEventLabel(pair.events) ?? "");
  const widthOf = (name: string) => clamp(Math.round(name.length * G.stateChar + G.nodePad), G.nodeMinW, G.nodeMaxW);
  const loopRoom = (name: string) => (selfLabel.has(name) ? 30 + (selfLabel.get(name) ? (selfLabel.get(name) as string).length * G.eventChar + 6 : 0) : 0);
  const boxes = new Map<string, StateBox>();
  rows.forEach((list, rowIndex) => {
    const widths = list.map(widthOf);
    const gaps = list.map((name, index) => (index < list.length - 1 ? G.colGap + loopRoom(name) : 0));
    const total = widths.reduce((sum, width) => sum + width, 0) + gaps.reduce((sum, gap) => sum + gap, 0);
    let x = -total / 2;
    list.forEach((name, index) => {
      const w = widths[index] as number;
      boxes.set(name, { name, x: round(x), y: rowIndex * (G.nodeH + G.rowGap), w, h: G.nodeH, row: rowIndex, initial: initial.has(name), unreachable: unreachable.has(name) && !initial.has(name) });
      x += w + (gaps[index] as number);
    });
  });

  // Ports: every transition between rows leaves and enters through the top or bottom side of its
  // states (never the left or right, where row neighbours sit), spread by the far end's position.
  const box = (name: string) => boxes.get(name) as StateBox;
  const cx = (b: StateBox) => b.x + b.w / 2;
  const rowOf = (name: string) => row.get(name) ?? 0;
  const between = pairs.filter((pair) => pair.from !== pair.to && rowOf(pair.from) !== rowOf(pair.to));
  const sides = new Map<string, Array<{ key: string; far: string }>>();
  const attach = (name: string, side: "top" | "bottom", key: string, far: string) => {
    const list = sides.get(`${name}\0${side}`) ?? [];
    list.push({ key, far });
    sides.set(`${name}\0${side}`, list);
  };
  const keyOf = (pair: { from: string; to: string }) => `${pair.from}\0${pair.to}`;
  for (const pair of between) {
    const down = rowOf(pair.to) > rowOf(pair.from);
    attach(pair.from, down ? "bottom" : "top", keyOf(pair), pair.to);
    attach(pair.to, down ? "top" : "bottom", keyOf(pair), pair.from);
  }
  const port = (name: string, side: "top" | "bottom", key: string) => {
    const list = [...(sides.get(`${name}\0${side}`) ?? [])].sort((a, b) => cx(box(a.far)) - cx(box(b.far)) || byString(a.key, b.key));
    const index = list.findIndex((entry) => entry.key === key);
    const step = Math.min(18, box(name).w / (list.length + 1));
    return cx(box(name)) + (index - (list.length - 1) / 2) * step;
  };
  const edges: StateEdge[] = [];

  // Adjacent rows: one curve through the gap between them (gaps hold no boxes, so nothing is crossed).
  for (const pair of between.filter((candidate) => Math.abs(rowOf(candidate.to) - rowOf(candidate.from)) === 1)) {
    const a = box(pair.from);
    const b = box(pair.to);
    const down = b.row > a.row;
    const fx = port(pair.from, down ? "bottom" : "top", keyOf(pair));
    const tx = port(pair.to, down ? "top" : "bottom", keyOf(pair));
    const fy = down ? a.y + a.h : a.y;
    const ty = down ? b.y : b.y + b.h;
    const mid = (ty - fy) / 2;
    const label = mergedEventLabel(pair.events);
    edges.push({ from: pair.from, to: pair.to, kind: "forward", d: `M${round(fx)} ${fy}C${round(fx)} ${fy + mid} ${round(tx)} ${ty - mid} ${round(tx)} ${ty}`, ...(label ? { label } : {}), lx: round((fx + tx) / 2), ly: round(fy + mid + 4), anchor: "middle" });
  }

  // Inside one row: rightward transitions arc over the row, leftward ones under it.
  for (const pair of pairs.filter((candidate) => candidate.from !== candidate.to && rowOf(candidate.to) === rowOf(candidate.from))) {
    const a = box(pair.from);
    const b = box(pair.to);
    const list = rows[a.row] as string[];
    const skipped = Math.abs(list.indexOf(pair.to) - list.indexOf(pair.from)) - 1;
    const rightward = a.x < b.x;
    const lift = 30 + skipped * 8;
    const fy = rightward ? a.y : a.y + a.h;
    const cy = rightward ? fy - lift : fy + lift;
    const fx = cx(a) + (rightward ? a.w / 4 : -a.w / 4);
    const tx = cx(b) + (rightward ? -b.w / 4 : b.w / 4);
    const label = mergedEventLabel(pair.events);
    const apex = fy + (cy - fy) * 0.75;
    edges.push({ from: pair.from, to: pair.to, kind: "row", d: `M${round(fx)} ${fy}C${round(fx)} ${cy} ${round(tx)} ${cy} ${round(tx)} ${fy}`, ...(label ? { label } : {}), lx: round((fx + tx) / 2), ly: round(rightward ? apex - 4 : apex + 11), anchor: "middle" });
  }

  // Transitions spanning two or more rows: orthogonal routes through the row gaps and a side lane
  // outside every box of the rows they span, with rounded corners.
  const laneCount = { left: 0, right: 0 };
  const lanes = between
    .filter((pair) => Math.abs(rowOf(pair.to) - rowOf(pair.from)) > 1)
    .sort((a, b) => Math.abs(rowOf(a.to) - rowOf(a.from)) - Math.abs(rowOf(b.to) - rowOf(b.from)) || byString(a.from, b.from) || byString(a.to, b.to));
  const corner = (x0: number, y0: number, x1: number, y1: number, x2: number, y2: number) => {
    // Rounded corner at (x1, y1) between the segments from (x0, y0) and to (x2, y2).
    const r = Math.min(6, Math.abs(x2 - x0) / 2 || 6, Math.abs(y2 - y0) / 2 || 6);
    const ax = x1 === x0 ? x1 : x1 - Math.sign(x1 - x0) * r;
    const ay = y1 === y0 ? y1 : y1 - Math.sign(y1 - y0) * r;
    const bx = x1 === x2 ? x1 : x1 + Math.sign(x2 - x1) * r;
    const by = y1 === y2 ? y1 : y1 + Math.sign(y2 - y1) * r;
    return `L${round(ax)} ${round(ay)}Q${round(x1)} ${round(y1)} ${round(bx)} ${round(by)}`;
  };
  lanes.forEach((pair, index) => {
    const a = box(pair.from);
    const b = box(pair.to);
    const down = b.row > a.row;
    const side: "left" | "right" = (cx(a) + cx(b)) / 2 < 0 ? "left" : "right";
    const low = Math.min(a.row, b.row);
    const high = Math.max(a.row, b.row);
    const spanned = [...boxes.values()].filter((candidate) => candidate.row >= low && candidate.row <= high);
    const edgeX = side === "right" ? Math.max(...spanned.map((candidate) => candidate.x + candidate.w + loopRoom(candidate.name))) : Math.min(...spanned.map((candidate) => candidate.x));
    const offset = G.laneStart + laneCount[side]++ * G.lane;
    const laneX = side === "right" ? edgeX + offset : edgeX - offset;
    const fx = port(pair.from, down ? "bottom" : "top", keyOf(pair));
    const tx = port(pair.to, down ? "top" : "bottom", keyOf(pair));
    const fy = down ? a.y + a.h : a.y;
    const ty = down ? b.y : b.y + b.h;
    // Each lane crosses its gaps at its own height so parallel lanes never share a segment.
    const step = (index % 4) * 5 - 7;
    const gy1 = down ? fy + G.rowGap / 2 + step : fy - G.rowGap / 2 - step;
    const gy2 = down ? ty - G.rowGap / 2 - step : ty + G.rowGap / 2 + step;
    const d = `M${round(fx)} ${fy}${corner(fx, fy, fx, gy1, laneX, gy1)}${corner(fx, gy1, laneX, gy1, laneX, gy2)}${corner(laneX, gy1, laneX, gy2, tx, gy2)}${corner(laneX, gy2, tx, gy2, tx, ty)}L${round(tx)} ${ty}`;
    const label = mergedEventLabel(pair.events);
    edges.push({ from: pair.from, to: pair.to, kind: "lane", d, ...(label ? { label } : {}), lx: round(side === "right" ? laneX + 5 : laneX - 5), ly: round((gy1 + gy2) / 2 + 4), anchor: side === "right" ? "start" : "end" });
  });

  // Self-transitions loop on the right of their state.
  for (const [name, label] of [...selfLabel].sort((a, b) => byString(a[0], b[0]))) {
    const b = box(name);
    const x = b.x + b.w;
    const y = b.y + b.h / 2;
    edges.push({ from: name, to: name, kind: "self", d: `M${round(x)} ${y - 7}C${round(x + 30)} ${y - 24} ${round(x + 30)} ${y + 24} ${round(x)} ${y + 7}`, ...(label ? { label } : {}), lx: round(x + 26), ly: round(y + 4), anchor: "start" });
  }

  // Initial markers: a filled dot above each initial state, with an arrow into it.
  const starts: StateStart[] = [...initial].sort(byString).map((name) => {
    const b = box(name);
    const x = round(cx(b));
    return { cx: x, cy: b.y - G.startGap, d: `M${x} ${b.y - G.startGap + G.startR}V${b.y}` };
  });

  // Labels: nearest free spot in monotonically expanding rings around the preferred point, checked
  // against every state, start marker, and label placed before. Past the last ring a label drops
  // below everything drawn, so no two boxes ever overlap.
  const obstacles: LabelBox[] = [
    ...[...boxes.values()].map((b) => ({ left: b.x - 2, right: b.x + b.w + 2, top: b.y - 2, bottom: b.y + b.h + 2 })),
    ...starts.flatMap((start) => [
      { left: start.cx - G.startR - 2, right: start.cx + G.startR + 2, top: start.cy - G.startR - 2, bottom: start.cy + G.startR + 2 },
      { left: start.cx - 2, right: start.cx + 2, top: start.cy, bottom: start.cy + G.startGap },
    ]),
  ];
  const free = (box: LabelBox) => !obstacles.some((other) => overlaps(box, other));
  for (const edge of edges) {
    if (!edge.label) continue;
    const { lx, ly } = edge;
    let spot: { x: number; y: number } | undefined;
    for (let ring = 0; ring <= LABEL_RINGS && !spot; ring++) {
      for (const [dx, dy] of ringOffsets(ring)) {
        if (free(labelBox({ ...edge, lx: lx + dx, ly: ly + dy }))) {
          spot = { x: lx + dx, y: ly + dy };
          break;
        }
      }
    }
    // Nothing is drawn below the lowest obstacle, so that spot is always free.
    spot ??= { x: lx, y: Math.max(...obstacles.map((other) => other.bottom)) + 14 };
    edge.lx = round(spot.x);
    edge.ly = round(spot.y);
    obstacles.push(labelBox(edge));
  }

  // Bounds: boxes, start markers, lane bulges, arcs, and label extents.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };
  for (const b of boxes.values()) {
    include(b.x, b.y);
    include(b.x + b.w + loopRoom(b.name), b.y + b.h);
  }
  for (const start of starts) include(start.cx, start.cy - G.startR);
  for (const edge of edges) {
    const numbers = edge.d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    // Control points bound their curves (conservatively); lane routes are made of their own points.
    for (let index = 0; index + 1 < numbers.length; index += 2) include(numbers[index] as number, numbers[index + 1] as number);
    if (edge.label) {
      const box = labelBox(edge);
      include(box.left, box.top);
      include(box.right, box.bottom);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 0;
    minY = 0;
    maxY = 0;
  }
  const nodes = names.map((name) => box(name));
  return { x: round(minX - G.pad), y: round(minY - G.pad), width: Math.ceil(maxX - minX + 2 * G.pad), height: Math.ceil(maxY - minY + 2 * G.pad), nodes, edges, starts };
}
