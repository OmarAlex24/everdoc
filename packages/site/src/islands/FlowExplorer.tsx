import { useEffect, useMemo, useState } from "react";
import { DIFF_GLYPHS, PROTOCOL_LABELS, type Protocol } from "../lib/protocol.js";
import type { FlowListItem, SequenceModel } from "../lib/types.js";
import FlowSequenceViewer from "./FlowSequenceViewer.js";
import { ArrowIcon } from "./icons.js";

export interface FlowExplorerProps {
  flows: FlowListItem[];
  /** `/{channel}/flows.json`: sequence models of the flows without a standalone page. */
  dataUrl: string;
  pageSize?: number;
}

const color = (protocol: Protocol) => `var(--p-${protocol})`;

/** Ranked, filterable list of every flow; flows without a standalone page open inline. */
export default function FlowExplorer({ flows, dataUrl, pageSize = 80 }: FlowExplorerProps) {
  const kinds = useMemo(() => [...new Set(flows.map((flow) => flow.triggerKind))].sort(), [flows]);
  const [kind, setKind] = useState<string>("all");
  const [completeness, setCompleteness] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [open, setOpen] = useState<string | null>(null);
  const [models, setModels] = useState<Record<string, SequenceModel> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return flows.filter(
      (flow) =>
        (kind === "all" || flow.triggerKind === kind) &&
        (completeness === "all" || flow.completeness === completeness) &&
        (needle === "" || flow.title.toLowerCase().includes(needle) || flow.triggerLabel.toLowerCase().includes(needle)),
    );
  }, [flows, kind, completeness, query]);

  const load = async () => {
    if (models) return models;
    try {
      const response = await fetch(dataUrl);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const list = (await response.json()) as SequenceModel[];
      const map = Object.fromEntries(list.map((model) => [model.slug, model]));
      setModels(map);
      return map;
    } catch (cause) {
      setError(`Could not load flow data (${(cause as Error).message}).`);
      return null;
    }
  };

  const select = async (slug: string) => {
    setOpen(slug);
    if (typeof history !== "undefined") history.replaceState(null, "", `#${slug}`);
    await load();
  };

  useEffect(() => {
    const slug = decodeURIComponent(window.location.hash.slice(1));
    if (slug && flows.some((flow) => flow.slug === slug && !flow.href)) {
      const index = filtered.findIndex((flow) => flow.slug === slug);
      if (index >= limit) setLimit(index + 10);
      void select(slug).then(() => document.getElementById(`flow-${slug}`)?.scrollIntoView({ block: "start" }));
    }
    // Only on mount: the hash names the flow to open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const complete = flows.filter((flow) => flow.completeness === "complete").length;

  return (
    <div className="gt-flows">
      <div className="gt-filterbar">
        <input className="gt-input" type="search" placeholder={`Filter ${flows.length} flows`} value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Filter flows" />
        <div className="segmented" role="group" aria-label="Trigger kind">
          <button type="button" aria-pressed={kind === "all"} onClick={() => setKind("all")}>
            All
          </button>
          {kinds.map((item) => (
            <button key={item} type="button" aria-pressed={kind === item} onClick={() => setKind(item)}>
              {item}
            </button>
          ))}
        </div>
        <div className="segmented" role="group" aria-label="Completeness">
          <button type="button" aria-pressed={completeness === "all"} onClick={() => setCompleteness("all")}>
            Any
          </button>
          <button type="button" aria-pressed={completeness === "complete"} onClick={() => setCompleteness("complete")} title={`${complete} flows resolved end to end`}>
            Resolved
          </button>
          <button type="button" aria-pressed={completeness === "partial"} onClick={() => setCompleteness("partial")}>
            Partial
          </button>
        </div>
        <span className="faint">{filtered.length} shown</span>
      </div>
      <ol className="gt-flow-list">
        {filtered.slice(0, limit).map((flow) => {
          const isOpen = open === flow.slug;
          return (
            <li key={flow.id} id={`flow-${flow.slug}`} className={isOpen ? "is-open" : undefined}>
              <div className="gt-flow-row">
                <span className="badge" style={{ ["--c" as string]: color(flow.protocol) }}>
                  {flow.triggerKind}
                </span>
                {flow.diff ? <span className={`dmark dmark-${flow.diff}`} title={flow.diff === "added" ? "New since the base channel" : "Changed since the base channel"}>{DIFF_GLYPHS[flow.diff]}</span> : null}
                {flow.href ? (
                  <a className="gt-flow-title" href={flow.href}>
                    {flow.title}
                  </a>
                ) : (
                  <button type="button" className="gt-flow-title" aria-expanded={isOpen} onClick={() => (isOpen ? setOpen(null) : void select(flow.slug))}>
                    {flow.title}
                  </button>
                )}
                {flow.key ? <span className="badge badge-neutral">key</span> : null}
                <span className="gt-flow-meta">
                  <span>{flow.steps} {flow.steps === 1 ? "step" : "steps"}</span>
                  <span className={flow.completeness === "complete" ? "is-ok" : "is-partial"}>{flow.completeness === "complete" ? "resolved" : (flow.completeness ?? "unknown")}</span>
                  {flow.score !== undefined ? <span className="faint">score {flow.score}</span> : null}
                  {flow.href ? <ArrowIcon /> : null}
                </span>
              </div>
              {isOpen ? (
                <div className="gt-flow-inline">
                  {error ? <p className="muted">{error}</p> : models?.[flow.slug] ? <FlowSequenceViewer flow={models[flow.slug] as SequenceModel} /> : <p className="faint">Loading sequence…</p>}
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      {filtered.length > limit ? (
        <button type="button" className="btn gt-more" onClick={() => setLimit((value) => value + pageSize * 2)}>
          Show {Math.min(pageSize * 2, filtered.length - limit)} more of {filtered.length - limit}
        </button>
      ) : null}
      <p className="faint gt-legend-note">
        Protocols:{" "}
        {(["rpc", "http", "ipc", "mcp", "cli"] as Protocol[]).map((protocol) => (
          <span key={protocol} className="gt-seq-key">
            <i style={{ background: color(protocol) }} />
            {PROTOCOL_LABELS[protocol]}
          </span>
        ))}
      </p>
    </div>
  );
}
