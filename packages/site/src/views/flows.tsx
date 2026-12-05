import type { Flow } from "@groundtruth/ir";
import { ArrowLeftIcon, ArrowRightIcon } from "lucide-react";
import { DiffBadge, KindBadge, SectionHeader, SourceLink, TextLink } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import type { ChannelContext } from "../lib/context.js";
import { entityProtocol, PROTOCOL_LABELS } from "../lib/protocol.js";
import type { SequenceModel } from "../lib/types.js";
import { DocHeader } from "./header.js";

/** Flow page header: rank, title, summary, and its trigger. */
export function FlowHeader({ ctx, flow, model, rank, md }: { ctx: ChannelContext; flow: Flow; model: SequenceModel; rank: number; md?: string | undefined }) {
  const protocol = entityProtocol(flow.trigger.kind);
  const changed = ctx.headDiff?.flows.added.includes(flow.id) ? "added" : ctx.headDiff?.flows.modified.includes(flow.id) ? "changed" : undefined;
  return (
    <DocHeader ctx={ctx} crumbs={[{ label: "Flows", href: ctx.url("flows") }, { label: model.key ? "Key flow" : `Rank ${rank}` }]} title={flow.title} lede={flow.summary} md={md}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Triggered by</span>
        <KindBadge {...(protocol ? { protocol } : {})} label={flow.trigger.kind} />
        <TextLink href={model.trigger.href} mono className="text-[0.8125rem]">
          {flow.trigger.label}
        </TextLink>
        {flow.score !== undefined ? <span className="text-muted-foreground text-xs">· score {flow.score}</span> : null}
        {model.key ? <Badge variant="info">key flow</Badge> : null}
        {changed ? <DiffBadge mark={changed} label={`${changed === "added" ? "new" : "changed"} since ${ctx.headDiff?.base.channel}`} /> : null}
      </div>
    </DocHeader>
  );
}

/** Numbered step list under the sequence viewer, and links to the neighbouring flows. */
export function FlowSteps({ ctx, model, prev, next }: { ctx: ChannelContext; model: SequenceModel; prev?: Flow | undefined; next?: Flow | undefined }) {
  return (
    <div className="flex flex-col gap-10">
      <section className="flex flex-col gap-4">
        <SectionHeader id="steps" title="Steps" description="In execution order, each with the line it happens on" />
        <Frame>
          <FramePanel className="p-0">
            <ol className="divide-y">
              {model.steps.map((step, index) => (
                <li key={step.id} className="flex gap-4 px-4 py-3">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full border bg-background font-mono text-[11px] text-muted-foreground tabular-nums">{index + 1}</span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <KindBadge protocol={step.protocol} label={step.via ?? PROTOCOL_LABELS[step.protocol]} />
                      <span className="min-w-0 font-medium text-sm">{step.title}</span>
                      {step.unresolved ? <Badge variant="warning">unresolved</Badge> : null}
                    </div>
                    <div className="text-muted-foreground text-xs">
                      {model.lifelines[step.from]?.label} → {model.lifelines[step.to]?.label}
                      {step.hops.length > 0 ? ` · ${step.hops.length} internal hop${step.hops.length === 1 ? "" : "s"}` : ""}
                    </div>
                    {step.source ? <SourceLink link={{ label: `${step.source.path}${step.source.range ? `#${step.source.range}` : ""}`, ...(step.source.href ? { href: step.source.href } : {}) }} /> : null}
                  </div>
                </li>
              ))}
            </ol>
          </FramePanel>
        </Frame>
      </section>
      <nav aria-label="Neighbouring flows" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {prev ? (
          <a href={ctx.flowHref(prev.id)} className="group flex flex-col gap-1 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
            <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
              <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
              Previous flow
            </span>
            <span className="truncate font-medium text-sm">{prev.title}</span>
          </a>
        ) : (
          <span />
        )}
        {next ? (
          <a href={ctx.flowHref(next.id)} className="group flex flex-col items-end gap-1 rounded-xl border bg-background p-4 text-right shadow-xs/5 transition-colors hover:bg-accent/40">
            <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
              Next flow
              <ArrowRightIcon className="size-3.5" aria-hidden="true" />
            </span>
            <span className="max-w-full truncate font-medium text-sm">{next.title}</span>
          </a>
        ) : null}
      </nav>
    </div>
  );
}
