/**
 * Serializable view models for the insights, rules, blast radius, and walkthrough UI: plain JSON
 * with resolved hrefs, so islands never see the raw snapshot.
 */
import { computeBlastRadius, formatPercent, VISUAL_THEMES, type CommitRef, type ContractProtocol, type Hotspot, type Id, type RuleEvidence, type VisualFlow, type VisualFlowSource, type VisualImage } from "@everdoc/ir";
import type { ChannelContext } from "./context.js";
import { commitUrl, prUrl } from "./diff.js";
import { visualAssetPath } from "./routes.js";
import type { LinkRef } from "./types.js";

export interface CommitLink {
  /** `#123` or a short SHA. */
  label: string;
  title: string;
  date: string;
  href?: string;
}

export interface HotspotRow {
  id: string;
  label: string;
  href?: string;
  /** Monospace label (paths and entity names). */
  mono: boolean;
  kind?: string;
  workspace?: LinkRef;
  fixCount: number;
  revertCount: number;
  followUpFixes: number;
  totalCommits: number;
  fixDensity: number;
  samples: CommitLink[];
}

export interface CoChangeRow {
  scope: "file" | "workspace";
  a: LinkRef;
  b: LinkRef;
  together: number;
  /** Commits of the less-changed side. */
  base: number;
  confidence: number;
  hidden: boolean;
  samples: CommitLink[];
}

export interface OrphanRow {
  entity: LinkRef;
  kind: string;
  reason: "no-handler" | "no-callers";
  handlers: number;
  callers: number;
  workspace?: LinkRef;
  source?: LinkRef;
}

export interface ViolationRow {
  from: LinkRef;
  fromRole: string;
  to: LinkRef;
  toRole: string;
}

export interface InsightsModel {
  window: { commits: number; fixes: number; reverts: number; from?: string; to?: string };
  files: HotspotRow[];
  workspaces: HotspotRow[];
  entities: HotspotRow[];
  coChanges: CoChangeRow[];
  orphans: OrphanRow[];
  violations: ViolationRow[];
}

export function commitLink(ctx: ChannelContext, commit: CommitRef): CommitLink {
  const href = commit.pr !== undefined ? prUrl(ctx.repoUrl, commit.pr) : commitUrl(ctx.repoUrl, commit.sha);
  return { label: commit.pr !== undefined ? `#${commit.pr}` : commit.sha.slice(0, 7), title: commit.subject, date: commit.date.slice(0, 10), ...(href ? { href } : {}) };
}

function workspaceLink(ctx: ChannelContext, id: Id | undefined): LinkRef | undefined {
  if (!id) return undefined;
  const workspace = ctx.workspaces.get(id);
  const node = ctx.nodes.get(id);
  const href = ctx.workspaceHref(id);
  return { label: workspace?.name ?? node?.label ?? id, ...(href ? { href } : {}) };
}

function entityLink(ctx: ChannelContext, id: Id): LinkRef {
  const entity = ctx.entities.get(id);
  const href = ctx.entityHref(id);
  return { label: entity?.name ?? id, ...(href ? { href } : {}) };
}

function fileLink(ctx: ChannelContext, path: string): LinkRef {
  const href = ctx.permalink({ path });
  return { label: path, ...(href ? { href } : {}) };
}

export function insightsModel(ctx: ChannelContext): InsightsModel | undefined {
  const insights = ctx.snapshot.insights;
  if (!insights) return undefined;
  const row = (spot: Hotspot, link: LinkRef, mono: boolean, kind?: string): HotspotRow => {
    const workspace = workspaceLink(ctx, spot.workspace);
    return {
      id: spot.id,
      label: link.label,
      ...(link.href ? { href: link.href } : {}),
      mono,
      ...(kind ? { kind } : {}),
      ...(workspace ? { workspace } : {}),
      fixCount: spot.fixCount,
      revertCount: spot.revertCount,
      followUpFixes: spot.followUpFixes,
      totalCommits: spot.totalCommits,
      fixDensity: spot.fixDensity,
      samples: spot.samples.slice(0, 3).map((commit) => commitLink(ctx, commit)),
    };
  };
  return {
    window: insights.window,
    files: insights.hotspots.files.map((spot) => row(spot, fileLink(ctx, spot.id), true)),
    workspaces: insights.hotspots.workspaces.map((spot) => row(spot, workspaceLink(ctx, spot.id) ?? { label: spot.id }, true)),
    entities: insights.hotspots.entities.map((spot) => row(spot, entityLink(ctx, spot.id), true, ctx.entities.get(spot.id)?.kind)),
    coChanges: insights.coChanges.map((pair) => ({
      scope: pair.scope,
      a: pair.scope === "file" ? fileLink(ctx, pair.a) : (workspaceLink(ctx, pair.a) as LinkRef),
      b: pair.scope === "file" ? fileLink(ctx, pair.b) : (workspaceLink(ctx, pair.b) as LinkRef),
      together: pair.coChangeCount,
      base: Math.min(pair.commitsA, pair.commitsB),
      confidence: pair.confidence,
      hidden: pair.hiddenCoupling,
      samples: pair.samples.slice(0, 3).map((commit) => commitLink(ctx, commit)),
    })),
    orphans: insights.orphans.map((orphan) => {
      const entity = ctx.entities.get(orphan.entity);
      const workspace = workspaceLink(ctx, orphan.workspace);
      const href = entity ? ctx.permalink(entity.source) : undefined;
      return {
        entity: entityLink(ctx, orphan.entity),
        kind: orphan.kind,
        reason: orphan.reason,
        handlers: orphan.handlers,
        callers: orphan.callers,
        ...(workspace ? { workspace } : {}),
        ...(entity ? { source: { label: `${entity.source.path}${entity.source.line ? `:${entity.source.line}` : ""}`, ...(href ? { href } : {}) } } : {}),
      };
    }),
    violations: insights.layerViolations.map((violation) => ({
      from: workspaceLink(ctx, violation.from) as LinkRef,
      fromRole: violation.fromRole,
      to: workspaceLink(ctx, violation.to) as LinkRef,
      toRole: violation.toRole,
    })),
  };
}

export interface RuleEvidenceView {
  text: string;
  link?: LinkRef;
  commit?: CommitLink;
}

export interface RuleView {
  id: string;
  category: string;
  severity: "error" | "warning" | "info";
  title: string;
  statement: string;
  rationale: string;
  confidence: number;
  confidenceLabel: string;
  evidenceCount: number;
  evidence: RuleEvidenceView[];
}

function evidenceView(ctx: ChannelContext, item: RuleEvidence): RuleEvidenceView {
  if (item.commit) return { text: item.text, commit: commitLink(ctx, item.commit) };
  if (item.entity && ctx.entityHref(item.entity)) return { text: item.text, link: { label: ctx.entities.get(item.entity)?.name ?? item.entity, href: ctx.entityHref(item.entity) as string } };
  if (item.path) {
    const href = ctx.permalink({ path: item.path, ...(item.line ? { line: item.line } : {}) });
    return { text: item.text, link: { label: `${item.path}${item.line ? `:${item.line}` : ""}`, ...(href ? { href } : {}) } };
  }
  if (item.workspace) {
    const link = workspaceLink(ctx, item.workspace);
    return { text: item.text, ...(link ? { link } : {}) };
  }
  return { text: item.text };
}

export function ruleViews(ctx: ChannelContext): RuleView[] {
  return (ctx.snapshot.rules ?? []).map((rule) => ({
    id: rule.id,
    category: rule.category,
    severity: rule.severity,
    title: rule.title,
    statement: rule.statement,
    rationale: rule.rationale,
    confidence: rule.confidence,
    confidenceLabel: formatPercent(rule.confidence),
    evidenceCount: rule.evidenceCount,
    evidence: rule.evidence.map((item) => evidenceView(ctx, item)),
  }));
}

export interface BlastRadiusView {
  direct: LinkRef[];
  transitive: LinkRef[];
  apps: LinkRef[];
  runtimes: string[];
  contracts: Array<{ protocol: ContractProtocol; count: number }>;
}

/** Blast radius of one or more workspaces/entities, with links. */
export function blastRadiusView(ctx: ChannelContext, targets: Id | readonly Id[]): BlastRadiusView {
  const radius = computeBlastRadius(ctx.snapshot, targets);
  const links = (ids: readonly Id[]) => ids.map((id) => workspaceLink(ctx, id) as LinkRef);
  return {
    direct: links(radius.direct),
    transitive: links(radius.transitive),
    apps: links(radius.apps),
    runtimes: radius.runtimes,
    contracts: (Object.entries(radius.contracts) as Array<[ContractProtocol, number]>).filter(([, count]) => count > 0).map(([protocol, count]) => ({ protocol, count })),
  };
}

export interface StoryboardImage {
  url: string;
  width?: number;
  height?: number;
}

export interface StoryboardStep {
  id: string;
  title: string;
  caption?: string;
  route?: LinkRef;
  entity?: LinkRef & { kind: string };
  light?: StoryboardImage;
  dark?: StoryboardImage;
}

export interface StoryboardFlow {
  id: string;
  title: string;
  description?: string;
  source: VisualFlowSource;
  steps: StoryboardStep[];
}

/** A walkthrough screenshot as a URL under the site base (so sites served from a subpath work), with its size. */
export const imageView = (ctx: ChannelContext, channel: string, image: VisualImage | undefined): StoryboardImage | undefined =>
  image ? { url: ctx.siteUrl(visualAssetPath(channel, image.path)), ...(image.width ? { width: image.width } : {}), ...(image.height ? { height: image.height } : {}) } : undefined;

/**
 * Steps of `flow` that `other` (the same flow in another channel) shows differently: some theme's
 * screenshot has other bytes there. Captures shared by every channel are identical, so there is
 * nothing to compare.
 */
export function changedVisualSteps(flow: VisualFlow, other: VisualFlow): Set<string> {
  const mine = new Map(flow.steps.map((step) => [step.id, step]));
  const changed = new Set<string>();
  for (const step of other.steps) {
    const own = mine.get(step.id);
    if (own && VISUAL_THEMES.some((theme) => step.images[theme] !== undefined && step.images[theme]?.hash !== own.images[theme]?.hash)) changed.add(step.id);
  }
  return changed;
}

/** A visual flow with image URLs under the site base and links for routes and entities. */
export function storyboardFlow(ctx: ChannelContext, flow: VisualFlow, channel = ctx.channel): StoryboardFlow {
  const routes = new Map<string, Id>();
  for (const entity of ctx.snapshot.entities) if (entity.kind === "route") routes.set(entity.path, entity.id);
  return {
    id: flow.id,
    title: flow.title,
    ...(flow.description ? { description: flow.description } : {}),
    source: flow.source,
    steps: flow.steps.map((step) => {
      const routeEntity = step.route ? routes.get(step.route) : undefined;
      const routeHref = routeEntity ? ctx.entityHref(routeEntity) : undefined;
      const entity = step.linkedEntity ? ctx.entities.get(step.linkedEntity) : undefined;
      const entityHref = entity ? ctx.entityHref(entity.id) : undefined;
      const light = imageView(ctx, channel, step.images.light);
      const dark = imageView(ctx, channel, step.images.dark);
      return {
        id: step.id,
        title: step.title,
        ...(step.caption ? { caption: step.caption } : {}),
        ...(step.route ? { route: { label: step.route, ...(routeHref ? { href: routeHref } : {}) } } : {}),
        ...(entity ? { entity: { label: entity.name, kind: entity.kind, ...(entityHref ? { href: entityHref } : {}) } } : {}),
        ...(light ? { light } : {}),
        ...(dark ? { dark } : {}),
      };
    }),
  };
}
