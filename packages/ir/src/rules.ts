import type { Id, Severity } from "./core.js";
import { refEntityKindLabel, type RefEntityKind } from "./entities.js";
import { APP_ROLES, ROLE_LAYERS, externalRpcScopes, isExternalRpcScope, layeredWorkspaceEdges, workspaceDependencies, workspaceDependents, type CommitRef } from "./insights.js";
import type { Snapshot } from "./snapshot.js";

/**
 * Durable engineering rules: concrete constraints synthesized from observed facts (layer
 * structure, contract wiring ratios, co-change pairs, bug hotspots, documentation drift). Every
 * rule carries the counts it was derived from and the evidence behind them; nothing is inferred
 * by a model.
 */

export const RULE_CATEGORIES = ["boundary", "contract", "co-change", "hotspot", "docs-hygiene"] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

/** One observed fact behind a rule, with a citation where one exists. */
export interface RuleEvidence {
  text: string;
  /** Repository path the fact is about. */
  path?: string;
  line?: number;
  entity?: Id;
  workspace?: Id;
  commit?: CommitRef;
}

export interface EngineeringRule {
  /** Stable ID, `<category>/<key>`. */
  id: string;
  category: RuleCategory;
  severity: Severity;
  /** Short imperative headline. */
  title: string;
  /** The constraint to follow, with the ratio or count it rests on. */
  statement: string;
  /** What was observed. */
  rationale: string;
  /** Share of observations that agree with the rule, 0–1 (3 decimals). */
  confidence: number;
  /** Observations the rule was derived from. */
  evidenceCount: number;
  /** Up to ten citations. */
  evidence: RuleEvidence[];
  /** Repository paths the rule is about, for path-scoped editor rules. */
  appliesTo?: string[];
}

const MAX_EVIDENCE = 10;
const MAX_CO_CHANGE_RULES = 8;
const MAX_HOTSPOT_RULES = 5;
const MIN_RULE_CONFIDENCE = 0.6;
const DOMINANT_SHARE = 0.8;
const MIN_CONVENTION_SAMPLE = 5;

/** `0.8571…` → `86%`; `0.982` → `98.2%`. */
export function formatPercent(ratio: number): string {
  const percent = ratio * 100;
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) || rounded >= 99.95 || rounded < 10 ? Math.round(percent) : rounded}%`;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const plural = (count: number, word: string, many = `${word}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? word : many}`;
const key = (text: string) => text.toLowerCase().replace(/^@/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "root";

/**
 * Synthesizes the rules of a snapshot from its structure, `insights`, and docs. Deterministic:
 * the same snapshot always yields the same rules in the same order (category, then severity,
 * then each category's own ranking).
 */
export function synthesizeRules(snapshot: Snapshot): EngineeringRule[] {
  const rules: EngineeringRule[] = [...boundaryRules(snapshot), ...contractRules(snapshot), ...coChangeRules(snapshot), ...hotspotRules(snapshot), ...docsRules(snapshot)];
  const order = new Map(RULE_CATEGORIES.map((category, index) => [category, index]));
  const severity = { error: 0, warning: 1, info: 2 } as const;
  const seen = new Set<string>();
  return rules
    .filter((rule) => (seen.has(rule.id) ? false : (seen.add(rule.id), true)))
    // Stable sort: within a category and severity, each generator's own ranking is kept.
    .sort((a, b) => (order.get(a.category) ?? 0) - (order.get(b.category) ?? 0) || severity[a.severity] - severity[b.severity]);
}

function boundaryRules(snapshot: Snapshot): EngineeringRule[] {
  const rules: EngineeringRule[] = [];
  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const deps = workspaceDependencies(snapshot);
  const dependents = workspaceDependents(snapshot);
  const violations = snapshot.insights?.layerViolations ?? [];
  const leaves = snapshot.workspaces
    .filter((workspace) => workspace.role === "contracts" && (dependents.get(workspace.id)?.size ?? 0) >= 2)
    .sort((a, b) => (dependents.get(b.id)?.size ?? 0) - (dependents.get(a.id)?.size ?? 0) || (a.name < b.name ? -1 : 1))
    .slice(0, 3);
  for (const workspace of leaves) {
    // Only packages that are leaves today: the rule preserves an invariant the code already holds.
    const outgoing = [...(deps.get(workspace.id) ?? [])].map((id) => byId.get(id)).filter((dep) => dep !== undefined);
    if (outgoing.some((dep) => (ROLE_LAYERS[dep.role] ?? 3) < 3)) continue;
    const users = [...(dependents.get(workspace.id) ?? [])].sort();
    rules.push({
      id: `boundary/leaf-${key(workspace.name)}`,
      category: "boundary",
      severity: "warning",
      title: `Keep \`${workspace.name}\` a leaf contract package`,
      statement: `\`${workspace.name}\` must not import apps, adapters, or libraries: ${plural(users.length, "workspace")} depend on it, and it imports ${outgoing.length === 0 ? "no other workspace" : `only ${plural(outgoing.length, "contracts package")}`}.`,
      rationale: `${workspace.name} (${workspace.path}) sits at the bottom of the layer stack; an upward import would create a cycle through ${plural(users.length, "dependent")}.`,
      confidence: 1,
      evidenceCount: users.length,
      evidence: users.slice(0, MAX_EVIDENCE).map((id) => ({ text: `Imported by ${byId.get(id)?.name ?? id}`, workspace: id, ...(byId.get(id) ? { path: byId.get(id)?.manifest.path as string } : {}) })),
      appliesTo: [workspace.path === "." ? "**" : `${workspace.path}/**`],
    });
  }
  // The layer stack as a whole (evaluated on uncollapsed workspace edges, matching `layerViolations`).
  const nodes = new Map(snapshot.graph.nodes.map((node) => [node.id, node]));
  const layered = layeredWorkspaceEdges(snapshot);
  if (layered.length >= MIN_CONVENTION_SAMPLE) {
    const ok = layered.length - violations.length;
    const label = (id: Id) => nodes.get(id)?.label ?? id;
    rules.push({
      id: "boundary/layer-stack",
      category: "boundary",
      severity: violations.length > 0 ? "error" : "info",
      title: "Point dependencies down the layer stack",
      statement: `Apps and CLIs may depend on adapters, libraries, and contracts, never the reverse: ${ok} of ${plural(layered.length, "layered workspace edge")} (${formatPercent(ok / layered.length)}) comply${violations.length > 0 ? `; fix the ${plural(violations.length, "upward edge")} listed below` : ""}.`,
      rationale: `Layers come from workspace roles: apps → adapters → libraries → contracts. ${violations.length === 0 ? "No workspace edge points up the stack." : `${plural(violations.length, "edge")} point up the stack.`}`,
      confidence: round(ok / layered.length),
      evidenceCount: layered.length,
      evidence: violations.slice(0, MAX_EVIDENCE).map((violation) => ({ text: `${label(violation.from)} (${violation.fromRole}) → ${label(violation.to)} (${violation.toRole})`, workspace: violation.from })),
    });
  }
  return rules;
}

const CONTRACT_KINDS: RefEntityKind[] = ["rpc", "http-route", "ipc-channel", "mcp-tool"];

function contractRules(snapshot: Snapshot): EngineeringRule[] {
  const rules: EngineeringRule[] = [];
  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const orphans = snapshot.insights?.orphans ?? [];
  const externalScopes = externalRpcScopes(snapshot);
  const entities = new Map(snapshot.entities.map((entity) => [entity.id, entity]));
  for (const kind of CONTRACT_KINDS) {
    const list = snapshot.entities.filter((entity) => entity.kind === kind);
    if (list.length < MIN_CONVENTION_SAMPLE) continue;
    const label = refEntityKindLabel(kind, 2);
    // Wiring: share of contracts expected to have a handler in this repository
    // (main→renderer IPC pushes and external-server RPC client stubs have none by design).
    const wired = list.filter((entity) => {
      if (typeof entity.attributes?.["handlers"] !== "number") return false;
      if (entity.kind === "ipc-channel" && entity.direction === "main-to-renderer") return false;
      if (isExternalRpcScope(entity, externalScopes) && (entity.attributes["handlers"] as number) === 0 && ((entity.attributes["callers"] as number | undefined) ?? 0) > 0) return false;
      return true;
    });
    const handled = wired.filter((entity) => (entity.attributes?.["handlers"] as number) > 0);
    const unhandled = orphans.filter((orphan) => orphan.kind === kind && orphan.reason === "no-handler");
    if (wired.length >= MIN_CONVENTION_SAMPLE && handled.length / wired.length >= DOMINANT_SHARE && kind !== "mcp-tool") {
      rules.push({
        id: `contract/${key(kind)}-handled`,
        category: "contract",
        severity: unhandled.length > 0 ? "warning" : "info",
        title: `Pair every new ${refEntityKindLabel(kind)} with a handler`,
        statement: `${formatPercent(handled.length / wired.length)} of ${label} (${handled.length}/${wired.length}) are paired with handlers — do not leave new ${label} unhandled${unhandled.length > 0 ? `; ${plural(unhandled.length, "current orphan")} listed below` : ""}.`,
        rationale: `Handler and caller counts come from statically paired definitions, handlers, and call sites.`,
        confidence: round(handled.length / wired.length),
        evidenceCount: wired.length,
        evidence: unhandled.slice(0, MAX_EVIDENCE).map((orphan) => {
          const entity = entities.get(orphan.entity);
          return { text: `${entity?.name ?? orphan.entity} has no handler (${orphan.callers} ${orphan.callers === 1 ? "caller" : "callers"})`, entity: orphan.entity, ...(entity ? { path: entity.source.path, ...(entity.source.line ? { line: entity.source.line } : {}) } : {}) };
        }),
      });
    }
    // Callers: only for internal contracts expected to be called from inside the repository.
    if (kind === "rpc" || kind === "ipc-channel") {
      const internalHandled = handled.filter((entity) => !isExternalRpcScope(entity, externalScopes));
      const called = internalHandled.filter((entity) => (entity.attributes?.["callers"] as number) > 0);
      const uncalled = orphans.filter((orphan) => orphan.kind === kind && orphan.reason === "no-callers");
      if (internalHandled.length >= MIN_CONVENTION_SAMPLE && called.length / internalHandled.length >= DOMINANT_SHARE && uncalled.length > 0) {
        rules.push({
          id: `contract/${key(kind)}-called`,
          category: "contract",
          severity: "info",
          title: `Remove or wire ${label} nothing calls`,
          statement: `${formatPercent(called.length / internalHandled.length)} of handled ${label} (${called.length}/${internalHandled.length}) have a caller in the repository; ${plural(uncalled.length, `${refEntityKindLabel(kind)} has`, `${label} have`)} a handler but no caller — confirm an external client uses them or delete them.`,
          rationale: "Contracts with handlers and no callers are dead code unless an external client calls them.",
          confidence: round(called.length / internalHandled.length),
          evidenceCount: internalHandled.length,
          evidence: uncalled.slice(0, MAX_EVIDENCE).map((orphan) => {
            const entity = entities.get(orphan.entity);
            return { text: `${entity?.name ?? orphan.entity} has ${plural(orphan.handlers, "handler")} and no caller`, entity: orphan.entity, ...(entity ? { path: entity.source.path, ...(entity.source.line ? { line: entity.source.line } : {}) } : {}) };
          }),
        });
      }
    }
    // Location: where contracts of this kind are defined.
    const owners = new Map<Id, number>();
    for (const entity of list) if (entity.workspace) owners.set(entity.workspace, (owners.get(entity.workspace) ?? 0) + 1);
    const [top, count] = [...owners].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? [];
    const home = top ? byId.get(top) : undefined;
    if (home && count !== undefined && owners.size > 1 && count / list.length >= DOMINANT_SHARE && !APP_ROLES.has(home.role)) {
      const strays = list.filter((entity) => entity.workspace && entity.workspace !== top);
      rules.push({
        id: `contract/${key(kind)}-home`,
        category: "contract",
        severity: "info",
        title: `Define new ${label} in \`${home.name}\``,
        statement: `Define new ${label} in \`${home.name}\` (${home.path}): ${formatPercent(count / list.length)} of ${label} (${count}/${list.length}) live there.`,
        rationale: `${plural(owners.size, "workspace")} define ${label}; ${home.name} owns the large majority.`,
        confidence: round(count / list.length),
        evidenceCount: list.length,
        evidence: [...owners]
          .filter(([id]) => id !== top)
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .slice(0, MAX_EVIDENCE)
          .map(([id, n]) => ({ text: `${byId.get(id)?.name ?? id} defines ${plural(n, refEntityKindLabel(kind), label)}`, workspace: id, path: strays.find((entity) => entity.workspace === id)?.source.path ?? "" })),
        appliesTo: [home.path === "." ? "**" : `${home.path}/**`],
      });
    }
  }
  return rules.map((rule) => ({ ...rule, evidence: rule.evidence.map((item) => (item.path === "" ? withoutPath(item) : item)) }));
}

function coChangeRules(snapshot: Snapshot): EngineeringRule[] {
  const insights = snapshot.insights;
  if (!insights) return [];
  const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace]));
  const name = (scope: string, id: string) => (scope === "workspace" ? (byId.get(id)?.name ?? id) : id);
  const pairs = insights.coChanges.filter((pair) => pair.confidence >= MIN_RULE_CONFIDENCE);
  // One rule per file: a tightly knit group yields its strongest pair, not every combination.
  const used = new Set<string>();
  const files = pairs
    .filter((pair) => pair.scope === "file")
    .filter((pair) => (used.has(pair.a) || used.has(pair.b) ? false : (used.add(pair.a), used.add(pair.b), true)))
    .slice(0, MAX_CO_CHANGE_RULES);
  const workspaces = pairs.filter((pair) => pair.scope === "workspace").slice(0, 3);
  return [...files, ...workspaces].map((pair) => {
    // The side with fewer commits leads: editing it is when the partner is most often needed.
    const [lead, partner] = pair.commitsA <= pair.commitsB ? [pair.a, pair.b] : [pair.b, pair.a];
    const base = Math.min(pair.commitsA, pair.commitsB);
    return {
      id: `co-change/${key(lead)}--${key(partner)}`,
      category: "co-change" as const,
      severity: pair.hiddenCoupling ? ("warning" as const) : ("info" as const),
      title: `Change \`${name(pair.scope, lead)}\` together with \`${name(pair.scope, partner)}\``,
      statement: `When modifying \`${name(pair.scope, lead)}\`, also inspect/update \`${name(pair.scope, partner)}\` — co-changed in ${pair.coChangeCount}/${base} commits (${formatPercent(pair.confidence)}).`,
      rationale: `${pair.hiddenCoupling ? `No static ${pair.scope === "file" ? "import" : "dependency"} connects them, so the coupling is invisible in the code.` : `They are also connected by a static ${pair.scope === "file" ? "import" : "dependency"}.`} Window: the last ${plural(insights.window.commits, "commit")}.`,
      confidence: pair.confidence,
      evidenceCount: pair.coChangeCount,
      evidence: pair.samples.slice(0, MAX_EVIDENCE).map((commit) => ({ text: commit.subject, commit })),
      appliesTo: pair.scope === "file" ? [lead, partner] : [lead, partner].map((id) => byId.get(id)?.path).filter((path): path is string => path !== undefined).map((path) => (path === "." ? "**" : `${path}/**`)),
    };
  });
}

function hotspotRules(snapshot: Snapshot): EngineeringRule[] {
  const insights = snapshot.insights;
  if (!insights || insights.window.commits === 0) return [];
  const window = `the last ${plural(insights.window.commits, "commit")}${insights.window.from && insights.window.to ? ` (${insights.window.from.slice(0, 10)} → ${insights.window.to.slice(0, 10)})` : ""}`;
  return insights.hotspots.files
    .filter((spot) => spot.fixCount >= 3)
    .slice(0, MAX_HOTSPOT_RULES)
    .map((spot) => ({
      id: `hotspot/${key(spot.id)}`,
      category: "hotspot" as const,
      severity: spot.revertCount > 0 || spot.followUpFixes > 0 ? ("warning" as const) : ("info" as const),
      title: `Test \`${spot.id}\` before editing`,
      statement: `\`${spot.id}\` absorbed ${plural(spot.fixCount, "bug fix", "bug fixes")}${spot.revertCount > 0 ? ` and ${plural(spot.revertCount, "revert")}` : ""} recently — verify edge cases and run targeted tests before editing.`,
      rationale: `${spot.fixCount} of ${plural(spot.totalCommits, "commit")} touching it in ${window} were fixes (${formatPercent(spot.fixDensity)})${spot.followUpFixes > 0 ? `; ${plural(spot.followUpFixes, "fix", "fixes")} landed within 48 hours of an earlier fix or revert` : ""}.`,
      confidence: spot.fixDensity,
      evidenceCount: spot.totalCommits,
      evidence: spot.samples.slice(0, MAX_EVIDENCE).map((commit) => ({ text: commit.subject, commit, path: spot.id })),
      appliesTo: [spot.id],
    }));
}

function docsRules(snapshot: Snapshot): EngineeringRule[] {
  const rules: EngineeringRule[] = [];
  if (snapshot.docs.length === 0) return rules;
  const broken = snapshot.docs.filter((page) => page.links.some((link) => link.broken));
  const brokenLinks = broken.flatMap((page) => page.links.filter((link) => link.broken).map((link) => ({ page, link })));
  const totalLinks = snapshot.docs.reduce((sum, page) => sum + page.links.length, 0);
  if (brokenLinks.length > 0) {
    rules.push({
      id: "docs-hygiene/broken-links",
      category: "docs-hygiene",
      severity: "warning",
      title: "Fix broken documentation links",
      statement: `Fix ${plural(brokenLinks.length, "broken link")} in ${plural(broken.length, "guide")} and check links when moving files: ${formatPercent((totalLinks - brokenLinks.length) / Math.max(totalLinks, 1))} of ${plural(totalLinks, "doc link")} resolve.`,
      rationale: "Links are resolved against the files tracked at this commit.",
      confidence: round((totalLinks - brokenLinks.length) / Math.max(totalLinks, 1)),
      evidenceCount: totalLinks,
      evidence: brokenLinks.slice(0, MAX_EVIDENCE).map(({ page, link }) => ({ text: `${page.path}: \`${link.target}\` does not resolve`, path: page.path, ...(link.line ? { line: link.line } : {}) })),
      appliesTo: broken.map((page) => page.path),
    });
  }
  const stale = snapshot.docs.filter((page) => page.status === "stale");
  if (stale.length > 0) {
    const fresh = snapshot.docs.filter((page) => (page.status ?? "fresh") === "fresh").length;
    const mentioned = stale.flatMap((page) => page.drift.filter((drift) => drift.kind === "stale-mention" || drift.kind === "stale-signature").map((drift) => ({ page, drift })));
    rules.push({
      id: "docs-hygiene/stale-guides",
      category: "docs-hygiene",
      severity: "info",
      title: "Update guides that mention changed code",
      statement: `When changing an entity a guide mentions, update the guide in the same change: ${plural(stale.length, "guide")} mention code modified after the guide's last edit (${fresh}/${snapshot.docs.length} are fresh).`,
      rationale: "A guide is stale when an entity it mentions was modified in a commit newer than the guide's last commit.",
      confidence: round(fresh / snapshot.docs.length),
      evidenceCount: snapshot.docs.length,
      evidence: (mentioned.length > 0 ? mentioned : stale.map((page) => ({ page, drift: page.drift[0] })))
        .slice(0, MAX_EVIDENCE)
        .map(({ page, drift }) => ({ text: `${page.path}: ${drift?.message ?? "stale"}`, path: page.path, ...(drift?.line ? { line: drift.line } : {}), ...(drift?.entity ? { entity: drift.entity } : {}) })),
      appliesTo: stale.map((page) => page.path),
    });
  }
  return rules;
}

function withoutPath(item: RuleEvidence): RuleEvidence {
  const { path: _path, ...rest } = item;
  return rest;
}
