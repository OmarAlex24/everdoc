import {
  computeReadingOrder,
  findOrphanContracts,
  layerViolations,
  type CoChange,
  type CoChangeScope,
  type CommitRef,
  type Hotspot,
  type Id,
  type Insights,
  type Snapshot,
} from "@groundtruth/ir";
import { parseConventional, type ChangeRecord } from "./history.js";

/** Non-merge commits analyzed for hotspots and co-change pairs, newest first from the snapshot commit. */
export const INSIGHTS_WINDOW_COMMITS = 2000;
/** A fix this soon after an earlier fix or revert of the same target counts as a follow-up (fix-of-fix). */
export const FOLLOW_UP_WINDOW_MS = 48 * 60 * 60 * 1000;
/** Commits touching more files (mass renames, formatting, dependency bumps) are ignored for co-change. */
export const MAX_CO_CHANGE_FILES = 40;
/** Commits touching more workspaces are ignored for workspace co-change. */
export const MAX_CO_CHANGE_WORKSPACES = 8;
export const MIN_CO_CHANGE_COUNT = 3;
export const MIN_CO_CHANGE_CONFIDENCE = 0.5;

/**
 * Source files considered for file hotspots and co-change pairs. Data and docs files (JSON,
 * YAML, Markdown, translations, lockfiles) change alongside fixes without causing them.
 */
export const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|go|rs|java|kt|kts|swift|rb|php|cs|fs|scala|c|cc|cpp|cxx|h|hh|hpp|m|mm|dart|ex|exs|erl|clj|lua|zig|sol|css|scss|sass|less|sql|graphql|gql|proto|prisma)$/i;
/** A file appears in at most this many stored co-change pairs, so one tightly knit group cannot fill the list. */
const MAX_PAIRS_PER_FILE = 3;
const MAX_SAMPLES = 5;
const LIMITS = { files: 25, workspaces: 15, entities: 20, fileCoChanges: 40, workspaceCoChanges: 20 } as const;
const MAX_ENTITY_HOTSPOTS_PER_FILE = 3;

export type CommitClass = "fix" | "revert" | "other";

/**
 * Classifies a commit subject: reverts (`revert: ...`, `Revert "..."`), fixes (conventional
 * `fix`/`hotfix`/`bugfix` types, subjects starting with "fix", "fixes", "fixed", "hotfix", or
 * containing "hotfix"), or anything else.
 */
export function classifyCommit(subject: string, body = ""): CommitClass {
  if (/^revert\b/i.test(subject.trim())) return "revert";
  const { type } = parseConventional(subject, body);
  if (type === "fix" || type === "hotfix" || type === "bugfix") return "fix";
  if (/^(?:hot|bug)?fix(?:e[sd])?\b/i.test(subject.trim()) || /\bhotfix\b/i.test(subject)) return "fix";
  return "other";
}

export interface ChangeAnalysisInput {
  /** Commits newest first, as returned by `readChangeLog`. */
  records: readonly ChangeRecord[];
  /** Paths that count as files (tracked at the snapshot commit and not excluded by the config). */
  isFile(path: string): boolean;
  workspaceOf(path: string): Id | undefined;
  /** Entities defined in each file. */
  entitiesByFile: ReadonlyMap<string, readonly Id[]>;
  /** Static file imports (`from` → `to`), for the `hiddenCoupling` flag of file pairs. */
  fileImports: Iterable<{ from: string; to: string }>;
  /** Workspace → workspaces it depends on, for the `hiddenCoupling` flag of workspace pairs. */
  workspaceDeps: ReadonlyMap<Id, ReadonlySet<Id>>;
}

class Tally {
  total = 0;
  fixes = 0;
  reverts = 0;
  followUps = 0;
  lastBad: number | undefined;
  samples: CommitRef[] = [];
}

const round = (value: number) => Math.round(value * 1000) / 1000;

function commitRef(record: ChangeRecord): CommitRef {
  const { pr } = parseConventional(record.subject, record.body);
  return { sha: record.sha, subject: record.subject, date: record.date, ...(pr !== undefined ? { pr } : {}) };
}

/**
 * Bug hotspots (files, workspaces, entities) and co-change pairs over a commit window. Pure and
 * deterministic: the same records and lookups always produce the same result.
 */
export function analyzeChanges(input: ChangeAnalysisInput): Pick<Insights, "window" | "hotspots" | "coChanges"> {
  const files = new Map<string, Tally>();
  const workspaces = new Map<Id, Tally>();
  const entities = new Map<Id, Tally>();
  const tally = (map: Map<string, Tally>, id: string) => {
    let entry = map.get(id);
    if (!entry) map.set(id, (entry = new Tally()));
    return entry;
  };
  const pairFiles = new Map<string, Tally>();
  const pairWorkspaces = new Map<string, Tally>();
  const pairs = new Map<string, { count: number; samples: CommitRef[] }>();
  let fixes = 0;
  let reverts = 0;

  // Oldest first, so follow-up fixes see the fixes before them.
  for (const record of [...input.records].reverse()) {
    const kind = classifyCommit(record.subject, record.body);
    if (kind === "fix") fixes++;
    if (kind === "revert") reverts++;
    const time = Date.parse(record.date);
    const ref = commitRef(record);
    const touched = [...new Set(record.files.filter((path) => input.isFile(path)))].sort();
    const touchedWorkspaces = [...new Set(touched.map((path) => input.workspaceOf(path)).filter((id): id is Id => id !== undefined))].sort();
    const touchedEntities = [...new Set(touched.flatMap((path) => input.entitiesByFile.get(path) ?? []))].sort();
    const count = (entry: Tally) => {
      entry.total++;
      if (kind === "other") return;
      if (kind === "fix") {
        entry.fixes++;
        if (entry.lastBad !== undefined && Math.abs(time - entry.lastBad) <= FOLLOW_UP_WINDOW_MS) entry.followUps++;
      } else {
        entry.reverts++;
      }
      entry.lastBad = time;
      entry.samples.push(ref);
      if (entry.samples.length > MAX_SAMPLES) entry.samples.shift();
    };
    for (const path of touched) count(tally(files, path));
    for (const id of touchedWorkspaces) count(tally(workspaces, id));
    for (const id of touchedEntities) count(tally(entities, id));

    const addPairs = (scope: CoChangeScope, ids: string[], totals: Map<string, Tally>, max: number) => {
      if (ids.length > max) return;
      for (const id of ids) tally(totals, id).total++;
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const key = `${scope}\0${ids[i]}\0${ids[j]}`;
          let entry = pairs.get(key);
          if (!entry) pairs.set(key, (entry = { count: 0, samples: [] }));
          entry.count++;
          entry.samples.push(ref);
          if (entry.samples.length > MAX_SAMPLES) entry.samples.shift();
        }
      }
    };
    addPairs("file", touched, pairFiles, MAX_CO_CHANGE_FILES);
    addPairs("workspace", touchedWorkspaces, pairWorkspaces, MAX_CO_CHANGE_WORKSPACES);
  }

  const toHotspot = (id: string, entry: Tally, workspace?: Id): Hotspot => ({
    id,
    ...(workspace ? { workspace } : {}),
    totalCommits: entry.total,
    fixCount: entry.fixes,
    revertCount: entry.reverts,
    followUpFixes: entry.followUps,
    fixDensity: round(entry.fixes / entry.total),
    samples: [...entry.samples].reverse(),
  });
  const rank = (a: Hotspot, b: Hotspot) => b.fixCount - a.fixCount || b.revertCount - a.revertCount || b.totalCommits - a.totalCommits || b.fixDensity - a.fixDensity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const bad = (entry: Tally) => entry.fixes + entry.reverts;

  const fileHotspots = [...files]
    .filter(([, entry]) => bad(entry) >= 2)
    .map(([path, entry]) => toHotspot(path, entry, input.workspaceOf(path)))
    .sort(rank)
    .slice(0, LIMITS.files);
  const workspaceHotspots = [...workspaces]
    .filter(([, entry]) => bad(entry) >= 1)
    .map(([id, entry]) => toHotspot(id, entry))
    .sort(rank)
    .slice(0, LIMITS.workspaces);
  const fileOfEntity = new Map<Id, string>();
  for (const [path, ids] of input.entitiesByFile) for (const id of ids) if (!fileOfEntity.has(id)) fileOfEntity.set(id, path);
  const perFile = new Map<string, number>();
  const entityHotspots = [...entities]
    .filter(([, entry]) => bad(entry) >= 2)
    .map(([id, entry]) => toHotspot(id, entry, input.workspaceOf(fileOfEntity.get(id) ?? "")))
    .sort(rank)
    .filter((spot) => {
      const file = fileOfEntity.get(spot.id) ?? "";
      const seen = perFile.get(file) ?? 0;
      perFile.set(file, seen + 1);
      return seen < MAX_ENTITY_HOTSPOTS_PER_FILE;
    })
    .slice(0, LIMITS.entities);

  const imports = new Set<string>();
  for (const edge of input.fileImports) imports.add(`${edge.from}\0${edge.to}`);
  const coChanges: CoChange[] = [];
  for (const [key, entry] of pairs) {
    const [scope, a, b] = key.split("\0") as [CoChangeScope, string, string];
    if (entry.count < MIN_CO_CHANGE_COUNT) continue;
    const totals = scope === "file" ? pairFiles : pairWorkspaces;
    const commitsA = totals.get(a)?.total ?? entry.count;
    const commitsB = totals.get(b)?.total ?? entry.count;
    const confidence = round(entry.count / Math.min(commitsA, commitsB));
    if (confidence < MIN_CO_CHANGE_CONFIDENCE) continue;
    const linked = scope === "file" ? imports.has(`${a}\0${b}`) || imports.has(`${b}\0${a}`) : (input.workspaceDeps.get(a)?.has(b) ?? false) || (input.workspaceDeps.get(b)?.has(a) ?? false);
    coChanges.push({ scope, a, b, coChangeCount: entry.count, commitsA, commitsB, confidence, hiddenCoupling: !linked, samples: [...entry.samples].reverse() });
  }
  const rankPair = (x: CoChange, y: CoChange) => y.coChangeCount - x.coChangeCount || y.confidence - x.confidence || (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0);
  const appearances = new Map<string, number>();
  const filePairs = coChanges
    .filter((pair) => pair.scope === "file")
    .sort(rankPair)
    .filter((pair) => {
      if ((appearances.get(pair.a) ?? 0) >= MAX_PAIRS_PER_FILE || (appearances.get(pair.b) ?? 0) >= MAX_PAIRS_PER_FILE) return false;
      appearances.set(pair.a, (appearances.get(pair.a) ?? 0) + 1);
      appearances.set(pair.b, (appearances.get(pair.b) ?? 0) + 1);
      return true;
    })
    .slice(0, LIMITS.fileCoChanges);
  const workspacePairs = coChanges.filter((pair) => pair.scope === "workspace").sort(rankPair).slice(0, LIMITS.workspaceCoChanges);

  const newest = input.records[0];
  const oldest = input.records[input.records.length - 1];
  return {
    window: { commits: input.records.length, fixes, reverts, ...(oldest ? { from: oldest.date } : {}), ...(newest ? { to: newest.date } : {}) },
    hotspots: { files: fileHotspots, workspaces: workspaceHotspots, entities: entityHotspots },
    coChanges: [...filePairs, ...workspacePairs],
  };
}

/**
 * Every insight of a snapshot: hotspots and co-change pairs from `changes` (omit them when no git
 * history is available), plus orphan contracts, layer violations, and the reading order from the IR.
 */
export function computeInsights(snapshot: Snapshot, changes?: Pick<Insights, "window" | "hotspots" | "coChanges">): Insights {
  return {
    window: changes?.window ?? { commits: 0, fixes: 0, reverts: 0 },
    hotspots: changes?.hotspots ?? { files: [], workspaces: [], entities: [] },
    coChanges: changes?.coChanges ?? [],
    orphans: findOrphanContracts(snapshot),
    layerViolations: layerViolations(snapshot),
    readingOrder: computeReadingOrder(snapshot),
  };
}

