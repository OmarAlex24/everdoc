/**
 * View model of the verified findings on a snapshot and a diff: the default split (defects and proven
 * risks first, convention risks and hygiene behind a disclosure), root-cause grouping, and tier counts.
 *
 * The types mirror the `Finding` contract of `@everdoc/ir`; the snapshot and diff fields are read
 * structurally so the site renders snapshots written before findings existed (as "not computed").
 */
import type { Id, RuleEvidence, Severity, Snapshot, SnapshotDiff, SourceRef } from "@everdoc/ir";

export type FindingTier = "defect" | "risk" | "hygiene";
export type FindingBasis = "proven" | "convention";

export interface FindingPeerStats {
  comply: number;
  total: number;
  samples: SourceRef[];
}

export interface FindingHistory {
  hotspot: boolean;
  fixes: number;
}

export interface Finding {
  id: string;
  check: string;
  tier: FindingTier;
  basis: FindingBasis;
  /** defect → `error`, risk → `warning`, hygiene → `info`. */
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  docs?: string;
  location: SourceRef;
  workspace?: Id;
  entity?: Id;
  evidence: RuleEvidence[];
  peers?: FindingPeerStats;
  history?: FindingHistory;
}

/** Findings that share a check and an entity: one root cause reached from several places. */
export interface FindingGroup {
  key: string;
  /** The first member in display order; its title, why, evidence, and fix describe the group. */
  lead: Finding;
  /** Every member, lead first. */
  members: Finding[];
}

export interface FindingCounts {
  defects: number;
  risks: number;
  provenRisks: number;
  conventionRisks: number;
  hygiene: number;
  total: number;
}

export interface FindingsModel {
  /** False when the snapshot predates findings (the checks never ran), true even with zero findings. */
  present: boolean;
  counts: FindingCounts;
  /** Defects and proven risks, shown by default. */
  primary: FindingGroup[];
  /** Convention risks and hygiene, collapsed by default. */
  secondary: FindingGroup[];
}

type WithFindings = { findings?: readonly Finding[] };

/** The snapshot's findings (empty when absent). */
export function snapshotFindings(snapshot: Snapshot): Finding[] {
  const findings = (snapshot as Snapshot & WithFindings).findings;
  return Array.isArray(findings) ? [...findings] : [];
}

/** Findings the diff introduced in its head (empty when absent). */
export function diffFindings(diff: SnapshotDiff): Finding[] {
  const findings = (diff as SnapshotDiff & WithFindings).findings;
  return Array.isArray(findings) ? [...findings] : [];
}

/** Whether the checks ran on this snapshot. */
export function hasFindings(snapshot: Snapshot): boolean {
  return Array.isArray((snapshot as Snapshot & WithFindings).findings);
}

/** Shown by default: every defect, and risks proven from both sides of a contract. */
export function isPrimary(finding: Finding): boolean {
  return finding.tier === "defect" || (finding.tier === "risk" && finding.basis === "proven");
}

export function countFindings(findings: readonly Finding[]): FindingCounts {
  const counts: FindingCounts = { defects: 0, risks: 0, provenRisks: 0, conventionRisks: 0, hygiene: 0, total: findings.length };
  for (const finding of findings) {
    if (finding.tier === "defect") counts.defects++;
    else if (finding.tier === "hygiene") counts.hygiene++;
    else {
      counts.risks++;
      if (finding.basis === "proven") counts.provenRisks++;
      else counts.conventionRisks++;
    }
  }
  return counts;
}

const TIER_RANK: Record<FindingTier, number> = { defect: 0, risk: 1, hygiene: 2 };
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Tier, proven before convention, hotspots first, then check, location, and ID (code-point order). */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
    (a.basis === b.basis ? 0 : a.basis === "proven" ? -1 : 1) ||
    Number(b.history?.hotspot === true) - Number(a.history?.hotspot === true) ||
    order(a.check, b.check) ||
    order(a.location.path, b.location.path) ||
    (a.location.line ?? 0) - (b.location.line ?? 0) ||
    order(a.id, b.id)
  );
}

/** Groups findings of one check on one entity (several callers, one cause); findings without an entity stand alone. */
export function groupFindings(findings: readonly Finding[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>();
  for (const finding of [...findings].sort(compareFindings)) {
    const key = finding.entity ? `${finding.check}\u0000${finding.entity}` : `${finding.check}\u0000#${finding.id}`;
    const group = groups.get(key);
    if (group) group.members.push(finding);
    else groups.set(key, { key, lead: finding, members: [finding] });
  }
  return [...groups.values()];
}

export function findingsModel(snapshot: Snapshot): FindingsModel {
  const findings = snapshotFindings(snapshot);
  return {
    present: hasFindings(snapshot),
    counts: countFindings(findings),
    primary: groupFindings(findings.filter(isPrimary)),
    secondary: groupFindings(findings.filter((finding) => !isPrimary(finding))),
  };
}

export const TIER_LABELS: Record<FindingTier, string> = { defect: "Defect", risk: "Risk", hygiene: "Hygiene" };
export const BASIS_LABELS: Record<FindingBasis, string> = { proven: "Proven", convention: "Convention" };

/** `path:line` (or the bare path). */
export function sourceLabel(source: Pick<SourceRef, "path" | "line">): string {
  return source.line ? `${source.path}:${source.line}` : source.path;
}

/**
 * The findings page as Markdown for agents: every finding (uncapped), grouped like the page. Rendered by
 * the site until `@everdoc/llms` carries findings in its mirror.
 */
export function renderFindingsMarkdown(snapshot: Snapshot, permalink: (source: SourceRef) => string | undefined): string {
  const { meta } = snapshot;
  const model = findingsModel(snapshot);
  const link = (source: Pick<SourceRef, "path" | "line">) => {
    const href = permalink(source.line ? { path: source.path, line: source.line } : { path: source.path });
    return href ? `[${sourceLabel(source)}](${href})` : `\`${sourceLabel(source)}\``;
  };
  const lines = [`# Findings`, "", `> ${meta.repo.name} · channel \`${meta.channel}\` · ${meta.ref ?? meta.commit.slice(0, 12)} · verified by static analysis; no LLM in the loop.`, ""];
  if (!model.present) return `${[...lines, "Findings were not computed for this snapshot. Re-extract it with the current Everdoc to run the checks."].join("\n")}\n`;
  const { counts } = model;
  const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;
  lines.push(`${count(counts.defects, "defect")} · ${count(counts.provenRisks, "proven risk")} · ${count(counts.conventionRisks, "convention risk")} · ${counts.hygiene} hygiene.`, "");
  const section = (title: string, groups: readonly FindingGroup[], empty: string) => {
    lines.push(`## ${title}`, "");
    if (groups.length === 0) lines.push(empty, "");
    for (const { lead, members } of groups) {
      const tags = [`**${TIER_LABELS[lead.tier]}**`, BASIS_LABELS[lead.basis].toLowerCase(), `\`${lead.check}\``, ...(lead.history?.hotspot ? [`hotspot${lead.history.fixes > 0 ? ` (${lead.history.fixes} fixes)` : ""}`] : [])];
      lines.push(`### ${lead.title}`, "", `- ${tags.join(" · ")}`, `- Where: ${members.map((member) => link(member.location)).join(", ")}`, `- Why: ${lead.why}`);
      if (lead.evidence.length > 0) {
        lines.push("- Evidence:");
        for (const item of lead.evidence) lines.push(`  - ${item.text}${item.path ? ` (${link(item.line ? { path: item.path, line: item.line } : { path: item.path })})` : ""}${item.commit ? ` (${item.commit.sha.slice(0, 7)}${item.commit.pr ? ` #${item.commit.pr}` : ""})` : ""}`);
      }
      if (lead.peers) lines.push(`- Peers: ${lead.peers.comply}/${lead.peers.total} comply${lead.peers.samples.length > 0 ? `, such as ${lead.peers.samples.map(link).join(", ")}` : ""}`);
      lines.push(`- Fix: ${lead.fix}`, ...(lead.docs ? [`- Docs: ${lead.docs}`] : []), "");
    }
  };
  section("Defects and proven risks", model.primary, "No verified defects or proven risks in this snapshot.");
  if (model.secondary.length > 0) section("Convention risks and hygiene", model.secondary, "");
  return `${lines.join("\n").trimEnd()}\n`;
}
