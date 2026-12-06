/**
 * View model of the verified findings on a snapshot and a diff: the default split (defects and proven
 * risks first, convention risks and hygiene behind a disclosure), root-cause grouping, and tier counts.
 */
import type { Finding, FindingBasis, FindingHistory, FindingPeerStats, FindingTier, Snapshot, SnapshotDiff, SourceRef } from "@everdoc/ir";

export type { Finding, FindingBasis, FindingHistory, FindingPeerStats, FindingTier };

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

/** The snapshot's findings (empty when absent). */
export function snapshotFindings(snapshot: Snapshot): Finding[] {
  return Array.isArray(snapshot.findings) ? [...snapshot.findings] : [];
}

/** Findings the diff introduced in its head (empty when absent). */
export function diffFindings(diff: SnapshotDiff): Finding[] {
  return Array.isArray(diff.findings?.introduced) ? [...diff.findings.introduced] : [];
}

/** Whether the checks ran on this snapshot. */
export function hasFindings(snapshot: Snapshot): boolean {
  return Array.isArray(snapshot.findings);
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
