import { NOTE_SECTION_KINDS, NOTE_SECTION_TITLES, REF_ENTITY_KINDS, refEntityKindLabel as kindLabel, type EntityChange, type NoteCounts, type NoteItem, type NoteSection, type NoteSectionKind, type RefEntityKind, type SubsystemReleaseNotes } from "@groundtruth/ir";
import { newestFirst, type EvidenceCommit } from "./evidence.js";


const KIND_ORDER = new Map<RefEntityKind, number>(REF_ENTITY_KINDS.map((kind, index) => [kind, index]));
/** Headline order: externally visible surface first. */
const HEADLINE_ORDER: readonly RefEntityKind[] = ["rpc", "mcp-tool", "mcp-resource", "mcp-prompt", "http-route", "ipc-channel", "cli-command", "route", "env-var", "config-file", "event", "schema", "external-process"];
const LOW_SIGNAL: ReadonlySet<RefEntityKind> = new Set(["schema", "external-process"]);
const HEADLINE_KINDS = 4;

/** `type` of a commit: its conventional type, else a keyword guess from the subject. */
export function commitCategory(commit: EvidenceCommit): "feature" | "fix" | "performance" | undefined {
  const type = commit.type ?? guessType(commit.subject);
  if (type === "feat" || type === "feature") return "feature";
  if (type === "fix" || type === "bugfix" || type === "hotfix") return "fix";
  if (type === "perf") return "performance";
  return undefined;
}

function guessType(subject: string): string | undefined {
  if (/^(fix|fixes|fixed|resolve|resolves|correct)\b/i.test(subject)) return "fix";
  if (/\b(perf|performance|faster|speed ?up|optimi[sz]e)/i.test(subject)) return "perf";
  if (/^(add|adds|added|support|implement|introduce|new)\b/i.test(subject)) return "feat";
  return undefined;
}

/** `+7 RPCs · +4 MCP tools · 1 breaking · 24 fixes`. */
export function formatHeadline(counts: NoteCounts): string {
  const kinds: Array<{ text: string; weight: number; order: number }> = [];
  HEADLINE_ORDER.forEach((kind, order) => {
    const added = counts.added[kind] ?? 0;
    const removed = counts.removed[kind] ?? 0;
    const factor = LOW_SIGNAL.has(kind) ? 0.01 : 1;
    if (added > 0) kinds.push({ text: `+${added} ${kindLabel(kind, added)}`, weight: added * factor, order });
    if (removed > 0) kinds.push({ text: `-${removed} ${kindLabel(kind, removed)}`, weight: removed * factor, order: order + 0.5 });
  });
  const parts = kinds
    .sort((a, b) => b.weight - a.weight || a.order - b.order)
    .slice(0, HEADLINE_KINDS)
    .sort((a, b) => a.order - b.order)
    .map((part) => part.text);
  if (counts.breaking > 0) parts.push(`${counts.breaking} breaking`);
  if (counts.features > 0) parts.push(`${counts.features} feature${counts.features === 1 ? "" : "s"}`);
  if (counts.fixes > 0) parts.push(`${counts.fixes} fix${counts.fixes === 1 ? "" : "es"}`);
  if (counts.performance > 0) parts.push(`${counts.performance} perf`);
  return parts.length > 0 ? parts.join(" · ") : "No structural changes";
}

export function emptyCounts(): NoteCounts {
  return { breaking: 0, notable: 0, patch: 0, features: 0, fixes: 0, performance: 0, added: {}, removed: {} };
}

export function countChange(counts: NoteCounts, change: EntityChange): void {
  counts[change.severity]++;
  if (change.op === "added") counts.added[change.kind] = (counts.added[change.kind] ?? 0) + 1;
  if (change.op === "removed") counts.removed[change.kind] = (counts.removed[change.kind] ?? 0) + 1;
}

export function countCommit(counts: NoteCounts, commit: EvidenceCommit): void {
  const category = commitCategory(commit);
  if (category === "feature") counts.features++;
  else if (category === "fix") counts.fixes++;
  else if (category === "performance") counts.performance++;
}

/** One-line description of an entity change. */
export function describeChange(change: EntityChange): string {
  const label = kindLabel(change.kind);
  const name = `\`${change.name}\``;
  switch (change.op) {
    case "added":
      return `New ${label} ${name}${change.reasons.find((reason) => reason.includes("required")) ? " (required)" : ""}`;
    case "removed":
      return `Removed ${label} ${name}`;
    case "renamed":
      return `Renamed ${label} ${change.reasons[0]?.match(/`[^`]+`/)?.[0] ?? `\`${change.renamedFrom ?? "?"}\``} → ${name}`;
    case "moved":
      return `${capitalize(label)} ${name} ${change.reasons[0] ?? "moved"}`;
    case "modified": {
      const reasons = change.reasons.slice(0, 2).join("; ");
      const more = change.reasons.length > 2 ? ` (+${change.reasons.length - 2} more)` : "";
      return `${capitalize(label)} ${name}: ${reasons}${more}`;
    }
  }
}

export interface NotesInput {
  changes: readonly EntityChange[];
  commits: readonly EvidenceCommit[];
}

/** Groups entity changes and range commits into per-subsystem release notes. */
export function buildReleaseNotes(input: NotesInput): SubsystemReleaseNotes[] {
  const cited = new Set<string>();
  const citedByBreaking = new Set<string>();
  for (const change of input.changes) {
    for (const evidence of change.evidence) {
      cited.add(evidence.sha);
      if (change.severity === "breaking") citedByBreaking.add(evidence.sha);
    }
  }
  const groups = new Map<string, { changes: EntityChange[]; commits: EvidenceCommit[] }>();
  const group = (name: string) => {
    let entry = groups.get(name);
    if (!entry) groups.set(name, (entry = { changes: [], commits: [] }));
    return entry;
  };
  for (const change of input.changes) group(change.subsystem ?? "other").changes.push(change);
  for (const commit of input.commits) group(commit.subsystem ?? "other").commits.push(commit);

  const notes: SubsystemReleaseNotes[] = [];
  for (const [subsystem, { changes, commits }] of groups) {
    const counts = emptyCounts();
    for (const change of changes) countChange(counts, change);
    for (const commit of commits) countCommit(counts, commit);
    const sections = new Map<NoteSectionKind, NoteItem[]>(NOTE_SECTION_KINDS.map((kind) => [kind, []]));
    const ordered = [...changes].sort((a, b) => (KIND_ORDER.get(a.kind) ?? 0) - (KIND_ORDER.get(b.kind) ?? 0) || cmp(a.name, b.name) || cmp(a.id, b.id));
    for (const change of ordered) {
      if (change.severity === "patch") continue;
      const item: NoteItem = {
        text: describeChange(change),
        entities: [change.id],
        commits: change.evidence.map((evidence) => evidence.sha),
        prs: [...new Set(change.evidence.flatMap((evidence) => (evidence.pr === undefined ? [] : [evidence.pr])))].sort((a, b) => a - b),
        severity: change.severity,
      };
      sections.get(change.severity === "breaking" ? "breaking" : "api")?.push(item);
    }
    for (const commit of [...commits].sort(newestFirst)) {
      // Breaking commits stay under Breaking Changes unless a breaking entity change already cites them.
      if (commit.breaking ? citedByBreaking.has(commit.sha) : cited.has(commit.sha)) continue;
      const item: NoteItem = { text: commit.subject, entities: commit.entities ? [...commit.entities] : [], commits: [commit.sha], prs: commit.pr === undefined ? [] : [commit.pr] };
      if (commit.breaking) {
        sections.get("breaking")?.push({ ...item, severity: "breaking" });
        continue;
      }
      const category = commitCategory(commit);
      if (category === "feature") sections.get("features")?.push(item);
      else if (category === "fix") sections.get("fixes")?.push(item);
      else if (category === "performance") sections.get("performance")?.push(item);
    }
    const nonEmpty: NoteSection[] = NOTE_SECTION_KINDS.filter((kind) => (sections.get(kind)?.length ?? 0) > 0).map((kind) => ({ kind, title: NOTE_SECTION_TITLES[kind], items: sections.get(kind) as NoteItem[] }));
    if (nonEmpty.length === 0 && counts.breaking + counts.notable === 0) continue;
    notes.push({ subsystem, title: subsystemTitle(subsystem), headline: formatHeadline(counts), counts, sections: nonEmpty });
  }
  const weight = (note: SubsystemReleaseNotes) => note.sections.reduce((sum, section) => sum + section.items.length, 0);
  return notes.sort((a, b) => b.counts.breaking - a.counts.breaking || weight(b) - weight(a) || cmp(a.subsystem, b.subsystem));
}

export function subsystemTitle(subsystem: string): string {
  return capitalize(subsystem.replace(/[-_]+/g, " "));
}

function capitalize(text: string): string {
  return text.length > 0 ? (text[0] as string).toUpperCase() + text.slice(1) : text;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
