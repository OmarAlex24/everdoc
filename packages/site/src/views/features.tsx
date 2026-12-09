/**
 * Vertical features, human first: the index (product features as a visual showcase, internal
 * subsystems folded below), and one feature's page, from what a person sees (screenshots, how to
 * turn it on and where to find it, a schematic of how it works, recent changes) down to the
 * technical reference engineers and agents need (API surface, tables, modules, flags, flows,
 * schemas, detection seeds), collapsed under "Under the hood". Static HTML and SVG: nothing hydrates.
 */
import { rankFlows } from "@everdoc/llms";
import { renderStateMachineDiagram, type Feature, type FeatureDiff, type FeatureDiffStatus, type FeatureFlag, type FeatureFlagMaturity, type RefEntity, type StateMachine } from "@everdoc/ir";
import { ArrowDownIcon, BotIcon, FileTextIcon, MonitorIcon } from "lucide-react";
import type { ReactNode } from "react";
import { CompletenessBadge } from "../components/completeness.js";
import { ChipLink, CodeBlock, DiffBadge, EvidenceLink, KindBadge, PageHeader, ProtocolDot, SectionHeader, ShowcaseCard, StatGrid, Ticks } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { comparePair, type ChannelContext } from "../lib/context.js";
import { commitUrl, prUrl } from "../lib/diff.js";
import { hasSchematic, layoutFeatureSchematic, schematicSignals, type SchematicSignals } from "../lib/feature-schematic.js";
import {
  commandLine,
  FEATURE_STATUS_GLYPH,
  FEATURE_STATUS_LABEL,
  FEATURE_SURFACES,
  featureAiSummary,
  featureAnchors,
  featureChanges,
  featureCommands,
  featureDescription,
  featureFacts,
  featureFlags,
  featureMachines,
  featureMetrics,
  featureScreens,
  featureStatusText,
  flagDefaultText,
  flagsMaturity,
  metricText,
  resolveFeatureVisuals,
  SEED_LABEL,
  sortedSeeds,
  splitFeatureDiffs,
  splitFeaturesByTier,
  type FeatureFacts,
  type ResolvedFeatureVisual,
} from "../lib/features.js";
import { edgeProtocol, entityProtocol } from "../lib/protocol.js";
import { drawableStateMachine, layoutStateMachine, STATE_GEOMETRY } from "../lib/state-diagram.js";
import { byString, plural } from "../lib/utils.js";
import { FeatureCard, featureCardModel, MaturityPill, SchematicSvg, ThemedShot } from "./feature-visuals.js";
import { Src } from "./findings.js";
import { CommitLine } from "./project.js";

/** Rows shown inline per list (routes, API surface, tables, configuration, flows); `features/<slug>.md` lists every one. */
export const MAX_FEATURE_ROWS = 30;
/** Non-table schemas shown inline as chips (the Markdown page does not list them, so the rest is only counted). */
export const MAX_FEATURE_SCHEMAS = 18;
/** Module directories shown inline (the Markdown page only counts them). */
export const MAX_FEATURE_MODULES = 40;
/** Transitions listed per state machine. */
export const MAX_MACHINE_TRANSITIONS = 40;
/** Gate sites listed per feature flag (the Markdown page lists every gate). */
export const MAX_FLAG_GATES = 6;
/** Screenshots on a feature page: the hero, then a strip of the rest. */
export const MAX_FEATURE_SHOTS = 5;
/** Screens and CLI commands listed under "Where to find it". */
export const MAX_ENTRY_POINTS = 6;

function channelLabel(ctx: ChannelContext, channel: string | undefined): string {
  return ctx.data.channels.find((candidate) => candidate.name === channel)?.label ?? channel ?? "";
}

/** A feature's change relative to the base channel: glyph and word, optionally a link (to the compare page). */
export function FeatureStatus({ status, text, href, title }: { status: FeatureDiffStatus; text?: string; href?: string | undefined; title?: string }) {
  const body = (
    <>
      <span aria-hidden="true">{FEATURE_STATUS_GLYPH[status]}</span>
      <span>{text ?? FEATURE_STATUS_LABEL[status]}</span>
    </>
  );
  return href ? (
    <a className="ft-status" data-status={status} href={href} title={title}>
      {body}
    </a>
  ) : (
    <span className="ft-status" data-status={status} title={title}>
      {body}
    </span>
  );
}

const flagsTitle = (flags: readonly FeatureFlag[], maturity: FeatureFlagMaturity | undefined) =>
  `Gated by ${plural(flags.length, "feature flag", "feature flags")}${maturity ? `, declared ${maturity} in source` : ""}`;

/** `4 RPCs · 1 table`: the first few non-zero counts of a feature, for compact rows. */
export function featureCounts(facts: FeatureFacts, max = 3): string {
  return featureMetrics(facts)
    .slice(0, max)
    .map(metricText)
    .join(" · ");
}

/**
 * The lede of `/features`. It promises screens, toggles, and a technical reference only "where the
 * code has them": many product features have no captured screen or flag.
 */
export function featuresLede(ctx: ChannelContext): string {
  const { product, internal } = splitFeaturesByTier(ctx.snapshot.features);
  const name = ctx.snapshot.meta.repo.name;
  if (product.length === 0) return `${plural(internal.length, "internal subsystem", "internal subsystems")} of ${name}, each from its API surface down to the workspaces, tables, and state machines behind it. Compiled from the code.`;
  const folded = internal.length > 0 ? `. The ${plural(internal.length, "internal subsystem", "internal subsystems")} behind them are folded below` : "";
  return `What ${name} lets people do: ${plural(product.length, "product feature", "product features")} assembled from routes, flags, and APIs, with captured screens, settings toggles, and a technical reference where the code has them${folded}. Compiled from the code.`;
}

/** `/features`: product features as a visual showcase, then the internal subsystems folded below. */
export function FeaturesIndex({ ctx }: { ctx: ChannelContext }) {
  const { product, internal } = splitFeaturesByTier(ctx.snapshot.features);
  const changes = featureChanges(ctx.headDiff);
  const baseLabel = channelLabel(ctx, ctx.headDiff?.base.channel);
  const { updated, removed } = splitFeatureDiffs(ctx.headDiff);
  const counts = new Map<FeatureDiffStatus, number>();
  for (const change of [...updated, ...removed]) counts.set(change.status, (counts.get(change.status) ?? 0) + 1);
  // With both tiers the product grid gets its own heading, so card titles sit one level below it.
  const tiered = product.length > 0 && internal.length > 0;
  return (
    <div className="flex flex-col gap-10">
      {ctx.headDiff && counts.size > 0 ? (
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground text-sm">
          <span>Since {baseLabel}:</span>
          {(["added", "expanded", "modified", "removed"] as const).map((status) =>
            counts.get(status) ? <FeatureStatus key={status} status={status} text={`${counts.get(status)} ${FEATURE_STATUS_LABEL[status].toLowerCase()}`} /> : null,
          )}
          <a className="ui-site-3 hover:decoration-foreground/64" href={`${ctx.base}compare/${comparePair(ctx.headDiff)}#features`}>
            Compare
          </a>
        </p>
      ) : null}
      {product.length > 0 ? (
        <section className="flex flex-col gap-5" aria-labelledby={tiered ? "product-features" : undefined}>
          {tiered ? <SectionHeader id="product-features" title="Product features" description="What people can see and do, with screenshots where the walkthroughs captured them." /> : null}
          <ul className="ft-showcase">
            {product.map((feature) => (
              <FeatureCard key={feature.id} ctx={ctx} model={featureCardModel(ctx, feature)} change={changes.get(feature.id)} baseLabel={baseLabel} heading={tiered ? "h3" : "h2"} />
            ))}
          </ul>
        </section>
      ) : null}
      {internal.length > 0 ? (
        <details id="internal-subsystems" className="ft-internal-disclosure" open={product.length === 0}>
          <summary>
            <span className="ft-internal-t">
              Internal subsystems <span>({internal.length.toLocaleString("en-US")})</span>
            </span>
            <span className="ft-internal-d">Shared infrastructure and plumbing behind the product, for engineers and agents.</span>
          </summary>
          <ul className="ft-rows">
            {internal.map((feature) => {
              const facts = featureFacts(feature, ctx.entities, ctx.snapshot);
              const change = changes.get(feature.id);
              const flags = featureFlags(feature, ctx.snapshot);
              const maturity = flagsMaturity(flags);
              return (
                <li key={feature.id} className="ft-irow">
                  <a className="ft-iname" href={ctx.featureHref(feature.id)}>
                    {feature.title}
                  </a>
                  {flags.length > 0 ? <MaturityPill maturity={maturity} title={flagsTitle(flags, maturity)} /> : null}
                  {change ? <FeatureStatus status={change.status} text={featureStatusText(change.status, baseLabel)} title={change.headline} /> : null}
                  <span className="ft-idesc">
                    <Ticks text={featureDescription(ctx, feature)} />
                  </span>
                  <span className="ft-icount">{featureCounts(facts) || (feature.modules.length > 0 ? plural(feature.modules.length, "module", "modules") : "")}</span>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Everything one feature page renders, resolved once (the page also builds its outline from it). */
export interface FeatureModel {
  feature: Feature;
  facts: FeatureFacts;
  change?: FeatureDiff;
  baseLabel: string;
  machines: StateMachine[];
  /** Feature flags gating this feature, resolved and sorted by key. */
  flags: FeatureFlag[];
  flows: ChannelContext["snapshot"]["flows"];
  added: Set<string>;
  /** Screenshots of the feature (walkthrough steps with a capture). */
  visuals: ResolvedFeatureVisual[];
  /** What the "How it works" schematic draws. */
  signals: SchematicSignals;
  /** Flags a person flips in settings (labelled, maturity-declared, or settings), drawn as toggle previews. */
  toggles: FeatureFlag[];
  /** Screens (UI routes without layouts) and CLI commands: where to find the feature. */
  screens: RefEntity[];
  commands: Array<RefEntity & { kind: "cli-command" }>;
  /** Human sections, top to bottom, ending with the technical reference: the page outline. */
  sections: Array<{ id: string; label: string }>;
  /** Sections inside the collapsed technical reference. */
  technical: Array<{ id: string; label: string }>;
}

export function featureModel(ctx: ChannelContext, feature: Feature): FeatureModel {
  const facts = featureFacts(feature, ctx.entities, ctx.snapshot);
  const change = featureChanges(ctx.headDiff).get(feature.id);
  const machines = featureMachines(ctx.snapshot, feature);
  const flowIds = new Set(feature.flows);
  const flows = rankFlows(ctx.snapshot.flows.filter((flow) => flowIds.has(flow.id)));
  const docs = (feature.docs ?? []).filter((id) => ctx.docs.has(id));
  const flags = featureFlags(feature, ctx.snapshot);
  const visuals = resolveFeatureVisuals(ctx, feature);
  const signals = schematicSignals({ title: feature.title, facts, flags, machines, workspaces: feature.workspaces.map((id) => ctx.shortName(id) ?? id) });
  const toggles = flags.filter((flag) => flag.kind === "setting" || flag.label !== undefined || flag.maturity !== undefined);
  const screens = featureScreens(facts);
  const commands = featureCommands(facts);
  const technical = [
    { id: "entrypoints", label: "UI routes", show: facts.routes.length > 0 },
    { id: "api", label: "API surface", show: facts.endpoints.length > 0 },
    { id: "persistence", label: "Database tables", show: facts.tableEntities.length > 0 },
    { id: "flows", label: "Traced flows", show: flows.length > 0 },
    { id: "implementation", label: "Modules", show: feature.workspaces.length + feature.modules.length > 0 },
    { id: "configuration", label: "Configuration", show: facts.config.length > 0 },
    { id: "flags", label: "Feature flags", show: flags.length > 0 },
    { id: "related", label: "Schemas and docs", show: facts.schemas.length + facts.other.length + docs.length > 0 },
    { id: "seeds", label: "Detection seeds", show: feature.seeds.length > 0 },
  ];
  const sections = [
    { id: "screenshots", label: "Screenshots", show: visuals.length > 0 },
    { id: "enable", label: "How to enable & use", show: flags.length + screens.length + commands.length > 0 },
    { id: "slice", label: "How it works", show: hasSchematic(signals) },
    { id: "state-machines", label: "Lifecycle", show: machines.length > 0 },
    { id: "changes", label: "Recent changes", show: (feature.recentCommits?.length ?? 0) > 0 },
    { id: "technical-reference", label: "Technical reference", show: true },
  ];
  return {
    feature,
    facts,
    ...(change ? { change } : {}),
    baseLabel: channelLabel(ctx, ctx.headDiff?.base.channel),
    machines,
    flags,
    flows,
    added: new Set([...(change?.addedEntities ?? []), ...(change?.addedFlows ?? []), ...(change?.addedTables ?? []), ...(change?.addedStateMachines ?? [])]),
    visuals,
    signals,
    toggles,
    screens,
    commands,
    sections: sections.filter((section) => section.show).map(({ id, label }) => ({ id, label })),
    technical: technical.filter((section) => section.show).map(({ id, label }) => ({ id, label })),
  };
}

const sameSentence = (a: string, b: string) => a.trim().replace(/[.\s]+$/, "").toLowerCase() === b.trim().replace(/[.\s]+$/, "").toLowerCase();

/**
 * The editorial hero of a feature page: breadcrumb, tier, maturity, and change pills, the title,
 * a plain-language introduction (the cached AI summary when there is one, then the extracted
 * summary when it says something else), and quick links to the technical reference and the
 * Markdown page for agents.
 */
export function FeatureHero({ ctx, model, md }: { ctx: ChannelContext; model: FeatureModel; md?: string | undefined }) {
  const { feature, change, flags } = model;
  const maturity = flagsMaturity(flags);
  const ai = featureAiSummary(ctx, feature);
  const intro = featureDescription(ctx, feature);
  const second = ai && feature.summary && !sameSentence(ai, feature.summary) ? feature.summary : undefined;
  const internal = feature.tier === "internal";
  const compareHref = ctx.headDiff ? `${ctx.base}compare/${comparePair(ctx.headDiff)}#features` : undefined;
  const meta = ctx.snapshot.meta;
  const help = `Written by ${ctx.summaryModel ?? "a language model"} from this snapshot's structure and cached by content hash. Everything else on this page is compiled from code.`;
  return (
    <PageHeader
      crumbs={[{ label: ctx.label, href: ctx.url() }, { label: "Features", href: ctx.url("features") }, { label: feature.title }]}
      eyebrow={
        internal || flags.length > 0 || change ? (
          <div className="ft-hero-tags">
            {internal ? <span className="ft-tier">Internal subsystem</span> : null}
            {flags.length > 0 ? <MaturityPill maturity={maturity} title={flagsTitle(flags, maturity)} /> : null}
            {change ? <FeatureStatus status={change.status} text={featureStatusText(change.status, model.baseLabel)} href={compareHref} title={`${change.headline} (open the comparison)`} /> : null}
          </div>
        ) : undefined
      }
      title={feature.title}
      lede={<Ticks text={intro} />}
    >
      {ai ? (
        <p className="ft-hero-ai" title={help}>
          <BotIcon aria-hidden="true" />
          AI summary · cached
        </p>
      ) : null}
      {second ? (
        <p className="ft-hero-second">
          <Ticks text={second} />
        </p>
      ) : null}
      <div className="ft-hero-actions">
        <a className="ft-jump" href="#technical-reference">
          <ArrowDownIcon aria-hidden="true" />
          Jump to technical reference
        </a>
        {md ? (
          <a className="ft-agent" href={`${ctx.base}${md}`} title="This feature as Markdown, for agents and LLMs">
            <FileTextIcon aria-hidden="true" />
            Markdown for agents
          </a>
        ) : null}
        <span className="ft-hero-meta">
          {ctx.label}
          {meta.ref ? ` · ${meta.ref}` : ""} · {meta.commit.slice(0, 7)}
        </span>
      </div>
    </PageHeader>
  );
}

/** `+N more …`, linking the Markdown page only from sections whose full list that page renders. */
function More({ shown, total, href, what }: { shown: number; total: number; href?: string | undefined; what: string }) {
  if (total <= shown) return null;
  return (
    <li className="ft-more">
      +{(total - shown).toLocaleString("en-US")} more {what}
      {href ? (
        <>
          {" "}
          in <a href={href}>the Markdown page</a>
        </>
      ) : null}
    </li>
  );
}

function EntityRow({ ctx, entity, added, meta, badge }: { ctx: ChannelContext; entity: RefEntity; added?: boolean; meta?: ReactNode; badge?: string | undefined }) {
  const href = ctx.entityHref(entity.id);
  return (
    <li className="ft-row">
      <KindBadge kind={entity.kind} {...(badge ? { label: badge } : {})} />
      {href ? (
        <a className="ft-name" href={href}>
          {entity.name}
        </a>
      ) : (
        <span className="ft-name">{entity.name}</span>
      )}
      {added ? <DiffBadge mark="added" /> : null}
      {meta ? <span className="ft-meta">{meta}</span> : null}
      <span className="ft-end">
        <Src ctx={ctx} path={entity.source.path} line={entity.source.line} />
      </span>
    </li>
  );
}

function EntityList({ ctx, entities, added, md, what, meta, badge }: { ctx: ChannelContext; entities: readonly RefEntity[]; added: Set<string>; md?: string | undefined; what: string; meta?: (entity: RefEntity) => ReactNode; badge?: string }) {
  return (
    <Frame>
      <FramePanel className="p-0">
        <ul className="ft-rows">
          {entities.slice(0, MAX_FEATURE_ROWS).map((entity) => (
            <EntityRow key={entity.id} ctx={ctx} entity={entity} added={added.has(entity.id)} meta={meta ? meta(entity) : ctx.shortName(entity.workspace)} badge={badge} />
          ))}
          <More shown={MAX_FEATURE_ROWS} total={entities.length} href={md} what={what} />
        </ul>
      </FramePanel>
    </Frame>
  );
}

function Section({ id, title, description, children, level = 2 }: { id: string; title: string; description?: ReactNode; children: ReactNode; level?: 2 | 3 }) {
  return (
    <section className="flex flex-col gap-4">
      {level === 2 ? (
        <SectionHeader id={id} title={title} {...(description ? { description } : {})} />
      ) : (
        <div className="flex flex-col gap-1">
          <h3 id={id} className="ft-tech-h">
            <a href={`#${id}`}>{title}</a>
          </h3>
          {description ? <p className="text-muted-foreground text-sm">{description}</p> : null}
        </div>
      )}
      {children}
    </section>
  );
}

/** The screenshots of a feature: the first one large, in its app window, then a strip of the rest. */
function FeatureScreenshots({ model }: { model: FeatureModel }) {
  const [hero, ...rest] = model.visuals.slice(0, MAX_FEATURE_SHOTS);
  if (!hero) return null;
  return (
    <section className="flex flex-col gap-4" aria-labelledby="screenshots">
      <h2 id="screenshots" className="sr-only">
        Screenshots
      </h2>
      <ShowcaseCard
        href={hero.walkthroughHref}
        {...(hero.light ? { light: hero.light } : {})}
        {...(hero.dark ? { dark: hero.dark } : {})}
        {...(hero.route ? { bar: hero.route } : {})}
        alt={`${model.feature.title}: ${hero.title}`}
        title={hero.title}
        {...(hero.description ? { description: hero.description } : {})}
        cta="Open walkthrough →"
      />
      {rest.length > 0 ? (
        <ul className="ft-shots" data-count={rest.length}>
          {rest.map((visual) => (
            <li key={`${visual.flowId}/${visual.stepId}`}>
              <a className="ft-thumb" href={visual.walkthroughHref}>
                <span className="ft-thumb-img">
                  <ThemedShot visual={visual} alt={`${model.feature.title}: ${visual.title}`} />
                </span>
                <span className="ft-thumb-t">{visual.title}</span>
                {visual.route ? <code className="ft-thumb-r">{visual.route}</code> : null}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** What a flag's kind means to the person turning it on. */
const FLAG_KIND_LABEL: Record<FeatureFlag["kind"], string> = { setting: "Settings toggle", env: "Environment variable", sdk: "SDK flag", capability: "Capability" };

/** Whether a flag's literal default reads as on or off; undefined when it is neither a boolean nor a boolean string. */
function defaultOn(flag: FeatureFlag): boolean | undefined {
  const value = flag.defaultValue;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

/**
 * A settings toggle as people meet it in the app: its label, maturity, and literal description,
 * with a static switch at its declared default, and the key, kind, and source underneath.
 */
function TogglePreview({ ctx, flag }: { ctx: ChannelContext; flag: FeatureFlag }) {
  const on = defaultOn(flag);
  return (
    <li className="ft-toggle">
      <div className="ft-toggle-row">
        <div className="min-w-0">
          <p className="ft-toggle-l">
            <span>{flag.label ?? flag.key}</span>
            {flag.maturity ? <MaturityPill maturity={flag.maturity} title={`Declared ${flag.maturity} in source`} /> : null}
          </p>
          {flag.description ? <p className="ft-toggle-d">{flag.description}</p> : null}
        </div>
        {on !== undefined ? (
          <span className="ft-switch" {...(on ? { "data-on": "" } : {})} role="img" aria-label={on ? "On by default" : "Off by default"}>
            <span />
          </span>
        ) : null}
      </div>
      <p className="ft-toggle-f">
        <span>{FLAG_KIND_LABEL[flag.kind]}</span>
        <code>{flag.key}</code>
        {flag.defaultValue !== undefined ? <span>{on === undefined ? `default ${flagDefaultText(flag.defaultValue)}` : on ? "on by default" : "off by default"}</span> : null}
        <span className="ft-end">
          <Src ctx={ctx} path={flag.source.path} line={flag.source.line} />
        </span>
      </p>
    </li>
  );
}

/** "How to enable & use": settings toggles as previews, other switches as plain lines, then the screens and commands to start from. */
function EnableAndUse({ ctx, model }: { ctx: ChannelContext; model: FeatureModel }) {
  const { toggles, flags, screens, commands } = model;
  const switches = flags.filter((flag) => !toggles.includes(flag));
  if (flags.length + screens.length + commands.length === 0) return null;
  const description = toggles.length > 0 ? "Turn it on where people do, then find it here. Labels, defaults, and maturity are quoted from source." : flags.length > 0 ? "What switches it on, and where to find it. Defaults are quoted from source." : "Where people find it in the product.";
  return (
    <Section id="enable" title="How to enable & use" description={description}>
      <div className="ft-enable">
        {toggles.length > 0 ? (
          <ul className="ft-toggles" aria-label="Settings toggles">
            {toggles.map((flag) => (
              <TogglePreview key={flag.id} ctx={ctx} flag={flag} />
            ))}
          </ul>
        ) : null}
        {switches.length > 0 ? (
          <ul className="ft-switches" aria-label="Other switches">
            {switches.map((flag) => (
              <li key={flag.id}>
                <span>{FLAG_KIND_LABEL[flag.kind]}</span>
                <code>{flag.key}</code>
                {flag.defaultValue !== undefined ? <span>default {flagDefaultText(flag.defaultValue)}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        {screens.length > 0 ? (
          <div className="ft-entry">
            <p className="ft-entry-h">{screens.length === 1 ? "Open the screen" : "Open its screens"}</p>
            <ul className="ft-entry-chips">
              {screens.slice(0, MAX_ENTRY_POINTS).map((entity) => {
                const href = ctx.entityHref(entity.id);
                const body = (
                  <>
                    <MonitorIcon aria-hidden="true" />
                    <code>{entity.kind === "route" ? entity.path : entity.name}</code>
                  </>
                );
                return <li key={entity.id}>{href ? <a href={href}>{body}</a> : <span>{body}</span>}</li>;
              })}
              {screens.length > MAX_ENTRY_POINTS ? <li className="ft-entry-more">+{(screens.length - MAX_ENTRY_POINTS).toLocaleString("en-US")} more</li> : null}
            </ul>
          </div>
        ) : null}
        {commands.length > 0 ? (
          <div className="ft-entry">
            <p className="ft-entry-h">{commands.length === 1 ? "Run the command" : "Run its commands"}</p>
            <CodeBlock language="Shell" code={commands.slice(0, MAX_ENTRY_POINTS).map((command) => `$ ${commandLine(command)}`).join("\n")} />
            {commands.length > MAX_ENTRY_POINTS ? <p className="ft-entry-more">+{(commands.length - MAX_ENTRY_POINTS).toLocaleString("en-US")} more</p> : null}
          </div>
        ) : null}
      </div>
    </Section>
  );
}

/** "How it works": the schematic of the feature's stages (wide beside the label, stacked on small screens), then its state machines as lifecycle diagrams. */
function HowItWorks({ ctx, model }: { ctx: ChannelContext; model: FeatureModel }) {
  const drawn = hasSchematic(model.signals);
  if (!drawn && model.machines.length === 0) return null;
  return (
    <div className="flex flex-col gap-10">
      {drawn ? (
        <Section id="slice" title="How it works" description="From where people start to where the data lands, drawn from the code. Every label is a name in the source.">
          <figure className="ft-schematic">
            <SchematicSvg layout={layoutFeatureSchematic(model.signals, "wide")} className="fs-wide" />
            <SchematicSvg layout={layoutFeatureSchematic(model.signals, "narrow")} className="fs-narrow" />
          </figure>
        </Section>
      ) : null}
      {model.machines.length > 0 ? (
        <Section id="state-machines" title="Lifecycle" description="States and transitions evidenced in source. Initial states have a start marker; nothing is drawn that the code does not show.">
          <div className="flex flex-col gap-4">
            {model.machines.map((machine, index) => (
              <StateMachineBlock key={machine.id} ctx={ctx} machine={machine} id={`sm${index}`} added={model.added.has(machine.id)} />
            ))}
          </div>
        </Section>
      ) : null}
    </div>
  );
}

const truncateState = (name: string) => {
  const max = Math.floor((STATE_GEOMETRY.nodeMaxW - STATE_GEOMETRY.nodePad) / STATE_GEOMETRY.stateChar);
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
};

/** A state machine as static SVG: states, initial markers, and labeled transitions, drawn with theme tokens. */
export function StateDiagramSvg({ machine, id }: { machine: StateMachine; id: string }) {
  const layout = layoutStateMachine(machine);
  const marker = `url(#${id}a)`;
  return (
    <svg className="sm-svg" role="img" aria-labelledby={`${id}t`} viewBox={`${layout.x} ${layout.y} ${layout.width} ${layout.height}`} width={layout.width} height={layout.height}>
      <title id={`${id}t`}>{`State machine ${machine.name}: ${layout.nodes.length} states, ${machine.transitions.length} transitions`}</title>
      <defs>
        <marker id={`${id}a`} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path className="sm-arrow" d="M0 1L10 5L0 9z" />
        </marker>
      </defs>
      {layout.starts.map((start) => (
        <g key={`s-${start.cx}-${start.cy}`}>
          <circle className="sm-start" cx={start.cx} cy={start.cy} r={STATE_GEOMETRY.startR} />
          <path className="sm-start-line" d={start.d} markerEnd={marker} />
        </g>
      ))}
      {layout.edges.map((edge, index) => (
        <path key={`e-${index}-${edge.from}-${edge.to}`} className="sm-edge" d={edge.d} markerEnd={marker} />
      ))}
      {layout.nodes.map((node) => (
        <g key={`n-${node.name}`}>
          <rect className="sm-node" x={node.x} y={node.y} width={node.w} height={node.h} rx={9} {...(node.initial ? { "data-initial": "" } : {})} {...(node.unreachable ? { "data-unreachable": "" } : {})} />
          <text className="sm-state" x={node.x + node.w / 2} y={node.y + node.h / 2 + 4} textAnchor="middle">
            {truncateState(node.name) !== node.name ? <title>{node.name}</title> : null}
            {truncateState(node.name)}
          </text>
        </g>
      ))}
      {layout.edges.map((edge, index) =>
        edge.label ? (
          <text key={`l-${index}-${edge.from}-${edge.to}`} className="sm-event" x={edge.lx} y={edge.ly} textAnchor={edge.anchor}>
            {edge.label}
          </text>
        ) : null,
      )}
    </svg>
  );
}

function StateMachineBlock({ ctx, machine, id, added }: { ctx: ChannelContext; machine: StateMachine; id: string; added: boolean }) {
  const states = new Set([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])]);
  const transitions = [...machine.transitions].sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to) || byString(a.event ?? "", b.event ?? "") || byString(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0));
  const initial = [...machine.initialStates].sort(byString);
  const unreachable = machine.unreachableStates ?? [];
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-xl border bg-background p-4 shadow-xs/5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="font-mono font-semibold text-sm">{machine.name}</h3>
        {added ? <DiffBadge mark="added" label="new" /> : null}
        <span className="text-muted-foreground text-xs">
          {plural(states.size, "state", "states")} · {plural(transitions.length, "transition", "transitions")}
          {initial.length > 0 ? ` · starts ${initial.join(", ")}` : ""}
          {unreachable.length > 0 ? ` · ${unreachable.length} unreachable (dashed)` : ""}
        </span>
        <span className="ft-end">
          <Src ctx={ctx} path={machine.source.path} line={machine.source.line} />
        </span>
      </div>
      {drawableStateMachine(machine) ? (
        <div className="sm-frame">
          <StateDiagramSvg machine={machine} id={id} />
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">Too large to draw inline ({plural(states.size, "state", "states")}); the Mermaid source below has every transition.</p>
      )}
      <details className="ft-details rounded-lg border">
        <summary>Transitions and sources ({transitions.length})</summary>
        <ul className="ft-rows border-t">
          {transitions.slice(0, MAX_MACHINE_TRANSITIONS).map((transition, index) => (
            <li key={`${transition.from}-${transition.to}-${transition.event ?? ""}-${index}`} className="ft-row">
              <span className="ft-name">
                {transition.from} → {transition.to}
              </span>
              {transition.event ? <code className="ui-site-2 text-xs">{transition.event}</code> : null}
              <span className="ft-end">
                <Src ctx={ctx} path={transition.source.path} line={transition.source.line} />
              </span>
            </li>
          ))}
          <More shown={MAX_MACHINE_TRANSITIONS} total={transitions.length} what="transitions are in the Mermaid source" />
        </ul>
      </details>
      <details className="ft-details rounded-lg border">
        <summary>Mermaid source</summary>
        <div className="border-t p-3">
          <CodeBlock code={renderStateMachineDiagram(machine).trimEnd()} language="Mermaid" />
        </div>
      </details>
    </article>
  );
}

/** One feature flag: label and key, maturity, kind, and default, its literal description, definition, and gate sites. */
function FlagRow({ ctx, flag }: { ctx: ChannelContext; flag: FeatureFlag }) {
  const gates = flag.gates ?? [];
  return (
    <li className="ff-row">
      <div className="ff-head">
        {flag.label ? <span className="ff-label">{flag.label}</span> : null}
        <code className="ff-key">{flag.key}</code>
        {flag.maturity ? <MaturityPill maturity={flag.maturity} /> : null}
        <Badge variant="secondary" size="sm">
          {flag.kind}
        </Badge>
        {flag.defaultValue !== undefined ? (
          <Badge variant="outline" size="sm" className="font-mono">
            default: {flagDefaultText(flag.defaultValue)}
          </Badge>
        ) : null}
        <span className="ft-end">
          <Src ctx={ctx} path={flag.source.path} line={flag.source.line} />
        </span>
      </div>
      {flag.description ? <p className="ff-desc">{flag.description}</p> : null}
      {gates.length > 0 ? (
        <p className="ff-gates">
          <span>Gated at</span>
          {gates.slice(0, MAX_FLAG_GATES).map((gate) => (
            <Src key={`${gate.path}:${gate.line ?? 0}`} ctx={ctx} path={gate.path} line={gate.line} />
          ))}
          {gates.length > MAX_FLAG_GATES ? <span>+{(gates.length - MAX_FLAG_GATES).toLocaleString("en-US")} more</span> : null}
        </p>
      ) : null}
    </li>
  );
}

/** What the technical reference holds, at a glance: `4 RPCs · 2 tables · 6 modules · 1 flow`. */
export function techSummary(model: FeatureModel): string {
  const { facts, feature, flags } = model;
  const metrics = featureMetrics(facts).filter((metric) => metric.key !== "flows").map(metricText);
  return [
    ...metrics,
    ...(feature.modules.length > 0 ? [plural(feature.modules.length, "module", "modules")] : []),
    ...(facts.flows > 0 ? [plural(facts.flows, "flow", "flows")] : []),
    ...(flags.length > 0 ? [plural(flags.length, "flag", "flags")] : []),
  ].join(" · ") || plural(feature.seeds.length, "detection seed", "detection seeds");
}

/** The top of the technical reference: the change against the base channel with its evidence, the clustering anchors, and the stat strip. */
function TechAtAGlance({ ctx, model }: { ctx: ChannelContext; model: FeatureModel }) {
  const { feature, facts, change } = model;
  const repo = ctx.repoUrl;
  const anchors = featureAnchors(feature, 3);
  const tech = (id: string) => model.technical.some((section) => section.id === id);
  return (
    <div className="flex flex-col gap-4">
      {change || anchors.length > 0 ? (
        <div className="flex flex-col gap-2 text-sm">
          {change ? (
            <p className="flex flex-wrap items-center gap-2">
              <FeatureStatus status={change.status} text={featureStatusText(change.status, model.baseLabel)} href={ctx.headDiff ? `${ctx.base}compare/${comparePair(ctx.headDiff)}#features` : undefined} title="Open the comparison" />
              <span className="text-muted-foreground">{change.headline}</span>
              {change.evidence.slice(0, 3).map((evidence) => (
                <EvidenceLink key={evidence.sha} href={evidence.pr !== undefined ? prUrl(repo, evidence.pr) : commitUrl(repo, evidence.sha)} sha={evidence.sha} {...(evidence.pr !== undefined ? { pr: evidence.pr } : {})} title={evidence.subject} />
              ))}
            </p>
          ) : null}
          {anchors.length > 0 ? (
            <p className="text-muted-foreground">
              Clustered from <Ticks text={anchors.join(", ")} />.
            </p>
          ) : null}
        </div>
      ) : null}
      <StatGrid
        columns="sm:grid-cols-3 lg:grid-cols-6"
        items={[
          { label: "Workspaces", value: facts.workspaces, ...(tech("implementation") ? { href: "#implementation" } : {}) },
          { label: "Modules", value: facts.modules.toLocaleString("en-US"), ...(tech("implementation") ? { href: "#implementation" } : {}) },
          { label: "APIs", value: facts.apis.toLocaleString("en-US"), ...(facts.apis > 0 ? { href: tech("api") ? "#api" : "#entrypoints" } : {}) },
          { label: "DB tables", value: facts.tables, ...(facts.tables > 0 ? { href: "#persistence" } : {}) },
          { label: "State machines", value: facts.machines, ...(model.machines.length > 0 ? { href: "#state-machines" } : {}) },
          { label: "Flows", value: facts.flows, ...(model.flows.length > 0 ? { href: "#flows" } : {}) },
        ]}
      />
    </div>
  );
}

/** Module buckets the graph synthesizes for files outside any directory module, e.g. `(root)` and `(other)`. */
export const isSyntheticModule = (label: string): boolean => /^\(.*\)$/.test(label);

const columnsOf = (entity: RefEntity) => (entity.kind === "schema" && entity.shape.kind === "object" ? entity.shape.fields.length : undefined);
const numberAttribute = (entity: RefEntity, key: string) => (typeof entity.attributes?.[key] === "number" ? (entity.attributes[key] as number) : undefined);

/**
 * One feature's page below the hero, human first: screenshots, how to enable and use it, how it
 * works (schematic and lifecycle), recent changes, then the technical reference (API surface,
 * tables, flows, modules, configuration, flags, schemas and docs, detection seeds) under one
 * disclosure, collapsed for product features and open for internal subsystems.
 */
export function FeatureBody({ ctx, model, md }: { ctx: ChannelContext; model: FeatureModel; md?: string | undefined }) {
  const { feature, facts, added } = model;
  const repo = ctx.repoUrl;
  const mdHref = md ? `${ctx.base}${md}` : undefined;
  const surfaces = FEATURE_SURFACES.map((surface) => ({ surface, entities: facts.endpoints.filter((entity) => surface.kinds.includes(entity.kind)) })).filter((group) => group.entities.length > 0);
  // Module nodes are directories labelled relative to their workspace: show that label and link the repository
  // path. Synthetic buckets (`(root)`, `(other)`) are not directories, so they get no link.
  const modulesByWorkspace = new Map<string, Array<{ id: string; label: string; path?: string }>>();
  for (const id of feature.modules) {
    const node = ctx.nodes.get(id);
    const workspace = node?.workspace ?? "";
    const label = node?.label ?? id.replace(/^module:/, "");
    const root = ctx.workspaces.get(workspace)?.path;
    const path = node?.source?.path ?? (isSyntheticModule(label) ? undefined : root && root !== "." ? `${root}/${label}` : label);
    const list = modulesByWorkspace.get(workspace) ?? [];
    list.push({ id, label, ...(path ? { path } : {}) });
    modulesByWorkspace.set(workspace, list);
  }
  const workspaceOrder = [...modulesByWorkspace.keys()].sort((a, b) => (modulesByWorkspace.get(b)?.length ?? 0) - (modulesByWorkspace.get(a)?.length ?? 0) || byString(a, b));
  let moduleBudget = MAX_FEATURE_MODULES;
  const docs = (feature.docs ?? []).map((id) => ctx.docs.get(id)).filter((doc): doc is NonNullable<typeof doc> => doc !== undefined);
  const related = [...facts.schemas, ...facts.other];
  const has = (id: string) => model.sections.some((section) => section.id === id);
  const tech = (id: string) => model.technical.some((section) => section.id === id);
  const internal = feature.tier === "internal";

  return (
    <div className="flex flex-col gap-14">
      <FeatureScreenshots model={model} />
      <EnableAndUse ctx={ctx} model={model} />
      <HowItWorks ctx={ctx} model={model} />
      {has("changes") ? (
        <Section id="changes" title="Recent changes" description="The newest commits attributed to this feature.">
          <Frame>
            <FramePanel className="p-0">
              <ul className="flex flex-col divide-y">
                {(feature.recentCommits ?? []).map((commit) => (
                  <CommitLine key={commit.sha} repo={repo} commit={commit} date={commit.date} />
                ))}
              </ul>
            </FramePanel>
          </Frame>
        </Section>
      ) : null}
      <details id="technical-reference" className="ft-tech-details" open={internal}>
        <summary>
          <span className="ft-tech-t">Under the hood · Technical reference</span>
          <span className="ft-tech-s">{techSummary(model)}</span>
        </summary>
        <div className="ft-tech-body">
          <TechAtAGlance ctx={ctx} model={model} />
          {tech("entrypoints") ? (
            <Section level={3} id="entrypoints" title="UI routes" description="Routes of the app that belong to this feature, layouts included.">
              <EntityList ctx={ctx} entities={facts.routes} added={added} md={mdHref} what="routes" />
            </Section>
          ) : null}
          {tech("api") ? (
            <Section level={3} id="api" title="API surface" description={facts.surface.filter((item) => item.key !== "route").map(metricText).join(" · ")}>
              {surfaces.map(({ surface, entities }) => (
                <div key={surface.key} className="flex flex-col gap-2">
                  <p className="ft-sub">
                    <ProtocolDot protocol={surface.protocol} />
                    {entities.length === 1 ? surface.one : surface.many}
                    <span>{entities.length.toLocaleString("en-US")}</span>
                  </p>
                  <EntityList ctx={ctx} entities={entities} added={added} md={mdHref} what={surface.many} />
                </div>
              ))}
            </Section>
          ) : null}
          {tech("persistence") ? (
            <Section level={3} id="persistence" title="Database tables" description={`${plural(facts.tables, "database table", "database tables")} this feature reads and writes.`}>
              <EntityList
                ctx={ctx}
                entities={facts.tableEntities}
                added={added}
                md={mdHref}
                what="tables"
                badge="TABLE"
                meta={(entity) => {
                  const columns = columnsOf(entity);
                  const readers = numberAttribute(entity, "readers");
                  const writers = numberAttribute(entity, "writers");
                  const dialect = typeof entity.attributes?.["dialect"] === "string" ? (entity.attributes["dialect"] as string) : undefined;
                  return [columns !== undefined ? plural(columns, "column", "columns") : undefined, readers !== undefined ? plural(readers, "reader", "readers") : undefined, writers !== undefined ? plural(writers, "writer", "writers") : undefined, dialect].filter(Boolean).join(" · ");
                }}
              />
            </Section>
          ) : null}
          {tech("flows") ? (
            <Section level={3} id="flows" title="Traced flows" description="Execution paths through this feature, traced hop by hop.">
              <Frame>
                <FramePanel className="p-0">
                  <ul className="ft-rows">
                    {model.flows.slice(0, MAX_FEATURE_ROWS).map((flow) => (
                      <li key={flow.id} className="ft-row">
                        <ProtocolDot protocol={entityProtocol(flow.trigger.kind) ?? edgeProtocol(flow.steps[0]?.via)} />
                        <a className="min-w-0 truncate font-medium hover:underline hover:underline-offset-4" href={ctx.flowHref(flow.id)}>
                          {flow.title}
                        </a>
                        {added.has(flow.id) ? <DiffBadge mark="added" /> : null}
                        <span className="ft-meta">
                          {flow.trigger.kind} · {plural(flow.steps.length, "step", "steps")}
                        </span>
                        <span className="ft-end">
                          <CompletenessBadge completeness={flow.completeness} size="sm" />
                        </span>
                      </li>
                    ))}
                    <More shown={MAX_FEATURE_ROWS} total={model.flows.length} href={mdHref} what="flows" />
                  </ul>
                </FramePanel>
              </Frame>
            </Section>
          ) : null}
          {tech("implementation") ? (
            <Section level={3} id="implementation" title="Modules" description={`${plural(feature.workspaces.length, "workspace", "workspaces")} and ${plural(feature.modules.length, "module", "modules")} implement this feature.`}>
              {feature.workspaces.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {feature.workspaces.map((id) => (
                    <ChipLink key={id} href={ctx.workspaceHref(id)} count={modulesByWorkspace.get(id)?.length ?? 0}>
                      {ctx.workspaces.get(id)?.name ?? id}
                    </ChipLink>
                  ))}
                </div>
              ) : null}
              {feature.modules.length > 0 ? (
                <Frame>
                  <FramePanel className="flex flex-col gap-4 p-4">
                    {workspaceOrder.map((workspace) => {
                      const list = modulesByWorkspace.get(workspace) ?? [];
                      const shown = list.slice(0, Math.max(0, moduleBudget));
                      moduleBudget -= shown.length;
                      if (shown.length === 0) return null;
                      return (
                        <div key={workspace || "other"} className="flex min-w-0 flex-col gap-1.5">
                          <p className="font-medium font-mono text-[0.8125rem]">{ctx.workspaces.get(workspace)?.name ?? "Outside workspaces"}</p>
                          <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
                            {shown.map((module) => {
                              const href = module.path ? ctx.permalink({ path: module.path }) : undefined;
                              return (
                                <li key={module.id} className="min-w-0 max-w-full">
                                  {href ? (
                                    <a className="fd-src" href={href} target="_blank" rel="noopener" title={module.path}>
                                      {module.label}
                                    </a>
                                  ) : (
                                    <span className="fd-src">{module.label}</span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      );
                    })}
                    {feature.modules.length > MAX_FEATURE_MODULES ? <p className="text-muted-foreground text-xs">+{(feature.modules.length - MAX_FEATURE_MODULES).toLocaleString("en-US")} more modules</p> : null}
                  </FramePanel>
                </Frame>
              ) : null}
            </Section>
          ) : null}
          {tech("configuration") ? (
            <Section level={3} id="configuration" title="Configuration" description="Environment variables and config files read by this feature's code.">
              <EntityList
                ctx={ctx}
                entities={facts.config}
                added={added}
                md={mdHref}
                what="settings"
                meta={(entity) =>
                  entity.kind === "env-var"
                    ? [entity.required ? "required" : undefined, entity.default !== undefined ? `default ${entity.default}` : undefined, entity.secret ? "secret" : undefined, ctx.shortName(entity.workspace)].filter(Boolean).join(" · ")
                    : ctx.shortName(entity.workspace)
                }
              />
            </Section>
          ) : null}
          {tech("flags") ? (
            <Section level={3} id="flags" title="Feature flags" description="Settings, environment switches, and SDK flags that turn this feature on, with the code that checks them.">
              <Frame>
                <FramePanel className="p-0">
                  <ul className="ft-rows">
                    {model.flags.map((flag) => (
                      <FlagRow key={flag.id} ctx={ctx} flag={flag} />
                    ))}
                  </ul>
                </FramePanel>
              </Frame>
            </Section>
          ) : null}
          {tech("related") ? (
            <Section level={3} id="related" title="Schemas & types, and documentation" description="Data shapes this feature passes around, and the guides that describe it.">
              {related.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {related.slice(0, MAX_FEATURE_SCHEMAS).map((entity) => (
                    <ChipLink key={entity.id} href={ctx.entityHref(entity.id)}>
                      {entity.name}
                    </ChipLink>
                  ))}
                  {related.length > MAX_FEATURE_SCHEMAS ? <span className="self-center px-1 text-muted-foreground text-xs">+{(related.length - MAX_FEATURE_SCHEMAS).toLocaleString("en-US")} more</span> : null}
                </div>
              ) : null}
              {docs.length > 0 ? (
                <Frame>
                  <FramePanel className="p-0">
                    <ul className="ft-rows">
                      {docs.map((doc) => (
                        <li key={doc.id} className="ft-row">
                          <a className="min-w-0 truncate font-medium hover:underline hover:underline-offset-4" href={ctx.docHref(doc.id)}>
                            {doc.title}
                          </a>
                          <span className="ft-meta font-mono">{doc.path}</span>
                          {doc.status && doc.status !== "fresh" ? (
                            <span className="ft-end">
                              <Badge variant={doc.status === "broken" ? "error" : "warning"}>{doc.status}</Badge>
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </FramePanel>
                </Frame>
              ) : null}
            </Section>
          ) : null}
          {tech("seeds") ? (
            <Section level={3} id="seeds" title="Detection seeds" description="The evidence this feature was clustered from: namespaces, prefixes, directories, and flags, strongest first.">
              <Frame>
                <FramePanel className="p-0">
                  <ul className="ft-rows">
                    {sortedSeeds(feature).map((seed, index) => (
                      <li key={`${seed.kind}-${seed.value}-${index}`} className="ft-row">
                        <Badge variant="outline" size="sm">
                          {SEED_LABEL[seed.kind]}
                        </Badge>
                        <code className="ft-name">{seed.value}</code>
                        {seed.source ? (
                          <span className="ft-end">
                            <Src ctx={ctx} path={seed.source.path} line={seed.source.line} />
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </FramePanel>
              </Frame>
            </Section>
          ) : null}
        </div>
      </details>
    </div>
  );
}
