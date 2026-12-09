import { REF_ENTITY_KINDS, refEntityKindLabel, repoWebUrl, type CommitEvidence, type EntityChange, type NoteItem, type Snapshot, type SnapshotDiff } from "@everdoc/ir";
import { capitalize, code, shortSha, table } from "./plan.js";

export interface DiffMarkdownOptions {
  /** Repository URL for commit and pull request links. */
  repoUrl?: string;
  /** Items rendered per release-notes section before `…and N more`. Default 25. */
  maxNoteItems?: number;
  /** Notable entity changes rendered before truncation. Default 150. */
  maxNotable?: number;
}

/** Link options for a diff rendered next to `snapshot`: no repository links when they are stripped or unknown. */
export function diffLinkOptions(snapshot: Pick<Snapshot, "meta"> | undefined): DiffMarkdownOptions {
  const repoUrl = snapshot ? repoWebUrl(snapshot.meta) : undefined;
  return repoUrl ? { repoUrl } : {};
}

/** `compare/<base>...<head>.md` for a diff. */
export function comparePagePath(diff: SnapshotDiff): string {
  return `compare/${diff.base.channel ?? diff.base.commit.slice(0, 12)}...${diff.head.channel ?? diff.head.commit.slice(0, 12)}.md`;
}

/** Human- and LLM-readable Markdown for a {@link SnapshotDiff} (`compare/<a>...<b>.md`). */
export function renderDiffMarkdown(diff: SnapshotDiff, options: DiffMarkdownOptions = {}): string {
  const repo = options.repoUrl?.replace(/\/+$/, "").replace(/\.git$/, "");
  const github = repo !== undefined && /^https?:\/\/(www\.)?github\.com\//.test(repo);
  const maxItems = options.maxNoteItems ?? 25;
  const commitLink = (sha: string) => (repo ? `[\`${sha.slice(0, 7)}\`](${repo}/commit/${sha})` : code(sha.slice(0, 7)));
  const prLink = (pr: number) => (repo && github ? `[#${pr}](${repo}/pull/${pr})` : `#${pr}`);
  const evidence = (items: readonly CommitEvidence[]) => (items.length === 0 ? "" : ` (${items.slice(0, 3).map((item) => (item.pr !== undefined ? prLink(item.pr) : commitLink(item.sha))).join(", ")})`);
  const side = (value: SnapshotDiff["base"]) => `${value.channel ? `\`${value.channel}\` ` : ""}${value.ref ? `${value.ref} ` : ""}(${commitLink(value.commit)})`;

  const lines: string[] = [`# ${diff.base.channel ?? shortSha(diff.base.commit)} → ${diff.head.channel ?? shortSha(diff.head.commit)}`, "", `> **${diff.headline}**`, ""];
  lines.push(`From ${side(diff.base)} to ${side(diff.head)}.`);
  const commits = diff.commits;
  lines.push(
    commits.source === "git"
      ? `${commits.total} commits in range, ${commits.cited} cited as evidence for structural changes.`
      : commits.source === "history"
        ? `${commits.total} commits from the head channel's history (since its previous release).`
        : "No commit history was available.",
  );
  if (diff.identical) lines.push("", "The two snapshots are structurally identical.");
  lines.push("", "## Summary", "");
  const kinds = REF_ENTITY_KINDS.filter((kind) => diff.summary.byKind[kind]);
  lines.push(
    table(
      ["Kind", "Added", "Removed", "Modified", "Renamed", "Moved"],
      kinds.map((kind) => {
        const counts = diff.summary.byKind[kind] as NonNullable<SnapshotDiff["summary"]["byKind"][typeof kind]>;
        return [capitalize(refEntityKindLabel(kind, 2)), counts.added, counts.removed, counts.modified, counts.renamed, counts.moved];
      }),
    ),
  );
  const { severity, graph, flows, docs } = diff.summary;
  lines.push(`Severity: **${severity.breaking} breaking**, ${severity.notable} notable, ${severity.patch} patch. Graph: +${graph.nodesAdded}/-${graph.nodesRemoved} nodes, +${graph.edgesAdded}/-${graph.edgesRemoved} edges, ${graph.layerViolationsIntroduced} new layer violations. Flows: +${flows.added}/-${flows.removed}, ${flows.modified} changed. Docs: ${docs.becameStale} became stale, ${docs.fixed} fixed.`, "");

  const featureDiffs = [...(diff.features ?? [])].sort((a, b) => (((a.tier ?? "product") === "product" ? 0 : 1) - ((b.tier ?? "product") === "product" ? 0 : 1)));
  if (featureDiffs.length > 0) {
    const updated = featureDiffs.filter((feature) => feature.status !== "removed");
    const removed = featureDiffs.filter((feature) => feature.status === "removed");
    if (updated.length > 0) {
      lines.push("## New & updated features", "");
      for (const feature of updated) lines.push(`- **${feature.title}** · ${feature.status}: ${feature.headline}${evidence(feature.evidence)}`);
      lines.push("");
    }
    if (removed.length > 0) {
      lines.push("## Removed features", "");
      for (const feature of removed) lines.push(`- **${feature.title}** · ${feature.status}: ${feature.headline}${evidence(feature.evidence)}`);
      lines.push("");
    }
  }

  const changeLine = (change: EntityChange) => {
    const label = `${capitalize(refEntityKindLabel(change.kind))} ${code(change.name)}`;
    const reasons = change.reasons.slice(0, 3).join("; ") + (change.reasons.length > 3 ? `; +${change.reasons.length - 3} more` : "");
    return `- **${label}** · ${change.op}: ${reasons}${evidence(change.evidence)}`;
  };
  const breaking = diff.entities.filter((change) => change.severity === "breaking");
  lines.push(`## Breaking changes (${breaking.length})`, "");
  if (breaking.length === 0) lines.push("_None._");
  for (const change of breaking) {
    lines.push(changeLine(change));
    for (const field of change.fieldChanges.filter((item) => item.breaking).slice(0, 5)) {
      lines.push(`  - ${code(field.path)} ${field.op}${field.before !== undefined ? ` from ${code(String(field.before))}` : ""}${field.after !== undefined ? ` to ${code(String(field.after))}` : ""}`);
    }
  }
  lines.push("");
  const notable = diff.entities.filter((change) => change.severity === "notable");
  const maxNotable = options.maxNotable ?? 150;
  lines.push(`## Notable changes (${notable.length})`, "");
  if (notable.length === 0) lines.push("_None._");
  for (const kind of REF_ENTITY_KINDS) {
    const list = notable.filter((change) => change.kind === kind);
    if (list.length === 0) continue;
    lines.push(`### ${capitalize(refEntityKindLabel(kind, 2))} (${list.length})`, "");
    for (const change of list.slice(0, maxNotable)) lines.push(changeLine(change));
    if (list.length > maxNotable) lines.push(`- … and ${list.length - maxNotable} more`);
    lines.push("");
  }

  lines.push("## Release notes by subsystem", "");
  const noteLine = (item: NoteItem) => {
    const refs = item.prs.length > 0 ? item.prs.slice(0, 3).map(prLink) : item.commits.slice(0, 1).map(commitLink);
    const text = item.prs.length > 0 ? item.text.replace(/\s*\(#\d+\)\s*$/, "") : item.text;
    return `- ${text}${refs.length > 0 ? ` (${refs.join(", ")})` : ""}`;
  };
  if (diff.notes.length === 0) lines.push("_No release notes._", "");
  for (const note of diff.notes) {
    lines.push(`### ${note.title}`, "", `> ${note.headline}`, "");
    for (const section of note.sections) {
      lines.push(`#### ${section.title} (${section.items.length})`, "");
      for (const item of section.items.slice(0, maxItems)) lines.push(noteLine(item));
      if (section.items.length > maxItems) lines.push(`- … and ${section.items.length - maxItems} more`);
      lines.push("");
    }
  }

  const findings = diff.findings ?? { introduced: [], resolved: [], persisting: [] };
  if (findings.introduced.length + findings.resolved.length + findings.persisting.length > 0) {
    lines.push("## Findings", "", `**${findings.introduced.length} introduced** · ${findings.persisting.length} persisting · ${findings.resolved.length} resolved.`, "");
    if (findings.introduced.length > 0) {
      lines.push(table(["Severity", "Check", "Finding", "Location"], findings.introduced.map((finding) => [finding.severity, code(finding.check), finding.title, code(`${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ""}`)])).trimEnd(), "");
    }
    if (findings.resolved.length > 0) lines.push(`Resolved: ${findings.resolved.slice(0, 20).map((finding) => code(finding.title)).join(", ")}${findings.resolved.length > 20 ? ", …" : ""}`, "");
    if (findings.persisting.length > 0) lines.push(`_${findings.persisting.length} persisting finding${findings.persisting.length === 1 ? "" : "s"} are not listed here._`, "");
  }

  const g = diff.graph;
  if (g.nodesAdded.length + g.nodesRemoved.length + g.edgesAdded.length + g.edgesRemoved.length + g.layerViolations.length > 0) {
    lines.push("## Architecture", "");
    const list = (title: string, ids: readonly string[]) => {
      if (ids.length > 0) lines.push(`- ${title} (${ids.length}): ${ids.slice(0, 20).map(code).join(", ")}${ids.length > 20 ? ", …" : ""}`);
    };
    list("Nodes added", g.nodesAdded);
    list("Nodes removed", g.nodesRemoved);
    list("Edges added", g.edgesAdded);
    list("Edges removed", g.edgesRemoved);
    if (g.layerViolations.length > 0) {
      lines.push("", "Layer violations (dependencies pointing up the stack apps → adapters → libraries → contracts):", "");
      lines.push(table(["Status", "From", "To"], g.layerViolations.map((violation) => [violation.status, `${code(violation.from)} (${violation.fromRole})`, `${code(violation.to)} (${violation.toRole})`])).trimEnd());
    }
    lines.push("");
  }
  if (diff.flows.added.length + diff.flows.removed.length + diff.flows.modified.length > 0) {
    lines.push("## Flows", "");
    for (const [title, ids] of [["Added", diff.flows.added], ["Removed", diff.flows.removed], ["Changed", diff.flows.modified]] as const) {
      if (ids.length > 0) lines.push(`- ${title} (${ids.length}): ${ids.slice(0, 25).map(code).join(", ")}${ids.length > 25 ? ", …" : ""}`);
    }
    lines.push("");
  }
  if (diff.docs.becameStale.length + diff.docs.fixed.length > 0) {
    lines.push("## Documentation drift", "");
    for (const page of diff.docs.becameStale) lines.push(`- ${code(page.path)} became ${page.after}: ${page.drift?.[0]?.message ?? ""}`);
    for (const page of diff.docs.fixed) lines.push(`- ${code(page.path)} is fresh again`);
    lines.push("");
  }
  return lines.join("\n");
}
