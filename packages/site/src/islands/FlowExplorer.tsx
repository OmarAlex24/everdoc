import { useCallback, useEffect, useMemo, useState } from "react";
import { CompletenessBadge, COMPLETENESS_HELP } from "../components/completeness.js";
import { DiffBadge, KindBadge, ProtocolDot } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { PROTOCOL_LABELS, type Protocol } from "../lib/protocol.js";
import { unpackFlowRows, type FlowRow } from "../lib/flow-rows.js";
import type { SequenceModel } from "../lib/types.js";
import { cn } from "../lib/utils.js";
import { SearchInput } from "./filters.js";
import FlowSequenceViewer from "./FlowSequenceViewer.js";

/** Row arrow (or chevron), drawn by `.flow-row-icon` instead of a full icon component per row. */
function RowIcon({ open, page }: { open: boolean; page: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("flow-row-icon", page ? "flow-row-arrow" : "transition-transform", open && "rotate-180")}>
      <path d={page ? "M5 12h14m-7-7 7 7-7 7" : "m6 9 6 6 6-6"} />
    </svg>
  );
}

export interface FlowExplorerProps {
  /** The top-ranked flows, rendered in the page ({@link packFlowRows}). */
  rows: string;
  /** `<base><channel>/flows`: where flows with a standalone page live. */
  pageBase: string;
  /** Number of flows in the channel. */
  total: number;
  /** Every trigger kind, for the filter. */
  kinds: string[];
  /** Number of complete flows. */
  complete: number;
  /** `/<channel>/data/flows.json`: every flow, fetched when the reader searches, filters, or asks for all. */
  listUrl: string;
  /** `/<channel>/data/sequences.json`: sequence models of the flows without a standalone page. */
  sequencesUrl: string;
  pageSize?: number;
}

/**
 * Ranked, filterable list of every flow; flows without a standalone page open inline. The page
 * carries the top-ranked flows; the full list loads on the first search, filter, or "Show all".
 */
export default function FlowExplorer({ rows, pageBase, total, kinds, complete, listUrl, sequencesUrl, pageSize = 80 }: FlowExplorerProps) {
  const flows = useMemo(() => unpackFlowRows(rows, pageBase), [rows, pageBase]);
  const [kind, setKind] = useState<string>("all");
  const [completeness, setCompleteness] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [open, setOpen] = useState<string | null>(null);
  const [models, setModels] = useState<Record<string, SequenceModel> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState<FlowRow[] | null>(total <= flows.length ? flows : null);
  const [wantAll, setWantAll] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const list = all ?? flows;
  const filtering = query.trim() !== "" || kind !== "all" || completeness !== "all";

  const loadAll = useCallback(async (): Promise<FlowRow[] | null> => {
    if (all) return all;
    try {
      const response = await fetch(listUrl);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const items = (await response.json()) as FlowRow[];
      setAll(items);
      return items;
    } catch (cause) {
      setListError(`Could not load every flow (${(cause as Error).message}); showing the top ${flows.length}.`);
      return null;
    }
  }, [all, listUrl, flows.length]);
  useEffect(() => {
    if ((filtering || wantAll) && !all && !listError) void loadAll();
  }, [filtering, wantAll, all, listError, loadAll]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return list.filter(
      (flow) =>
        (kind === "all" || flow.triggerKind === kind) &&
        (completeness === "all" || flow.completeness === completeness) &&
        (needle === "" || flow.title.toLowerCase().includes(needle) || flow.triggerLabel.toLowerCase().includes(needle)),
    );
  }, [list, kind, completeness, query]);

  const load = async () => {
    if (models) return models;
    try {
      const response = await fetch(sequencesUrl);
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
    if (!slug) return;
    void (async () => {
      // A flow outside the top-ranked ones needs the full list first.
      const items = flows.some((flow) => flow.slug === slug) ? list : await loadAll();
      const index = (items ?? []).findIndex((flow) => flow.slug === slug && !flow.href);
      if (index < 0) return;
      setWantAll(true);
      if (index >= limit) setLimit(index + 10);
      await select(slug);
      requestAnimationFrame(() => document.getElementById(`flow-${slug}`)?.scrollIntoView({ block: "start" }));
    })();
    // Only on mount: the hash names the flow to open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = all && (filtering || wantAll) ? filtered.slice(0, limit) : filtered.slice(0, all ? Math.min(limit, flows.length) : flows.length);
  const single = (setter: (value: string) => void) => (value: unknown[]) => {
    if (value.length > 0) setter(String(value[0]));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center">
        <SearchInput className="lg:w-72" value={query} onChange={setQuery} placeholder={`Filter ${total} flows`} label="Filter flows" />
        <ToggleGroup size="sm" variant="outline" value={[kind]} onValueChange={single(setKind)} aria-label="Trigger kind" className="max-w-full overflow-x-auto [scrollbar-width:none]">
          <ToggleGroupItem value="all" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
            All
          </ToggleGroupItem>
          {kinds.map((item) => (
            <ToggleGroupItem key={item} value={item} className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              {item}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ToggleGroup size="sm" variant="outline" value={[completeness]} onValueChange={single(setCompleteness)} aria-label="Completeness">
          <ToggleGroupItem value="all" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
            Any
          </ToggleGroupItem>
          <ToggleGroupItem value="complete" className="px-2.5 text-xs not-data-pressed:text-muted-foreground" title={`${complete} flows. ${COMPLETENESS_HELP.complete}`}>
            Complete
          </ToggleGroupItem>
          <ToggleGroupItem value="partial" className="px-2.5 text-xs not-data-pressed:text-muted-foreground" title={`${total - complete} flows. ${COMPLETENESS_HELP.partial}`}>
            Partial
          </ToggleGroupItem>
        </ToggleGroup>
        <span className="text-muted-foreground text-xs tabular-nums lg:ms-auto" aria-live="polite">
          {!all && (filtering || wantAll) && !listError ? `Loading all ${total} flows…` : all && (filtering || wantAll) ? `${filtered.length} shown` : `Top ${shown.length} of ${total}`}
        </span>
      </div>
      {listError ? <p className="text-muted-foreground text-sm">{listError}</p> : null}
      {filtered.length === 0 ? (
        <Empty className="rounded-xl border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No flows match</EmptyTitle>
            <EmptyDescription>Try another trigger kind or clear the filter.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Frame>
          <FramePanel className="p-0">
            <ol className="flow-rows divide-y">
              {shown.map((flow) => {
                const isOpen = open === flow.slug;
                const title = (
                  <span className="flow-row-text">
                    <span className="flow-row-title">{flow.title}</span>
                    <span className="flow-row-label">{flow.triggerLabel}</span>
                  </span>
                );
                return (
                  <li key={flow.slug} id={`flow-${flow.slug}`}>
                    <div className={cn("group flow-row", isOpen && "bg-muted/48")}>
                      <span className="flow-row-kind">
                        <KindBadge protocol={flow.protocol} label={flow.triggerKind} />
                      </span>
                      {flow.href ? (
                        <a className="flow-row-main" href={flow.href}>
                          {title}
                        </a>
                      ) : (
                        <button type="button" className="flow-row-main cursor-pointer" aria-expanded={isOpen} onClick={() => (isOpen ? setOpen(null) : void select(flow.slug))}>
                          {title}
                        </button>
                      )}
                      <span className="flow-row-meta">
                        {flow.diff ? <DiffBadge mark={flow.diff} title={flow.diff === "added" ? "New since the base channel" : "Changed since the base channel"} /> : null}
                        {flow.key ? <Badge variant="info">key</Badge> : null}
                        <span className="flow-row-hops">{`${flow.steps} ${flow.steps === 1 ? "hop" : "hops"}`}</span>
                        <span className="flow-row-status">
                          <CompletenessBadge completeness={flow.completeness} help={false} />
                        </span>
                        <RowIcon open={isOpen} page={!!flow.href} />
                      </span>
                    </div>
                    {isOpen ? (
                      <div className="border-t bg-muted/24 px-4 py-4">
                        {error ? <p className="text-muted-foreground text-sm">{error}</p> : models?.[flow.slug] ? <FlowSequenceViewer flow={models[flow.slug] as SequenceModel} /> : <p className="text-muted-foreground text-sm">Loading sequence…</p>}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </FramePanel>
        </Frame>
      )}
      {!(filtering || wantAll) && total > shown.length ? (
        <Button variant="outline" className="self-center" onClick={() => setWantAll(true)}>
          Show all {total} flows
        </Button>
      ) : all && (filtering || wantAll) && filtered.length > limit ? (
        <Button variant="outline" className="self-center" onClick={() => setLimit((value) => value + pageSize * 2)}>
          Show {Math.min(pageSize * 2, filtered.length - limit)} more of {filtered.length - limit}
        </Button>
      ) : null}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <span>Protocols:</span>
        {(["rpc", "http", "ipc", "mcp", "cli"] as Protocol[]).map((protocol) => (
          <span key={protocol} className="inline-flex items-center gap-1.5">
            <ProtocolDot protocol={protocol} />
            {PROTOCOL_LABELS[protocol]}
          </span>
        ))}
      </p>
    </div>
  );
}
