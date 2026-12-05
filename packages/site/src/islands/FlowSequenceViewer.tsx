import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Facts, KindBadge, ProtocolDot, SourceLink, protocolColor } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card, CardPanel } from "../components/ui/card.js";
import { Kbd, KbdGroup } from "../components/ui/kbd.js";
import { PROTOCOL_LABELS } from "../lib/protocol.js";
import type { SequenceModel, SequenceStep } from "../lib/types.js";
import { cn } from "../lib/utils.js";

export interface FlowSequenceViewerProps {
  flow: SequenceModel;
  /** Listen to ← / → on the whole page (standalone flow pages). */
  globalKeys?: boolean;
}

const COL = 184;
const HEAD = 70;
const ROW = 52;
const GUTTER = 44;
const PAD = 12;

const KIND_LABEL: Record<SequenceStep["kind"], string> = {
  call: "call",
  request: "request",
  stream: "stream",
  emit: "emit",
  spawn: "spawn",
  unresolved: "unresolved",
};

const center = (lane: number) => GUTTER + PAD + lane * COL + COL / 2;

function arrowPath(step: SequenceStep, y: number): { d: string; lx: number; ly: number; anchor: "middle" | "start"; span: number } {
  const x1 = center(step.from);
  const x2 = center(step.to);
  if (step.from === step.to) {
    const w = 30;
    return { d: `M ${x1 + 4} ${y - 9} H ${x1 + w - 8} Q ${x1 + w} ${y - 9} ${x1 + w} ${y - 1} Q ${x1 + w} ${y + 7} ${x1 + w - 8} ${y + 7} H ${x1 + 7}`, lx: x1 + w + 8, ly: y + 2, anchor: "start", span: COL - w - 12 };
  }
  const dir = x2 > x1 ? 1 : -1;
  return { d: `M ${x1 + dir * 5} ${y} L ${x2 - dir * 7} ${y}`, lx: (x1 + x2) / 2, ly: y - 9, anchor: "middle", span: Math.abs(x2 - x1) - 16 };
}

function clip(text: string, width: number): string {
  const max = Math.max(8, Math.floor(width / 6.4));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Step-through sequence diagram of a flow: lifelines, protocol-colored arrows, and a source inspector. */
export default function FlowSequenceViewer({ flow, globalKeys = false }: FlowSequenceViewerProps) {
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const count = flow.steps.length;
  const step = flow.steps[active];
  const width = GUTTER + PAD * 2 + Math.max(1, flow.lifelines.length) * COL;
  const height = HEAD + Math.max(1, count) * ROW + 24;
  const unresolved = flow.steps.filter((item) => item.unresolved).length;
  const protocols = useMemo(() => [...new Set(flow.steps.map((item) => item.protocol))], [flow]);
  const id = flow.slug.replace(/[^a-z0-9-]/gi, "-");

  const go = useCallback((delta: number) => setActive((current) => Math.min(count - 1, Math.max(0, current + delta))), [count]);

  useEffect(() => {
    const target: HTMLElement | Window | null = globalKeys ? window : root.current;
    if (!target) return;
    const onKey = (event: Event) => {
      const key = event as KeyboardEvent;
      const element = key.target as HTMLElement | null;
      if (element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.isContentEditable)) return;
      if (key.metaKey || key.ctrlKey || key.altKey) return;
      if (globalKeys && document.querySelector('[role="dialog"]')) return;
      if (key.key === "ArrowRight" || key.key === "j") {
        go(1);
        key.preventDefault();
      } else if (key.key === "ArrowLeft" || key.key === "k") {
        go(-1);
        key.preventDefault();
      }
    };
    target.addEventListener("keydown", onKey);
    return () => target.removeEventListener("keydown", onKey);
  }, [globalKeys, go]);

  useEffect(() => {
    const element = canvas.current?.querySelector(`[data-step="${active}"]`);
    const box = canvas.current;
    if (!element || !box) return;
    const rect = element.getBoundingClientRect();
    const frame = box.getBoundingClientRect();
    const current = flow.steps[active];
    const left = current ? Math.min(center(current.from), center(current.to)) - COL / 2 : 0;
    const right = current ? Math.max(center(current.from), center(current.to)) + (current.from === current.to ? COL : COL / 2) : 0;
    const top = rect.top < frame.top || rect.bottom > frame.bottom ? rect.top - frame.top - frame.height / 3 : 0;
    const dx = left < box.scrollLeft ? left - box.scrollLeft : right > box.scrollLeft + box.clientWidth ? Math.min(right - box.scrollLeft - box.clientWidth, left - box.scrollLeft) : 0;
    if (top !== 0 || dx !== 0) box.scrollBy({ top, left: dx, behavior: "smooth" });
  }, [active, flow]);

  if (count === 0) return <p className="rounded-xl border border-dashed p-6 text-center text-muted-foreground text-sm">This flow has no resolved steps.</p>;

  const resolved = flow.completeness === "complete";

  return (
    <div className="flex flex-col gap-3 outline-none" ref={root} tabIndex={globalKeys ? -1 : 0} aria-label={`Sequence diagram: ${flow.title}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Badge variant={resolved ? "success" : "warning"} title={resolved ? "Every hop resolved statically" : "At least one hop is dynamic and could not be resolved statically"}>
          {resolved ? "Resolved" : `Partial${unresolved ? ` · ${unresolved} unresolved` : ""}`}
        </Badge>
        <span className="text-muted-foreground text-xs">
          {count} steps · {flow.lifelines.length} lifelines
        </span>
        <span className="flex flex-wrap items-center gap-3 text-muted-foreground text-xs">
          {protocols.map((protocol) => (
            <span key={protocol} className="inline-flex items-center gap-1.5">
              <ProtocolDot protocol={protocol} />
              {PROTOCOL_LABELS[protocol]}
            </span>
          ))}
        </span>
        <span className="ms-auto flex items-center gap-1.5">
          <Button variant="outline" size="icon-sm" aria-label="Previous step" disabled={active === 0} onClick={() => go(-1)}>
            <ChevronLeftIcon />
          </Button>
          <span className="min-w-14 text-center font-mono text-muted-foreground text-xs tabular-nums">
            {active + 1} / {count}
          </span>
          <Button variant="outline" size="icon-sm" aria-label="Next step" disabled={active === count - 1} onClick={() => go(1)}>
            <ChevronRightIcon />
          </Button>
          <KbdGroup className="ms-1 max-sm:hidden">
            <Kbd>←</Kbd>
            <Kbd>→</Kbd>
          </KbdGroup>
        </span>
      </div>
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div ref={canvas} className="max-h-[70vh] overflow-auto rounded-xl border bg-background shadow-xs/5 [scrollbar-width:thin]">
          <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${flow.lifelines.length} lifelines, ${count} steps`} className="block">
            <defs>
              {protocols.map((protocol) => (
                <marker key={protocol} id={`seq-head-${id}-${protocol}`} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M 1 1.2 L 9 5 L 1 8.8 Q 2.2 5 1 1.2 Z" fill={protocolColor(protocol)} />
                </marker>
              ))}
              {protocols.map((protocol) => (
                <marker key={`o-${protocol}`} id={`seq-open-${id}-${protocol}`} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
                  <path d="M 2 1.5 L 8.5 5 L 2 8.5" fill="none" stroke={protocolColor(protocol)} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </marker>
              ))}
            </defs>
            {flow.lifelines.map((lifeline, index) => {
              const x = center(index);
              const involved = step && (step.from === index || step.to === index);
              return (
                <g key={lifeline.id}>
                  <line x1={x} x2={x} y1={HEAD - 4} y2={height - 8} className="seq-axis" />
                  {involved ? <rect x={x - 3} y={HEAD + active * ROW + 8} width={6} height={ROW - 16} rx={3} fill="var(--muted-foreground)" opacity={0.18} /> : null}
                  <foreignObject x={x - COL / 2 + 10} y={10} width={COL - 20} height={HEAD - 20}>
                    <div className={cn("flex h-full flex-col justify-center rounded-xl border bg-card px-2.5 text-center shadow-xs/5 transition-colors", involved && "border-ring/64")} title={lifeline.label}>
                      {lifeline.href ? (
                        <a href={lifeline.href} className="truncate font-medium text-[12px] text-card-foreground leading-tight hover:underline hover:underline-offset-2">
                          {lifeline.label}
                        </a>
                      ) : (
                        <span className="truncate font-medium text-[12px] text-card-foreground leading-tight">{lifeline.label}</span>
                      )}
                      {lifeline.sub ? <span className="truncate text-[10px] text-muted-foreground leading-tight">{lifeline.sub}</span> : null}
                    </div>
                  </foreignObject>
                </g>
              );
            })}
            {flow.steps.map((item, index) => {
              const y = HEAD + index * ROW + ROW / 2 + 4;
              const { d, lx, ly, anchor, span } = arrowPath(item, y);
              const isActive = index === active;
              const stroke = item.unresolved ? "var(--muted-foreground)" : protocolColor(item.protocol);
              const dash = item.kind === "unresolved" ? "4 4" : item.kind === "emit" ? "1.5 3.5" : item.async && item.kind === "call" ? "6 3" : undefined;
              const marker = item.kind === "stream" || item.kind === "emit" || item.kind === "unresolved" ? `url(#seq-open-${id}-${item.protocol})` : `url(#seq-head-${id}-${item.protocol})`;
              return (
                <g key={item.id} data-step={index} className={cn("seq-step", isActive && "is-active")} onClick={() => setActive(index)} role="button" aria-label={`Step ${index + 1}: ${item.title}`} aria-pressed={isActive}>
                  <rect x={4} y={y - ROW / 2 + 2} width={width - 8} height={ROW - 4} rx={10} className="seq-row" />
                  <rect x={GUTTER / 2 - 11} y={y - 9} width={22} height={18} rx={9} className="seq-num-bg" />
                  <text x={GUTTER / 2} y={y + 3.5} textAnchor="middle" className="seq-num">
                    {index + 1}
                  </text>
                  {item.kind === "stream" ? <path d={d} transform="translate(0,-3)" stroke={stroke} strokeWidth={1} fill="none" opacity={0.5} /> : null}
                  <path d={d} stroke={stroke} strokeWidth={isActive ? 2.2 : 1.5} fill="none" strokeLinecap="round" strokeDasharray={dash} markerEnd={item.kind === "unresolved" ? undefined : marker} opacity={isActive ? 1 : 0.85} />
                  {item.kind === "spawn" ? <rect x={center(item.from) - 3} y={y - 3} width={6} height={6} fill={stroke} transform={`rotate(45 ${center(item.from)} ${y})`} /> : null}
                  {item.kind === "emit" ? <circle cx={center(item.from)} cy={y} r={3} fill={stroke} /> : null}
                  {item.unresolved ? (
                    <text x={center(item.to) + (item.to >= item.from ? -14 : 14)} y={y + 4} textAnchor="middle" className="seq-unresolved">
                      ?
                    </text>
                  ) : null}
                  <text x={lx} y={ly} textAnchor={anchor} className="seq-label">
                    {clip(item.title, span)}
                  </text>
                  {item.hops.length > 0 ? (
                    <text x={lx} y={y + 16} textAnchor={anchor} className="seq-hops">
                      ⋯ {item.hops.length} internal hop{item.hops.length === 1 ? "" : "s"}
                    </text>
                  ) : null}
                  {isActive ? (
                    <circle r={3.5} className="seq-pulse" fill={stroke}>
                      <animateMotion dur="1.6s" repeatCount="indefinite" path={d} />
                    </circle>
                  ) : null}
                </g>
              );
            })}
          </svg>
        </div>
        {step ? (
          <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)] lg:sticky lg:top-20" aria-live="polite">
            <CardPanel className="flex flex-col gap-4 p-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="me-1 font-mono text-muted-foreground text-xs">
                  Step {active + 1} of {count}
                </span>
                <KindBadge protocol={step.protocol} label={`${KIND_LABEL[step.kind]}${step.via ? ` · ${step.via}` : ""}`} />
                {step.async ? <Badge variant="secondary">async</Badge> : null}
              </div>
              <div className="flex flex-col gap-1.5">
                <h3 className="font-heading font-semibold text-base leading-snug">{step.title}</h3>
                <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground text-sm">
                  <span className="text-foreground">{flow.lifelines[step.from]?.label}</span>
                  <span>→</span>
                  <span className="text-foreground">{flow.lifelines[step.to]?.label}</span>
                </p>
              </div>
              {step.unresolved ? <p className="rounded-lg border border-warning/32 bg-warning/4 px-3 py-2 text-sm text-warning-foreground">The next hop is dynamic (computed dispatch or injected handler) and could not be resolved statically.</p> : null}
              {step.description ? <p className="text-muted-foreground text-sm">{step.description}</p> : null}
              <Facts
                className="text-[0.8125rem]"
                items={[
                  ...(step.source ? [{ label: "Source", value: <SourceLink link={{ label: `${step.source.path}${step.source.range ? `#${step.source.range}` : ""}`, ...(step.source.href ? { href: step.source.href } : {}) }} className="text-foreground" /> }] : []),
                  ...(step.entity
                    ? [
                        {
                          label: "Entity",
                          value: (
                            <span className="flex min-w-0 items-center gap-1.5">
                              <KindBadge kind={step.entity.kind} />
                              {step.entity.href ? (
                                <a className="truncate font-mono text-xs hover:underline hover:underline-offset-4" href={step.entity.href}>
                                  {step.entity.name}
                                </a>
                              ) : (
                                <span className="truncate font-mono text-xs">{step.entity.name}</span>
                              )}
                            </span>
                          ),
                        },
                      ]
                    : []),
                  ...(flow.commit ? [{ label: "Commit", value: flow.commit.slice(0, 12), mono: true }] : []),
                ]}
              />
              {step.entity?.signature ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-muted-foreground text-xs">Signature</span>
                  <code className="block overflow-x-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/48 px-2.5 py-2 font-mono text-xs">{step.entity.signature}</code>
                </div>
              ) : null}
              {step.payload ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-muted-foreground text-xs">Payload</span>
                  <code className="block overflow-x-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/48 px-2.5 py-2 font-mono text-xs">{step.payload}</code>
                </div>
              ) : null}
              {step.hops.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-muted-foreground text-xs">
                    {step.hops.length} internal hop{step.hops.length === 1 ? "" : "s"} folded into this step
                  </span>
                  <ul className="flex flex-col gap-1">
                    {step.hops.map((hop, index) => (
                      <li key={`${hop.label}-${index}`} className="min-w-0">
                        <SourceLink link={hop} />
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </CardPanel>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
