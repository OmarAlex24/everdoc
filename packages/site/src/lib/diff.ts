import type { EntityChange, RefEntityKind, SnapshotDiff } from "@groundtruth/ir";
import type { SiteData } from "./data.js";
import { channelContext } from "./context.js";
import type { DiffMark } from "./protocol.js";
import type { CompactChange } from "./types.js";

/** Visual diff encoding of an entity change: added `+`, breaking `!`, changed `~`, removed `−`. */
export function changeMark(change: Pick<EntityChange, "op" | "breaking">): DiffMark {
  if (change.op === "removed") return "removed";
  if (change.breaking) return "breaking";
  if (change.op === "added") return "added";
  return "changed";
}

/** Net added-minus-removed entities per kind (for telemetry deltas). */
export function kindDeltas(diff: SnapshotDiff | undefined): Map<RefEntityKind, { added: number; removed: number; modified: number }> {
  const out = new Map<RefEntityKind, { added: number; removed: number; modified: number }>();
  for (const [kind, counts] of Object.entries(diff?.summary.byKind ?? {}) as Array<[RefEntityKind, { added: number; removed: number; modified: number; renamed: number; moved: number }]>) {
    out.set(kind, { added: counts.added, removed: counts.removed, modified: counts.modified + counts.renamed + counts.moved });
  }
  return out;
}

export function repoBase(url: string): string {
  return url.replace(/\/+$/, "").replace(/\.git$/, "");
}

export function isGitHub(url: string): boolean {
  return /^https?:\/\/(www\.)?github\.com\//.test(url);
}

/** Commit page on the repository host; undefined without a browsable repository URL. */
export function commitUrl(repo: string | undefined, sha: string): string | undefined {
  return repo ? `${repoBase(repo)}/commit/${sha}` : undefined;
}

/** Pull/merge request page on the repository host; undefined without a browsable repository URL. */
export function prUrl(repo: string | undefined, pr: number): string | undefined {
  if (!repo) return undefined;
  return isGitHub(repo) ? `${repoBase(repo)}/pull/${pr}` : `${repoBase(repo)}/merge_requests/${pr}`;
}

function text(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const out = typeof value === "string" ? value : JSON.stringify(value);
  return out.length > 240 ? `${out.slice(0, 239)}…` : out;
}

/**
 * Compact, link-resolved entity changes of a diff for the structural diff explorer.
 * Added/modified entities link into the head channel, removed ones into the base channel.
 */
export function compactChanges(data: SiteData, diff: SnapshotDiff, base = "/"): CompactChange[] {
  const head = diff.head.channel && data.channels.some((channel) => channel.name === diff.head.channel) ? channelContext(data, diff.head.channel, base) : undefined;
  const baseCtx = diff.base.channel && data.channels.some((channel) => channel.name === diff.base.channel) ? channelContext(data, diff.base.channel, base) : undefined;
  const repo = (head ?? baseCtx)?.repoUrl;
  return diff.entities.map((change) => {
    const ctx = change.op === "removed" ? baseCtx : head;
    const href = ctx?.entityHref(change.op === "removed" ? (change.previousId ?? change.id) : change.id);
    const source = change.source ? { label: `${change.source.path}${change.source.line !== undefined ? `:${change.source.line}` : ""}`, ...(ctx?.permalink(change.source) ? { href: ctx.permalink(change.source) as string } : {}) } : undefined;
    return {
      id: change.id,
      kind: change.kind,
      name: change.name,
      op: change.op,
      severity: change.severity,
      mark: changeMark(change),
      reasons: change.reasons,
      fields: change.fieldChanges.slice(0, 16).map((field) => ({
        path: field.path,
        op: field.op,
        severity: field.severity,
        ...(field.reason ? { reason: field.reason } : {}),
        ...(text(field.before) !== undefined ? { before: text(field.before) as string } : {}),
        ...(text(field.after) !== undefined ? { after: text(field.after) as string } : {}),
      })),
      ...(change.subsystem ? { subsystem: change.subsystem } : {}),
      ...(href ? { href } : {}),
      ...(source ? { source } : {}),
      evidence: change.evidence.slice(0, 4).map((item) => ({ sha: item.sha, subject: item.subject, ...(item.pr !== undefined ? { pr: item.pr } : {}), ...(repo ? { href: (item.pr !== undefined ? prUrl(repo, item.pr) : commitUrl(repo, item.sha)) as string } : {}) })),
    };
  });
}

/** Most important changes first: breaking, then notable public-surface changes (schemas last). */
export function topChanges(diff: SnapshotDiff, limit: number): EntityChange[] {
  const rank = (change: EntityChange) => (change.severity === "breaking" ? 0 : change.severity === "notable" ? 1 : 2) * 10 + (change.kind === "schema" ? 5 : 0) + (change.op === "added" ? 0 : 1);
  return [...diff.entities].filter((change) => change.severity !== "patch").sort((a, b) => rank(a) - rank(b) || b.evidence.length - a.evidence.length || (a.name < b.name ? -1 : 1)).slice(0, limit);
}
