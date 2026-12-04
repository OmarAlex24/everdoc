import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KIND_BADGES, PROTOCOL_LABELS, entityProtocol, type Protocol } from "../lib/protocol.js";
import type { SequenceModel, SequenceStep } from "../lib/types.js";
import { ArrowIcon, ExternalIcon } from "./icons.js";

export interface FlowSequenceViewerProps {
  flow: SequenceModel;
  /** Listen to ← / → on the whole page (standalone flow pages). */
  globalKeys?: boolean;
}

const COL = 150;
const HEAD = 58;
const ROW = 46;
const GUTTER = 44;
const PAD = 20;

const color = (protocol: Protocol) => `var(--p-${protocol})`;

const KIND_LABEL: Record<SequenceStep["kind"], string> = {
  call: "call",
  request: "request",
  stream: "stream",
  emit: "emit",
  spawn: "spawn",
  unresolved: "unresolved",
};

function arrowPath(step: SequenceStep, y: number): { d: string; lx: number; ly: number } {
  const x1 = GUTTER + PAD + step.from * COL + COL / 2;
  const x2 = GUTTER + PAD + step.to * COL + COL / 2;
  if (step.from === step.to) {
    const w = 34;
    return { d: `M ${x1} ${y - 8} h ${w} v 16 h ${-w + 6}`, lx: x1 + w + 6, ly: y - 12 };
  }
  const dir = x2 > x1 ? 1 : -1;
  return { d: `M ${x1 + dir * 4} ${y} L ${x2 - dir * 6} ${y}`, lx: (x1 + x2) / 2, ly: y - 8 };
}

/** Step-through sequence diagram of a flow: lifelines, protocol-colored arrows, and a source inspector. */
export default function FlowSequenceViewer({ flow, globalKeys = false }: FlowSequenceViewerProps) {
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const count = flow.steps.length;
  const step = flow.steps[active];
  const width = GUTTER + PAD * 2 + Math.max(1, flow.lifelines.length) * COL;
  const height = HEAD + Math.max(1, count) * ROW + 28;
  const unresolved = flow.steps.filter((item) => item.unresolved).length;
  const protocols = useMemo(() => [...new Set(flow.steps.map((item) => item.protocol))], [flow]);

  const go = useCallback((delta: number) => setActive((current) => Math.min(count - 1, Math.max(0, current + delta))), [count]);

  useEffect(() => {
    const target: HTMLElement | Window | null = globalKeys ? window : root.current;
    if (!target) return;
    const onKey = (event: Event) => {
      const key = event as KeyboardEvent;
      const element = key.target as HTMLElement | null;
      if (element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.isContentEditable)) return;
      if (key.metaKey || key.ctrlKey || key.altKey) return;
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
    root.current?.querySelector(`[data-step="${active}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  if (count === 0) return <div className="panel panel-body muted">This flow has no resolved steps.</div>;

  return (
    <div className="gt-seq" ref={root} tabIndex={globalKeys ? -1 : 0} aria-label={`Sequence diagram: ${flow.title}`}>
      <div className="gt-seq-bar">
        <span className={`badge ${flow.completeness === "complete" ? "" : "badge-neutral"}`} style={flow.completeness === "complete" ? { ["--c" as string]: "var(--d-added)" } : { ["--c" as string]: "var(--d-changed)" }} title={flow.completeness === "complete" ? "Every hop resolved statically" : "At least one hop is dynamic and could not be resolved statically"}>
          {flow.completeness === "complete" ? "Resolved" : `Partial${unresolved ? ` · ${unresolved} unresolved` : ""}`}
        </span>
        <span className="faint">
          {count} steps · {flow.lifelines.length} lifelines
        </span>
        <span className="gt-seq-legend">
          {protocols.map((protocol) => (
            <span key={protocol} className="gt-seq-key">
              <i style={{ background: color(protocol) }} />
              {PROTOCOL_LABELS[protocol]}
            </span>
          ))}
        </span>
        <span className="gt-seq-nav">
          <button type="button" className="btn btn-icon" aria-label="Previous step" disabled={active === 0} onClick={() => go(-1)}>
            <ArrowIcon style={{ transform: "rotate(180deg)" }} />
          </button>
          <span className="readout">
            {active + 1}/{count}
          </span>
          <button type="button" className="btn btn-icon" aria-label="Next step" disabled={active === count - 1} onClick={() => go(1)}>
            <ArrowIcon />
          </button>
          <span className="faint hide-sm">
            <kbd>←</kbd> <kbd>→</kbd>
          </span>
        </span>
      </div>
      <div className="gt-seq-body">
        <div className="gt-seq-canvas">
          <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${flow.lifelines.length} lifelines, ${count} steps`}>
            <defs>
              {protocols.map((protocol) => (
                <marker key={protocol} id={`seq-head-${flow.slug}-${protocol}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill={color(protocol)} />
                </marker>
              ))}
              {protocols.map((protocol) => (
                <marker key={`o-${protocol}`} id={`seq-open-${flow.slug}-${protocol}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
                  <path d="M 1 1 L 9 5 L 1 9" fill="none" stroke={color(protocol)} strokeWidth="1.6" />
                </marker>
              ))}
            </defs>
            {flow.lifelines.map((lifeline, index) => {
              const x = GUTTER + PAD + index * COL + COL / 2;
              return (
                <g key={lifeline.id}>
                  <line x1={x} x2={x} y1={HEAD - 6} y2={height - 10} className="gt-seq-axis" />
                  <foreignObject x={x - COL / 2 + 8} y={6} width={COL - 16} height={HEAD - 16}>
                    <div className="gt-seq-head" title={lifeline.label}>
                      {lifeline.href ? (
                        <a href={lifeline.href} className="gt-seq-head-label">
                          {lifeline.label}
                        </a>
                      ) : (
                        <span className="gt-seq-head-label">{lifeline.label}</span>
                      )}
                      {lifeline.sub ? <span className="gt-seq-head-sub">{lifeline.sub}</span> : null}
                    </div>
                  </foreignObject>
                </g>
              );
            })}
            {flow.steps.map((item, index) => {
              const y = HEAD + index * ROW + ROW / 2 + 6;
              const { d, lx, ly } = arrowPath(item, y);
              const isActive = index === active;
              const stroke = item.unresolved ? "var(--ink-3)" : color(item.protocol);
              const dash = item.kind === "unresolved" ? "4 4" : item.kind === "emit" ? "1.5 3.5" : item.async && item.kind === "call" ? "6 3" : undefined;
              const marker = item.kind === "stream" || item.kind === "emit" || item.kind === "unresolved" ? `url(#seq-open-${flow.slug}-${item.protocol})` : `url(#seq-head-${flow.slug}-${item.protocol})`;
              return (
                <g key={item.id} data-step={index} className={`gt-seq-step${isActive ? " is-active" : ""}`} onClick={() => setActive(index)} role="button" aria-label={`Step ${index + 1}: ${item.title}`} aria-pressed={isActive}>
                  <rect x={0} y={y - ROW / 2} width={width} height={ROW} className="gt-seq-row" />
                  <text x={GUTTER - 10} y={y + 4} textAnchor="end" className="gt-seq-num">
                    {index + 1}
                  </text>
                  {item.kind === "stream" ? <path d={d} transform="translate(0,-3)" stroke={stroke} strokeWidth={1} fill="none" opacity={0.6} /> : null}
                  <path id={`seq-path-${flow.slug}-${index}`} d={d} stroke={stroke} strokeWidth={isActive ? 2.4 : 1.6} fill="none" strokeDasharray={dash} markerEnd={item.kind === "unresolved" ? undefined : marker} />
                  {item.kind === "spawn" ? <rect x={GUTTER + PAD + item.from * COL + COL / 2 - 3} y={y - 3} width={6} height={6} fill={stroke} transform={`rotate(45 ${GUTTER + PAD + item.from * COL + COL / 2} ${y})`} /> : null}
                  {item.kind === "emit" ? <circle cx={GUTTER + PAD + item.from * COL + COL / 2} cy={y} r={3} fill={stroke} /> : null}
                  {item.unresolved ? (
                    <text x={GUTTER + PAD + item.to * COL + COL / 2 + (item.to >= item.from ? -14 : 14)} y={y + 4} textAnchor="middle" className="gt-seq-unresolved">
                      ?
                    </text>
                  ) : null}
                  <text x={lx} y={ly} textAnchor="middle" className="gt-seq-label">
                    {item.title.length > 46 ? `${item.title.slice(0, 45)}…` : item.title}
                  </text>
                  {item.hops.length > 0 ? (
                    <text x={lx} y={y + 15} textAnchor="middle" className="gt-seq-hops">
                      ⋯ {item.hops.length} internal hop{item.hops.length === 1 ? "" : "s"}
                    </text>
                  ) : null}
                  {isActive ? (
                    <circle r={4} className="gt-seq-pulse" fill={stroke}>
                      <animateMotion dur="1.4s" repeatCount="indefinite" path={d} />
                    </circle>
                  ) : null}
                </g>
              );
            })}
          </svg>
        </div>
        {step ? (
          <aside className="gt-seq-inspector" aria-live="polite">
            <div className="gt-seq-inspector-head">
              <span className="readout">
                Step {active + 1} of {count}
              </span>
              <span className="badge" style={{ ["--c" as string]: step.unresolved ? "var(--ink-3)" : color(step.protocol) }}>
                {KIND_LABEL[step.kind]}
                {step.via ? ` · ${step.via}` : ""}
              </span>
              {step.async ? <span className="badge badge-neutral">async</span> : null}
            </div>
            <h3 className="gt-seq-title">{step.title}</h3>
            <p className="gt-seq-route">
              <span>{flow.lifelines[step.from]?.label}</span>
              <span className="faint"> → </span>
              <span>{flow.lifelines[step.to]?.label}</span>
            </p>
            {step.unresolved ? <p className="gt-seq-note">The next hop is dynamic (computed dispatch or injected handler) and could not be resolved statically.</p> : null}
            {step.description ? <p className="muted">{step.description}</p> : null}
            <dl className="kv">
              {step.source ? (
                <>
                  <dt>Source</dt>
                  <dd>
                    {step.source.href ? (
                      <a className="src" href={step.source.href} target="_blank" rel="noopener">
                        {step.source.path}
                        {step.source.range ? `#${step.source.range}` : ""}
                        <ExternalIcon />
                      </a>
                    ) : (
                      <span className="src">{step.source.label}</span>
                    )}
                  </dd>
                </>
              ) : null}
              {step.entity ? (
                <>
                  <dt>Entity</dt>
                  <dd>
                    <span className="badge" style={entityProtocol(step.entity.kind) ? { ["--c" as string]: color(entityProtocol(step.entity.kind) as Protocol) } : undefined}>
                      {KIND_BADGES[step.entity.kind as keyof typeof KIND_BADGES] ?? step.entity.kind}
                    </span>{" "}
                    {step.entity.href ? (
                      <a className="mono link" href={step.entity.href}>
                        {step.entity.name}
                      </a>
                    ) : (
                      <span className="mono">{step.entity.name}</span>
                    )}
                  </dd>
                </>
              ) : null}
              {step.entity?.signature ? (
                <>
                  <dt>Signature</dt>
                  <dd>
                    <code className="gt-seq-sig">{step.entity.signature}</code>
                  </dd>
                </>
              ) : null}
              {step.payload ? (
                <>
                  <dt>Payload</dt>
                  <dd>
                    <code className="gt-seq-sig">{step.payload}</code>
                  </dd>
                </>
              ) : null}
              {flow.commit ? (
                <>
                  <dt>Commit</dt>
                  <dd className="mono faint">{flow.commit.slice(0, 12)}</dd>
                </>
              ) : null}
            </dl>
            {step.hops.length > 0 ? (
              <div className="gt-seq-hoplist">
                <h4>
                  {step.hops.length} internal hop{step.hops.length === 1 ? "" : "s"} folded into this step
                </h4>
                <ul>
                  {step.hops.map((hop, index) => (
                    <li key={`${hop.label}-${index}`}>
                      {hop.href ? (
                        <a className="src" href={hop.href} target="_blank" rel="noopener">
                          {hop.label}
                        </a>
                      ) : (
                        <span className="src">{hop.label}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
