/**
 * Vertical features: the index of every feature and one feature's page, a slice of the product
 * from its UI routes and API surface down to the workspaces, tables, state machines, and
 * configuration behind it. Static HTML (state machines are inline SVG): nothing hydrates.
 */
import { rankFlows } from "@everdoc/llms";
import { renderStateMachineDiagram, type Feature, type FeatureDiff, type FeatureDiffStatus, type FeatureFlag, type FeatureFlagMaturity, type RefEntity, type StateMachine } from "@everdoc/ir";
import type { ReactNode } from "react";
import { CompletenessBadge } from "../components/completeness.js";
import { AiSummary } from "../components/summary.js";
import { ChipLink, CodeBlock, DiffBadge, EvidenceLink, KindBadge, ProtocolDot, SectionHeader, StatGrid, Ticks } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { comparePair, type ChannelContext } from "../lib/context.js";
import { commitUrl, prUrl } from "../lib/diff.js";
import { FEATURE_STATUS_GLYPH, FEATURE_STATUS_LABEL, FEATURE_SURFACES, featureAnchors, featureChanges, featureFacts, featureFlags, featureMetrics, featureStatusText, flagDefaultText, flagsMaturity, metricText, rankFeatures, splitFeatureDiffs, type FeatureFacts } from "../lib/features.js";
import { edgeProtocol, entityProtocol } from "../lib/protocol.js";
import { drawableStateMachine, layoutStateMachine, STATE_GEOMETRY } from "../lib/state-diagram.js";
import { byString, plural } from "../lib/utils.js";
import { Src } from "./findings.js";
import { CommitLine, MaturityPill } from "./project.js";

/** Rows shown inline per list (routes, API surface, tables, configuration, flows); `features/<slug>.md` lists every one. */
export const MAX_FEATURE_ROWS = 30;
/** Non-table schemas shown inline as chips (the Markdown page does not list them, so the rest is only counted). */
export const MAX_FEATURE_SCHEMAS = 18;
/** Module directories shown inline (the Markdown page only counts them). */
export const MAX_FEATURE_MODULES = 40;
/** Transitions listed per state machine. */
export const MAX_MACHINE_TRANSITIONS = 40;
/** Gate sites listed per feature flag (the Markdown page lists only the first three, so the rest is only counted). */
export const MAX_FLAG_GATES = 6;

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

/** The metric line of a feature: API surface by protocol, tables, state machines, flows. */
function FeatureMetrics({ facts }: { facts: FeatureFacts }) {
  return (
    <div className="ft-metrics">
      {featureMetrics(facts).map((metric) => (
        <span key={metric.key}>
          {metric.protocol ? <ProtocolDot protocol={metric.protocol} /> : null}
          <strong>{metric.count.toLocaleString("en-US")}</strong>
          {metric.label}
        </span>
      ))}
    </div>
  );
}

/** `/features`: every vertical feature, ranked by structural evidence. */
export function FeaturesIndex({ ctx }: { ctx: ChannelContext }) {
  const features = rankFeatures(ctx.snapshot.features);
  const changes = featureChanges(ctx.headDiff);
  const baseLabel = channelLabel(ctx, ctx.headDiff?.base.channel);
  const { updated, removed } = splitFeatureDiffs(ctx.headDiff);
  const counts = new Map<FeatureDiffStatus, number>();
  for (const change of [...updated, ...removed]) counts.set(change.status, (counts.get(change.status) ?? 0) + 1);
  return (
    <div className="flex flex-col gap-6">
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
      <ul className="ft-grid">
        {features.map((feature) => {
          const facts = featureFacts(feature, ctx.entities, ctx.snapshot);
          const change = changes.get(feature.id);
          const anchors = featureAnchors(feature);
          const workspaces = feature.workspaces.map((id) => ctx.shortName(id) ?? id);
          const flags = featureFlags(feature, ctx.snapshot);
          const maturity = flagsMaturity(flags);
          const status = change ? <FeatureStatus status={change.status} text={featureStatusText(change.status, baseLabel)} title={change.headline} /> : null;
          return (
            <li key={feature.id} className="ft-card">
              <div className="ft-head">
                <h2 className="ft-title">
                  <a href={ctx.featureHref(feature.id)}>{feature.title}</a>
                </h2>
                {flags.length > 0 ? (
                  <span className="ft-tags">
                    <MaturityPill maturity={maturity} title={flagsTitle(flags, maturity)} />
                    {status}
                  </span>
                ) : (
                  status
                )}
              </div>
              {anchors.length > 0 ? (
                <p className="ft-from">
                  From <Ticks text={anchors.join(" and ")} />
                </p>
              ) : null}
              <FeatureMetrics facts={facts} />
              {workspaces.length > 0 ? (
                <p className="ft-ws" title={workspaces.join(", ")}>
                  {plural(workspaces.length, "workspace", "workspaces")}: {workspaces.join(" · ")}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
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
  /** Layers of the "How it works" overview that have something to show, each linked to its section. */
  layers: Array<{ id: string; label: string; items: string[] }>;
  sections: Array<{ id: string; label: string }>;
}

export function featureModel(ctx: ChannelContext, feature: Feature): FeatureModel {
  const facts = featureFacts(feature, ctx.entities, ctx.snapshot);
  const change = featureChanges(ctx.headDiff).get(feature.id);
  const machineIds = new Set(feature.stateMachines ?? []);
  const machines = (ctx.snapshot.stateMachines ?? []).filter((machine) => machineIds.has(machine.id)).sort((a, b) => byString(a.name, b.name) || byString(a.id, b.id));
  const flowIds = new Set(feature.flows);
  const flows = rankFlows(ctx.snapshot.flows.filter((flow) => flowIds.has(flow.id)));
  const docs = (feature.docs ?? []).filter((id) => ctx.docs.has(id));
  const flags = featureFlags(feature, ctx.snapshot);
  const layers = [
    { id: "entrypoints", label: "UI routes", items: facts.routes.map((entity) => entity.name) },
    { id: "api", label: "API surface", items: facts.endpoints.map((entity) => entity.name) },
    { id: "implementation", label: "Workspaces", items: feature.workspaces.map((id) => ctx.shortName(id) ?? id) },
    { id: "persistence", label: "Tables", items: facts.tableEntities.map((entity) => entity.name) },
    { id: "state-machines", label: "State machines", items: machines.map((machine) => machine.name) },
  ].filter((layer) => layer.items.length > 0);
  const sections = [
    { id: "slice", label: "How it works", show: layers.length > 0 },
    { id: "entrypoints", label: "Entrypoints and UI routes", show: facts.routes.length > 0 },
    { id: "api", label: "API surface", show: facts.endpoints.length > 0 },
    { id: "implementation", label: "Implementation", show: feature.workspaces.length + feature.modules.length > 0 },
    { id: "persistence", label: "Persistence", show: facts.tableEntities.length > 0 },
    { id: "state-machines", label: "State machines", show: machines.length > 0 },
    { id: "configuration", label: "Configuration", show: facts.config.length > 0 },
    { id: "flags", label: "Activation & feature flags", show: flags.length > 0 },
    { id: "flows", label: "Key flows", show: flows.length > 0 },
    { id: "related", label: "Schemas and docs", show: facts.schemas.length + facts.other.length + docs.length > 0 },
    { id: "changes", label: "Recent changes", show: (feature.recentCommits?.length ?? 0) > 0 },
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
    layers,
    sections: sections.filter((section) => section.show).map(({ id, label }) => ({ id, label })),
  };
}

/** Header strip of a feature page: the optional AI summary, change status with its evidence, flags, then the stat strip. */
export function FeatureSummary({ ctx, model }: { ctx: ChannelContext; model: FeatureModel }) {
  const { feature, facts, change, flags } = model;
  const repo = ctx.repoUrl;
  const anchors = featureAnchors(feature, 3);
  const maturity = flagsMaturity(flags);
  const has = (id: string) => model.sections.some((section) => section.id === id);
  return (
    <div className="flex flex-col gap-5">
      <AiSummary text={ctx.summaries?.features?.[feature.id]?.text} model={ctx.summaryModel} />
      {change || anchors.length > 0 || flags.length > 0 ? (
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
          {flags.length > 0 ? (
            <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
              <MaturityPill maturity={maturity} />
              <a className="ui-site-3 hover:decoration-foreground/64" href="#flags">
                {flagsTitle(flags, maturity)}
              </a>
            </p>
          ) : null}
        </div>
      ) : null}
      <StatGrid
        columns="sm:grid-cols-3 lg:grid-cols-6"
        items={[
          { label: "Workspaces", value: facts.workspaces, ...(has("implementation") ? { href: "#implementation" } : {}) },
          { label: "Modules", value: facts.modules.toLocaleString("en-US"), ...(has("implementation") ? { href: "#implementation" } : {}) },
          { label: "APIs", value: facts.apis.toLocaleString("en-US"), ...(facts.apis > 0 ? { href: has("api") ? "#api" : "#entrypoints" } : {}) },
          { label: "DB tables", value: facts.tables, ...(facts.tables > 0 ? { href: "#persistence" } : {}) },
          { label: "State machines", value: facts.machines, ...(model.machines.length > 0 ? { href: "#state-machines" } : {}) },
          { label: "Flows", value: facts.flows, ...(model.flows.length > 0 ? { href: "#flows" } : {}) },
        ]}
      />
    </div>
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

function Section({ id, title, description, children }: { id: string; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <SectionHeader id={id} title={title} {...(description ? { description } : {})} />
      {children}
    </section>
  );
}

function SliceOverview({ model }: { model: FeatureModel }) {
  const { layers } = model;
  if (layers.length === 0) return null;
  return (
    <Section id="slice" title="How it works" description="The feature from the screens and API calls that reach it down to the code, tables, and state behind them.">
      <ol className="ft-slice">
        {layers.map((layer) => (
          <li key={layer.id}>
            <a className="ft-layer" href={`#${layer.id}`}>
              <span className="ft-layer-h">
                {layer.label}
                <strong>{layer.items.length.toLocaleString("en-US")}</strong>
              </span>
              <ul>
                {layer.items.slice(0, 3).map((item, index) => (
                  <li key={`${item}-${index}`}>{item}</li>
                ))}
                {layer.items.length > 3 ? <li className="text-muted-foreground">+{layer.items.length - 3} more</li> : null}
              </ul>
            </a>
          </li>
        ))}
      </ol>
    </Section>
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

/** Module buckets the graph synthesizes for files outside any directory module, e.g. `(root)` and `(other)`. */
export const isSyntheticModule = (label: string): boolean => /^\(.*\)$/.test(label);

const columnsOf = (entity: RefEntity) => (entity.kind === "schema" && entity.shape.kind === "object" ? entity.shape.fields.length : undefined);
const numberAttribute = (entity: RefEntity, key: string) => (typeof entity.attributes?.[key] === "number" ? (entity.attributes[key] as number) : undefined);

/** The vertical slice of one feature, layer by layer. */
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

  return (
    <div className="flex flex-col gap-12">
      <SliceOverview model={model} />
      {has("entrypoints") ? (
        <Section id="entrypoints" title="Entrypoints and UI routes" description="Screens of the app that belong to this feature.">
          <EntityList ctx={ctx} entities={facts.routes} added={added} md={mdHref} what="routes" />
        </Section>
      ) : null}
      {has("api") ? (
        <Section id="api" title="API surface" description={facts.surface.filter((item) => item.key !== "route").map(metricText).join(" · ")}>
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
      {has("implementation") ? (
        <Section id="implementation" title="Implementation" description={`${plural(feature.workspaces.length, "workspace", "workspaces")} and ${plural(feature.modules.length, "module", "modules")} implement this feature.`}>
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
      {has("persistence") ? (
        <Section id="persistence" title="Persistence" description={`${plural(facts.tables, "database table", "database tables")} this feature reads and writes.`}>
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
      {has("state-machines") ? (
        <Section id="state-machines" title="State machines" description="States and transitions evidenced in source. Initial states have a start marker; nothing is drawn that the code does not show.">
          <div className="flex flex-col gap-4">
            {model.machines.map((machine, index) => (
              <StateMachineBlock key={machine.id} ctx={ctx} machine={machine} id={`sm${index}`} added={added.has(machine.id)} />
            ))}
          </div>
        </Section>
      ) : null}
      {has("configuration") ? (
        <Section id="configuration" title="Configuration" description="Environment variables and config files read by this feature's code.">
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
      {has("flags") ? (
        <Section id="flags" title="Activation & feature flags" description="Settings, environment switches, and SDK flags that turn this feature on, with the code that checks them. Labels, defaults, and maturity are quoted from source.">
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
      {has("flows") ? (
        <Section id="flows" title="Key flows" description="Execution paths through this feature, traced hop by hop.">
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
      {has("related") ? (
        <Section id="related" title="Schemas and docs" description="Data shapes this feature passes around, and the guides that describe it.">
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
    </div>
  );
}
