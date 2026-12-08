import {
  REF_ENTITY_KINDS,
  SCHEMA_VERSION,
  refEntityKindLabel as kindLabel,
  type DiffSeverity,
  type DiffSide,
  type DiffSummary,
  type EntityChange,
  type EntityChangeOp,
  type EntityOpCounts,
  type FieldChange,
  type FindingsDiff,
  type Id,
  type RefEntity,
  type RefEntityKind,
  type SchemaEntity,
  type Snapshot,
  type SnapshotDiff,
} from "@everdoc/ir";
import { compareEntities, entityTier, roleLookup, signatureHash, type Tier } from "./entities.js";
import { diffFeatures } from "./features.js";
import { EvidenceIndex, type EvidenceCommit } from "./evidence.js";
import { buildReleaseNotes, countChange, countCommit, emptyCounts, formatHeadline } from "./notes.js";
import { capSeverity, maxSeverity, SEVERITY_RANK, ShapeComparer } from "./shape.js";
import { compare, diffDocs, diffFlows, diffGraph } from "./structure.js";

export interface DiffOptions {
  /**
   * Commits between the two snapshots, newest first: `collectGitRangeCommits(...)` from
   * `@everdoc/engine` for full `base..head` evidence. Defaults to `head.history.commits`
   * (commits since the head channel's previous release).
   */
  commits?: readonly EvidenceCommit[];
  /** Same aliases as the `subsystems.alias` config. */
  subsystems?: { alias?: Record<string, string> };
  /** Evidence commits kept per entity change. Default 5. */
  maxEvidence?: number;
  /** Field changes kept per entity change (most severe first). Default 40. */
  maxFieldChanges?: number;
}

interface Pending {
  op: EntityChangeOp;
  base?: RefEntity;
  head?: RefEntity;
  fieldChanges: FieldChange[];
  refs: string[];
}

const OP_ORDER: Record<EntityChangeOp, number> = { removed: 0, renamed: 1, moved: 2, modified: 3, added: 4 };
const KIND_ORDER = new Map<RefEntityKind, number>(REF_ENTITY_KINDS.map((kind, index) => [kind, index]));
const MAX_REASONS = 8;

/**
 * Structural, deterministic diff between two snapshots: entity changes with rename/move
 * detection and breaking-change classification, graph/flow/doc changes, commit evidence,
 * and per-subsystem release notes. Pure function of its inputs (no I/O, no LLM).
 */
export function diffSnapshots(base: Snapshot, head: Snapshot, options: DiffOptions = {}): SnapshotDiff {
  const shapes = comparer(base, head);
  const pending = matchEntities(base, head, shapes);
  // History-path commits are evidence only when strictly newer than the base snapshot:
  // anything at or before base.meta.committedAt can never evidence a base..head change, so
  // it is excluded before the evidence index is even built.
  const baseInstant = Date.parse(base.meta.committedAt ?? "");
  const inRange = (commit: EvidenceCommit): boolean => {
    if (!Number.isFinite(baseInstant)) return true;
    const time = Date.parse(commit.date);
    return !Number.isFinite(time) || time > baseInstant;
  };
  const commits: readonly EvidenceCommit[] = (options.commits ?? head.history?.commits ?? []).filter((commit) => (commit as EvidenceCommit).files !== undefined || inRange(commit));
  const source: SnapshotDiff["commits"]["source"] = options.commits ? (options.commits.some((commit) => commit.files !== undefined) ? "git" : "history") : commits.length > 0 ? "history" : "none";
  const index = new EvidenceIndex(commits);
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const baseRoles = roleLookup(base);
  const headRoles = roleLookup(head);
  const schemaPaths = schemaSources(base, head);
  const workspaces = new Map([...base.workspaces, ...head.workspaces].map((workspace) => [workspace.id, workspace]));
  const alias = options.subsystems?.alias ?? {};
  const maxFieldChanges = options.maxFieldChanges ?? 40;

  const changes: EntityChange[] = pending.map((item) => {
    const entity = (item.head ?? item.base) as RefEntity;
    const tier = entityTier(entity, item.head ? headRoles : baseRoles);
    const fieldChanges = [...item.fieldChanges].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compare(a.path, b.path));
    const { severity, reasons } = classify(item, tier, fieldChanges, workspaces);
    const change: EntityChange = {
      id: entity.id,
      kind: entity.kind,
      name: entity.name,
      op: item.op,
      severity,
      breaking: severity === "breaking",
      reasons,
      fieldChanges: fieldChanges.slice(0, maxFieldChanges),
      source: entity.source,
      evidence: [],
    };
    if (item.base && item.head && item.base.id !== item.head.id) {
      change.previousId = item.base.id;
      if (item.op === "renamed") change.renamedFrom = item.base.id;
    }
    if (item.op === "moved" && item.base?.workspace) change.movedFrom = item.base.workspace;
    if (entity.workspace) change.owner = entity.workspace;
    if (fieldChanges.length > maxFieldChanges) change.reasons.push(`+${fieldChanges.length - maxFieldChanges} more field changes`);
    change.evidence = index.find(
      {
        ids: [...new Set([item.base?.id, item.head?.id].filter((id): id is Id => !!id))],
        ...(item.base ? { base: item.base } : {}),
        ...(item.head ? { head: item.head } : {}),
        paths: fieldChanges.map((field) => field.path),
        files: item.refs.flatMap((ref) => schemaPaths.get(ref) ?? []),
      },
      options.maxEvidence ?? 5,
    );
    const subsystem = evidenceSubsystem(change, bySha) ?? workspaceSubsystem(entity.workspace ? workspaces.get(entity.workspace) : undefined, alias);
    if (subsystem) change.subsystem = subsystem;
    return change;
  });
  changes.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (KIND_ORDER.get(a.kind) ?? 0) - (KIND_ORDER.get(b.kind) ?? 0) ||
      OP_ORDER[a.op] - OP_ORDER[b.op] ||
      compare(a.id, b.id),
  );

  const graph = diffGraph(base, head);
  const flows = diffFlows(base, head);
  const docs = diffDocs(base, head);
  const findings = diffFindings(base, head);
  const features = diffFeatures(base, head, index, commits, options.maxEvidence ?? 5);
  const notes = buildReleaseNotes({ changes, commits });
  const counts = emptyCounts();
  for (const change of changes) countChange(counts, change);
  for (const commit of commits) countCommit(counts, commit);
  const cited = new Set(changes.flatMap((change) => change.evidence.map((evidence) => evidence.sha)));

  return {
    schemaVersion: SCHEMA_VERSION,
    base: side(base),
    head: side(head),
    identical: base.contentHash === head.contentHash,
    headline: formatHeadline(counts),
    summary: summarize(changes, graph, flows, docs, findings),
    entities: changes,
    graph,
    flows,
    docs,
    findings,
    ...(features.length > 0 ? { features } : {}),
    commits: { source, base: base.meta.commit, head: head.meta.commit, total: commits.length, cited: cited.size },
    notes,
  };
}

/** Diff findings by their stable, line-number-independent IDs. */
export function diffFindings(base: Snapshot, head: Snapshot): FindingsDiff {
  const before = new Map((base.findings ?? []).map((finding) => [finding.id, finding]));
  const after = new Map((head.findings ?? []).map((finding) => [finding.id, finding]));
  const sort = (items: typeof base.findings) => [...(items ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    introduced: sort([...after].filter(([id]) => !before.has(id)).map(([, finding]) => finding)),
    resolved: sort([...before].filter(([id]) => !after.has(id)).map(([, finding]) => finding)),
    persisting: sort([...after].filter(([id]) => before.has(id)).map(([, finding]) => finding)),
  };
}

/**
 * Source files of every changed entity on either side (including schemas reached through
 * refs): the paths worth collecting patches for with `collectGitRangeCommits`.
 */
export function changedEntityPaths(base: Snapshot, head: Snapshot): string[] {
  const pending = matchEntities(base, head, comparer(base, head));
  const schemaPaths = schemaSources(base, head);
  const paths = new Set<string>();
  for (const item of pending) {
    if (item.base) paths.add(item.base.source.path);
    if (item.head) paths.add(item.head.source.path);
    for (const ref of item.refs) for (const path of schemaPaths.get(ref) ?? []) paths.add(path);
  }
  return [...paths].sort(compare);
}

function comparer(base: Snapshot, head: Snapshot): ShapeComparer {
  const schemas = (snapshot: Snapshot) => new Map(snapshot.entities.filter((entity): entity is SchemaEntity => entity.kind === "schema").map((entity) => [entity.id, entity.shape]));
  const baseSchemas = schemas(base);
  const headSchemas = schemas(head);
  return new ShapeComparer({ base: (target) => baseSchemas.get(target), head: (target) => headSchemas.get(target) });
}

function schemaSources(base: Snapshot, head: Snapshot): Map<Id, string[]> {
  const out = new Map<Id, string[]>();
  for (const entity of [...base.entities, ...head.entities]) {
    if (entity.kind !== "schema") continue;
    const list = out.get(entity.id) ?? [];
    if (!list.includes(entity.source.path)) list.push(entity.source.path);
    out.set(entity.id, list);
  }
  return out;
}

/** Matches entities by ID, then by kind + name (moves, re-identified IDs), then by owner + kind + signature (renames). */
function matchEntities(base: Snapshot, head: Snapshot, shapes: ShapeComparer): Pending[] {
  const baseById = new Map(base.entities.map((entity) => [entity.id, entity]));
  const headById = new Map(head.entities.map((entity) => [entity.id, entity]));
  const pending: Pending[] = [];
  const paired = (a: RefEntity, b: RefEntity, op: EntityChangeOp | undefined) => {
    const { changes, refs } = compareEntities(a, b, shapes);
    const moved = (a.workspace ?? "") !== (b.workspace ?? "");
    const resolved: EntityChangeOp | undefined = op ?? (moved ? "moved" : changes.length > 0 || a.id !== b.id ? "modified" : undefined);
    if (resolved) pending.push({ op: resolved, base: a, head: b, fieldChanges: changes, refs });
  };
  for (const id of [...headById.keys()].sort(compare)) {
    const a = baseById.get(id);
    if (a) paired(a, headById.get(id) as RefEntity, undefined);
  }
  let removed = [...baseById.values()].filter((entity) => !headById.has(entity.id)).sort((a, b) => compare(a.id, b.id));
  let added = [...headById.values()].filter((entity) => !baseById.has(entity.id)).sort((a, b) => compare(a.id, b.id));

  const pairUnique = (key: (entity: RefEntity) => string | undefined, accept: (a: RefEntity, b: RefEntity) => EntityChangeOp | undefined | false) => {
    const left = groupBy(removed, key);
    const right = groupBy(added, key);
    const usedA = new Set<RefEntity>();
    const usedB = new Set<RefEntity>();
    for (const [k, list] of [...left].sort(([x], [y]) => compare(x, y))) {
      const candidates = right.get(k);
      if (list.length !== 1 || candidates?.length !== 1) continue;
      const a = list[0] as RefEntity;
      const b = candidates[0] as RefEntity;
      const op = accept(a, b);
      if (op === false) continue;
      paired(a, b, op);
      usedA.add(a);
      usedB.add(b);
    }
    removed = removed.filter((entity) => !usedA.has(entity));
    added = added.filter((entity) => !usedB.has(entity));
  };
  // Same kind + name: a move across workspaces, or an ID that was re-qualified in place.
  pairUnique((entity) => `${entity.kind}\0${entity.name}`, () => undefined);
  // Same owner + kind + non-trivial signature: a rename.
  pairUnique(
    (entity) => {
      const signature = signatureHash(entity);
      return signature.trivial ? undefined : `${entity.workspace ?? ""}\0${entity.kind}\0${signature.hash}`;
    },
    () => "renamed",
  );
  for (const entity of removed) pending.push({ op: "removed", base: entity, fieldChanges: [], refs: [] });
  for (const entity of added) pending.push({ op: "added", head: entity, fieldChanges: [], refs: [] });
  return pending;
}

function groupBy(entities: readonly RefEntity[], key: (entity: RefEntity) => string | undefined): Map<string, RefEntity[]> {
  const out = new Map<string, RefEntity[]>();
  for (const entity of entities) {
    const k = key(entity);
    if (k === undefined) continue;
    const list = out.get(k);
    if (list) list.push(entity);
    else out.set(k, [entity]);
  }
  return out;
}

function classify(item: Pending, tier: Tier, fieldChanges: FieldChange[], workspaces: Map<Id, Snapshot["workspaces"][number]>): { severity: DiffSeverity; reasons: string[] } {
  const entity = (item.head ?? item.base) as RefEntity;
  const label = kindLabel(entity.kind);
  const cap: DiffSeverity = tier === "public" ? "breaking" : tier === "semi" ? "notable" : "patch";
  const reasons: string[] = [];
  let severity: DiffSeverity;
  const name = (id: Id | undefined) => (id ? (workspaces.get(id)?.name ?? id) : "(root)");
  switch (item.op) {
    case "added": {
      const required = entity.kind === "env-var" && entity.required === true;
      severity = required ? "breaking" : entity.kind === "schema" ? "patch" : "notable";
      reasons.push(required ? `required ${label} added` : `${label} added`);
      break;
    }
    case "removed":
      severity = "breaking";
      reasons.push(`${label} removed`);
      break;
    case "renamed":
      severity = "breaking";
      reasons.push(`renamed from \`${item.base?.name}\``);
      break;
    case "moved":
      severity = "notable";
      reasons.push(`moved from \`${name(item.base?.workspace)}\` to \`${name(item.head?.workspace)}\``);
      break;
    case "modified":
      severity = "patch";
      if (item.base && item.head && item.base.id !== item.head.id) reasons.push(`ID changed from \`${item.base.id}\``);
      break;
  }
  severity = maxSeverity(severity, ...fieldChanges.map((field) => field.severity));
  for (const field of fieldChanges) if (field.reason && !reasons.includes(field.reason)) reasons.push(field.reason);
  if (reasons.length > MAX_REASONS) reasons.splice(MAX_REASONS);
  const capped = capSeverity(severity, cap);
  if (capped !== severity) reasons.push(tier === "internal" ? "internal (tests, tooling, or processes)" : `${label} changes are at most notable`);
  return { severity: capped, reasons };
}

/** Most common subsystem among the commits cited as evidence. */
function evidenceSubsystem(change: EntityChange, bySha: Map<string, EvidenceCommit>): string | undefined {
  const counts = new Map<string, number>();
  for (const evidence of change.evidence) {
    if (evidence.match === "file") continue;
    const subsystem = bySha.get(evidence.sha)?.subsystem;
    if (subsystem) counts.set(subsystem, (counts.get(subsystem) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))[0]?.[0];
}

/** Subsystem of a workspace: its directory name (e.g. `server` for `apps/server`), aliased. */
function workspaceSubsystem(workspace: Snapshot["workspaces"][number] | undefined, alias: Record<string, string>): string | undefined {
  if (!workspace) return undefined;
  const short = workspace.name.replace(/^@[^/]+\//, "");
  const dir = workspace.path === "." ? short : (workspace.path.split("/").pop() as string);
  return alias[dir] ?? alias[short] ?? dir;
}

function side(snapshot: Snapshot): DiffSide {
  const out: DiffSide = { commit: snapshot.meta.commit, contentHash: snapshot.contentHash };
  if (snapshot.meta.ref) out.ref = snapshot.meta.ref;
  if (snapshot.meta.channel) out.channel = snapshot.meta.channel;
  if (snapshot.meta.committedAt) out.committedAt = snapshot.meta.committedAt;
  return out;
}

function summarize(changes: EntityChange[], graph: SnapshotDiff["graph"], flows: SnapshotDiff["flows"], docs: SnapshotDiff["docs"], findingsDiff: FindingsDiff): DiffSummary {
  const ops = (): EntityOpCounts => ({ added: 0, removed: 0, modified: 0, renamed: 0, moved: 0 });
  const entities = ops();
  const severity: Record<DiffSeverity, number> = { breaking: 0, notable: 0, patch: 0 };
  const byKind: DiffSummary["byKind"] = {};
  for (const change of changes) {
    entities[change.op]++;
    severity[change.severity]++;
    const kind = (byKind[change.kind] ??= ops());
    kind[change.op]++;
  }
  return {
    entities,
    severity,
    byKind,
    graph: {
      nodesAdded: graph.nodesAdded.length,
      nodesRemoved: graph.nodesRemoved.length,
      edgesAdded: graph.edgesAdded.length,
      edgesRemoved: graph.edgesRemoved.length,
      layerViolationsIntroduced: graph.layerViolations.filter((violation) => violation.status === "introduced").length,
    },
    flows: { added: flows.added.length, removed: flows.removed.length, modified: flows.modified.length },
    docs: { becameStale: docs.becameStale.length, fixed: docs.fixed.length },
    findingsIntroduced: findingsDiff.introduced.length,
  };
}
