import type { CommitEvidence, Feature, FeatureDiff, FeatureDiffStatus, Id, Snapshot } from "@everdoc/ir";
import type { EvidenceCommit, EvidenceIndex } from "./evidence.js";

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

function overlap(a: readonly string[], b: readonly string[]): { score: number; count: number } {
  const aa = new Set(a);
  const bb = new Set(b);
  const count = [...aa].filter((id) => bb.has(id)).length;
  return { score: count / Math.max(1, Math.min(aa.size, bb.size)), count };
}

function newestFirst(a: EvidenceCommit, b: EvidenceCommit): number {
  return cmp(b.date, a.date) || cmp(a.sha, b.sha);
}

function evidenceFor(feature: Feature | undefined, other: Feature | undefined, ids: Id[], commits: readonly EvidenceCommit[], index: EvidenceIndex, max: number): CommitEvidence[] {
  const featureIds = new Set([feature?.id, other?.id].filter((id): id is Id => id !== undefined));
  const direct = commits
    .filter((commit) => commit.features?.some((id) => featureIds.has(id)))
    .sort(newestFirst)
    .slice(0, max)
    .map((commit) => ({ sha: commit.sha, subject: commit.subject, match: "history" as const, ...(commit.pr !== undefined ? { pr: commit.pr } : {}) }));
  if (direct.length > 0) return direct;
  return index.find({ ids, paths: [], files: [] }, max);
}

function plural(count: number, singular: string, pluralText = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralText}`;
}

function headline(status: FeatureDiffStatus, addedEntities: Id[], removedEntities: Id[], addedFlows: Id[], addedTables: Id[], addedStateMachines: Id[]): string {
  if (status === "added") return "feature added";
  if (status === "removed") return "feature removed";
  const parts = [
    ...(addedEntities.length ? [`+${plural(addedEntities.length, "entity", "entities")}`] : []),
    ...(removedEntities.length ? [`-${plural(removedEntities.length, "entity", "entities")}`] : []),
    ...(addedTables.length ? [`+${plural(addedTables.length, "table")}`] : []),
    ...(addedStateMachines.length ? [`+${plural(addedStateMachines.length, "state machine")}`] : []),
    ...(addedFlows.length ? [`+${plural(addedFlows.length, "flow")}`] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : "feature modified";
}

/** Compares vertical features by stable slug/ID, with entity-overlap fallback for renamed slugs. */
export function diffFeatures(base: Snapshot, head: Snapshot, index: EvidenceIndex, commits: readonly EvidenceCommit[], maxEvidence = 5): FeatureDiff[] {
  const baseFeatures = base.features ?? [];
  const headFeatures = head.features ?? [];
  const unmatchedBase = new Map(baseFeatures.map((feature) => [feature.id, feature]));
  const unmatchedHead = new Map(headFeatures.map((feature) => [feature.id, feature]));
  const pairs: Array<{ base?: Feature; head?: Feature }> = [];

  const bySlugBase = new Map(baseFeatures.map((feature) => [feature.slug, feature]));
  const bySlugHead = new Map(headFeatures.map((feature) => [feature.slug, feature]));
  for (const feature of baseFeatures) {
    const exact = unmatchedHead.get(feature.id) ?? bySlugHead.get(feature.slug);
    if (!exact || !unmatchedHead.has(exact.id)) continue;
    pairs.push({ base: feature, head: exact });
    unmatchedBase.delete(feature.id);
    unmatchedHead.delete(exact.id);
  }
  for (const feature of headFeatures.filter((candidate) => unmatchedHead.has(candidate.id))) {
    const exact = bySlugBase.get(feature.slug);
    if (!exact || !unmatchedBase.has(exact.id)) continue;
    pairs.push({ base: exact, head: feature });
    unmatchedBase.delete(exact.id);
    unmatchedHead.delete(feature.id);
  }

  // Renamed-slug fallback: choose the strongest deterministic entity overlap at or above 35%.
  for (const headFeature of [...unmatchedHead.values()].sort((a, b) => cmp(a.slug, b.slug))) {
    let best: Feature | undefined;
    let bestScore = 0;
    for (const baseFeature of [...unmatchedBase.values()].sort((a, b) => cmp(a.slug, b.slug))) {
      const { score, count } = overlap(baseFeature.entities, headFeature.entities);
      // A single shared schema is too weak to prove a rename: schemas are often generic kernels.
      if (count < 2) continue;
      if (score > bestScore || (score === bestScore && best && cmp(baseFeature.slug, best.slug) < 0)) {
        best = baseFeature;
        bestScore = score;
      }
    }
    if (best && bestScore >= 0.35) {
      pairs.push({ base: best, head: headFeature });
      unmatchedBase.delete(best.id);
      unmatchedHead.delete(headFeature.id);
    }
  }
  for (const feature of unmatchedHead.values()) pairs.push({ head: feature });
  for (const feature of unmatchedBase.values()) pairs.push({ base: feature });

  const out: FeatureDiff[] = [];
  for (const pair of pairs) {
    const feature = (pair.head ?? pair.base) as Feature;
    const baseEntities = new Set(pair.base?.entities ?? []);
    const headEntities = new Set(pair.head?.entities ?? []);
    const addedEntities = sorted([...headEntities].filter((id) => !baseEntities.has(id)));
    const removedEntities = sorted([...baseEntities].filter((id) => !headEntities.has(id)));
    const setDiff = (a: readonly Id[] | undefined, b: readonly Id[] | undefined) => {
      const before = new Set(a ?? []);
      return sorted((b ?? []).filter((id) => !before.has(id)));
    };
    const addedFlows = setDiff(pair.base?.flows, pair.head?.flows);
    const addedTables = setDiff(pair.base?.tables, pair.head?.tables);
    const addedStateMachines = setDiff(pair.base?.stateMachines, pair.head?.stateMachines);
    let status: FeatureDiffStatus;
    if (!pair.base) status = "added";
    else if (!pair.head) status = "removed";
    else if (addedEntities.length + addedFlows.length + addedTables.length + addedStateMachines.length > 0) status = "expanded";
    else if (removedEntities.length > 0 || pair.base.title !== pair.head.title || pair.base.summary !== pair.head.summary || cmp(pair.base.modules.join("\0"), pair.head.modules.join("\0")) !== 0) status = "modified";
    else continue;
    const ids = sorted([...(pair.base?.entities ?? []), ...(pair.head?.entities ?? [])]);
    out.push({
      id: feature.id,
      slug: feature.slug,
      title: feature.title,
      status,
      addedEntities,
      removedEntities,
      addedFlows,
      addedTables,
      addedStateMachines,
      headline: headline(status, addedEntities, removedEntities, addedFlows, addedTables, addedStateMachines),
      evidence: evidenceFor(pair.head, pair.base, ids, commits, index, maxEvidence),
    });
  }
  const rank: Record<FeatureDiffStatus, number> = { added: 0, expanded: 1, modified: 2, removed: 3 };
  return out.sort((a, b) => rank[a.status] - rank[b.status] || cmp(a.slug, b.slug));
}
