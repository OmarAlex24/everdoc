import { hashValue, layerViolations, type DocPage, type DocStatusChange, type DocsDiff, type GraphDiff, type Id, type IdSetDiff, type LayerViolation, type Snapshot } from "@groundtruth/ir";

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
