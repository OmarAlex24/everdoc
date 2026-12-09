import type { CommitEvidence, Feature, FeatureDiff, FeatureDiffStatus, Id, Snapshot } from "@everdoc/ir";
import { newestFirst, type EvidenceCommit, type EvidenceIndex } from "./evidence.js";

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

/**
 * Commits evidencing a feature change. All commits reaching this function are already
 * restricted to the `base..head` range (see `diffSnapshots`), so nothing here can cite a
 * pre-base commit. Git-range commits carry touched `files`/`entities` (never `features`):
 * they are matched directly by overlap count, because the generic evidence index drops any
 * file family touched by more than a handful of in-range commits — exactly the shape of an
 * active feature. History commits match by their feature attribution, falling back to the
 * range-restricted index for entity/file overlap.
 */
function evidenceFor(feature: Feature | undefined, other: Feature | undefined, ids: Id[], files: string[], commits: readonly EvidenceCommit[], index: EvidenceIndex, max: number): CommitEvidence[] {
  const featureIds = new Set([feature?.id, other?.id].filter((id): id is Id => id !== undefined));
  const idSet = new Set(ids);
  const fileSet = new Set(files);
  const toEvidence = (commit: EvidenceCommit, match: "history" | "file"): CommitEvidence => ({ sha: commit.sha, subject: commit.subject, match, ...(commit.pr !== undefined ? { pr: commit.pr } : {}) });
  const attributed = commits
    .filter((commit) => commit.features?.some((id) => featureIds.has(id)))
    .sort(newestFirst)
    .slice(0, max)
    .map((commit) => toEvidence(commit, "history"));
  if (attributed.length > 0) return attributed;
  const overlapping = commits
    .map((commit) => {
      if (commit.files === undefined && commit.entities === undefined) return undefined;
      const fileHits = (commit.files ?? []).filter((file) => fileSet.has(file)).length;
      const entityHits = (commit.entities ?? []).filter((id) => idSet.has(id)).length;
      const hits = fileHits + entityHits;
      return hits > 0 ? { commit, hits } : undefined;
    })
    .filter((entry): entry is { commit: EvidenceCommit; hits: number } => entry !== undefined)
    .sort((a, b) => b.hits - a.hits || newestFirst(a.commit, b.commit))
    .slice(0, max)
    .map((entry) => toEvidence(entry.commit, "file"));
  if (overlapping.length > 0) return overlapping;
  return index.find({ ids, paths: [], files }, max);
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

  const bySlugHead = new Map(headFeatures.map((feature) => [feature.slug, feature]));
  for (const feature of baseFeatures) {
    const exact = unmatchedHead.get(feature.id) ?? bySlugHead.get(feature.slug);
    if (!exact || !unmatchedHead.has(exact.id)) continue;
    pairs.push({ base: feature, head: exact });
    unmatchedBase.delete(feature.id);
    unmatchedHead.delete(exact.id);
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
    const idSet = new Set(ids);
    const files = sorted(
      [...base.entities, ...head.entities]
        .filter((entity) => idSet.has(entity.id))
        .flatMap((entity) => [entity.source.path, ...(entity.usages ?? []).map((usage) => usage.path)]),
    );
    out.push({
      id: feature.id,
      slug: feature.slug,
      title: feature.title,
      ...((pair.head?.tier ?? pair.base?.tier) ? { tier: pair.head?.tier ?? pair.base?.tier } : {}),
      status,
      addedEntities,
      removedEntities,
      addedFlows,
      addedTables,
      addedStateMachines,
      headline: headline(status, addedEntities, removedEntities, addedFlows, addedTables, addedStateMachines),
      evidence: evidenceFor(pair.head, pair.base, ids, files, commits, index, maxEvidence),
    });
  }
  const rank: Record<FeatureDiffStatus, number> = { added: 0, expanded: 1, modified: 2, removed: 3 };
  const tierRank = (feature: FeatureDiff) => (feature.tier ?? "product") === "product" ? 0 : 1;
  return out.sort((a, b) => tierRank(a) - tierRank(b) || rank[a.status] - rank[b.status] || cmp(a.slug, b.slug));
}
