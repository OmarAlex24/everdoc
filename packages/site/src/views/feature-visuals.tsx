/**
 * The visual vocabulary of vertical features, shared by the features index, feature pages, the
 * home page, the changelog, and compare: maturity pills, the 16:10 stage (a real screenshot that
 * follows the site theme, else a schematic drawn from the feature's own signals), product cards,
 * and the static SVG renderer of schematics. Static HTML and SVG: nothing hydrates.
 */
import type { Feature, FeatureDiff, FeatureFlagMaturity } from "@everdoc/ir";
import type { ChannelContext } from "../lib/context.js";
import { layoutFeatureThumb, schematicSignals, type SchematicLayout, type SchematicShape } from "../lib/feature-schematic.js";
import { featureDescription, featureEntry, featureFacts, featureFlags, featureMachines, featureStatusText, flagsMaturity, FEATURE_STATUS_GLYPH, FEATURE_STATUS_LABEL, resolveFeatureVisuals, type FeatureFacts, type ResolvedFeatureVisual } from "../lib/features.js";
import { FLAG_MATURITY_LABEL } from "../lib/protocol.js";
import { cn, plural } from "../lib/utils.js";
import { Ticks } from "../components/site.js";

/** Maturity a flag declares in source (`Beta`, `Alpha`, `Experimental`), or `Flagged` when the flags declare none. */
export function MaturityPill({ maturity, title }: { maturity: FeatureFlagMaturity | undefined; title?: string }) {
  return (
    <span className="ft-mat" data-maturity={maturity ?? "flagged"} title={title}>
      {maturity ? FLAG_MATURITY_LABEL[maturity] : "Flagged"}
    </span>
  );
}

/** A feature's change relative to the base channel as a tinted pill: glyph and word. */
export function StatusPill({ change, baseLabel }: { change: Pick<FeatureDiff, "status" | "headline">; baseLabel: string }) {
  return (
    <span className="ft-status" data-status={change.status} title={`${featureStatusText(change.status, baseLabel)}: ${change.headline}`}>
      <span aria-hidden="true">{FEATURE_STATUS_GLYPH[change.status]}</span>
      <span>{FEATURE_STATUS_LABEL[change.status]}</span>
    </span>
  );
}

function SchematicShapeEl({ shape, titles }: { shape: SchematicShape; titles: boolean }) {
  switch (shape.t) {
    case "rect":
      return <rect className={shape.cls} x={shape.x} y={shape.y} width={shape.w} height={shape.h} rx={shape.r} {...(shape.on ? { "data-on": "" } : {})} />;
    case "circle":
      return <circle className={shape.cls} cx={shape.cx} cy={shape.cy} r={shape.r} {...(shape.protocol ? { style: { fill: `var(--p-${shape.protocol})` } } : {})} />;
    case "path":
      return <path className={shape.cls} d={shape.d} />;
    case "text":
      return (
        <text className={shape.cls} x={shape.x} y={shape.y} fontSize={shape.size} {...(shape.anchor ? { textAnchor: shape.anchor } : {})}>
          {titles && shape.full ? <title>{shape.full}</title> : null}
          {shape.text}
        </text>
      );
  }
}

/**
 * A schematic as static SVG. Colors come from theme tokens through classes, so one drawing serves
 * light and dark. Decorative drawings (card thumbnails, whose card says the same in text) are hidden
 * from assistive technology; the others carry a one-sentence description.
 */
export function SchematicSvg({ layout, className, decorative }: { layout: SchematicLayout; className?: string; decorative?: boolean }) {
  return (
    <svg className={cn("fs-svg", className)} data-mode={layout.mode} viewBox={`0 0 ${layout.width} ${layout.height}`} width={layout.width} height={layout.height} {...(decorative ? { "aria-hidden": true, focusable: "false" } : { role: "img", "aria-label": layout.label })}>
      {layout.shapes.map((shape, index) => (
        <SchematicShapeEl key={index} shape={shape} titles={!decorative} />
      ))}
    </svg>
  );
}

/**
 * A screenshot that follows the site theme: both captures when there are both, else the one there
 * is. Lazy, so the hidden theme's capture is never fetched.
 */
export function ThemedShot({ visual, alt }: { visual: Pick<ResolvedFeatureVisual, "light" | "dark">; alt: string }) {
  const images = visual.light && visual.dark ? [[visual.light, "dark:hidden"] as const, [visual.dark, "hidden dark:block"] as const] : visual.light || visual.dark ? [[(visual.light ?? visual.dark) as NonNullable<typeof visual.light>, ""] as const] : [];
  return (
    <>
      {images.map(([image, theme]) => (
        <img key={image.url} src={image.url} alt={alt} loading="lazy" decoding="async" {...(image.width ? { width: image.width } : {})} {...(image.height ? { height: image.height } : {})} {...(theme ? { className: theme } : {})} />
      ))}
    </>
  );
}

/** Everything a feature card needs, resolved once. */
export interface FeatureCardModel {
  feature: Feature;
  facts: FeatureFacts;
  description: string;
  maturity: FeatureFlagMaturity | undefined;
  flagged: boolean;
  visual?: ResolvedFeatureVisual;
  entry?: string;
}

export function featureCardModel(ctx: ChannelContext, feature: Feature): FeatureCardModel {
  const facts = featureFacts(feature, ctx.entities, ctx.snapshot);
  const flags = featureFlags(feature, ctx.snapshot);
  const visual = resolveFeatureVisuals(ctx, feature)[0];
  const entry = featureEntry(facts, flags);
  return { feature, facts, description: featureDescription(ctx, feature), maturity: flagsMaturity(flags), flagged: flags.length > 0, ...(visual ? { visual } : {}), ...(entry ? { entry } : {}) };
}

/** Literal chips a light stage shows under its address bar. */
export const MAX_LITE_CHIPS = 3;

/**
 * The 16:10 stage of a feature: its first screenshot in an app window, else its schematic. `lite`
 * (budgeted pages and small stages: the home page, compare cards) replaces the schematic, which would
 * scale down to unreadable text there, with an HTML window a fraction of its
 * size: the feature's entry point in the address bar and its first few action, table, or command names.
 */
export function FeatureStage({ ctx, model, className, lite }: { ctx: ChannelContext; model: FeatureCardModel; className?: string; lite?: boolean }) {
  const { feature, visual } = model;
  if (visual) {
    return (
      <div className={cn("ft-stage", className)} data-shot="">
        <div className="ft-shot">
          <ThemedShot visual={visual} alt={`${feature.title}: ${visual.title}`} />
        </div>
      </div>
    );
  }
  const signals = schematicSignals({ title: feature.title, facts: model.facts, flags: featureFlags(feature, ctx.snapshot), machines: featureMachines(ctx.snapshot, feature), workspaces: feature.workspaces.map((id) => ctx.shortName(id) ?? id) });
  if (lite) {
    const chips = [...signals.actions.map((action) => action.label), ...signals.tables, ...signals.commands].slice(0, MAX_LITE_CHIPS);
    return (
      <div className={cn("ft-stage", className)} aria-hidden="true">
        <span className="ft-lite">
          <code>{model.entry ?? feature.title}</code>
          {chips.map((chip) => (
            <span key={chip}>{chip}</span>
          ))}
        </span>
      </div>
    );
  }
  return (
    <div className={cn("ft-stage", className)}>
      <SchematicSvg layout={layoutFeatureThumb(signals)} decorative />
    </div>
  );
}

/** Surface count shown at the end of a card footer: APIs, else tables, else screens. */
function footCount(facts: FeatureFacts): string | undefined {
  if (facts.protocols > 0) return plural(facts.protocols, "API", "APIs");
  if (facts.tables > 0) return plural(facts.tables, "table", "tables");
  if (facts.routes.length > 0) return plural(facts.routes.length, "screen", "screens");
  return undefined;
}

/**
 * A product feature as an editorial card: the stage, then title with maturity and change pills,
 * the plain-language description, and one quiet footer line (where it starts, and its size).
 * The title link covers the card. `compact` cards (home page) use the light stage and no footer.
 */
export function FeatureCard({ ctx, model, change, baseLabel, heading = "h3", compact }: { ctx: ChannelContext; model: FeatureCardModel; change?: FeatureDiff | undefined; baseLabel?: string; heading?: "h2" | "h3"; compact?: boolean }) {
  const { feature, facts } = model;
  const Heading = heading;
  const count = footCount(facts);
  return (
    <li className="ft-pcard" {...(compact ? { "data-compact": "" } : {})}>
      <FeatureStage ctx={ctx} model={model} lite={compact} />
      <div className="ft-pbody">
        <div className="ft-head">
          <Heading className="ft-title">
            <a href={ctx.featureHref(feature.id)}>{feature.title}</a>
          </Heading>
          {model.flagged || change ? (
            <span className="ft-tags">
              {model.flagged ? <MaturityPill maturity={model.maturity} title={model.maturity ? `Declared ${model.maturity} in source` : "Behind a feature flag"} /> : null}
              {change ? <StatusPill change={change} baseLabel={baseLabel ?? ""} /> : null}
            </span>
          ) : null}
        </div>
        <p className="ft-pdesc">
          <Ticks text={model.description} />
        </p>
        {!compact && (model.entry || count) ? (
          <p className="ft-pfoot">
            {model.entry ? <code>{model.entry}</code> : <span />}
            {count ? <span>{count}</span> : null}
          </p>
        ) : null}
      </div>
    </li>
  );
}
