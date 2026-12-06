/** Server-rendered insight blocks: the home "Start here" tour, insight link cards, and blast radius. */
import type { Id, ReadingStepKind } from "@everdoc/ir";
import { ArrowRightIcon, FlameIcon, ListChecksIcon, ShieldCheckIcon, WorkflowIcon } from "lucide-react";
import { ChipLink, ProtocolDot, SectionHeader, Step, Stepper } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import type { ChannelContext } from "../lib/context.js";
import { findingsModel, sourceLabel } from "../lib/findings.js";
import { blastRadiusView } from "../lib/insights.js";
import { PROTOCOL_LABELS } from "../lib/protocol.js";
import { cn } from "../lib/utils.js";

const STEP_BLURBS: Record<ReadingStepKind, string> = {
  contracts: "Shared schemas and protocol contracts that every other package imports.",
  core: "Servers that handle the contracts, and the libraries most of the code depends on.",
  apps: "Deployable apps and command-line tools that connect the core to people.",
  adapters: "Interchangeable implementations behind shared interfaces.",
  flows: "End-to-end paths, hop by hop, with the source line of every step.",
};

/** "Start here": the suggested reading order, from leaf contracts to adapters, as a vertical stepper. */
export function StartHere({ ctx, className }: { ctx: ChannelContext; className?: string }) {
  const steps = ctx.snapshot.insights?.readingOrder ?? [];
  if (steps.length === 0) return null;
  const flows = new Map(ctx.snapshot.flows.map((flow) => [flow.id, flow]));
  return (
    <section className={cn("flex flex-col gap-6", className)}>
      <SectionHeader id="start-here" title="Start here" description="A reading order derived from the dependency layers. Each step builds on the one before it." />
      <Stepper label="Reading order">
        {steps.map((step) => (
          <Step key={step.order} n={step.order} title={step.title}>
            <p className="step-d">{STEP_BLURBS[step.kind]}</p>
            <div className="step-x">
              {step.workspaces.map((id) => (
                <ChipLink key={id} {...(ctx.workspaceHref(id) ? { href: ctx.workspaceHref(id) as string } : {})}>
                  {ctx.workspaces.get(id)?.name ?? id}
                </ChipLink>
              ))}
              {step.flows.map((id) => {
                const flow = flows.get(id);
                if (!flow) return null;
                return (
                  <a key={id} href={ctx.flowHref(id)} className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-1.5 text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground">
                    <WorkflowIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="truncate">{flow.title}</span>
                  </a>
                );
              })}
            </div>
          </Step>
        ))}
      </Stepper>
    </section>
  );
}

/** Quiet link cards to the findings, insights, and rules pages, with their headline numbers. */
export function InsightLinkCards({ ctx, className }: { ctx: ChannelContext; className?: string }) {
  const insights = ctx.snapshot.insights;
  const rules = ctx.snapshot.rules ?? [];
  const findings = findingsModel(ctx.snapshot);
  const { counts } = findings;
  const notes = counts.conventionRisks + counts.hygiene;
  const lead = findings.primary[0]?.lead;
  const hidden = insights?.coChanges.filter((pair) => pair.hiddenCoupling).length ?? 0;
  const top = insights?.hotspots.files[0];
  const cards = [
    ...(findings.present
      ? [
          {
            href: ctx.url("findings"),
            icon: ShieldCheckIcon,
            title: "Findings",
            lines: [`${counts.defects} ${counts.defects === 1 ? "defect" : "defects"} · ${counts.provenRisks} proven ${counts.provenRisks === 1 ? "risk" : "risks"} · ${notes} convention and hygiene ${notes === 1 ? "note" : "notes"}`, "Checked without an LLM; each cites its source line and the fix"],
            detail: lead ? sourceLabel(lead.location) : undefined,
            detailTitle: lead?.title,
          },
        ]
      : []),
    ...(insights
      ? [
          {
            href: ctx.url("insights"),
            icon: FlameIcon,
            title: "Health and hotspots",
            lines: [
              insights.window.commits > 0 ? `${insights.hotspots.files.length} files keep absorbing fixes in the last ${insights.window.commits.toLocaleString("en-US")} commits` : "No git history was analyzed for this snapshot",
              `${hidden} hidden co-change ${hidden === 1 ? "pair" : "pairs"} · ${insights.orphans.length} orphan ${insights.orphans.length === 1 ? "contract" : "contracts"} · ${insights.layerViolations.length} layer ${insights.layerViolations.length === 1 ? "violation" : "violations"}`,
            ],
            detail: top?.id,
            detailTitle: "Top hotspot",
          },
          {
            href: ctx.url("rules"),
            icon: ListChecksIcon,
            title: "Suggested rules",
            lines: [`${rules.length} engineering ${rules.length === 1 ? "rule" : "rules"} backed by counts from the code and its history`, "Copy them as AGENTS.md, SKILL.md, or a Cursor rule"],
            detail: undefined,
            detailTitle: undefined,
          },
        ]
      : []),
  ];
  if (cards.length === 0) return null;
  return (
    <div className={cn("flex flex-col gap-3 lg:self-start", className)}>
      {cards.map((card) => (
        <a key={card.href} href={card.href} className="group relative flex flex-col gap-2 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
          <span className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 font-medium text-sm">
              <card.icon aria-hidden="true" className="size-4 text-muted-foreground" />
              {card.title}
            </span>
            <ArrowRightIcon aria-hidden="true" className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
          {card.lines.map((line) => (
            <span key={line} className="text-muted-foreground text-xs">
              {line}
            </span>
          ))}
          {card.detail ? (
            <span className="truncate font-mono text-[0.75rem] text-foreground/80" title={card.detailTitle}>
              {card.detail}
            </span>
          ) : null}
        </a>
      ))}
    </div>
  );
}

const MAX_CHIPS = 12;

/** "Blast radius: N direct · M transitive workspaces · K apps affected", with the apps and direct dependents as links. */
export function BlastRadiusCard({ ctx, targets, subject, className }: { ctx: ChannelContext; targets: Id | readonly Id[]; subject: string; className?: string }) {
  if ((typeof targets === "string" ? [targets] : targets).length === 0) return null;
  const radius = blastRadiusView(ctx, targets);
  const total = radius.direct.length + radius.transitive.length;
  const chips = (links: typeof radius.direct) => (
    <div className="flex flex-wrap gap-1.5">
      {links.slice(0, MAX_CHIPS).map((link) => (
        <ChipLink key={link.label} {...(link.href ? { href: link.href } : {})}>
          {link.label}
        </ChipLink>
      ))}
      {links.length > MAX_CHIPS ? <span className="self-center text-muted-foreground text-xs">+{links.length - MAX_CHIPS} more</span> : null}
    </div>
  );
  return (
    <Frame className={className}>
      <FramePanel className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="blast-radius" className="scroll-m-20 font-heading font-semibold text-base">
            Blast radius
          </h2>
          <p className="text-sm">
            <span className="font-semibold tabular-nums">{radius.direct.length}</span> direct · <span className="font-semibold tabular-nums">{radius.transitive.length}</span> transitive {total === 1 ? "workspace" : "workspaces"} · <span className="font-semibold tabular-nums">{radius.apps.length}</span> {radius.apps.length === 1 ? "app" : "apps"} affected
          </p>
          <p className="text-muted-foreground text-xs">What a change to {subject} can reach, from workspace dependencies, imports, call sites, and protocol edges.</p>
        </div>
        {radius.apps.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs">Affected apps{radius.runtimes.length > 0 ? ` (${radius.runtimes.join(", ")})` : ""}</span>
            {chips(radius.apps)}
          </div>
        ) : null}
        {radius.direct.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs">Direct dependents</span>
            {chips(radius.direct)}
          </div>
        ) : null}
        {radius.contracts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="me-1 text-muted-foreground text-xs">Contracts in its surface</span>
            {radius.contracts.map((item) => (
              <Badge key={item.protocol} variant="outline" className="gap-1.5 tabular-nums">
                <ProtocolDot protocol={item.protocol} />
                {item.count.toLocaleString("en-US")} {PROTOCOL_LABELS[item.protocol]}
              </Badge>
            ))}
          </div>
        ) : null}
      </FramePanel>
    </Frame>
  );
}
