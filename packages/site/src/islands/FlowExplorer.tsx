import { ArrowRightIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CompletenessBadge, COMPLETENESS_HELP } from "../components/completeness.js";
import { DiffBadge, KindBadge, ProtocolDot } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { PROTOCOL_LABELS, type Protocol } from "../lib/protocol.js";
import type { FlowListItem, SequenceModel } from "../lib/types.js";
import { cn } from "../lib/utils.js";
import { SearchInput } from "./filters.js";
import FlowSequenceViewer from "./FlowSequenceViewer.js";

export interface FlowExplorerProps {
  flows: FlowListItem[];
  /** `/{channel}/flows.json`: sequence models of the flows without a standalone page. */
  dataUrl: string;
  pageSize?: number;
}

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
  const single = (setter: (value: string) => void) => (value: unknown[]) => {
    if (value.length > 0) setter(String(value[0]));
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center">
        <SearchInput className="lg:w-72" value={query} onChange={setQuery} placeholder={`Filter ${flows.length} flows`} label="Filter flows" />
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
          <ToggleGroupItem value="partial" className="px-2.5 text-xs not-data-pressed:text-muted-foreground" title={`${flows.length - complete} flows. ${COMPLETENESS_HELP.partial}`}>
            Partial
          </ToggleGroupItem>
        </ToggleGroup>
        <span className="text-muted-foreground text-xs tabular-nums lg:ms-auto">{filtered.length} shown</span>
      </div>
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
            <ol className="divide-y">
              {filtered.slice(0, limit).map((flow) => {
                const isOpen = open === flow.slug;
                const title = (
                  <span className="flex min-w-0 flex-col gap-0.5 text-left">
                    <span className="truncate font-medium text-sm">{flow.title}</span>
                    <span className="truncate font-mono text-[11px] text-muted-foreground">{flow.triggerLabel}</span>
                  </span>
                );
                return (
                  <li key={flow.id} id={`flow-${flow.slug}`} className="scroll-m-20">
                    <div className={cn("group flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-[color-mix(in_srgb,var(--background),var(--color-black)_2%)] dark:hover:bg-[color-mix(in_srgb,var(--background),var(--color-white)_2%)]", isOpen && "bg-muted/48")}>
                      <span className="flex shrink-0 sm:w-[5.5rem]">
                        <KindBadge protocol={flow.protocol} label={flow.triggerKind} />
                      </span>
                      {flow.href ? (
                        <a className="flex min-w-0 flex-1 items-center gap-2" href={flow.href}>
                          {title}
                        </a>
                      ) : (
                        <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-2" aria-expanded={isOpen} onClick={() => (isOpen ? setOpen(null) : void select(flow.slug))}>
                          {title}
                        </button>
                      )}
                      <span className="flex shrink-0 items-center gap-2">
                        {flow.diff ? <DiffBadge mark={flow.diff} title={flow.diff === "added" ? "New since the base channel" : "Changed since the base channel"} /> : null}
                        {flow.key ? <Badge variant="info">key</Badge> : null}
                        <span className="hidden w-16 text-right text-muted-foreground text-xs tabular-nums sm:inline">
                          {flow.steps} {flow.steps === 1 ? "hop" : "hops"}
                        </span>
                        <span className="hidden w-16 justify-end sm:flex">
                          <CompletenessBadge completeness={flow.completeness} tooltip />
                        </span>
                        {flow.href ? <ArrowRightIcon aria-hidden="true" className="size-4 text-muted-foreground/64 transition-colors group-hover:text-foreground" /> : <ChevronDownIcon aria-hidden="true" className={cn("size-4 text-muted-foreground/64 transition-transform", isOpen && "rotate-180")} />}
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
      {filtered.length > limit ? (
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
