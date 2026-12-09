import type { ChangelogBucket, ChangelogFeatureGroup, ChangelogItem, CommitInfo, Feature, History, Id } from "@everdoc/ir";
import { compareVersions } from "./resolve.js";
import { containsTokenPhrase, normalizeFeatureFlagStem, SHARED_IMPLEMENTATION_FILE, singularizeDomainStem } from "./features.js";
import type { ChangeRecord } from "./history.js";

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(cmp);
}

/** Milliseconds of an ISO-8601 instant; NaN-safe fallback keeps ordering deterministic. */
function instant(iso: string): number {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? time : 0;
}

/** Newest first by UTC instant, never by lexicographic text (offsets differ). */
function newestFirst(a: { date: string; sha: string }, b: { date: string; sha: string }): number {
  return instant(b.date) - instant(a.date) || cmp(a.sha, b.sha);
}

const SHARED_PATH = SHARED_IMPLEMENTATION_FILE;
const GENERIC_PATH = /(?:^|\/)(?:src|lib|app|apps|packages|crates)(?:\/|$)/;

/** Strict semver tags only; CI/build artifact tags never define release buckets. */
export function isSemverTag(tag: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(tag);
}

/** ISO-8601 week key (`YYYY-Www`) of an instant, computed strictly in UTC. */
export function isoWeek(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso.slice(0, 10);
  const d = new Date(time);
  const day = (d.getUTCDay() + 6) % 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const firstDay = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export interface ChangelogInput {
  history: History;
  features: readonly Feature[];
  files: ReadonlyMap<string, ReadonlyMap<Id, number>>;
  changeLog: readonly ChangeRecord[] | undefined;
  /**
   * Commit SHA → first release tag containing it, computed from real git ancestry. When
   * present this is authoritative; without it (synthetic inputs, no git) bucketing falls
   * back to positional/instant boundaries.
   */
  releaseMembership?: ReadonlyMap<string, string>;
}

export interface ChangelogResult {
  /** Commits with feature attribution applied (new array; inputs are never mutated). */
  commits: CommitInfo[];
  /** Features with `recentCommits`/`lastChangedAt` applied (new array). */
  features: Feature[];
  changelog: ChangelogBucket[];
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
  return { featureId: feature.id, slug: feature.slug, title: feature.title, ...(feature.summary ? { summary: feature.summary } : {}), ...(feature.tier ? { tier: feature.tier } : {}), breaking: [], features: [], fixes: [], other: [] };
}

function pushItem(group: ChangelogFeatureGroup, entry: ChangelogItem): void {
  if (entry.breaking) group.breaking.push(entry);
  else if (entry.type === "feat") group.features.push(entry);
  else if (entry.type === "fix") group.fixes.push(entry);
  else group.other.push(entry);
}

function sortGroup(group: ChangelogFeatureGroup): void {
  const sortItems = (items: ChangelogItem[]) => items.sort(newestFirst);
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
  bucket.platform?.sort(newestFirst);
  const all = [...bucket.groups.flatMap((group) => [...group.breaking, ...group.features, ...group.fixes, ...group.other]), ...(bucket.platform ?? [])];
  const seen = new Set<string>();
  const unique = all.filter((entry) => !seen.has(entry.sha) && (seen.add(entry.sha), true));
  bucket.counts = {
    commits: unique.length,
    breaking: unique.filter((entry) => entry.breaking).length,
    features: unique.filter((entry) => entry.type === "feat").length,
    fixes: unique.filter((entry) => entry.type === "fix").length,
  };
  return bucket;
}

interface ReleaseBoundary {
  tag: string;
  date: string;
  /** Index in the newest-first commit list at which this release's ancestry starts. */
  position: number;
  previousTag?: string;
  url?: string;
}

/**
 * Orders semver releases oldest-first and computes, for each, where its ancestry begins in
 * the newest-first commit list. Tags naming a non-merge commit use its exact position; tags
 * on merge commits (absent from the `--no-merges` list) fall back to the first commit whose
 * UTC instant is at or before the tag instant.
 */
function releaseBoundaries(history: History): ReleaseBoundary[] {
  const releases = history.releases
    .filter((release) => isSemverTag(release.tag))
    .sort((a, b) => compareVersions(a.tag.replace(/^v/, ""), b.tag.replace(/^v/, "")) || instant(a.date) - instant(b.date) || cmp(a.tag, b.tag));
  const positionBySha = new Map(history.commits.map((commit, index) => [commit.sha, index]));
  return releases.map((release) => {
    const exact = positionBySha.get(release.commit);
    let position = exact;
    if (position === undefined) {
      const tagInstant = instant(release.date);
      position = history.commits.findIndex((commit) => instant(commit.date) <= tagInstant);
      if (position === -1) position = history.commits.length;
    }
    return { tag: release.tag, date: release.date, position, ...(release.previousTag ? { previousTag: release.previousTag } : {}), ...(release.url ? { url: release.url } : {}) };
  });
}

/**
 * Attributes commits to features with inverse-document-frequency down-weighting and constructs
 * feature-grouped release/window buckets. Pure: returns new structures, never mutates inputs.
 */
export function buildFeatureChangelog(input: ChangelogInput): ChangelogResult {
  const featureById = new Map(input.features.map((feature) => [feature.id, feature]));
  const rangeBySha = new Map((input.changeLog ?? []).map((commit) => [commit.sha, commit]));
  const commitFeatures = new Map<string, Set<Id>>();
  const flagPhrases = new Map<Id, string[][]>();
  for (const feature of input.features) {
    for (const seed of feature.seeds) {
      if (seed.kind !== "feature-flag") continue;
      const stem = normalizeFeatureFlagStem(seed.value);
      if (!stem?.includes("-")) continue;
      const phrases = flagPhrases.get(feature.id) ?? [];
      phrases.push(stem.split("-"));
      if (feature.slug.includes("-") && feature.slug !== stem) phrases.push(feature.slug.split("-"));
      flagPhrases.set(feature.id, phrases);
    }
  }
  const subjectTokens = (subject: string): string[] => subject.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((token) => singularizeDomainStem(token));
  const phraseEligible = (commit: CommitInfo, files: readonly string[]): boolean => {
    if (commit.type === "docs" || commit.type === "ci" || commit.type === "chore" || commit.type === "build") return false;
    return files.some((file) => /\.(?:ts|tsx|js|jsx|mts|cts|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte)$/.test(file) && !/(?:^|\/)docs?(?:\/|$)|\.mdx?$/.test(file));
  };

  const commits: CommitInfo[] = input.history.commits.map((commit) => {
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
    // A multi-token flag phrase in the commit subject is explicit product evidence
    // (`feat: add board group administration`), independent of which files the commit touched.
    const tokens = subjectTokens(commit.subject);
    if (phraseEligible(commit, files)) {
      for (const [featureId, phrases] of flagPhrases) {
        if (phrases.some((phrase) => containsTokenPhrase(tokens, phrase.join("-")))) scores.set(featureId, (scores.get(featureId) ?? 0) + 8);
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
    const next: CommitInfo = { ...commit };
    if (attributed.size > 0) next.features = sorted(attributed);
    else delete next.features;
    return next;
  });

  const features: Feature[] = input.features.map((feature) => {
    const recent = commits.filter((commit) => commitFeatures.get(commit.sha)?.has(feature.id)).slice(0, 5).map((commit) => ({ ...commit }));
    const next: Feature = { ...feature };
    if (recent.length > 0) {
      next.recentCommits = recent;
      next.lastChangedAt = recent[0]!.date;
    } else {
      delete next.recentCommits;
      delete next.lastChangedAt;
    }
    return next;
  });

  const boundaries = releaseBoundaries(input.history);
  const releaseByTag = new Map(input.history.releases.map((release) => [release.tag, release]));
  const buckets = new Map<string, ChangelogBucket>();
  for (const [index, commit] of input.history.commits.entries()) {
    // The first (oldest) release whose ancestry contains this commit. Real git ancestry is
    // authoritative when available; otherwise positions in the newest-first list decide.
    let boundary: ReleaseBoundary | undefined;
    if (input.releaseMembership) {
      const tag = input.releaseMembership.get(commit.sha);
      if (tag) {
        const release = releaseByTag.get(tag);
        if (release) boundary = { tag, date: release.date, position: -1, ...(release.previousTag ? { previousTag: release.previousTag } : {}), ...(release.url ? { url: release.url } : {}) };
      }
    } else {
      boundary = boundaries.find((candidate) => index >= candidate.position);
    }
    const key = boundary ? `release:${boundary.tag}` : `window:${isoWeek(commit.date)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      if (boundary) {
        bucket = { id: key, kind: "release", label: boundary.tag, date: boundary.date, tag: boundary.tag, ...(boundary.previousTag ? { previousTag: boundary.previousTag } : {}), ...(boundary.url ? { url: boundary.url } : {}), groups: [], counts: { commits: 0, breaking: 0, features: 0, fixes: 0 } };
      } else {
        const week = isoWeek(commit.date);
        bucket = { id: key, kind: "window", label: week, date: commit.date, groups: [], counts: { commits: 0, breaking: 0, features: 0, fixes: 0 } };
      }
      buckets.set(key, bucket);
    }
    if (!bucket.from || instant(commit.date) < instant(bucket.from)) bucket.from = commit.date;
    if (!bucket.to || instant(commit.date) > instant(bucket.to)) bucket.to = commit.date;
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

  const changelog = [...buckets.values()]
    .map(finalizeBucket)
    .sort((a, b) => instant(b.date) - instant(a.date) || cmp(a.id, b.id));

  // Group `status` stays unset: a truncated commit window cannot prove a feature is new, and
  // AGENTS.md forbids guessed output. Real new/updated/removed states come from snapshot
  // diffs (`diffFeatures`), which compare actual bases.
  return { commits, features, changelog };
}
