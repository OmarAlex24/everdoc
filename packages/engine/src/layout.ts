import { createRequire } from "node:module";
import type { GraphEdge, GraphNode, GraphView, Id, LayoutBox } from "@groundtruth/ir";
import type { ELK as ElkApi, ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api.js";

const require = createRequire(import.meta.url);

let elk: ElkApi | undefined;
function getElk(): ElkApi {
  if (!elk) {
    // The bundled build runs in-process (no worker), which keeps layouts deterministic and fast.
    const ELK = require("elkjs/lib/elk.bundled.js") as new () => ElkApi;
    elk = new ELK();
  }
  return elk;
}

const LAYOUT_OPTIONS: Record<string, string> = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.randomSeed": "1",
  "elk.spacing.nodeNode": "28",
  "elk.layered.spacing.nodeNodeBetweenLayers": "56",
  "elk.edgeRouting": "POLYLINE",
  "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  "elk.layered.thoroughness": "4",
  "elk.padding": "[top=32,left=16,bottom=16,right=16]",
};

const NODE_HEIGHT = 40;

function nodeWidth(label: string): number {
  return Math.max(96, Math.min(320, Math.round(label.length * 7.2 + 28)));
}

/**
 * Computes a deterministic 2D layout for a view with ELK's layered algorithm.
 * Nodes whose `parent` is also in the view (families, workspaces) become
 * compound boxes. Returned coordinates are absolute and rounded to integers.
 */
export async function layoutView(view: GraphView, nodesById: ReadonlyMap<Id, GraphNode>, edgesById: ReadonlyMap<Id, GraphEdge>): Promise<LayoutBox[]> {
  const inView = new Set(view.nodes);
  const children = new Map<Id | "root", Id[]>();
  for (const id of view.nodes) {
    const node = nodesById.get(id);
    const parent = node?.parent && inView.has(node.parent) ? node.parent : "root";
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push(id);
  }
  const build = (id: Id): ElkNode => {
    const node = nodesById.get(id);
    const kids = children.get(id);
    const elkNode: ElkNode = { id, labels: [{ text: node?.label ?? id }] };
    if (kids && kids.length > 0) {
      elkNode.children = kids.sort().map(build);
      elkNode.layoutOptions = { "elk.padding": "[top=32,left=16,bottom=16,right=16]" };
    } else {
      elkNode.width = nodeWidth(node?.label ?? id);
      elkNode.height = NODE_HEIGHT;
    }
    return elkNode;
  };
  const edges: ElkExtendedEdge[] = [];
  for (const id of view.edges) {
    const edge = edgesById.get(id);
    if (!edge || !inView.has(edge.from) || !inView.has(edge.to) || edge.from === edge.to) continue;
    edges.push({ id, sources: [edge.from], targets: [edge.to] });
  }
  const root: ElkNode = {
    id: "root",
    layoutOptions: LAYOUT_OPTIONS,
    children: (children.get("root") ?? []).sort().map(build),
    edges,
  };
  const result = await getElk().layout(root);
  const boxes: LayoutBox[] = [];
  const visit = (node: ElkNode, offsetX: number, offsetY: number, parent: Id | undefined) => {
    for (const child of node.children ?? []) {
      const x = offsetX + (child.x ?? 0);
      const y = offsetY + (child.y ?? 0);
      const box: LayoutBox = { node: child.id, x: Math.round(x), y: Math.round(y), width: Math.round(child.width ?? 0), height: Math.round(child.height ?? 0) };
      if (parent) box.parent = parent;
      boxes.push(box);
      visit(child, x, y, child.id);
    }
  };
  visit(result, 0, 0, undefined);
  return boxes.sort((a, b) => (a.node < b.node ? -1 : a.node > b.node ? 1 : 0));
}
