import { resolve } from "node:path";
import { extractChannel, findConfig, loadConfig, resolveLocalRef, resolveLocalRepo, selectExtractors, type ChannelLock } from "@everdoc/engine";
import { builtInExtractors } from "./extractors.js";
import { formatPermalink, formatTypeShape, refEntityKindLabel, repoWebUrl, type DocStatusChange, type EntityChange, type Finding, type FieldChange, type LayerViolation, type Snapshot, type SnapshotDiff, type TypeShape } from "@everdoc/ir";
import { resolveConfig, type ResolvedConfig } from "@everdoc/sdk";
import { computeDiff } from "./outputs.js";

/** First line of every PR check comment: CI upserts the comment that starts with it. */
export const PR_CHECK_MARKER = "<!-- everdoc:pr-check -->";
/** GitHub rejects comments over 65 536 characters; reports stay well below. */
export const MAX_COMMENT_CHARS = 60_000;
const DEFAULT_BASES = ["origin/main", "main", "origin/master", "master"];

export interface PrCheckOptions {
  /** `everdoc.config.ts`; default: the one in the current directory or the repository, else built-in defaults. */
  configPath?: string;
  /** Git repository to read (never modified). Default `.`. */
  localRepo?: string;
  /** Base ref. Default `origin/main`, else `main`. */
  base?: string;
  /** Head ref. Default `HEAD`. */
  head?: string;
  /** Materialized trees and the per-file fact cache (shared with `everdoc build`). Default `./.everdoc`. */
  workDir?: string;
  cache?: boolean;
  log?: (message: string) => void;
}

export interface PrCheckResult {
  config: ResolvedConfig;
  baseRef: string;
  headRef: string;
  base: Snapshot;
  head: Snapshot;
  diff: SnapshotDiff;
}

export interface PrCheckGates {
  breaking?: boolean;
  layerViolation?: boolean;
  brokenDocs?: boolean;
}

export interface PrCheckFindings {
  breaking: EntityChange[];
  notable: EntityChange[];
  patch: number;
  /** Layer violations introduced by the head (existing ones are counted, not listed). */
  layerViolations: LayerViolation[];
  persistingViolations: number;
  /** Docs that went from fresh to stale/broken, plus new docs that are not fresh. */
  docs: DocStatusChange[];
  /** Of {@link docs}, those with broken links. */
  brokenDocs: number;
  /** Deterministic findings introduced by the head. Persisting findings are counted, not listed. */
  introducedFindings: Finding[];
  persistingFindings: number;
}

export interface GateResult {
  name: "breaking" | "layer-violation" | "broken-docs";
  flag: string;
  enabled: boolean;
  count: number;
  tripped: boolean;
}

/**
 * Extracts `base` and `head` of a local repository (reusing the git-blob-SHA fact cache, so only
 * changed files are parsed), diffs them with commit evidence from the `base..head` range, and
 * returns everything a PR report needs. The repository is only read.
 */
export async function runPrCheck(options: PrCheckOptions = {}): Promise<PrCheckResult> {
  const log = options.log ?? (() => {});
  const repoPath = resolve(options.localRepo ?? ".");
  const configFile = options.configPath ? resolve(options.configPath) : (findConfig(process.cwd()) ?? findConfig(repoPath));
  const config = configFile ? (await loadConfig(configFile)).config : resolveLocalRepo(resolveConfig({ repo: { local: "." } }), repoPath);
  const baseRef = options.base ?? DEFAULT_BASES.find((ref) => resolveLocalRef(repoPath, ref) !== undefined);
  if (!baseRef) throw new Error(`No base ref: none of ${DEFAULT_BASES.join(", ")} exists in ${repoPath}; pass --base <ref>`);
  const headRef = options.head ?? "HEAD";
  const lock = (name: string, ref: string): ChannelLock => {
    const commit = resolveLocalRef(repoPath, ref);
    if (!commit) throw new Error(`Cannot resolve ${name} ref "${ref}" in ${repoPath} (shallow clone? fetch it, e.g. git fetch origin ${ref.replace(/^origin\//, "")})`);
    return { name, kind: "ref", spec: ref, ref, commit };
  };
  const locks = [lock("pr-base", baseRef), lock("pr-head", headRef)];
  const extractors = selectExtractors(config, builtInExtractors);
  const workDir = resolve(options.workDir ?? ".everdoc");
  const snapshots: Snapshot[] = [];
  for (const channel of locks) {
    const started = performance.now();
    const { snapshot, stats } = await extractChannel({ config, extractors, source: { kind: "local", path: repoPath }, lock: channel, workDir, cache: options.cache !== false, log });
    log(`${channel.ref} @ ${channel.commit.slice(0, 12)}: ${snapshot.entities.length} entities, ${stats.files.modules} modules (${stats.files.cached} cached, ${stats.files.parsed} parsed) in ${Math.round(performance.now() - started)} ms`);
    snapshots.push(snapshot);
  }
  const [base, head] = snapshots as [Snapshot, Snapshot];
  const diff = computeDiff(base, head, { repo: repoPath, config, log });
  return { config, baseRef, headRef, base, head, diff };
}

/** What the report lists, derived from the diff. */
export function prFindings(result: Pick<PrCheckResult, "diff" | "head">): PrCheckFindings {
  const { diff, head } = result;
  const added = new Set(diff.docs.added);
  const newDocs: DocStatusChange[] = head.docs
    .filter((page) => added.has(page.id) && page.status !== undefined && page.status !== "fresh")
    .map((page) => ({ id: page.id, path: page.path, title: page.title, after: page.status as NonNullable<DocStatusChange["after"]>, drift: page.drift.slice(0, 5) }));
  const docs = [...diff.docs.becameStale, ...newDocs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    breaking: diff.entities.filter((change) => change.breaking),
    notable: diff.entities.filter((change) => !change.breaking && change.severity === "notable"),
    patch: diff.entities.filter((change) => !change.breaking && change.severity === "patch").length,
    layerViolations: diff.graph.layerViolations.filter((violation) => violation.status === "introduced"),
    persistingViolations: diff.graph.layerViolations.filter((violation) => violation.status === "persisting").length,
    docs,
    brokenDocs: docs.filter((doc) => doc.after === "broken").length,
    introducedFindings: diff.findings?.introduced ?? [],
    persistingFindings: diff.findings?.persisting.length ?? 0,
  };
}

export function evaluateGates(findings: PrCheckFindings, gates: PrCheckGates): GateResult[] {
  const gate = (name: GateResult["name"], enabled: boolean | undefined, count: number): GateResult => ({ name, flag: `--fail-on-${name}`, enabled: enabled === true, count, tripped: enabled === true && count > 0 });
  return [gate("breaking", gates.breaking, findings.breaking.length), gate("layer-violation", gates.layerViolation, findings.layerViolations.length), gate("broken-docs", gates.brokenDocs, findings.brokenDocs)];
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

interface Limits {
  breaking: number;
  fields: number;
  notable: number;
  violations: number;
  docs: number;
  findings: number;
}

const INITIAL_LIMITS: Limits = { breaking: 25, fields: 12, notable: 40, violations: 25, docs: 25, findings: 30 };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** Inline code that survives backticks and table pipes. */
const code = (value: string) => {
  const clean = value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  const fence = clean.includes("`") ? "``" : "`";
  return `${fence}${fence === "``" ? " " : ""}${clean}${fence === "``" ? " " : ""}${fence}`;
};
const cell = (value: string) => value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const shortName = (id: string) => id.replace(/^workspace:/, "");

function formatValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value && typeof value === "object" && typeof (value as { kind?: unknown }).kind === "string") {
    try {
      return code(truncate(formatTypeShape(value as TypeShape, { maxLength: 80 }), 90));
    } catch {
      // Not a TypeShape after all.
    }
  }
  return code(truncate(typeof value === "string" ? value : JSON.stringify(value), 90));
}

function more(total: number, shown: number, what: string): string[] {
  return total > shown ? ["", `_… and ${total - shown} more ${what}._`] : [];
}

function render(result: PrCheckResult, findings: PrCheckFindings, gates: GateResult[], limits: Limits): string {
  const { diff, head } = result;
  const repo = repoWebUrl(head.meta);
  const link = (change: EntityChange) => {
    if (!change.source) return "";
    const label = `${change.source.path}${change.source.line !== undefined ? `:${change.source.line}` : ""}`;
    const snapshot = change.op === "removed" ? result.base : head;
    const url = repo ? formatPermalink(repo, snapshot.meta.commit, change.source) : undefined;
    return url ? `[${code(label)}](${url})` : code(label);
  };
  const commit = (sha: string) => (repo ? `[${code(sha.slice(0, 7))}](${repo}/commit/${sha})` : code(sha.slice(0, 7)));
  const evidence = (change: EntityChange) => change.evidence.slice(0, 2).map((item) => `${commit(item.sha)} ${cell(truncate(item.subject, 72))}`).join("; ");
  const tripped = gates.filter((gate) => gate.tripped);
  const problems = [
    findings.breaking.length ? plural(findings.breaking.length, "breaking change") : "",
    findings.layerViolations.length ? plural(findings.layerViolations.length, "new layer violation") : "",
    findings.docs.length ? plural(findings.docs.length, "doc drifted", "docs drifted") : "",
    findings.introducedFindings.length ? plural(findings.introducedFindings.length, "new deterministic finding") : "",
  ].filter(Boolean);
  const icon = tripped.length > 0 ? "❌" : problems.length > 0 ? "⚠️" : "✅";
  const status = tripped.length > 0 ? `${plural(tripped.length, "policy gate")} failed` : problems.length > 0 ? "passed with findings" : "no architectural risk found";

  const lines: string[] = [PR_CHECK_MARKER, `## ${icon} Everdoc PR check: ${status}`, ""];
  lines.push(`${code(result.baseRef)} (${commit(diff.base.commit)}) → ${code(result.headRef)} (${commit(diff.head.commit)}) · ${plural(diff.commits.total, "commit")} · ${diff.identical ? "no structural change" : cell(diff.headline)}`, "");
  if (problems.length > 0) lines.push(`**Findings:** ${problems.join(" · ")}`, "");
  const g = diff.summary.graph;
  const bold = (count: number) => (count > 0 ? `**${count}**` : "0");
  lines.push(
    "| Breaking | Notable | Patch | Layer Violations | Broken / Stale Docs | Graph Delta |",
    "| :---: | :---: | :---: | :---: | :---: | :---: |",
    `| ${bold(findings.breaking.length)} | ${findings.notable.length} | ${findings.patch} | ${bold(findings.layerViolations.length)} new${findings.persistingViolations ? ` (${findings.persistingViolations} existing)` : ""} | ${bold(findings.brokenDocs)} / ${findings.docs.length - findings.brokenDocs} | +${g.nodesAdded} −${g.nodesRemoved} nodes · +${g.edgesAdded} −${g.edgesRemoved} edges |`,
    "",
  );
  const enabled = gates.filter((gate) => gate.enabled);
  lines.push(enabled.length > 0 ? `**Policy:** ${enabled.map((gate) => `${gate.tripped ? "❌" : "✅"} ${code(gate.flag)}${gate.count ? ` (${gate.count})` : ""}`).join(" · ")}` : "**Policy:** report only (no `--fail-on-*` gate enabled).", "");

  if (findings.breaking.length > 0) {
    lines.push(`### Breaking changes (${findings.breaking.length})`, "");
    for (const change of findings.breaking.slice(0, limits.breaking)) {
      const where = link(change);
      lines.push(`**${refEntityKindLabel(change.kind)}** ${code(change.name)} · ${change.op}${change.subsystem ? ` · ${cell(change.subsystem)}` : ""}${where ? ` · ${where}` : ""}`, "");
      for (const reason of change.reasons.slice(0, 3)) lines.push(`- ${cell(reason)}`);
      const fields = change.fieldChanges.filter((field) => field.breaking || field.severity !== "patch");
      if (fields.length > 0) {
        lines.push("", "| Field | Change | Before | After | Impact |", "| --- | --- | --- | --- | --- |");
        for (const field of fields.slice(0, limits.fields)) lines.push(fieldRow(field));
        if (fields.length > limits.fields) lines.push(`| … | ${fields.length - limits.fields} more fields | | | |`);
      }
      const proof = evidence(change);
      if (proof) lines.push("", `Evidence: ${proof}`);
      lines.push("");
    }
    lines.push(...more(findings.breaking.length, limits.breaking, "breaking changes"));
    if (findings.breaking.length > limits.breaking) lines.push("");
  }

  if (findings.notable.length > 0) {
    lines.push(`### Notable API & surface changes (${findings.notable.length})`, "", "| Kind | Entity | Change | Why | Source |", "| --- | --- | --- | --- | --- |");
    for (const change of findings.notable.slice(0, limits.notable)) {
      lines.push(`| ${refEntityKindLabel(change.kind)} | ${code(change.name)} | ${change.op} | ${cell(truncate(change.reasons[0] ?? "", 110))} | ${link(change)} |`);
    }
    lines.push(...more(findings.notable.length, limits.notable, "notable changes"), "");
  }

  if (findings.layerViolations.length > 0 || findings.persistingViolations > 0) {
    lines.push("### Architecture & layer violations", "");
    if (findings.layerViolations.length > 0) {
      lines.push("Dependencies must point down the stack: apps & CLIs → adapters → libraries → contracts.", "", "| From | Role | To | Role |", "| --- | --- | --- | --- |");
      for (const violation of findings.layerViolations.slice(0, limits.violations)) {
        lines.push(`| ${code(shortName(violation.from))} | ${violation.fromRole} | ${code(shortName(violation.to))} | ${violation.toRole} |`);
      }
      lines.push(...more(findings.layerViolations.length, limits.violations, "new violations"));
    } else {
      lines.push("No new layer violations.");
    }
    if (findings.persistingViolations > 0) lines.push("", `${plural(findings.persistingViolations, "existing violation")} unchanged by this PR.`);
    lines.push("");
  }

  if (findings.introducedFindings.length > 0 || findings.persistingFindings > 0) {
    lines.push(`### Deterministic findings (${findings.introducedFindings.length} new)`, "");
    if (findings.introducedFindings.length > 0) {
      lines.push("| Severity | Check | Finding | Location | Fix |", "| --- | --- | --- | --- | --- |");
      for (const finding of findings.introducedFindings.slice(0, limits.findings)) {
        const label = `${finding.location.path}${finding.location.line !== undefined ? `:${finding.location.line}` : ""}`;
        const url = repo ? formatPermalink(repo, head.meta.commit, finding.location) : undefined;
        lines.push(`| ${finding.severity} | ${code(finding.check)} | ${cell(truncate(finding.title, 110))} | ${url ? `[${code(label)}](${url})` : code(label)} | ${cell(truncate(finding.fix, 120))} |`);
      }
      lines.push(...more(findings.introducedFindings.length, limits.findings, "new findings"));
    }
    if (findings.persistingFindings > 0) lines.push("", `${plural(findings.persistingFindings, "persisting finding")} unchanged by this PR (not listed).`);
    lines.push("");
  }

  if (findings.docs.length > 0) {
    lines.push(`### Documentation drift (${findings.docs.length})`, "", "| Doc | Status | Drift |", "| --- | --- | --- |");
    for (const doc of findings.docs.slice(0, limits.docs)) {
      const drift = (doc.drift ?? []).slice(0, 3).map((item) => `${cell(truncate(item.message, 100))}${item.line !== undefined ? ` (line ${item.line})` : ""}`).join("<br>");
      lines.push(`| ${code(doc.path)} | ${doc.before ?? "new"} → **${doc.after ?? "fresh"}** | ${drift || "—"} |`);
    }
    lines.push(...more(findings.docs.length, limits.docs, "drifted docs"), "");
  }

  lines.push(`<sub>Compiled from source by [Everdoc](https://github.com/OmarAlex24/everdoc) (static analysis, no LLM) · base ${code(diff.base.commit.slice(0, 12))} · head ${code(diff.head.commit.slice(0, 12))} · ${diff.commits.cited}/${diff.commits.total} commits cited as evidence</sub>`);
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

function fieldRow(field: FieldChange): string {
  return `| ${code(field.path)} | ${field.op} | ${formatValue(field.before)} | ${formatValue(field.after)} | ${field.breaking ? "**breaking**" : field.severity}${field.reason ? `: ${cell(truncate(field.reason, 80))}` : ""} |`;
}

/**
 * The PR comment: marker, status header, summary table, policy gates, then Breaking Changes,
 * Notable API & surface changes, Architecture & layer violations, and Documentation drift. Lists
 * shrink (with `… and N more`) until the comment fits in `maxChars`.
 */
export function renderPrCheckMarkdown(result: PrCheckResult, gates: PrCheckGates = {}, options: { maxChars?: number } = {}): string {
  const findings = prFindings(result);
  const evaluated = evaluateGates(findings, gates);
  const maxChars = options.maxChars ?? MAX_COMMENT_CHARS;
  let limits = { ...INITIAL_LIMITS };
  let text = render(result, findings, evaluated, limits);
  while (text.length > maxChars && Object.values(limits).some((value) => value > 1)) {
    limits = Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, Math.max(1, Math.floor(value / 2))])) as unknown as Limits;
    text = render(result, findings, evaluated, limits);
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 80).trimEnd()}\n\n_… report truncated to fit the comment size limit._\n`;
  return text;
}

/** Machine-readable report (`--format json`). */
export function prCheckJson(result: PrCheckResult, gates: PrCheckGates = {}): Record<string, unknown> {
  const findings = prFindings(result);
  const evaluated = evaluateGates(findings, gates);
  const { diff } = result;
  return {
    status: evaluated.some((gate) => gate.tripped) ? "fail" : "pass",
    base: { ref: result.baseRef, commit: diff.base.commit },
    head: { ref: result.headRef, commit: diff.head.commit },
    headline: diff.headline,
    gates: evaluated,
    summary: {
      breaking: findings.breaking.length,
      notable: findings.notable.length,
      patch: findings.patch,
      layerViolations: findings.layerViolations.length,
      persistingLayerViolations: findings.persistingViolations,
      brokenDocs: findings.brokenDocs,
      staleDocs: findings.docs.length - findings.brokenDocs,
      findingsIntroduced: findings.introducedFindings.length,
      findingsPersisting: findings.persistingFindings,
      graph: diff.summary.graph,
      commits: diff.commits,
    },
    breaking: findings.breaking,
    notable: findings.notable,
    layerViolations: findings.layerViolations,
    findingsIntroduced: findings.introducedFindings,
    docs: findings.docs,
  };
}
