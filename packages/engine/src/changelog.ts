import type { ChangelogBucket, ChangelogFeatureGroup, ChangelogItem, CommitInfo, Feature, History, Id, ReleaseInfo } from "@everdoc/ir";
import type { GitRangeCommit } from "@everdoc/ir";

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

const SHARED_PATH = /(?:^|\/)(?:components\/ui|ui\/components|i18n|locales?|translations?|lockfiles?)(?:\/|$)|(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/i;
const GENERIC_PATH = /(?:^|\/)(?:src|lib|app|apps|packages|crates)(?:\/|$)/;

/** Strict semver tags only; CI/build artifact tags never define release buckets. */
export function isSemverTag(tag: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(tag);
}

function isoWeek(date: string): string {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return date.slice(0, 10);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const firstDay = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
  const week = 1 + Math.round((d.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export interface ChangelogInput {
  history: History;
  features: Feature[];
  files: ReadonlyMap<string, ReadonlyMap<Id, number>>;
  changeLog: GitRangeCommit[] | undefined;
}

function item(commit: CommitInfo): ChangelogItem {
  return {
    sha: commit.sha,
    subject: commit.subject,
    date: commit.date,
    ...(commit.pr !== undefined ? { pr: commit.pr } : {}),
    ...(commit.type ? { type: commit.type } : {}),
    ...(commit.breaking ? { breaking: true } : {}),
    ...(commit.entities?.length ? { entities: commit.entities } : {}),
  };
}

function emptyGroup(feature: Feature): ChangelogFeatureGroup {
  return { ...(feature.id ? { featureId: feature.id } : {}), slug: feature.slug, title: feature.title, ...(feature.summary ? { summary: feature.summary } : {}), breaking: [], features: [], fixes: [], other: [] };
}

function pushItem(group: ChangelogFeatureGroup, entry: ChangelogItem): void {
  if (entry.breaking) group.breaking.push(entry);
  else if (entry.type === "feat") group.features.push(entry);
  else if (entry.type === "fix" || entry.type === "perf") group.fixes.push(entry);
  else group.other.push(entry);
}

function sortGroup(group: ChangelogFeatureGroup): void {
  const sortItems = (items: ChangelogItem[]) => items.sort((a, b) => cmp(b.date, a.date) || cmp(a.sha, b.sha));
  sortItems(group.breaking);
  sortItems(group.features);
  sortItems(group.fixes);
  sortItems(group.other);
}

function impact(group: ChangelogFeatureGroup): number {
  return group.breaking.length * 100 + group.features.length * 20 + group.fixes.length * 5 + group.other.length;
}

function finalizeBucket(bucket: ChangelogBucket): ChangelogBucket {
  for (const group of bucket.groups) sortGroup(group);
  bucket.groups.sort((a, b) => impact(b) - impact(a) || cmp(a.slug, b.slug));
  bucket.platform?.sort((a, b) => cmp(b.date, a.date) || cmp(a.sha, b.sha));
  const all = [...bucket.groups.flatMap((group) => [...group.breaking, ...group.features, ...group.fixes, ...group.other]), ...(bucket.platform ?? [])];
  const seen = new Set<string>();
  const unique = all.filter((entry) => !seen.has(entry.sha) && (seen.add(entry.sha), true));
  bucket.counts = {
    commits: unique.length,
    breaking: unique.filter((entry) => entry.breaking).length,
    features: unique.filter((entry) => entry.type === "feat").length,
    fixes: unique.filter((entry) => entry.type === "fix" || entry.type === "perf").length,
  };
  return bucket;
}

/**
 * Attributes commits to features with inverse-document-frequency down-weighting and
 * constructs feature-grouped release/window buckets. Mutates only the in-memory history
 * and feature objects being assembled for this snapshot.
 */
export function buildFeatureChangelog(input: ChangelogInput): void {
  const featureById = new Map(input.features.map((feature) => [feature.id, feature]));
  const rangeBySha = new Map((input.changeLog ?? []).map((commit) => [commit.sha, commit]));
  const commitFeatures = new Map<string, Set<Id>>();
  const commitScores = new Map<string, Map<Id, number>>();

  for (const commit of input.history.commits) {
    const range = rangeBySha.get(commit.sha);
    const scores = new Map<Id, number>();
    const files = range?.files ?? [];
    // IDF: files claimed by many features, shared UI/i18n/lockfiles, and generic roots carry less evidence.
    let nonSharedFeatureFiles = 0;
    for (const file of files) {
      const attribution = input.files.get(file);
      if (!attribution) continue;
      const claimants = attribution.size;
      if (claimants === 1 && !SHARED_PATH.test(file)) nonSharedFeatureFiles++;
      const sharedPenalty = SHARED_PATH.test(file) ? 0.1 : GENERIC_PATH.test(file) ? 0.65 : 1;
      for (const [id, weight] of [...attribution].sort(([a], [b]) => cmp(a, b))) {
        const idf = 1 / (1 + Math.log(claimants));
        scores.set(id, (scores.get(id) ?? 0) + weight * idf * sharedPenalty);
      }
    }
    // Entity attribution is a fallback for shallow histories without per-file ranges.
    if (scores.size === 0 && commit.entities?.length) {
      for (const feature of input.features) {
        const overlap = commit.entities.filter((id) => feature.entities.includes(id)).length;
        if (overlap > 0) scores.set(feature.id, overlap);
      }
    }
    const ranked = [...scores].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
    const top = ranked[0]?.[1] ?? 0;
    const attributed = new Set<Id>();
    const totalScore = ranked.reduce((sum, [, score]) => sum + score, 0);
    const competing = ranked.filter(([, score]) => score >= Math.max(0.25 * top, 0.5));
    const dispersedLargeChange = nonSharedFeatureFiles > 20 && competing.length >= 2 && top < totalScore * 0.65;
    const entropy = competing.length >= 4 || dispersedLargeChange;
    if (!entropy && top > 0) {
      for (const [id, score] of ranked) {
        if (attributed.size >= 3 || score < Math.max(0.35 * top, 0.5)) break;
        attributed.add(id);
      }
    }
    commitFeatures.set(commit.sha, attributed);
    commitScores.set(commit.sha, scores);
    if (attributed.size > 0) commit.features = sorted(attributed);
    else delete commit.features;
  }

  for (const feature of input.features) {
    const recent = input.history.commits.filter((commit) => commitFeatures.get(commit.sha)?.has(feature.id)).slice(0, 5).map((commit) => ({ ...commit }));
    if (recent.length > 0) {
      feature.recentCommits = recent;
      feature.lastChangedAt = recent[0]!.date;
    } else {
      delete feature.recentCommits;
      delete feature.lastChangedAt;
    }
  }

  const buckets = new Map<string, ChangelogBucket>();
  const semverReleases = input.history.releases.filter((release) => isSemverTag(release.tag));
  const releaseBySha = new Map(semverReleases.map((release) => [release.commit, release]));
  const newestRelease = input.history.commits.map((commit) => releaseBySha.get(commit.sha)).find((release): release is ReleaseInfo => release !== undefined);
  for (const commit of input.history.commits) {
    const release = releaseBySha.get(commit.sha) ?? (newestRelease && commit.date <= newestRelease.date ? newestRelease : undefined);
    const key = release ? `release:${release.tag}` : `window:${isoWeek(commit.date)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      if (release) {
        bucket = { id: key, kind: "release", label: release.tag, date: release.date, ...(release.tag ? { tag: release.tag } : {}), ...(release.url ? { url: release.url } : {}), groups: [], counts: { commits: 0, breaking: 0, features: 0, fixes: 0 } };
      } else {
        const week = isoWeek(commit.date);
        bucket = { id: key, kind: "window", label: week, date: commit.date, from: commit.date, to: commit.date, groups: [], counts: { commits: 0, breaking: 0, features: 0, fixes: 0 } };
      }
      buckets.set(key, bucket);
    }
    if (commit.date < (bucket.from ?? commit.date)) bucket.from = commit.date;
    if (commit.date > (bucket.to ?? commit.date)) bucket.to = commit.date;
    const assigned = [...(commitFeatures.get(commit.sha) ?? [])].sort(cmp).filter((id) => featureById.has(id));
    if (assigned.length === 0) {
      (bucket.platform ??= []).push(item(commit));
      continue;
    }
    for (const id of assigned) {
      const feature = featureById.get(id)!;
      let group = bucket.groups.find((candidate) => candidate.featureId === id);
      if (!group) {
        group = emptyGroup(feature);
        bucket.groups.push(group);
      }
      pushItem(group, item(commit));
    }
  }

  input.history.changelog = [...buckets.values()]
    .map(finalizeBucket)
    .sort((a, b) => cmp(b.date, a.date) || cmp(a.id, b.id));
}
