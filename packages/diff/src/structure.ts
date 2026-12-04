import { hashValue, makeEntityId, type DocPage, type DocStatusChange, type DocsDiff, type GraphDiff, type Id, type IdSetDiff, type LayerViolation, type Role, type Snapshot } from "@groundtruth/ir";

/**
 * Layer of each role, top (0) to bottom. Dependencies are expected to point down:
 * apps and CLIs → adapters → libraries → contracts. Tooling, tests, and docs sit
 * outside the stack and are never reported.
 */
export const ROLE_LAYERS: Partial<Record<Role, number>> = {
  app: 0,
  server: 0,
  client: 0,
  web: 0,
  desktop: 0,
  mobile: 0,
  cli: 0,
  adapter: 1,
  library: 2,
  shared: 2,
  contracts: 3,
};

const WORKSPACES_VIEW = makeEntityId("view", "workspaces");

/** Workspaces-view edges that point up the layer stack. */
export function layerViolations(snapshot: Snapshot): Array<Omit<LayerViolation, "status">> {
  const view = snapshot.graph.views.find((candidate) => candidate.id === WORKSPACES_VIEW);
  if (!view) return [];
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const edges = new Map(snapshot.graph.edges.map((edge) => [edge.id, edge]));
  const out: Array<Omit<LayerViolation, "status">> = [];
  for (const id of view.edges) {
    const edge = edges.get(id);
    if (!edge) continue;
    const fromRole = nodes.get(edge.from)?.role;
    const toRole = nodes.get(edge.to)?.role;
    if (!fromRole || !toRole) continue;
    const fromLayer = ROLE_LAYERS[fromRole];
    const toLayer = ROLE_LAYERS[toRole];
    if (fromLayer === undefined || toLayer === undefined || fromLayer <= toLayer) continue;
    out.push({ edge: edge.id, from: edge.from, to: edge.to, fromRole, toRole });
  }
  return out.sort((a, b) => compare(a.edge, b.edge));
}

export function diffGraph(base: Snapshot, head: Snapshot): GraphDiff {
  const nodes = idSets(base.graph.nodes, head.graph.nodes);
  const edges = idSets(base.graph.edges, head.graph.edges);
  const before = new Map(layerViolations(base).map((violation) => [violation.edge, violation]));
  const after = new Map(layerViolations(head).map((violation) => [violation.edge, violation]));
  const violations: LayerViolation[] = [];
  for (const [edge, violation] of after) violations.push({ ...violation, status: before.has(edge) ? "persisting" : "introduced" });
  for (const [edge, violation] of before) if (!after.has(edge)) violations.push({ ...violation, status: "resolved" });
  const order = { introduced: 0, persisting: 1, resolved: 2 } as const;
  violations.sort((a, b) => order[a.status] - order[b.status] || compare(a.edge, b.edge));
  return { nodesAdded: nodes.added, nodesRemoved: nodes.removed, edgesAdded: edges.added, edgesRemoved: edges.removed, layerViolations: violations };
}

export function diffFlows(base: Snapshot, head: Snapshot): IdSetDiff {
  // Hop structure only: source lines shift on unrelated edits and would flag every flow.
  const fingerprint = (flow: Snapshot["flows"][number]) =>
    hashValue({
      steps: flow.steps.map((step) => [step.from, step.to, step.via ?? null, step.entity ?? null, !!step.unresolved]),
      completeness: flow.completeness ?? null,
      trigger: flow.trigger,
    });
  const before = new Map(base.flows.map((flow) => [flow.id, fingerprint(flow)]));
  const after = new Map(head.flows.map((flow) => [flow.id, fingerprint(flow)]));
  return {
    added: [...after.keys()].filter((id) => !before.has(id)).sort(compare),
    removed: [...before.keys()].filter((id) => !after.has(id)).sort(compare),
    modified: [...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id)).sort(compare),
  };
}

const MAX_DRIFT = 5;

export function diffDocs(base: Snapshot, head: Snapshot): DocsDiff {
  const before = new Map(base.docs.map((page) => [page.id, page]));
  const after = new Map(head.docs.map((page) => [page.id, page]));
  const becameStale: DocStatusChange[] = [];
  const fixed: DocStatusChange[] = [];
  const isFresh = (page: DocPage) => page.status === undefined || page.status === "fresh";
  for (const [id, page] of [...after].sort(([a], [b]) => compare(a, b))) {
    const old = before.get(id);
    if (!old) continue;
    const entry: DocStatusChange = { id, path: page.path, title: page.title };
    if (old.status) entry.before = old.status;
    if (page.status) entry.after = page.status;
    if (isFresh(old) && !isFresh(page)) becameStale.push({ ...entry, drift: page.drift.slice(0, MAX_DRIFT) });
    else if (!isFresh(old) && isFresh(page)) fixed.push(entry);
  }
  return {
    added: [...after.keys()].filter((id) => !before.has(id)).sort(compare),
    removed: [...before.keys()].filter((id) => !after.has(id)).sort(compare),
    becameStale,
    fixed,
  };
}

function idSets(before: ReadonlyArray<{ id: Id }>, after: ReadonlyArray<{ id: Id }>): { added: Id[]; removed: Id[] } {
  const x = new Set(before.map((item) => item.id));
  const y = new Set(after.map((item) => item.id));
  return { added: [...y].filter((id) => !x.has(id)).sort(compare), removed: [...x].filter((id) => !y.has(id)).sort(compare) };
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
