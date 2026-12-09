import { isKeyFlow, rankFlows } from "@everdoc/llms";
import { ArrowRightIcon, GitCompareArrowsIcon, NetworkIcon, PlugIcon, WorkflowIcon } from "lucide-react";
import { CompletenessBadge } from "../components/completeness.js";
import { AiSummary } from "../components/summary.js";
import { CodeBlock, DiffBadge, EvidenceLink, KindBadge, MoreLink, ProtocolDot, SectionHeader, ShowcaseCard, StatGrid, Step, Stepper, Ticks, externalRender, type StatItem } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { buttonVariants } from "../components/ui/button.js";
import { Card, CardAction, CardDescription, CardHeader, CardPanel, CardTitle } from "../components/ui/card.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { channelContext, comparePair, type ChannelContext } from "../lib/context.js";
import { changeMark, commitUrl, kindDeltas, prUrl, topChanges } from "../lib/diff.js";
import { FEATURE_STATUS_GLYPH, FEATURE_STATUS_LABEL, featureChanges, hasFeatures, splitFeatureDiffs, splitFeaturesByTier } from "../lib/features.js";
import { storyboardFlow } from "../lib/insights.js";
import { formatDate } from "../lib/page.js";
import { edgeProtocol, entityProtocol } from "../lib/protocol.js";
import { commandLines, usageLines, type CliQuickstart } from "../lib/quickstart.js";
import { REFERENCE_SECTIONS, sectionCounts } from "../lib/routes.js";
import { cn } from "../lib/utils.js";
import { FeatureCard, featureCardModel } from "./feature-visuals.js";

/** Feature highlights at the top of the home page's "Since" card. */
export const MAX_HOME_FEATURES = 4;
/** Product features shown as cards on the home page (the features page has every one). */
export const MAX_HOME_PRODUCT_FEATURES = 6;

const BLURBS: Record<string, string> = {
  cli: "Commands, flags, and defaults",
  env: "Variables, phases, and readers",
  rpc: "Methods with input, output, and wiring",
  http: "Routes, handlers, and payloads",
  ipc: "Channels between processes",
  mcp: "Tools, resources, and prompts",
  routes: "UI routes and layouts",
  events: "Bus and emitter events",
  processes: "Spawned external programs",
  config: "Configuration files",
  schemas: "Data schemas by workspace",
};

function sectionDelta(ctx: ChannelContext, kinds: readonly string[]) {
  const deltas = kindDeltas(ctx.headDiff);
  let added = 0;
  let removed = 0;
  for (const kind of kinds) {
    const delta = deltas.get(kind as never);
    if (delta) {
      added += delta.added;
      removed += delta.removed;
    }
  }
  return { added, removed };
}

/** Hero and telemetry strip of a channel home page. */
export function HomeHero({ ctx }: { ctx: ChannelContext }) {
  const { snapshot } = ctx;
  const meta = snapshot.meta;
  const counts = sectionCounts(ctx);
  const diff = ctx.headDiff ?? ctx.baseDiff;
  const otherLabel = diff ? ctx.data.channels.find((channel) => channel.name === (ctx.headDiff ? diff.base.channel : diff.head.channel))?.label : undefined;
  const breaking = ctx.headDiff?.summary.severity.breaking ?? 0;
  const stats: StatItem[] = [
    { label: "Workspaces", value: snapshot.workspaces.length, href: ctx.url("architecture") },
    ...(hasFeatures(snapshot) ? [{ label: "Features", value: snapshot.features?.length ?? 0, href: ctx.url("features"), added: (ctx.headDiff?.features ?? []).filter((change) => change.status === "added").length, removed: (ctx.headDiff?.features ?? []).filter((change) => change.status === "removed").length }] : []),
    { label: "Flows", value: snapshot.flows.length, href: ctx.url("flows"), added: ctx.headDiff?.summary.flows.added ?? 0, removed: ctx.headDiff?.summary.flows.removed ?? 0 },
    ...REFERENCE_SECTIONS.filter((section) => (counts.get(section.kind) ?? 0) > 0).map((section) => {
      const protocol = entityProtocol(section.kinds[0] as string);
      return { label: section.label, value: (counts.get(section.kind) ?? 0).toLocaleString("en-US"), href: ctx.url(section.sub), ...(protocol ? { protocol } : {}), ...sectionDelta(ctx, section.kinds) };
    }),
    { label: "Guides", value: snapshot.docs.length, href: ctx.url("guides"), added: ctx.headDiff?.docs.added.length ?? 0, removed: ctx.headDiff?.docs.removed.length ?? 0 },
  ];
  if (ctx.headDiff) stats.push({ label: `Breaking since ${otherLabel ?? ctx.headDiff.base.channel}`, value: breaking, href: `${ctx.base}compare/${comparePair(ctx.headDiff)}`, ...(breaking > 0 ? { tone: "error" as const } : {}) });

  return (
    <section className="flex flex-col gap-8">
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" size="lg" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            {ctx.label} channel
          </Badge>
          <Badge variant="outline" size="lg" render={externalRender(ctx.treeUrl, meta.commit)} className="gap-1.5 font-mono text-muted-foreground">
            {meta.ref ? <span className="text-foreground">{meta.ref}</span> : null}
            {meta.commit.slice(0, 7)}
          </Badge>
          {meta.committedAt ? <span className="text-muted-foreground text-xs">Committed {formatDate(meta.committedAt)}</span> : null}
        </div>
        <div className="flex flex-col gap-3">
          <h1 className="font-bold font-heading text-4xl tracking-tight sm:text-5xl">{meta.repo.name}</h1>
          <p className="max-w-2xl text-lg text-muted-foreground text-pretty">
            The architecture, execution flows, and API reference of {meta.repo.name}, compiled from source. {snapshot.workspaces.length} workspaces, {snapshot.entities.length.toLocaleString("en-US")} reference entities, and {snapshot.flows.length.toLocaleString("en-US")} traced flows.
          </p>
        </div>
        <AiSummary text={ctx.summaries?.overview?.text} model={ctx.summaryModel} size="lg" className="max-w-3xl" />
        <div className="flex flex-wrap items-center gap-2">
          <a href={ctx.url("architecture")} className={buttonVariants({ size: "lg" })}>
            <NetworkIcon />
            Explore architecture
          </a>
          {diff ? (
            <a href={`${ctx.base}compare/${comparePair(diff)}`} className={buttonVariants({ variant: "outline", size: "lg" })}>
              <GitCompareArrowsIcon />
              Compare {ctx.data.channels.find((channel) => channel.name === diff.head.channel)?.label ?? diff.head.channel} vs {ctx.data.channels.find((channel) => channel.name === diff.base.channel)?.label ?? diff.base.channel}
            </a>
          ) : null}
          <button type="button" data-open-llms className={buttonVariants({ variant: "ghost", size: "lg" })}>
            <PlugIcon />
            Connect agent
          </button>
        </div>
      </div>
      <StatGrid items={stats} />
    </section>
  );
}

/** "Since stable" highlights, key flows, and the reference index below the home map. */
export function HomeBody({ ctx }: { ctx: ChannelContext }) {
  const { snapshot } = ctx;
  const counts = sectionCounts(ctx);
  const diff = ctx.headDiff ?? ctx.baseDiff;
  const otherChannel = diff ? (ctx.headDiff ? diff.base.channel : diff.head.channel) : undefined;
  const otherLabel = ctx.data.channels.find((channel) => channel.name === otherChannel)?.label ?? otherChannel;
  const diffTitle = ctx.headDiff ? `Since ${otherLabel}` : ctx.baseDiff ? `Coming in ${otherLabel}` : undefined;
  const repo = ctx.repoUrl;
  const top = diff ? topChanges(diff, 8) : [];
  // New and expanded features lead the card; they link to the head channel, where those features exist.
  const highlights = splitFeatureDiffs(diff).highlights.slice(0, MAX_HOME_FEATURES);
  const headCtx = diff && highlights.length > 0 ? (ctx.headDiff ? ctx : channelContext(ctx.data, diff.head.channel as string, ctx.base)) : undefined;
  const keyFlows = rankFlows(snapshot.flows).filter(isKeyFlow).slice(0, 8);
  const flowProtocol = (flowId: string) => {
    const flow = snapshot.flows.find((item) => item.id === flowId);
    return entityProtocol(flow?.trigger.kind ?? "") ?? edgeProtocol(flow?.steps[0]?.via);
  };

  return (
    <div className="flex flex-col gap-12">
      <div className={cn("grid grid-cols-1 gap-6", diff && diffTitle ? "xl:grid-cols-2" : "")}>
        {diff && diffTitle ? (
          <Card id="changes" className="scroll-m-20">
            <CardHeader>
              <CardTitle className="text-base">{diffTitle}</CardTitle>
              <CardDescription>{diff.headline}</CardDescription>
              <CardAction>
                <MoreLink href={`${ctx.base}compare/${comparePair(diff)}`}>Full diff</MoreLink>
              </CardAction>
            </CardHeader>
            <CardPanel className="flex flex-col gap-4">
              {headCtx ? (
                <div className="ft-chips" role="group" aria-label="New and expanded features">
                  {highlights.map((change) => (
                    <a key={change.id} className="ft-chip" href={headCtx.featureHref(change.id)} title={`${FEATURE_STATUS_LABEL[change.status]}: ${change.headline}`}>
                      <span className="ft-status" data-status={change.status}>
                        {FEATURE_STATUS_GLYPH[change.status]} {FEATURE_STATUS_LABEL[change.status]}
                      </span>
                      <span>{change.title}</span>
                    </a>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Badge variant={diff.summary.severity.breaking > 0 ? "error" : "secondary"}>{diff.summary.severity.breaking} breaking</Badge>
                <Badge variant={diff.summary.severity.notable > 0 ? "warning" : "secondary"}>{diff.summary.severity.notable} notable</Badge>
                <Badge variant="secondary">{diff.summary.severity.patch} patch</Badge>
                <Badge variant="outline">
                  {diff.commits.total.toLocaleString("en-US")} commits · {diff.commits.cited} cited
                </Badge>
              </div>
              {top.length > 0 ? (
                <ul className="-mx-2 flex flex-col">
                  {top.map((change) => {
                    const href = ctx.headDiff ? ctx.entityHref(change.id) : undefined;
                    const evidence = change.evidence[0];
                    return (
                      <li key={`${change.id}:${change.op}`} className="flex items-start gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent">
                        <DiffBadge mark={changeMark(change)} className="mt-0.5" />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex min-w-0 items-center gap-2">
                            <KindBadge kind={change.kind} />
                            {href ? (
                              <a href={href} className="min-w-0 truncate font-mono text-[0.8125rem] hover:underline hover:underline-offset-4">
                                {change.name}
                              </a>
                            ) : (
                              <span className="min-w-0 truncate font-mono text-[0.8125rem]">{change.name}</span>
                            )}
                          </div>
                          <span className="line-clamp-1 text-muted-foreground text-xs"><Ticks text={change.reasons[0] ?? change.op} /></span>
                        </div>
                        {evidence ? <EvidenceLink href={evidence.pr !== undefined ? prUrl(repo, evidence.pr) : commitUrl(repo, evidence.sha)} sha={evidence.sha} {...(evidence.pr !== undefined ? { pr: evidence.pr } : {})} title={evidence.subject} /> : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground text-sm">No breaking or notable changes.</p>
              )}
            </CardPanel>
          </Card>
        ) : null}
        <Card id="key-flows" className="scroll-m-20">
          <CardHeader>
            <CardTitle className="text-base">Key flows</CardTitle>
            <CardDescription>The most important execution paths, traced hop by hop.</CardDescription>
            <CardAction>
              <MoreLink href={ctx.url("flows")}>All {snapshot.flows.length}</MoreLink>
            </CardAction>
          </CardHeader>
          <CardPanel>
            {keyFlows.length > 0 ? (
              <ul className={cn("-mx-2 grid", !(diff && diffTitle) && "sm:grid-cols-2 sm:gap-x-4")}>
                {keyFlows.map((flow) => {
                  const protocol = flowProtocol(flow.id);
                  return (
                    <li key={flow.id}>
                      <a href={ctx.flowHref(flow.id)} className="group flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background shadow-xs/5">
                          <WorkflowIcon className="size-4" style={{ color: `var(--p-${protocol})` }} aria-hidden="true" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate font-medium text-sm">{flow.title}</span>
                          <span className="flex items-center gap-2 text-muted-foreground text-xs">
                            <ProtocolDot protocol={protocol} />
                            {flow.trigger.kind} · {flow.steps.length} steps
                          </span>
                        </span>
                        <CompletenessBadge completeness={flow.completeness} size="sm" />
                        <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" />
                      </a>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <Empty className="py-8">
                <EmptyHeader>
                  <EmptyTitle>No key flows</EmptyTitle>
                  <EmptyDescription>No flows were ranked as key for this snapshot.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </CardPanel>
        </Card>
      </div>

      <section className="flex flex-col gap-4">
        <SectionHeader id="reference" title="Reference" description="The public surface of the codebase. Every entry links to the line that defines it." action={<MoreLink href={ctx.url("reference")}>Overview</MoreLink>} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {REFERENCE_SECTIONS.filter((section) => (counts.get(section.kind) ?? 0) > 0).map((section) => {
            const protocol = entityProtocol(section.kinds[0] as string);
            const delta = sectionDelta(ctx, section.kinds);
            return (
              <a key={section.kind} href={ctx.url(section.sub)} className="group relative flex flex-col gap-1 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
                <span className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-medium text-sm">
                    <ProtocolDot protocol={protocol} />
                    {section.label}
                  </span>
                  <span className="font-heading font-semibold text-muted-foreground tabular-nums">{(counts.get(section.kind) ?? 0).toLocaleString("en-US")}</span>
                </span>
                <span className="text-muted-foreground text-xs">{BLURBS[section.kind] ?? ""}</span>
                {delta.added + delta.removed > 0 ? (
                  <span className="mt-1 flex gap-1">
                    {delta.added ? <Badge variant="success" size="sm">+{delta.added}</Badge> : null}
                    {delta.removed ? <Badge variant="secondary" size="sm">−{delta.removed}</Badge> : null}
                  </span>
                ) : null}
              </a>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/** "Quickstart": the repository's top-level CLI binary, its usage, and its top-level commands, as a stepper. */
export function Quickstart({ ctx, quickstart, className }: { ctx: ChannelContext; quickstart: CliQuickstart; className?: string }) {
  const { bin, root, commands, total, workspace } = quickstart;
  return (
    <section className={cn("flex flex-col gap-6", className)}>
      <SectionHeader id="quickstart" title="Quickstart" description={`The ${bin} command line, read from ${workspace.name}.`} />
      <Stepper label="CLI quickstart">
        <Step
          n={1}
          title={
            <>
              Run <code className="ui-site-2">{bin}</code>
            </>
          }
        >
          {root?.description ? (
            <p className="step-d line-clamp-3">
              <Ticks text={root.description} />
            </p>
          ) : null}
          <CodeBlock language="Usage" code={usageLines(quickstart)} />
        </Step>
        {commands.length > 0 ? (
          <Step n={2} title="Pick a command">
            <p className="step-d">
              {commands.length === total - (root ? 1 : 0) ? "Every command" : `${commands.length} of the top-level commands`}, with the description from its source.
            </p>
            <CodeBlock language="Bash" code={commandLines(commands)} />
          </Step>
        ) : null}
        <Step n={commands.length > 0 ? 3 : 2} title="Look up every flag">
          <p className="step-d">
            All {total.toLocaleString("en-US")} {total === 1 ? "command" : "commands"} with their flags, arguments, and defaults, each linked to the line that defines it.
          </p>
          <div className="step-x">
            <a href={ctx.url("reference/cli")} className="ui-site-3 text-sm hover:decoration-foreground/64">
              CLI reference
            </a>
          </div>
        </Step>
      </Stepper>
    </section>
  );
}

/** One framed screenshot from the first walkthrough, so the home page shows the running product. */
export function FeaturedWalkthrough({ ctx, className }: { ctx: ChannelContext; className?: string }) {
  const visual = (ctx.snapshot.visualFlows ?? []).map((flow) => storyboardFlow(ctx, flow)).find((flow) => flow.steps.some((step) => step.light || step.dark));
  if (!visual) return null;
  const count = ctx.snapshot.visualFlows?.length ?? 0;
  const step = visual.steps.find((candidate) => candidate.light || candidate.dark);
  return (
    <section className={cn("flex flex-col gap-4", className)}>
      <SectionHeader id="walkthroughs" title="Walkthroughs" description="The running app, screen by screen, in light and dark." action={<MoreLink href={ctx.url("walkthroughs")}>{count === 1 ? "Open" : `All ${count}`}</MoreLink>} />
      <ShowcaseCard
        href={ctx.url(`walkthroughs/${visual.id}`)}
        {...(step?.light ? { light: step.light } : {})}
        {...(step?.dark ? { dark: step.dark } : {})}
        {...(step?.route ? { bar: step.route.label } : {})}
        alt={`${visual.title}: ${step?.title ?? ""}`}
        imageClassName="sm:aspect-[2/1]"
        title={visual.title}
        description={visual.description ?? `${visual.steps.length} ${visual.steps.length === 1 ? "screen" : "screens"}, starting with ${step?.title ?? "the first"}.`}
        badge={`${visual.steps.length} ${visual.steps.length === 1 ? "step" : "steps"}`}
      />
    </section>
  );
}

/** The top product features as compact cards (screenshot or schematic, maturity, what it does), so the home page leads with what the product does. */
export function HomeFeatures({ ctx, className }: { ctx: ChannelContext; className?: string }) {
  const { product } = splitFeaturesByTier(ctx.snapshot.features);
  if (product.length === 0) return null;
  const shown = product.slice(0, MAX_HOME_PRODUCT_FEATURES);
  const changes = featureChanges(ctx.headDiff);
  const baseLabel = ctx.data.channels.find((channel) => channel.name === ctx.headDiff?.base.channel)?.label ?? ctx.headDiff?.base.channel ?? "";
  return (
    <section className={cn("flex flex-col gap-4", className)}>
      <SectionHeader id="features" title="Features" description="What people can do with it, from the screens and settings down to how each one works." action={<MoreLink href={ctx.url("features")}>{product.length > shown.length ? `All ${product.length}` : "Open"}</MoreLink>} />
      <ul className="ft-showcase" data-home="">
        {shown.map((feature) => (
          <FeatureCard key={feature.id} ctx={ctx} model={featureCardModel(ctx, feature)} change={changes.get(feature.id)} baseLabel={baseLabel} compact />
        ))}
      </ul>
    </section>
  );
}
